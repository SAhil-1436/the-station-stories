# Phase 6A — Local Data Layer Foundation

**Repository:** `SAhil-1436/the-station-stories` (`main` branch)  
**Baseline Phase 5.4 Commit:** `a2ea30a` (`feat(pos): complete Phase 5.3 hardening & Phase 5.4 offline-first installable POS PWA`)  
**Previous Remote `origin/main` Commit:** `219a4fb` (`chore(frontend): add vercel.json configuration for SPA routing rewrites`)  
**Phase 6A Implementation Commit:** `feb53ac` (`feb53ac1e52d518e6eb07604b8c0c0c33e91ddf6`)  
**Phase Reference:** Phase 6A (Data Layer Foundation)

---

## 1. Objective & Scope

Phase 6A establishes the hardened IndexedDB/Dexie local data foundation required before converting The Station Stories POS into a standalone, offline-first counter application in Phase 6B onward.

### In Scope (Completed)
- Dexie schema upgrade path `v1 → v2 → v3` with dirty v1 data normalization before unique index enforcement.
- Integer-paise money arithmetic as single source of truth, with all rupee values derived via `paiseToRupees()`.
- Asia/Kolkata (IST) business date partitioning (`billDateIst`, `billMonthIst`, `billYearIst`) and atomic per-day bill numbering (`TSS-YYYYMMDD-XXXX`) backed by `billSequences`.
- Elimination of `Math.random()` in UUID and idempotency key generation (`crypto.randomUUID()` with `crypto.getRandomValues()` fallback).
- Pre-dispatch duplicate prevention (`saveAmbiguousMarker()` persisted before dispatching online bill requests) and DB-level unique constraints (`&clientUuid`, `&localReference`, `&billNumber`).
- Fixing the `createLocalBill()` payload/field mismatch (`totalTax`, `grandTotal`, `cashTendered`, local settings GST default disabled instead of hardcoded `taxRate: 5.0`).
- Browser `navigator.storage.persist()` startup request with UI status badge (`Storage: Persistent` / `Storage: Temporary`).
- Persistent in-progress draft cart in IndexedDB (`draftOrder`) with catalog revalidation upon reload and debounced writes.
- Safe backup export/import normalization (`schemaVersion: 3`) handling v1/legacy backups without throwing `ConstraintError`.

### Explicitly Deferred / Untouched in Phase 6A
- Spring Boot backend Java code, Flyway migrations, public customer website (`/`), and Admin Dashboard (`/admin/*`).
- Existing `frontend/src/services/syncEngine.js` and offline RSA lease verification (`frontend/src/utils/offlineAuth.js`) were intentionally preserved until Phase 6B/6C.

---

## 2. Dexie Schema & `v1 → v2 → v3` Migration Details

Implemented in `frontend/src/db/posDatabase.js` (`CURRENT_SCHEMA_VERSION = 3`, database `StationStoriesPosDb`):

1. **`db.version(1)` (Preserved)**: Retains original 12 stores (`categories`, `menuItems`, `customers`, `localBills`, `localBillItems`, `syncQueue`, `operationRecords`, `deviceRegistration`, `offlineAuthorization`, `appSettings`, `backupMetadata`, `syncMetadata`) with non-unique indexes so existing v1 installations upgrade cleanly.
2. **`db.version(2)` (Store Addition + Non-Unique Indexes + `.upgrade(tx)` Data Cleanup)**:
   - Adds 4 stores:
     - `billSequences`: `'dateIst, lastSeq, updatedAt'`
     - `archivedBills`: `'++id, clientUuid, billNumber, localReference, billDateIst, billMonthIst, billYearIst, createdAt, archivedAt'`
     - `archivedBillItems`: `'++id, archivedBillId, clientUuid, menuItemId'`
     - `draftOrder`: `'key, updatedAt'`
   - Adds non-unique indexes `billNumber` and `billDateIst` on `localBills`.
   - Runs `.upgrade(async (tx) => ...)` **before** any unique constraints exist:
     - Loads all `localBills` and `localBillItems`, sorted oldest-first so earlier records keep existing identifiers when collisions occur.
     - Calls `normalizeBillRecord(rawBill, relatedItems, trackers)` on every bill.
     - Relinks `localBillItems.clientUuid` if a duplicate or missing `clientUuid` had to be regenerated/repaired.
     - Backfills `billSequences` per IST date (`dateIst`) using the highest sequence seen across `serverBillNumber`, `billNumber`, and `localReference`.
     - Seeds `appSettings` key `'restaurant_settings'` with `DEFAULT_LOCAL_SETTINGS` (no fake business address, phone, or GSTIN; `gstEnabled: false`).
3. **`db.version(3)` (Unique Index Enforcement)**:
   - Converts `clientUuid`, `localReference`, and `billNumber` on both `localBills` and `archivedBills` to unique indexes (`&clientUuid, &localReference, &billNumber`).

### Migration Behavior for Existing Users
- Users upgrading from v1 IndexedDB will not experience `ConstraintError` during Dexie startup even if their existing local DB contains duplicate `clientUuid`s, duplicate `localReference`s, missing `billNumber`s, `OFF-...` provisional references, or `undefined` `grandTotal`/`totalTax` fields from earlier bugs.
- All historical bills remain in `localBills` with repaired paise/rupee totals and IST period keys.
- `billSequences` starts cleanly above the maximum existing sequence for each IST day.

---

## 3. Data Integrity & Core Mechanics Implemented

### Integer-Paise Money Architecture (`frontend/src/db/posDatabase.js`)
- `toPaise(rupees)` rounds finite rupee inputs into integer paise.
- `paiseToRupees(paise)` is the single shared helper from which all rupee amounts (`subtotal`, `discountAmount`, `totalTax`, `grandTotal`, `cashTendered`, `changeAmount`, item `unitPrice`, and `subtotal`) are derived.
- `calculateOrderTotals(items, options)` computes `subtotalPaise`, `discountPaise`, `taxPaise`, and `grandTotalPaise` strictly in integer paise and forces `taxRate` to `0` when `gstEnabled` is false.
- Removed hardcoded `taxRate: 5.0` from `PosCheckoutModal.jsx`; `createLocalBill()` and `PosPage.jsx` read `getLocalRestaurantSettings()` (`gstEnabled: false` by default).
- Fixed field mismatches between `PosCheckoutModal.jsx`, `createLocalBill()`, `PosBillSuccessModal.jsx`, and `PosReceiptPreviewModal.jsx` so local bills store `totalTax`, `grandTotal`, `cashTendered`, `changeAmount` alongside integer paise fields (`subtotalPaise`, `discountPaise`, `taxPaise`, `grandTotalPaise`, `cashTenderedPaise`, `changePaise`). Legacy `payableAmount`/`taxAmount` keys are removed on normalization.

### IST Date Boundaries & Atomic Bill Counter (`frontend/src/db/posDatabase.js`)
- `formatIstDate()`, `formatIstDateCompact()`, and `getIstPeriodKeys()` use `Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Kolkata', ... })` instead of UTC `toISOString()`.
- `getNextBillNumber(timestampMs)` runs inside a Dexie `'rw'` transaction across `[db.billSequences, db.localBills, db.archivedBills]` via `allocateNextBillNumberInCurrentTx()`:
  - Generates `TSS-YYYYMMDD-XXXX` scoped to the IST date.
  - Scans active bills and archived bills for that IST day as a safeguard against archived/removed bills resetting sequence numbers.
  - Loops past any colliding `billNumber` or `localReference` and persists `lastSeq` atomically in `billSequences`.
- `generateProvisionalReference()` is marked `@deprecated` and delegates to `getNextBillNumber()`.

### Cryptographic UUIDs & Duplicate Submission Prevention
- `frontend/src/utils/submissionLifecycle.js`:
  - `generateUuid()` uses `crypto.randomUUID()` (with a `crypto.getRandomValues()` RFC-4122 v4 fallback), removing `Math.random()`.
  - `generateIdempotencyKey()` produces `IDEMP-<uuidv4>`.
- `frontend/src/components/pos/PosCheckoutModal.jsx`:
  - For online bill creation, `saveAmbiguousMarker()` is persisted to `localStorage` **before** dispatching `posApi.createPosBill()`, ensuring a page refresh during an in-flight POST preserves the unresolved idempotency key (`clientUuid` / `operationKey`).
  - On confirmed business/validation rejections (`DEFINITIVELY_FAILED`), `clearAmbiguousMarker()` clears the pre-dispatch marker cleanly; ambiguous network/5xx/timeout outcomes remain locked.
- `frontend/src/db/posDatabase.js`:
  - `createLocalBill()` checks `localBills.where('clientUuid').equals(clientUuid).first()` inside the `'rw'` transaction and returns the existing bill with `duplicatePrevented: true` rather than inserting a duplicate row; database unique indexes enforce uniqueness at the IndexedDB engine level.

### Persistent Storage & Draft Cart Restoration
- `requestPersistentStorage()` queries `navigator.storage.persisted()` and calls `navigator.storage.persist()` if needed, logging a warning if denied or unsupported.
- `PosPage.jsx` displays the storage result in a compact header indicator (`Storage: Persistent` / `Storage: Temporary`).
- `saveDraftOrder()`, `getDraftOrder()`, `clearDraftOrder()`, and `reconcileDraftCartWithCatalog()` persist the active order (`cart`, `orderType`, `cabinTableRef`, `customerPhone`, `customerName`, `selectedCartItemId`) with a 350ms debounced save in `PosPage.jsx`.
- On startup catalog load, `reconcileDraftCartWithCatalog()` removes deleted or unavailable (`available: false`) items, refreshes catalog prices in integer paise, and displays a dismissible banner (`draftChangeNotice`) detailing any adjustments.
- Draft order is cleared on explicit Clear Cart confirmation, bill creation (`handleBillSuccess`), and Start New Order (`handleStartNewOrder`).

### Safe Backup Export & Import Normalization
- `frontend/src/utils/backupRestore.js`:
  - `createBackupPackage()` embeds `schemaVersion: CURRENT_SCHEMA_VERSION` (`3`).
  - `restoreBackupFromContent()` reports skipped duplicate bill counts cleanly.
- `frontend/src/db/posDatabase.js`:
  - `importLocalData()` inspects incoming `localBills`, `localBillItems`, and `syncQueue` inside a `'rw'` transaction against active bills, archived bills, and `billSequences`.
  - Records whose `clientUuid`, `billNumber`, or `localReference` already exist are skipped cleanly (`skippedBills`, `skippedReasons`) rather than crashing with `ConstraintError`.
  - Non-conflicting v1/legacy bills are passed through `normalizeBillRecord()`, assigned fresh IndexedDB `id`s, have their `localBillItems` `localBillId` foreign keys remapped to the new bill `id`, and update `billSequences`.

---

## 4. Exact Files & Key Functions Changed

| File | Purpose / Key Functions Changed |
| :--- | :--- |
| `frontend/src/db/posDatabase.js` | `CURRENT_SCHEMA_VERSION = 3`, `db.version(2).stores().upgrade()`, `db.version(3).stores()`, `DEFAULT_LOCAL_SETTINGS`, `toPaise()`, `paiseToRupees()`, `calculateOrderTotals()`, `formatIstDate()`, `formatIstDateCompact()`, `getIstPeriodKeys()`, `normalizeBillRecord()`, `requestPersistentStorage()`, `getLocalRestaurantSettings()`, `saveLocalRestaurantSettings()`, `saveDraftOrder()`, `getDraftOrder()`, `clearDraftOrder()`, `reconcileDraftCartWithCatalog()`, `getNextBillNumber()`, `createLocalBill()`, `importLocalData()` |
| `frontend/src/utils/submissionLifecycle.js` | `generateUuid()` (`crypto.randomUUID()` + `crypto.getRandomValues()`), `generateIdempotencyKey()` |
| `frontend/src/utils/backupRestore.js` | `createBackupPackage()` (`schemaVersion: CURRENT_SCHEMA_VERSION`), `restoreBackupFromContent()` (`skippedBills` reporting) |
| `frontend/src/components/pos/PosCheckoutModal.jsx` | Local settings GST check (no hardcoded `5.0`), integer-paise offline payload, pre-dispatch `saveAmbiguousMarker()` before `posApi.createPosBill()` |
| `frontend/src/components/pos/PosBillSuccessModal.jsx` | Defensive `totalTax ?? taxAmount` and `grandTotal ?? payableAmount` normalization, display `bill.billNumber \|\| bill.localReference` |
| `frontend/src/components/pos/PosReceiptPreviewModal.jsx` | `formatLocalBillToReceipt()` reads `bill.totalTax ?? bill.taxAmount ?? 0` and `bill.grandTotal ?? bill.payableAmount ?? 0` |
| `frontend/src/pages/pos/PosPage.jsx` | `requestPersistentStorage()` startup call + badge, `localSettings` loading, `calculateOrderTotals()` cart math, draft cart restore/revalidation + 350ms debounced save + clear hooks |
| `frontend/test-phase-6a.mjs` | Created — 58-assertion Node + real Chrome IndexedDB (Vite + CDP) Phase 6A verification suite |

---

## 5. Verification Results

### Automated Test Suite (`node frontend/test-phase-6a.mjs`)
- **Result:** `PHASE 6A TEST RESULTS: 58 PASSED, 0 FAILED` (executed via Node unit assertions + headless Chrome DevTools Protocol against Vite dev server with real browser IndexedDB).
- **Verified Coverage:**
  - Part A1 (13 checks): Integer paise conversion, float drift avoidance (`0.1 + 0.2`), `calculateOrderTotals()` with GST disabled and enabled, strict derivation via `paiseToRupees()`.
  - Part A2 (3 checks): IST date rollover at `23:59:59 IST` vs `00:00:01 IST` (`18:30Z` boundary) and `getIstPeriodKeys()`.
  - Part A3 (8 checks): 500 unique RFC-4122 v4 UUIDs, `IDEMP-<uuid>` key generation, error classification (`400`, `500`, `Network Error`), integer-paise `validateCashTender()`.
  - Part A4 (7 checks): `reconcileDraftCartWithCatalog()` removing unavailable/deleted items, refreshing prices, preserving quantities/notes, resetting orphaned `selectedCartItemId`.
  - Part A5 (2 checks): Source verification confirming `saveAmbiguousMarker()` precedes `posApi.createPosBill()` and removal of hardcoded `taxRate: 5.0` in `PosCheckoutModal.jsx`.
  - Part B (25 real browser IndexedDB checks): Seeding 4 deliberately dirty v1 bills (duplicate UUID/ref, missing UUID, `OFF-` ref, `undefined` totals, IST rollover timestamps), clean `v1 → v2 → v3` Dexie migration (`verno === 3`), zero data loss, `billSequences` backfill, `DEFAULT_LOCAL_SETTINGS` validation, atomic `TSS-YYYYMMDD-XXXX` generation + monotonicity after bill deletion, idempotent `createLocalBill()`, `ConstraintError` rejection on duplicate raw insert, `draftOrder` save/clear lifecycle, `schemaVersion === 3` backup + dirty v1 restore with skipped conflict & `localBillId` remapping, and `requestPersistentStorage()` check.

### Production Build (`npm run build` in `frontend/`)
- **Result:** Succeeded (exit code `0`) in `2.49s` (`vite v5.4.21`).
- **Transformed Modules:** `2549` modules transformed.
- **PWA Output:** `PWA v2.0.0`, `mode: generateSW`, `precache: 57 entries (1949.23 KiB)` (`dist/sw.js`, `dist/workbox-efbd304a.js`).

---

## 6. Known Limitations & Risks

1. **Bill Number Overlap Between Local & Backend Online Paths (Must Resolve in Phase 6C):**  
   Local bills now use the `TSS-YYYYMMDD-XXXX` format (`getNextBillNumber()`), which matches the format generated by Spring Boot `BillService.java`. While online checkout remains enabled in Phases 6A and 6B, creating bills both online and locally on the same IST day can issue colliding `TSS-YYYYMMDD-XXXX` numbers across the two stores. Phase 6C must resolve this by retiring the backend online billing path in favor of standalone local-authoritative billing.
2. **Local GST Settings Divergence From Backend (`RestaurantSetting`):**  
   Local offline billing reads GST settings from IndexedDB `appSettings` (`gstEnabled: false` by default), which can diverge from backend `RestaurantSetting` until Phase 6B provides local settings management and Phase 6C completes unified local billing.
3. **Sync Engine & Lease Constraints Preserved Temporarily:**  
   `syncEngine.js`, `offlineAuth.js`, and backend-tethered login/lease checks remain active until Phase 6B/6C. Unregistered devices or missing RSA leases still gate existing online/lease flows.

---

## 7. What Is Not Implemented Yet

- **Phase 6B (Standalone POS):** Local entry `/pos/login`, PIN/local staff authentication (`localStaff` table), offline boot without backend, local settings/menu/customer/staff management UI.
- **Phase 6C (Local-Authoritative Billing & History):** Removal of online billing dependency/sync engine for billing, full local bill history screen, void/cancel/refund workflow, finalized local-only 58mm PDF receipts without fallback strings.
- **Phase 6D (Reports & Archive):** IST daily, monthly, and yearly sales reports from IndexedDB, bill archiving (`archivedBills` / `archivedBillItems`) with zero auto-deletion.
- **Phase 6E (Backup & Cloud Restore):** Full USB/folder File System Access backup & restore rewrite and Google Drive OAuth backup integration.
- **Phase 6F (ESC/POS Thermal Printing):** Direct USB thermal printer output (58mm/80mm) for Mac & Windows.
- **Phase 6G (Cross-Platform Validation & Counter Rollout):** End-to-end counter QA on macOS and Windows.
