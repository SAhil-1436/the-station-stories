/**
 * Full Local USB / Folder Backup & Restore Utility (Phase 6E)
 *
 * Features:
 * 1. Versioned JSON export (formatVersion 2.0.0) covering bills, items, events, archive, staff hashes, catalog, customers & settings.
 * 2. SHA-256 integrity checksum verification independent of filename.
 * 3. Feature-detected File System Access API (showDirectoryPicker) with <a download> fallback.
 * 4. Read-only pre-restore verification & conflict preview before atomic merge restore.
 */

import {
  posDb,
  exportBackupPayload,
  importBackupPayload,
  previewBackupMerge,
  CURRENT_SCHEMA_VERSION,
  formatIstDate,
} from '../db/posDatabase.js';
import { buf2hex } from './offlineAuth.js';

export const BACKUP_FORMAT_VERSION = '2.0.0';

/**
 * Computes SHA-256 hash of a string using Web Crypto.
 */
export async function computeSha256(str) {
  const enc = new TextEncoder();
  const data = enc.encode(str);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  return buf2hex(hashBuffer);
}

/**
 * Generates an integrity-protected full POS backup JSON package.
 * Plaintext PINs & temporary session tokens are strictly excluded.
 */
export async function createBackupPackage() {
  const payload = await exportBackupPayload();
  const device = await posDb.deviceRegistration.toCollection().first();
  const deviceId = device?.deviceId || 'LOCAL_COUNTER';
  const nowMs = Date.now();
  const timestamp = new Date(nowMs).toISOString();
  const exportDateIst = formatIstDate(nowMs);

  const dataString = JSON.stringify(payload);
  const sha256 = await computeSha256(dataString);

  const recordCounts = {
    localBills: payload.localBills?.length || 0,
    localBillItems: payload.localBillItems?.length || 0,
    billEvents: payload.billEvents?.length || 0,
    archivedBills: payload.archivedBills?.length || 0,
    archivedBillItems: payload.archivedBillItems?.length || 0,
    categories: payload.categories?.length || 0,
    menuItems: payload.menuItems?.length || 0,
    customers: payload.customers?.length || 0,
    localStaff: payload.localStaff?.length || 0,
    billSequences: payload.billSequences?.length || 0,
  };

  const backupObject = {
    app: 'The Station Stories POS',
    appVersion: '1.0.0',
    formatVersion: BACKUP_FORMAT_VERSION,
    schemaVersion: CURRENT_SCHEMA_VERSION,
    exportTimestamp: timestamp,
    exportDateIst,
    deviceId,
    deviceName: device?.deviceName || 'Station Stories Counter POS',
    recordCounts,
    totalBills: recordCounts.localBills + recordCounts.archivedBills,
    totalSyncQueue: payload.syncQueue?.length || 0,
    data: payload,
    sha256,
  };

  const backupJson = JSON.stringify(backupObject, null, 2);
  const sizeBytes = new TextEncoder().encode(backupJson).length;
  const safeDate = timestamp.replace(/[:.]/g, '-');
  const filename = `TSS-POS-BACKUP-${exportDateIst}-${safeDate}.json`;

  const meta = {
    timestamp,
    exportDateIst,
    deviceId,
    filename,
    sizeBytes,
    recordCount: Object.values(recordCounts).reduce((a, b) => a + b, 0),
    checksum: sha256,
    status: 'CREATED',
    createdAt: nowMs,
  };

  await posDb.backupMetadata.add(meta);

  return { backupObject, backupJson, filename, meta, sizeBytes };
}

/**
 * Writes backup directly to USB drive / selected folder if File System Access API is supported,
 * otherwise falls back cleanly to browser file download.
 */
export async function performBackupToStorage() {
  const { backupJson, filename, meta, sizeBytes } = await createBackupPackage();

  if (typeof window !== 'undefined' && typeof window.showDirectoryPicker === 'function') {
    try {
      const dirHandle = await window.showDirectoryPicker({
        id: 'tss-pos-usb-backup',
        mode: 'readwrite',
        startIn: 'downloads',
      });

      const fileHandle = await dirHandle.getFileHandle(filename, { create: true });
      const writable = await fileHandle.createWritable();
      await writable.write(backupJson);
      await writable.close();

      return {
        success: true,
        pathOrFilename: `${dirHandle.name}/${filename}`,
        usedFileSystemApi: true,
        sizeBytes,
        meta,
      };
    } catch (err) {
      if (err.name === 'AbortError') {
        throw new Error('Backup directory selection was cancelled by user.');
      }
      console.warn('File System Access API unavailable/denied, falling back to download:', err);
    }
  }

  const blob = new Blob([backupJson], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);

  return {
    success: true,
    pathOrFilename: filename,
    usedFileSystemApi: false,
    sizeBytes,
    meta,
  };
}

/**
 * Strictly validates JSON structure, SHA-256 digest, and schemaVersion compatibility.
 * Never trusts filename; fails safely on tampered or unsupported backup packages.
 */
export async function verifyAndParseBackup(backupJsonString) {
  if (!backupJsonString || typeof backupJsonString !== 'string') {
    throw new Error('Backup content is empty.');
  }

  let backupObject;
  try {
    backupObject = JSON.parse(backupJsonString);
  } catch {
    throw new Error('Invalid JSON format: file could not be parsed.');
  }

  if (!backupObject || !backupObject.formatVersion || !backupObject.data || !backupObject.sha256) {
    throw new Error('Corrupted or unrecognized backup structure (missing formatVersion, data, or sha256).');
  }

  const schemaVer = Number(backupObject.schemaVersion ?? backupObject.data?.schemaVersion ?? 1);
  if (!Number.isFinite(schemaVer) || schemaVer < 1) {
    throw new Error(`Invalid backup schemaVersion: ${backupObject.schemaVersion}`);
  }
  if (schemaVer > CURRENT_SCHEMA_VERSION) {
    throw new Error(
      `Unsupported backup schema v${schemaVer}. This terminal only supports backups up to v${CURRENT_SCHEMA_VERSION}.`
    );
  }

  const canonicalDataString = JSON.stringify(backupObject.data);
  const computedHash = await computeSha256(canonicalDataString);

  if (computedHash.toLowerCase() !== String(backupObject.sha256).toLowerCase()) {
    throw new Error(
      `Backup checksum mismatch! File SHA-256 (${backupObject.sha256}) does not match computed SHA-256 (${computedHash}).`
    );
  }

  return { backupObject, schemaVersion: schemaVer, computedHash };
}

/**
 * Verifies backup integrity & generates a merge conflict preview WITHOUT writing to IndexedDB.
 */
export async function previewBackupFromContent(backupJsonString) {
  const { backupObject, schemaVersion, computedHash } = await verifyAndParseBackup(backupJsonString);
  const preview = await previewBackupMerge(backupObject.data);
  return {
    valid: true,
    schemaVersion,
    formatVersion: backupObject.formatVersion,
    exportTimestamp: backupObject.exportTimestamp,
    exportDateIst: backupObject.exportDateIst || null,
    sha256: computedHash,
    recordCounts: backupObject.recordCounts || null,
    preview,
  };
}

/**
 * Verifies checksum, schema & permissions, then restores records transactionally without wiping existing data.
 */
export async function restoreBackupFromContent(backupJsonString, options = {}) {
  const { backupObject } = await verifyAndParseBackup(backupJsonString);

  const counts = await importBackupPayload(backupObject.data, options);

  await posDb.backupMetadata.add({
    timestamp: new Date().toISOString(),
    exportDateIst: formatIstDate(),
    filename: `RESTORE-${backupObject.exportTimestamp || Date.now()}`,
    checksum: backupObject.sha256,
    status: 'RESTORED',
    restoredCounts: counts,
    createdAt: Date.now(),
  });

  const skippedText = counts.skippedBills > 0
    ? ` (${counts.skippedBills} duplicate/conflicting bill(s) skipped safely)`
    : '';

  return {
    success: true,
    message: `Restored ${counts.bills} active bill(s), ${counts.archivedBills || 0} archived bill(s), ${counts.staff || 0} staff, and ${counts.customers || 0} customer(s)${skippedText}`,
    recordCounts: counts,
    backupMeta: backupObject,
  };
}
