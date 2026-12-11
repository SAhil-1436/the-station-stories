# Phase 6E — Full Local Backup/Restore & Optional Google Drive Queue

**Repository:** `SAhil-1436/the-station-stories` (`main` branch)  
**Prerequisite:** Phase 6D — Reports & 1-Year Archive

---

## 1. Objective & Status

Phase 6E replaces the partial Phase 6A backup stub with a complete integrity-verified JSON archive covering operational, historical, archived, catalog, staff hash, and settings stores, plus an honest optional Google Drive OAuth queue architecture.

---

## 2. Full Local Backup & Transactional Merge Restore

- **Package Format (`BACKUP_FORMAT_VERSION = '2.0.0'`, `schemaVersion = 5`):**
  - Exported by `exportBackupPayload()` (`frontend/src/db/posDatabase.js`) and `createBackupPackage()` (`frontend/src/utils/backupRestore.js`).
  - Covers `localBills`, `localBillItems`, `billEvents`, `archivedBills`, `archivedBillItems`, `categories`, `menuItems`, `customers`, `localStaff` (with plaintext `pin` omitted; only PBKDF2 `pinSaltHex` / `pinHashHex` retained), `appSettings` (excluding sensitive token/secret keys), `draftOrder`, `billSequences`, `syncQueue`, and `syncMetadata`.
  - Computes canonical Web Crypto SHA-256 checksum (`computeSha256`) over `JSON.stringify(payload)` independent of filename.
  - Excludes volatile backup log history (`backupMetadata`) from the exported payload so repeated snapshots of identical counter data maintain deterministic SHA-256 digests.
- **USB / Folder & Fallback (`performBackupToStorage()`):**
  - Uses File System Access API (`window.showDirectoryPicker`) when supported on Chrome/Edge (macOS & Windows), writing directly to user-selected USB drives/folders.
  - Gracefully falls back to browser `<a download>` JSON file export when `showDirectoryPicker` is unavailable or cancelled.
- **Verification, Conflict Preview & Merge Restore:**
  - `verifyAndParseBackup()` validates JSON structure, SHA-256 digest, and `1 <= schemaVersion <= CURRENT_SCHEMA_VERSION`.
  - `previewBackupMerge()` / `previewBackupFromContent()` inspects conflicts without mutating IndexedDB.
  - `importLocalData()` requires `assertManagerPermission` on initialized databases, normalizes older `v1..v4` payloads safely, remaps newly assigned bill IDs cleanly to line items/events, skips conflicting UUIDs/bill numbers instead of throwing `ConstraintError`, advances `billSequences`, and never wipes pre-existing local records.

---

## 3. Optional Google Drive OAuth Queue

Implemented in `frontend/src/utils/googleDriveBackup.js` & `PosBackupRestoreModal.jsx`:
- Zero hardcoded OAuth client IDs or client secrets.
- Uses `VITE_GOOGLE_DRIVE_CLIENT_ID`; when absent, `getGoogleDriveConfigStatus()` returns `NOT_CONFIGURED` / `"Not configured"` cleanly.
- Keeps Google Identity Services (`oauth2`) access tokens strictly in volatile JS memory (never exported in backups or written to `localStorage`/`IndexedDB`).
- Queues packages in `db.cloudBackupQueue`, deduplicates identical SHA-256 snapshots (`duplicateSkipped`), defers cleanly offline (`OFFLINE`), retries failed uploads safely on reconnect (`FAILED` -> `UPLOADED`), and records Drive file ID + last backup timestamp in `appSettings`.

---

## 4. Exact Files & Key Symbols Changed

| File | Change | Key Symbols |
| :--- | :--- | :--- |
| `frontend/src/db/posDatabase.js` | Modified | `exportBackupPayload`, `exportAllLocalData`, `previewBackupMerge`, `importLocalData` |
| `frontend/src/utils/backupRestore.js` | Modified | `BACKUP_FORMAT_VERSION`, `computeSha256`, `createBackupPackage`, `performBackupToStorage`, `verifyAndParseBackup`, `previewBackupFromContent`, `restoreBackupFromContent` |
| `frontend/src/utils/googleDriveBackup.js` | Created | `getGoogleDriveConfigStatus`, `authorizeGoogleDrive`, `disconnectGoogleDrive`, `queueCloudBackup`, `processCloudBackupQueue`, `getCloudBackupStatus` |
| `frontend/src/components/pos/PosBackupRestoreModal.jsx` | Modified | 3-tab modal (`USB / Local Backup` + integrity check, Manager `Restore Backup` + preview, `Google Drive Backup`) |
| `frontend/src/pages/pos/PosPage.jsx` | Modified | `onDataRestored` catalog/settings reload callback |
| `frontend/test-phase-6e.mjs` | Created | 9-group E2E export, tamper/schema check, preview/Cashier guard, v1 restore, staff/archive/event round-trip & Drive queue tests |

---

## 5. Verification Results

- **`node frontend/test-phase-6e.mjs`:** **`PHASE 6E TEST RESULTS: 9 PASSED, 0 FAILED`** (exit code `0`).
