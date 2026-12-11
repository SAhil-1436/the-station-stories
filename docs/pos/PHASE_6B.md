# Phase 6B — Standalone Local-First POS

**Repository:** `SAhil-1436/the-station-stories` (`main` branch)  
**Prerequisite Phase:** Phase 6A — Local Data Layer Foundation (`feb53ac`)  
**Phase Reference:** Phase 6B (Standalone POS)

---

## 1. Objective & Status Summary

Phase 6B decouples `/pos` from `/admin/login`, the online Admin Dashboard (`/admin/*`), the public customer website (`/`), and the Spring Boot backend so the restaurant counter terminal boots cleanly offline using IndexedDB (`StationStoriesPosDb`) as its source of truth.

### Implementation Status Breakdown
- **Implemented:**
  - Dexie schema upgrade `v3 → v4` (`localStaff` store + integer-paise normalization of existing `menuItems`/`customers` without altering `localBills`/`localBillItems`).
  - Separate `/pos/login` route, first-time local `MANAGER` initialization, and counter PIN + keypad sign-in.
  - PBKDF2-SHA256 (100,000 iterations, 16-byte random salt) PIN hashing and verification reusing existing utilities in `frontend/src/utils/offlineAuth.js` (zero plaintext PIN storage).
  - Standalone `PosAuthContext.jsx` and `PosProtectedRoute.jsx` verifying account status (`active`), `username`, and `role` (`MANAGER` / `CASHIER`) against IndexedDB on every load/refresh.
  - `PosLayout.jsx` operator badge, live IST clock, `Switch User`, and `Logout` routing cleanly to `/pos/login`.
  - Role-gated `PosManagementModal.jsx` managing IndexedDB Restaurant Settings, Menu & Categories, Customers, and Local Staff & PINs (zero fake business defaults, `"Not configured"` placeholders when blank, integer-paise prices, zero auto-seeding from `menuData.js`).
  - Complete backend independence at POS startup (`PosPage.jsx` loads catalog and customer lookups strictly from IndexedDB with automatic `syncEngine.start()` and device/RSA lease calls disconnected; legacy files retained untouched).
- **Partially Implemented:**
  - `PosCheckoutModal.jsx` and `PosPage.jsx` online vs offline checkout toggle: while disconnected/offline cash billing works without a backend device/lease, the legacy `isOnline` branch (`!isOnline`) remains intact until Phase 6C retires the online billing path and finishes local bill history, void/cancel/refund, and local-only receipts.
- **Not Done Yet (Deliberately Deferred):**
  - Phase 6C: Local-authoritative billing, bill history UI, cancel/refund flow, receipt header fallback removal, removing online `TSS-YYYYMMDD-XXXX` overlap.
  - Phase 6D: Daily/monthly/yearly IST sales reports and bill archiving.
  - Phase 6E: Full USB/folder File System Access rewrite and Google Drive backup.
  - Phase 6F: Direct USB ESC/POS thermal printing.
  - Phase 6G: macOS & Windows counter rollout checklist.

---

## 2. Dexie `v3 → v4` Schema Migration

Implemented in `frontend/src/db/posDatabase.js` (`CURRENT_SCHEMA_VERSION = 4`):

- Preserves `db.version(1)`, `db.version(2)`, and `db.version(3)` intact.
- Adds `db.version(4).stores(...)` introducing `localStaff: '++id, &username, role, active, createdAt'`.
- Runs `.upgrade(async (tx) => ...)` on existing `v3` databases:
  - Preserves all existing `localBills`, `localBillItems`, `billSequences`, `archivedBills`, `draftOrder`, `appSettings`, and other stores untouched.
  - Backfills `displayOrder` and `active` defaults on `categories`.
  - Backfills integer `pricePaise` on existing `menuItems` (`toPaise(item.price)` when missing) and derives `price: paiseToRupees(pricePaise)`.
  - Normalizes existing `customers` (`phone`, `visitCount`, `loyaltyPoints`, `totalSpentPaise`, derived `totalSpent`).

---

## 3. Authentication & Role Security

- **Key Reuse:** Reuses `hashPin()` and `verifyPin()` (PBKDF2-SHA256, 100,000 iterations, 16-byte salt) in `frontend/src/utils/offlineAuth.js`.
- **Zero Plaintext Storage:** Plaintext PINs are never persisted in IndexedDB `localStaff` (explicitly deleted before writes) or `localStorage` (`tss_pos_local_session` stores `{ staffId, username, role, authenticatedAt }` only).
- **Initial Onboarding Guard:** `setupFirstLocalManager()` refuses execution if any `localStaff` record already exists.
- **Disabled & Tampered Session Rejection:**
  - `authenticateLocalStaff()` rejects wrong usernames, wrong PINs, non-POS roles, and `active === false` accounts (`"This staff account is disabled. Contact a POS Manager."`).
  - `verifyStoredPosSession()` re-validates restored browser sessions against `db.localStaff` on startup and clears `tss_pos_local_session` if the user was deleted, disabled, or had their role altered.
- **Role Permissions & Safeguards:**
  - `MANAGER`: Full POS counter access + Menu & Categories, Customers, Staff & PINs, and Store Settings.
  - `CASHIER`: POS counter access + Customers + Idle Lock unlock; blocked in UI **and** at database/auth helper level (`assertManagerPermission`) from mutating Settings, Menu/Categories, or Staff.
  - Last active Manager safeguard: `saveLocalStaffRecord()` and `deleteLocalStaffRecord()` prevent disabling, demoting, or deleting the final active `MANAGER`, and prevent an active operator from disabling/deleting themselves mid-session.

---

## 4. Backend Independence & Local Management Details

- **No Automatic Backend Dependencies on Startup:**
  - `PosPage.jsx` no longer invokes `syncEngine.start()`, `posApi.getPosCategories()`, `posApi.getPosMenuItems()`, `posApi.lookupCustomer()`, `posApi.registerPosDevice()`, `posApi.getPosPublicKey()`, or `posApi.requestOfflineLease()`.
  - `syncEngine.js`, `offlineAuth.js` RSA lease functions, and `PosSyncCenterModal.jsx` remain intact in the repository without deletion.
  - `PosCheckoutModal.jsx` offline path uses authenticated local `staff` (`usePosAuth()`) and gracefully defaults device ID (`device?.deviceId || 'LOCAL-COUNTER-1'`) without failing on missing backend device/RSA leases.
- **No Fake Defaults or Seeding:**
  - Catalog starts honestly empty (`Local Menu Catalog Is Empty`) with zero automatic seeding from `frontend/src/data/menuData.js`.
  - Store Settings (`DEFAULT_LOCAL_SETTINGS`) retains empty defaults for `address`, `phone`, `gstin`, and `footerText`, renders clear `"Not configured"` placeholders when blank, disables GST by default (`gstEnabled: false`), and validates optional GSTIN as 15 uppercase alphanumeric characters when GST is enabled.

---

## 5. Exact Files & Key Functions Changed

| File | Status | Key Symbols / Changes |
| :--- | :--- | :--- |
| `frontend/src/db/posDatabase.js` | Modified | `CURRENT_SCHEMA_VERSION = 4`, `db.version(4).stores().upgrade()`, `saveLocalRestaurantSettings()`, `normalizeIndianPhone()`, `normalizeStaffUsername()`, `toSafeStaffSummary()`, `getLocalCategories()`, `getLocalMenuItems()`, `getLocalCatalog()`, `saveLocalCategory()`, `deleteLocalCategory()`, `saveLocalMenuItem()`, `toggleLocalMenuItemAvailability()`, `deleteLocalMenuItem()`, `getLocalCustomers()`, `lookupLocalCustomerByPhone()`, `saveLocalCustomer()`, `deleteLocalCustomer()`, `countLocalStaff()`, `getLocalStaffList()`, `getLocalStaffByIdForAuth()`, `getLocalStaffByUsernameForAuth()`, `saveLocalStaffRecord()`, `recordLocalStaffLogin()`, `deleteLocalStaffRecord()` |
| `frontend/src/utils/offlineAuth.js` | Modified | `POS_LOCAL_SESSION_KEY`, `validateStaffPinFormat()`, `setupFirstLocalManager()`, `saveLocalStaffWithPin()`, `authenticateLocalStaff()`, `verifyLocalStaffPinById()`, `verifyStoredPosSession()` (reusing `hashPin()`, `verifyPin()`) |
| `frontend/src/contexts/PosAuthContext.jsx` | Created | `PosAuthProvider`, `usePosAuth` |
| `frontend/src/pages/pos/PosLoginPage.jsx` | Created | `PosLoginPage` (first-time local Manager setup + PIN keypad sign-in at `/pos/login`) |
| `frontend/src/routes/PosProtectedRoute.jsx` | Modified | `PosProtectedRoute` (switched from Admin `useAuth()` / `/admin/login` to `usePosAuth()` / `/pos/login`) |
| `frontend/src/routes/AppRoutes.jsx` | Modified | Mounted `PosAuthProvider` around `/pos/login` and `/pos`; left `/` and `/admin/*` untouched |
| `frontend/src/layouts/PosLayout.jsx` | Modified | `PosLayout` (switched to `usePosAuth()`, removed `/admin` links, added Switch User + Logout to `/pos/login`) |
| `frontend/src/components/pos/PosIdleLockModal.jsx` | Modified | `PosIdleLockModal` (verifies PIN via `verifyCurrentStaffPin()` + Switch Operator action) |
| `frontend/src/components/pos/PosManagementModal.jsx` | Created | `PosManagementModal` (4 role-gated local tabs: Menu & Categories, Customers, Staff & PINs, Store Settings) |
| `frontend/src/pages/pos/PosPage.jsx` | Modified | Switched to `usePosAuth()`, `getLocalCatalog()`, `lookupLocalCustomerByPhone()`, honest empty catalog state, management triggers, disconnected `syncEngine.start()` & device/lease boot calls |
| `frontend/src/components/pos/PosCheckoutModal.jsx` | Modified | Switched to `usePosAuth()`, removed blocking device/RSA lease requirement on local offline billing path |
| `frontend/test-phase-6a.mjs` | Modified | Forward-compatible version/backup assertions against `CURRENT_SCHEMA_VERSION` (`>= 3`) |
| `frontend/test-phase-6b.mjs` | Created | 33-assertion Chrome CDP + IndexedDB + DOM routing verification suite |

---

## 6. Verification Results

### Phase 6B Automated Suite (`node frontend/test-phase-6b.mjs`)
- **Result:** `PHASE 6B TEST RESULTS: 33 PASSED, 0 FAILED` (exit code `0`, executed in real Chromium against Vite dev server with IndexedDB and `/api/*` network interception).
- **Verified Coverage:**
  1. Dexie `v3 → v4` upgrade (`verno === 4`, `localStaff` created, `menuItems.pricePaise` & customer `totalSpentPaise` backfilled, existing bills/items/sequences preserved).
  2. First-time Manager setup, PBKDF2 salt/hash persistence (no plaintext PIN), and duplicate initial setup rejection.
  3. Local PIN login & wrong PIN / unknown user rejection.
  4. Disabled staff account rejection at login and during `verifyStoredPosSession()` + tampered role rejection.
  5. Manager/Cashier permission boundaries & last-active-Manager protection.
  6. Local Store Settings CRUD (`address`/`phone`/`gstin` empty defaults, 15-char uppercase GSTIN check, role guard).
  7. Menu & Category CRUD (integer paise pricing, 86 toggle, non-empty category delete block, zero auto-seeding from `menuData.js`, historical bill immutability).
  8. Customer CRUD (10-digit Indian phone normalization, duplicate phone prevention, lookup, edit, delete).
  9. Staff CRUD & PIN reset (hash/salt stripped from `getLocalStaffList()`).
  10. Standalone UI workflow (`/pos` → `/pos/login` redirect, initial Manager onboarding, empty catalog UI, Manager/Cashier switching & Cashier UI restrictions) with all `/api/*` network requests intercepted/blocked (`blockedApiCount=0`).
  11. Regression checks confirming `/` renders and unauthenticated `/admin` redirects to `/admin/login`.

### Phase 6A Regression Suite (`node frontend/test-phase-6a.mjs`)
- **Result:** `PHASE 6A TEST RESULTS: 58 PASSED, 0 FAILED` (exit code `0`).

### Production Build (`npm run build` in `frontend/`)
- **Result (Initial Phase 6B):** Succeeded (exit code `0`) in `2.50s` (`vite v5.4.21`, `2552` modules transformed, `PWA v2.0.0` `generateSW`, `57 entries`).

### Phase 6B Hardening Addendum (Pre-6C)
- **Atomic Initial Manager Lock:** `saveLocalStaffRecord()` in `frontend/src/db/posDatabase.js` re-checks `allStaff.length === 0` and `role === 'MANAGER'` inside the `'rw'` `db.localStaff` transaction so concurrent `setupFirstLocalManager()` calls can create strictly 1 initial `MANAGER` account.
- **Deny-By-Default Data-Layer Authorization:** `assertManagerPermission(options, actionLabel)` became async and enforces both `actorRole === 'MANAGER'` and a valid `actorId` corresponding to an active `MANAGER` record in `db.localStaff` across Settings, Catalog, and Staff CRUD (also passing `actor={staff}` from `PosManagementModal.jsx`).
- **Updated Test Verification (`node frontend/test-phase-6b.mjs`):** `PHASE 6B TEST RESULTS: 35 PASSED, 0 FAILED` (exit code `0`), including concurrent `setupFirstLocalManager()` atomicity and missing/forged `actorId` rejection tests.

---

## 7. Known Issues & Remaining Work (Pending Phase 6C)

1. **Completed in subsequent Phase 6C–6G:** Online checkout path retired in favor of local-authoritative billing, local bill history/cancel/refund implemented, reports/archive implemented, backup/restore rewritten, ESC/POS USB printing added, and platform readiness documented.
2. **Browser Secure Context for `crypto.subtle`:** PBKDF2 requires HTTPS or `localhost`/`127.0.0.1` in Chromium/Edge; production counter deployment uses installed PWA over HTTPS or local origin.
