/**
 * Optional Google Drive Backup Architecture (Phase 6E)
 *
 * Security & Honesty Rules:
 * - Zero hardcoded OAuth client secrets or fake credentials.
 * - Requires VITE_GOOGLE_DRIVE_CLIENT_ID configured in environment.
 * - If unconfigured, explicitly reports "Not configured" and never fakes a connected state.
 * - Keeps OAuth access tokens strictly in volatile memory (never exported in backups or local bills).
 * - Queues sanitized backup packages offline in IndexedDB cloudBackupQueue and prevents duplicate uploads via SHA-256.
 */

import { db } from '../db/posDatabase.js';
import { createBackupPackage } from './backupRestore.js';
import { generateUuid } from './submissionLifecycle.js';

const GOOGLE_DRIVE_META_KEY = 'google_drive_meta';
const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
const DRIVE_UPLOAD_URL = 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart';

// In-memory transient OAuth session only (never persisted to disk or backups)
let memoryToken = null;
let memoryTokenExpiresAt = 0;

export function getGoogleDriveClientId() {
  try {
    const val = import.meta?.env?.VITE_GOOGLE_DRIVE_CLIENT_ID;
    return typeof val === 'string' && val.trim() ? val.trim() : '';
  } catch {
    return '';
  }
}

export function getGoogleDriveConfigStatus(overrideClientId) {
  const clientId = overrideClientId !== undefined ? String(overrideClientId || '').trim() : getGoogleDriveClientId();
  const configured = Boolean(clientId);
  const connected = Boolean(configured && memoryToken && Date.now() < memoryTokenExpiresAt - 10000);

  return {
    configured,
    connected,
    status: !configured ? 'NOT_CONFIGURED' : (connected ? 'CONNECTED' : 'DISCONNECTED'),
    label: !configured ? 'Not configured' : (connected ? 'Connected' : 'Ready to connect'),
    clientIdPresent: configured,
  };
}

/**
 * Initiates legitimate Google Identity Services OAuth flow when VITE_GOOGLE_DRIVE_CLIENT_ID is present.
 */
export async function authorizeGoogleDrive(overrideClientId) {
  const clientId = overrideClientId !== undefined ? String(overrideClientId || '').trim() : getGoogleDriveClientId();
  if (!clientId) {
    throw new Error('Google Drive OAuth is not configured. Set VITE_GOOGLE_DRIVE_CLIENT_ID in environment config.');
  }

  const gis = typeof window !== 'undefined' ? window.google?.accounts?.oauth2 : null;
  if (!gis || typeof gis.initTokenClient !== 'function') {
    throw new Error(
      'Google Identity Services client library is not loaded (requires internet connection & GIS script).'
    );
  }

  return await new Promise((resolve, reject) => {
    try {
      const tokenClient = gis.initTokenClient({
        client_id: clientId,
        scope: DRIVE_SCOPE,
        callback: (resp) => {
          if (resp?.error) {
            reject(new Error(resp.error_description || resp.error || 'Google OAuth authorization failed.'));
            return;
          }
          if (!resp?.access_token) {
            reject(new Error('Google OAuth did not return an access token.'));
            return;
          }
          memoryToken = resp.access_token;
          const expiresInSec = Number(resp.expires_in || 3500);
          memoryTokenExpiresAt = Date.now() + expiresInSec * 1000;
          resolve({ connected: true, expiresAt: memoryTokenExpiresAt });
        },
      });
      tokenClient.requestAccessToken({ prompt: 'consent' });
    } catch (err) {
      reject(err);
    }
  });
}

export function disconnectGoogleDrive() {
  memoryToken = null;
  memoryTokenExpiresAt = 0;
}

export async function getCloudBackupStatus(overrideClientId) {
  const config = getGoogleDriveConfigStatus(overrideClientId);
  const [queueItems, metaRec] = await Promise.all([
    db.cloudBackupQueue.toArray(),
    db.appSettings.get(GOOGLE_DRIVE_META_KEY),
  ]);

  const queued = queueItems.filter((q) => q.status === 'QUEUED').length;
  const failed = queueItems.filter((q) => q.status === 'FAILED').length;
  const uploaded = queueItems.filter((q) => q.status === 'UPLOADED').length;

  return {
    ...config,
    queuedCount: queued,
    failedCount: failed,
    uploadedCount: uploaded,
    lastSuccessfulBackupAt: metaRec?.value?.lastSuccessfulBackupAt || null,
    lastUploadedFilename: metaRec?.value?.lastUploadedFilename || null,
    lastCloudFileId: metaRec?.value?.lastCloudFileId || null,
    queueItems: queueItems
      .sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0))
      .map(({ payloadJson, ...summary }) => summary),
  };
}

/**
 * Creates a sanitized full POS backup snapshot and queues it for Google Drive upload.
 * Deduplicates identical content snapshots via SHA-256 to prevent duplicate cloud files.
 */
export async function queueCloudBackup() {
  const { backupJson, filename, meta, sizeBytes } = await createBackupPackage();
  const now = Date.now();

  const existingSameHash = await db.cloudBackupQueue
    .filter((q) => q.sha256 === meta.checksum && (q.status === 'QUEUED' || q.status === 'UPLOADED'))
    .first();

  if (existingSameHash) {
    return {
      queued: false,
      duplicateSkipped: true,
      existingStatus: existingSameHash.status,
      filename: existingSameHash.filename,
      sha256: meta.checksum,
    };
  }

  const record = {
    backupUuid: generateUuid(),
    filename,
    sha256: meta.checksum,
    sizeBytes,
    status: 'QUEUED',
    retryCount: 0,
    lastError: null,
    driveFileId: null,
    payloadJson: backupJson,
    createdAt: now,
    updatedAt: now,
  };

  const id = await db.cloudBackupQueue.add(record);
  return {
    queued: true,
    duplicateSkipped: false,
    id,
    backupUuid: record.backupUuid,
    filename,
    sha256: meta.checksum,
    sizeBytes,
  };
}

async function defaultDriveMultipartUpload(entry, accessToken) {
  const boundary = 'tss_pos_drive_boundary_' + entry.backupUuid.replace(/-/g, '');
  const metadata = JSON.stringify({
    name: entry.filename,
    mimeType: 'application/json',
    description: `Station Stories POS Backup (SHA-256: ${entry.sha256})`,
  });

  const body =
    `--${boundary}\r\n` +
    `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
    `${metadata}\r\n` +
    `--${boundary}\r\n` +
    `Content-Type: application/json\r\n\r\n` +
    `${entry.payloadJson}\r\n` +
    `--${boundary}--`;

  const res = await fetch(DRIVE_UPLOAD_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': `multipart/related; boundary=${boundary}`,
    },
    body,
  });

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Google Drive upload failed (HTTP ${res.status}): ${text.slice(0, 140)}`);
  }

  const json = await res.json();
  if (!json?.id) {
    throw new Error('Google Drive API response missing created file ID.');
  }
  return json;
}

/**
 * Processes QUEUED / FAILED items when online AND OAuth-configured/authorized.
 * Respects offline mode cleanly without losing queued backups.
 */
export async function processCloudBackupQueue(options = {}) {
  const isOnline = options.isOnline !== undefined
    ? Boolean(options.isOnline)
    : (typeof navigator !== 'undefined' ? navigator.onLine : true);

  const clientId = options.clientId !== undefined ? options.clientId : getGoogleDriveClientId();
  if (!clientId) {
    return {
      processed: 0,
      succeeded: 0,
      failed: 0,
      deferred: true,
      reason: 'NOT_CONFIGURED',
      message: 'Google Drive OAuth is not configured (VITE_GOOGLE_DRIVE_CLIENT_ID missing).',
    };
  }

  if (!isOnline) {
    return {
      processed: 0,
      succeeded: 0,
      failed: 0,
      deferred: true,
      reason: 'OFFLINE',
      message: 'Offline: cloud backup remains safely queued until internet connectivity returns.',
    };
  }

  const token = options.accessToken || (Date.now() < memoryTokenExpiresAt - 10000 ? memoryToken : null);
  if (!token) {
    return {
      processed: 0,
      succeeded: 0,
      failed: 0,
      deferred: true,
      reason: 'NOT_AUTHORIZED',
      message: 'Google Drive authorization required. Click Connect Google Drive first.',
    };
  }

  const uploader = typeof options.uploader === 'function' ? options.uploader : defaultDriveMultipartUpload;
  const pending = await db.cloudBackupQueue
    .filter((q) => q.status === 'QUEUED' || q.status === 'FAILED')
    .toArray();

  let succeeded = 0;
  let failedCount = 0;

  for (const item of pending) {
    // Re-check checksum duplicate protection against already uploaded rows
    const alreadyUploaded = await db.cloudBackupQueue
      .filter((q) => q.sha256 === item.sha256 && q.status === 'UPLOADED')
      .first();
    if (alreadyUploaded) {
      await db.cloudBackupQueue.update(item.id, {
        status: 'UPLOADED',
        driveFileId: alreadyUploaded.driveFileId,
        lastError: null,
        updatedAt: Date.now(),
      });
      continue;
    }

    try {
      const uploadRes = await uploader(item, token);
      const doneAt = Date.now();
      await db.cloudBackupQueue.update(item.id, {
        status: 'UPLOADED',
        driveFileId: uploadRes.id,
        lastError: null,
        payloadJson: null, // Free IndexedDB quota once confirmed uploaded
        updatedAt: doneAt,
      });

      await db.appSettings.put({
        key: GOOGLE_DRIVE_META_KEY,
        value: {
          lastSuccessfulBackupAt: doneAt,
          lastUploadedFilename: item.filename,
          lastCloudFileId: uploadRes.id,
        },
        updatedAt: doneAt,
      });
      succeeded += 1;
    } catch (err) {
      failedCount += 1;
      await db.cloudBackupQueue.update(item.id, {
        status: 'FAILED',
        retryCount: (item.retryCount || 0) + 1,
        lastError: err.message || 'Upload failed',
        updatedAt: Date.now(),
      });
    }
  }

  return {
    processed: pending.length,
    succeeded,
    failed: failedCount,
    deferred: false,
  };
}
