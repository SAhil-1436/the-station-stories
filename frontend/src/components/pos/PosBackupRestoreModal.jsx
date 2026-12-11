import React, { useState, useEffect, useCallback } from 'react';
import {
  X,
  HardDrive,
  Download,
  Upload,
  CheckCircle2,
  AlertTriangle,
  FileCheck,
  ShieldAlert,
  Loader2,
  Save,
  Cloud,
  RefreshCw,
  Shield,
  Lock,
} from 'lucide-react';
import { usePosAuth } from '../../contexts/PosAuthContext';
import { posDb } from '../../db/posDatabase';
import {
  performBackupToStorage,
  previewBackupFromContent,
  restoreBackupFromContent,
  verifyAndParseBackup,
} from '../../utils/backupRestore';
import {
  getCloudBackupStatus,
  authorizeGoogleDrive,
  disconnectGoogleDrive,
  queueCloudBackup,
  processCloudBackupQueue,
} from '../../utils/googleDriveBackup';

/**
 * Full Local USB / Folder Backup, Integrity Verification, Transactional Restore & Google Drive Queue Modal (Phase 6E)
 */
export default function PosBackupRestoreModal({ isOpen, onClose, onDataRestored }) {
  const { staff, isManager } = usePosAuth();
  const [activeTab, setActiveTab] = useState('BACKUP'); // 'BACKUP' | 'RESTORE' | 'GDRIVE'

  const [localStats, setLocalStats] = useState({
    bills: 0,
    archivedBills: 0,
    items: 0,
    customers: 0,
    staff: 0,
    lastBackupAt: null,
    lastBackupSizeBytes: null,
    lastBackupFilename: null,
  });

  const [loading, setLoading] = useState(false);
  const [feedback, setFeedback] = useState(null);
  const [error, setError] = useState(null);

  // Integrity Check Only State
  const [verifyMessage, setVerifyMessage] = useState(null);

  // Restore Preview & Confirmation State
  const [selectedFile, setSelectedFile] = useState(null);
  const [selectedFileText, setSelectedFileText] = useState('');
  const [restorePreview, setRestorePreview] = useState(null);
  const [restoreConfirmed, setRestoreConfirmed] = useState(false);

  // Google Drive State
  const [cloudStatus, setCloudStatus] = useState(null);

  const loadStatsAndCloud = useCallback(async () => {
    try {
      const [bills, archivedBills, items, customers, staffCount, metaList, cStatus] = await Promise.all([
        posDb.localBills.count(),
        posDb.archivedBills.count(),
        posDb.menuItems.count(),
        posDb.customers.count(),
        posDb.localStaff.count(),
        posDb.backupMetadata.orderBy('id').reverse().limit(5).toArray(),
        getCloudBackupStatus(),
      ]);
      const lastCreated = metaList.find((m) => m.status === 'CREATED') || metaList[0];
      setLocalStats({
        bills,
        archivedBills,
        items,
        customers,
        staff: staffCount,
        lastBackupAt: lastCreated?.timestamp || null,
        lastBackupSizeBytes: lastCreated?.sizeBytes || null,
        lastBackupFilename: lastCreated?.filename || null,
      });
      setCloudStatus(cStatus);
    } catch (e) {
      console.error('Error loading backup stats:', e);
    }
  }, []);

  useEffect(() => {
    if (isOpen) {
      loadStatsAndCloud();
      setFeedback(null);
      setError(null);
      setVerifyMessage(null);
      setSelectedFile(null);
      setSelectedFileText('');
      setRestorePreview(null);
      setRestoreConfirmed(false);
    }
  }, [isOpen, loadStatsAndCloud]);

  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const formatBytes = (bytes) => {
    if (!bytes) return 'Unknown size';
    if (bytes < 1024) return `${bytes} B`;
    return `${(bytes / 1024).toFixed(1)} KB`;
  };

  const handleBackup = async () => {
    setLoading(true);
    setFeedback(null);
    setError(null);
    try {
      const result = await performBackupToStorage();
      setFeedback({
        message: `Backup saved (${result.usedFileSystemApi ? 'Direct Folder / USB' : 'Browser Download'}): ${result.pathOrFilename} (${formatBytes(result.sizeBytes)})`,
        checksum: result.meta?.checksum,
      });
      await loadStatsAndCloud();
    } catch (err) {
      setError(err.message || 'Failed to generate backup.');
    } finally {
      setLoading(false);
    }
  };

  const handleVerifyIntegrityOnly = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setError(null);
    setVerifyMessage(null);
    try {
      const txt = await file.text();
      const parsed = await verifyAndParseBackup(txt);
      setVerifyMessage(
        `VALID BACKUP — Format v${parsed.backupObject.formatVersion}, Schema v${parsed.schemaVersion}, SHA-256 verified (${parsed.computedHash.slice(0, 16)}...)`
      );
    } catch (err) {
      setError(`Integrity check failed: ${err.message}`);
    }
    e.target.value = '';
  };

  const handleSelectRestoreFile = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setLoading(true);
    setFeedback(null);
    setError(null);
    setRestorePreview(null);
    setRestoreConfirmed(false);
    try {
      const content = await file.text();
      const previewRes = await previewBackupFromContent(content);
      setSelectedFile(file);
      setSelectedFileText(content);
      setRestorePreview(previewRes);
    } catch (err) {
      setSelectedFile(null);
      setSelectedFileText('');
      setError(err.message || 'Backup file validation failed.');
    } finally {
      setLoading(false);
      e.target.value = '';
    }
  };

  const handleConfirmRestore = async () => {
    if (!selectedFileText || !restoreConfirmed || !isManager) return;
    setLoading(true);
    setFeedback(null);
    setError(null);
    try {
      const res = await restoreBackupFromContent(selectedFileText, {
        actorRole: staff.role,
        actorId: staff.id,
      });
      setFeedback({
        message: res.message,
        checksum: res.backupMeta?.sha256,
      });
      setSelectedFile(null);
      setSelectedFileText('');
      setRestorePreview(null);
      setRestoreConfirmed(false);
      await loadStatsAndCloud();
      onDataRestored?.();
    } catch (err) {
      setError(err.message || 'Restoration failed safely without modifying active bills.');
    } finally {
      setLoading(false);
    }
  };

  const handleQueueCloudBackup = async () => {
    setLoading(true);
    setError(null);
    setFeedback(null);
    try {
      const qRes = await queueCloudBackup();
      if (qRes.duplicateSkipped) {
        setFeedback({ message: `Identical snapshot already ${qRes.existingStatus.toLowerCase()} (${qRes.filename}).` });
      } else {
        setFeedback({ message: `Cloud backup queued cleanly: ${qRes.filename}`, checksum: qRes.sha256 });
      }
      await loadStatsAndCloud();
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  };

  const handleSyncCloudQueue = async () => {
    setLoading(true);
    setError(null);
    setFeedback(null);
    try {
      const res = await processCloudBackupQueue();
      if (res.deferred) {
        setError(res.message);
      } else {
        setFeedback({
          message: `Cloud sync processed ${res.processed} queued item(s): ${res.succeeded} uploaded, ${res.failed} failed.`,
        });
      }
      await loadStatsAndCloud();
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-plum-dark/75 backdrop-blur-sm animate-fadeIn"
      onClick={onClose}
    >
      <div
        className="w-full max-w-2xl bg-white rounded-3xl border border-lavender-200 shadow-luxury overflow-hidden flex flex-col max-h-[92vh] animate-scaleUp"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-lavender-200 bg-lavender-50/70 shrink-0">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-2xl bg-plum-royal text-gold flex items-center justify-center shadow-xs">
              <HardDrive className="w-5 h-5 text-gold" />
            </div>
            <div>
              <h2 className="font-serif font-bold text-lg text-plum-royal">
                POS Backup, Restore & Cloud Sync
              </h2>
              <p className="text-[11px] text-body-muted">
                SHA-256 Verified Full Snapshot • Local & Optional Google Drive Queue
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            className="w-8 h-8 rounded-full flex items-center justify-center text-body-muted hover:text-plum-royal hover:bg-lavender-100 transition-colors cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Tabs */}
        <div className="px-6 pt-3 bg-lavender-50/40 border-b border-lavender-200 flex flex-wrap gap-2 shrink-0">
          {[
            { id: 'BACKUP', label: 'USB / Local Backup', icon: Download },
            { id: 'RESTORE', label: 'Restore Backup', icon: Upload, managerOnly: true },
            { id: 'GDRIVE', label: 'Google Drive Backup', icon: Cloud },
          ].map((t) => {
            const Icon = t.icon;
            const locked = t.managerOnly && !isManager;
            return (
              <button
                key={t.id}
                type="button"
                onClick={() => {
                  setActiveTab(t.id);
                  setFeedback(null);
                  setError(null);
                  setVerifyMessage(null);
                }}
                className={`px-4 py-2 rounded-t-xl text-xs font-bold transition-all border-b-2 flex items-center gap-1.5 cursor-pointer ${
                  activeTab === t.id
                    ? 'border-plum-royal text-plum-royal bg-white shadow-xs'
                    : 'border-transparent text-body-muted hover:text-plum-royal'
                }`}
              >
                <Icon className="w-3.5 h-3.5" />
                <span>{t.label}</span>
                {locked && <Lock className="w-3 h-3 text-zinc-400" />}
              </button>
            );
          })}
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-5 sm:p-6 space-y-4 bg-lavender-50/30 text-xs">
          {feedback && (
            <div className="p-3.5 rounded-2xl bg-emerald-50 border border-emerald-200 text-emerald-900 space-y-1">
              <div className="font-semibold flex items-center gap-1.5">
                <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                <span>{feedback.message}</span>
              </div>
              {feedback.checksum && (
                <div className="text-[10px] text-emerald-800 font-mono break-all">
                  SHA-256: {feedback.checksum}
                </div>
              )}
            </div>
          )}

          {verifyMessage && (
            <div className="p-3.5 rounded-2xl bg-blue-50 border border-blue-200 text-blue-950 font-semibold flex items-center gap-2">
              <FileCheck className="w-4 h-4 text-blue-600 shrink-0" />
              <span>{verifyMessage}</span>
            </div>
          )}

          {error && (
            <div className="p-3.5 rounded-2xl bg-red-50 border border-red-200 text-red-900 space-y-1">
              <div className="font-semibold flex items-center gap-1.5">
                <AlertTriangle className="w-4 h-4 text-red-600 shrink-0" />
                <span>Notice / Error</span>
              </div>
              <p className="text-[11px] text-red-800 leading-relaxed whitespace-pre-wrap">{error}</p>
            </div>
          )}

          {activeTab === 'BACKUP' && (
            <div className="space-y-4">
              <div className="p-4 rounded-2xl bg-white border border-lavender-200 shadow-xs space-y-3">
                <div className="font-semibold text-plum-royal text-sm flex items-center justify-between">
                  <span className="flex items-center gap-1.5">
                    <FileCheck className="w-4 h-4 text-gold" />
                    <span>Complete Local POS Snapshot</span>
                  </span>
                  <span className="text-[10px] font-mono text-body-muted">Format v2.0.0</span>
                </div>

                <div className="grid grid-cols-3 sm:grid-cols-5 gap-2 text-center">
                  {[
                    { k: 'Active Bills', v: localStats.bills },
                    { k: 'Archived', v: localStats.archivedBills },
                    { k: 'Menu Items', v: localStats.items },
                    { k: 'Customers', v: localStats.customers },
                    { k: 'Staff', v: localStats.staff },
                  ].map((s) => (
                    <div key={s.k} className="p-2 rounded-xl bg-lavender-50 border border-lavender-200">
                      <span className="text-[10px] text-body-muted block">{s.k}</span>
                      <span className="font-mono font-bold text-sm text-plum-royal">{s.v}</span>
                    </div>
                  ))}
                </div>

                {localStats.lastBackupAt && (
                  <div className="text-[11px] text-body-muted bg-lavender-50/70 rounded-xl px-3 py-2 border border-lavender-200/60">
                    Last local backup: <strong>{new Date(localStats.lastBackupAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })} IST</strong>{' '}
                    ({formatBytes(localStats.lastBackupSizeBytes)})
                  </div>
                )}

                <p className="text-[11px] text-body-muted leading-relaxed">
                  Exports all bills, line snapshots, refunds/audit events, archived bills, staff PBKDF2 hashes (never plaintext PINs), menu catalog, customers, sequences, and restaurant settings with a SHA-256 checksum.
                </p>
              </div>

              <div className="p-4 rounded-2xl bg-white border border-lavender-200 flex flex-col sm:flex-row items-center justify-between gap-3">
                <div>
                  <div className="font-semibold text-plum-royal">USB Drive / Folder Export</div>
                  <div className="text-[10.5px] text-body-muted">
                    Uses File System Access API when supported, or triggers safe file download.
                  </div>
                </div>
                <button
                  type="button"
                  disabled={loading}
                  onClick={handleBackup}
                  className="w-full sm:w-auto inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded-full bg-plum-royal hover:bg-plum-dark text-white font-semibold shadow-soft disabled:opacity-50 cursor-pointer"
                >
                  {loading ? <Loader2 className="w-3.5 h-3.5 animate-spin text-gold" /> : <Save className="w-3.5 h-3.5 text-gold" />}
                  <span>{loading ? 'Exporting...' : 'Export Full Backup'}</span>
                </button>
              </div>

              {/* Standalone Integrity Verifier */}
              <div className="p-4 rounded-2xl bg-lavender-50/70 border border-lavender-200 flex flex-col sm:flex-row items-center justify-between gap-3">
                <div>
                  <div className="font-semibold text-plum-royal">Verify Existing Backup File</div>
                  <div className="text-[10.5px] text-body-muted">Checks SHA-256 & schema version without modifying database.</div>
                </div>
                <label className="inline-flex items-center gap-2 px-4 py-2 rounded-full bg-white hover:bg-lavender-50 border border-lavender-200 text-plum-royal font-semibold cursor-pointer">
                  <FileCheck className="w-3.5 h-3.5 text-gold" />
                  <span>Check File Integrity</span>
                  <input type="file" accept=".json" onChange={handleVerifyIntegrityOnly} className="hidden" />
                </label>
              </div>
            </div>
          )}

          {activeTab === 'RESTORE' && (
            !isManager ? (
              <div className="p-6 rounded-2xl bg-white border border-lavender-200 text-center space-y-2">
                <Shield className="w-8 h-8 text-plum-royal mx-auto" />
                <div className="font-serif font-bold text-base text-plum-royal">Manager Access Required</div>
                <p className="text-body-muted">Only a signed-in POS Manager can verify and restore backup archives.</p>
              </div>
            ) : (
              <div className="space-y-4">
                <div className="p-4 rounded-2xl bg-white border border-lavender-200 space-y-3">
                  <div className="font-semibold text-plum-royal text-sm flex items-center gap-1.5">
                    <ShieldAlert className="w-4 h-4 text-gold" />
                    <span>1. Select & Inspect Backup Archive</span>
                  </div>
                  <p className="text-[11px] text-body-muted">
                    Validates SHA-256 checksum and schema version first, then previews records and duplicate conflicts before touching IndexedDB. Never wipes existing records.
                  </p>
                  <div className="p-4 rounded-2xl border-2 border-dashed border-lavender-300 bg-lavender-50/50 text-center space-y-2">
                    <label className="cursor-pointer inline-flex items-center gap-2 px-4 py-2 rounded-full bg-white border border-lavender-200 text-plum-royal font-semibold shadow-xs hover:bg-lavender-50">
                      <Upload className="w-3.5 h-3.5 text-gold" />
                      <span>{selectedFile ? 'Choose Another Backup JSON' : 'Select JSON Backup File'}</span>
                      <input type="file" accept=".json" onChange={handleSelectRestoreFile} className="hidden" />
                    </label>
                    {selectedFile && (
                      <div className="text-[11px] font-mono text-plum-royal">
                        {selectedFile.name} ({formatBytes(selectedFile.size)})
                      </div>
                    )}
                  </div>
                </div>

                {restorePreview && (
                  <div className="p-4 rounded-2xl bg-amber-50 border border-amber-300 text-amber-950 space-y-3">
                    <div className="font-bold flex items-center gap-1.5">
                      <CheckCircle2 className="w-4 h-4 text-emerald-700" />
                      <span>2. Checksum Verified — Merge Preview</span>
                    </div>
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-center text-[11px]">
                      <div className="p-2 rounded-xl bg-white border border-amber-200">
                        <span className="text-body-muted block">Schema</span>
                        <strong className="font-mono">v{restorePreview.schemaVersion}</strong>
                      </div>
                      <div className="p-2 rounded-xl bg-white border border-amber-200">
                        <span className="text-body-muted block">New Bills</span>
                        <strong className="font-mono text-emerald-700">+{restorePreview.preview.toImport.bills}</strong>
                      </div>
                      <div className="p-2 rounded-xl bg-white border border-amber-200">
                        <span className="text-body-muted block">New Archived</span>
                        <strong className="font-mono text-emerald-700">+{restorePreview.preview.toImport.archivedBills}</strong>
                      </div>
                      <div className="p-2 rounded-xl bg-white border border-amber-200">
                        <span className="text-body-muted block">Skipped Duplicates</span>
                        <strong className="font-mono text-amber-700">{restorePreview.preview.conflictsSkipped.bills + restorePreview.preview.conflictsSkipped.archivedBills}</strong>
                      </div>
                    </div>

                    <label className="flex items-start gap-2 cursor-pointer text-[11px]">
                      <input
                        type="checkbox"
                        checked={restoreConfirmed}
                        onChange={(e) => setRestoreConfirmed(e.target.checked)}
                        className="mt-0.5"
                      />
                      <span>
                        Confirm transactional merge restore of non-conflicting bills, staff PIN hashes, catalog, customers, and archive snapshots into IndexedDB.
                      </span>
                    </label>

                    <button
                      type="button"
                      disabled={loading || !restoreConfirmed}
                      onClick={handleConfirmRestore}
                      className="inline-flex items-center gap-2 px-5 py-2 rounded-full bg-amber-700 hover:bg-amber-800 text-white font-semibold disabled:opacity-40 cursor-pointer"
                    >
                      {loading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Upload className="w-3.5 h-3.5" />}
                      <span>Confirm & Merge Restore</span>
                    </button>
                  </div>
                )}
              </div>
            )
          )}

          {activeTab === 'GDRIVE' && cloudStatus && (
            <div className="space-y-4">
              <div className="p-4 rounded-2xl bg-white border border-lavender-200 space-y-3">
                <div className="flex items-center justify-between">
                  <div className="font-semibold text-plum-royal text-sm flex items-center gap-1.5">
                    <Cloud className="w-4 h-4 text-gold" />
                    <span>Google Drive OAuth Status</span>
                  </div>
                  <span
                    className={`px-2.5 py-0.5 rounded-full text-[10px] font-bold border ${
                      cloudStatus.connected
                        ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                        : cloudStatus.configured
                        ? 'bg-blue-50 text-blue-800 border-blue-200'
                        : 'bg-zinc-100 text-zinc-700 border-zinc-300'
                    }`}
                  >
                    {cloudStatus.label}
                  </span>
                </div>

                {!cloudStatus.configured ? (
                  <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-amber-950 text-[11px] leading-relaxed">
                    <strong>Not configured:</strong> Google Drive backup requires a valid OAuth Client ID (`VITE_GOOGLE_DRIVE_CLIENT_ID`) configured in deployment environment variables and Google Cloud Console. Local USB/folder backups remain fully operational offline.
                  </div>
                ) : (
                  <div className="flex flex-wrap gap-2">
                    {!cloudStatus.connected ? (
                      <button
                        type="button"
                        onClick={async () => {
                          setError(null);
                          try {
                            await authorizeGoogleDrive();
                            await loadStatsAndCloud();
                            setFeedback({ message: 'Connected to Google Drive OAuth.' });
                          } catch (err) {
                            setError(err.message);
                          }
                        }}
                        className="px-4 py-2 rounded-full bg-plum-royal text-ivory font-semibold cursor-pointer"
                      >
                        Connect Google Drive
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={async () => {
                          disconnectGoogleDrive();
                          await loadStatsAndCloud();
                        }}
                        className="px-4 py-2 rounded-full bg-zinc-100 text-zinc-800 font-semibold border border-zinc-300 cursor-pointer"
                      >
                        Disconnect OAuth Session
                      </button>
                    )}
                  </div>
                )}

                <div className="grid grid-cols-3 gap-2 text-center pt-1">
                  <div className="p-2 rounded-xl bg-lavender-50 border border-lavender-200">
                    <span className="text-[10px] text-body-muted block">Queued Offline</span>
                    <strong className="font-mono text-amber-700">{cloudStatus.queuedCount}</strong>
                  </div>
                  <div className="p-2 rounded-xl bg-lavender-50 border border-lavender-200">
                    <span className="text-[10px] text-body-muted block">Failed / Retry</span>
                    <strong className="font-mono text-red-700">{cloudStatus.failedCount}</strong>
                  </div>
                  <div className="p-2 rounded-xl bg-lavender-50 border border-lavender-200">
                    <span className="text-[10px] text-body-muted block">Uploaded</span>
                    <strong className="font-mono text-emerald-700">{cloudStatus.uploadedCount}</strong>
                  </div>
                </div>

                {cloudStatus.lastSuccessfulBackupAt && (
                  <div className="text-[11px] text-body-muted">
                    Last Drive upload: <strong>{new Date(cloudStatus.lastSuccessfulBackupAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })} IST</strong> ({cloudStatus.lastUploadedFilename})
                  </div>
                )}
              </div>

              <div className="p-4 rounded-2xl bg-white border border-lavender-200 flex flex-wrap items-center justify-between gap-2">
                <button
                  type="button"
                  disabled={loading}
                  onClick={handleQueueCloudBackup}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-full bg-lavender-100 hover:bg-lavender-200 text-plum-royal font-semibold border border-lavender-200 cursor-pointer"
                >
                  <Save className="w-3.5 h-3.5 text-gold" />
                  <span>Queue Snapshot for Drive</span>
                </button>

                <button
                  type="button"
                  disabled={loading}
                  onClick={handleSyncCloudQueue}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-full bg-plum-royal hover:bg-plum-dark text-ivory font-semibold cursor-pointer"
                >
                  <RefreshCw className="w-3.5 h-3.5 text-gold" />
                  <span>Upload / Retry Queue Now</span>
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
