# Phase 6B Implementation Plan — Standalone Local-First POS

**Repository:** `SAhil-1436/the-station-stories` (`main` branch)  
**Prerequisite:** Phase 6A — Local Data Layer Foundation (`feb53ac`)  
**Status:** Planned (awaiting user approval before implementation)

---

## 1. Objective & Planned Scope

Convert `/pos` into a fully standalone local-first POS application backed by IndexedDB/Dexie as the single source of truth so it boots, authenticates, manages counter operations, and prepares checkout completely independently of the public website (`/`), the online Admin Dashboard (`/admin/*`), and the Spring Boot backend.

### Planned Features (1–10)
1. **Separate Local POS Entry & Authentication Flow (`/pos/login`):** Dedicated counter entry point isolated from `/admin/login` and Admin/Customer routing, including first-run local Manager setup when no local accounts exist.
2. **Local Cashier / Staff Authentication:** Dedicated `PosAuthContext` using IndexedDB `localStaff` records (salted PBKDF2 / Web Crypto PIN/passcode hashes via `crypto.subtle`) and session state (`tss_pos_local_session`), decoupled from backend JWT expiry and `/api/v1/auth/me`.
3. **Local Settings Management:** Manager UI to configure restaurant name, tagline, address, phone, footer text, GST toggle, GSTIN (15-char uppercase validation), CGST/SGST rates, stored in IndexedDB `appSettings` with clear "Not configured" handling when blank (no fake business info).
4. **Local Menu / Catalog Management:** Manager UI to create, edit, toggle availability (86 items), deactivate, and manage categories and menu items directly in IndexedDB `categories` and `menuItems` (integer paise source of truth via `toPaise()`/`paiseToRupees()`). Automatic initial catalog bootstrap from existing local starter catalog (`src/data/menuData.js`) when empty.
5. **Local Customer Management:** Manager/Cashier UI to browse, search, add, edit, and attach local customers in IndexedDB `customers` (10-digit normalized Indian phone lookup replacing backend `/pos/customers`).
6. **Local Staff Management:** Manager UI to create local `MANAGER` and `CASHIER` accounts, reset PINs, and toggle active status in `localStaff` while preventing deactivation of the final active Manager.
7. **IndexedDB / Dexie Source of Truth:** All POS boot, catalog, customer lookup, idle lock screen verification, settings, and operator identity flows read/write Dexie directly.
8. **Zero Backend Connectivity Dependency:** Opening `/pos` or `/pos/login` when offline, with the Spring Boot server stopped, or on a cold PWA launch succeeds with no blocking API calls, login redirects, or RSA lease failures.
9. **React + Vite Installable PWA Architecture:** Preserves `vite-plugin-pwa` manifest (`start_url: '/pos'`), service worker caching, and `/` + `/admin/*` isolation.
10. **Mac & Windows Compatibility:** Works cleanly in Chromium/Edge/Chrome desktop PWA windows on both macOS and Windows with zero OS-specific APIs or hardcoded local paths, reliable Web Crypto (`crypto.subtle` / fallback handling only where secure context allows on `localhost` / HTTPS PWA), keyboard shortcuts, and touch/mouse-friendly PIN keypad.

---

## 2. Explicit Exclusions

- **Do NOT** modify Spring Boot Java backend, REST controllers, entities, DTOs, or Flyway migrations.
- **Do NOT** break `/` (public customer website) or `/admin/*` (Admin Dashboard & `AuthContext` / `ProtectedRoute`).
- **Do NOT** delete `frontend/src/services/syncEngine.js` or `frontend/src/utils/offlineAuth.js` in Phase 6B unless explicitly approved (simply disconnect automatic POS startup dependency on them).
- **Do NOT** start Phase 6C billing/history/cancel/refund/PDF overhaul (checkout remains minimal so POS still functions offline during Phase 6B transition).
- **Do NOT** implement Phase 6D (reports & archiving), Phase 6E (USB folder / Google Drive backup rewrite), or Phase 6F (ESC/POS USB thermal printing).
- **Do NOT** introduce unnecessary npm packages or fake business addresses/GSTIN/phones.
- **Do NOT** break existing IndexedDB `v1 → v2 → v3` user data; preserve clean Dexie schema upgrades and integer-paise money rules.

---

## 3. Proposed Technical Design (For Review Prior to Coding)

### Planned Files to Modify / Create
- `frontend/src/db/posDatabase.js` *(Modify)*:
  - Dexie `v4` schema upgrade adding `localStaff: '++id, &username, role, active, createdAt'`, preserving `v1–v3` and `.upgrade(tx)` compatibility (`pricePaise` backfill on cached `menuItems`).
  - Helper functions for staff PIN hashing/verification, staff CRUD, catalog/category CRUD + `ensureLocalCatalogInitialized()`, customer CRUD + `lookupLocalCustomerByPhone()`.
- `frontend/src/contexts/PosAuthContext.jsx` *(Create)*:
  - Standalone local session provider (`loginWithPin`, `setupInitialOwner`, `switchOperator`, `logout`, `unlockIdlePin`) backed strictly by `db.localStaff` + `localStorage` (`tss_pos_local_session`).
- `frontend/src/pages/pos/PosLoginPage.jsx` *(Create)*:
  - `/pos/login` route handling first-run local Manager setup and subsequent PIN/operator sign-in cleanly inside the existing Royal Plum / Warm Ivory / Champagne Gold design system.
- `frontend/src/routes/PosProtectedRoute.jsx` & `frontend/src/routes/AppRoutes.jsx` *(Modify)*:
  - Guard `/pos` with `usePosAuth()` redirecting unauthenticated users to `/pos/login` (leaving `/admin/*` and `ProtectedRoute` untouched).
- `frontend/src/layouts/PosLayout.jsx` *(Modify)*:
  - Read active staff identity from `usePosAuth()`, remove navigation links coupling POS to `/admin` or `/`, and open POS Management / Settings / Logout actions cleanly.
- `frontend/src/components/pos/PosIdleLockModal.jsx` *(Modify)*:
  - Verify counter unlock PINs against `usePosAuth()` / `localStaff` instead of legacy `offlineAuthorization.get('cashier_pin')`, plus offer Switch Operator.
- `frontend/src/components/pos/PosManagementModal.jsx` *(Create)*:
  - In-POS management modal with 4 tabs (Menu & Categories, Customers, Staff & PINs — Manager only, Store Settings — Manager only), leaving `/admin/*` untouched.
- `frontend/src/pages/pos/PosPage.jsx` *(Modify)*:
  - Load categories/menu directly from IndexedDB (seeding starter catalog only when empty), use local IndexedDB customer lookup, use local management modal triggers, and stop automatic online backend `syncEngine.start()` / `initDeviceAndLease()` on mount.
- `frontend/src/components/pos/PosCheckoutModal.jsx` *(Minimal Phase 6B Compatibility Edit)*:
  - Read operator identity from `usePosAuth()` and allow standalone offline billing without failing on missing backend device/RSA lease when running disconnected, deferring full billing overhaul to Phase 6C.
- `frontend/test-phase-6b.mjs` *(Create)*:
  - Automated Node + real browser IndexedDB tests covering `v3 → v4` migration, first-run owner setup, PIN hashing & auth, role gating, settings/menu/customer/staff CRUD, integer-paise enforcement, and offline counter login without backend connectivity.

### Key Risks & Mitigations
- **Web Crypto `crypto.subtle` Context:** `crypto.subtle` requires a secure context (`https:` or `localhost` / `127.0.0.1`). Counter installations on localhost PWA or HTTPS work natively; documented clearly for Mac/Windows rollout.
- **PWA Start URL Redirect:** `vite.config.js` already uses `start_url: '/pos'`; `PosProtectedRoute` cleanly routes unauthenticated standalone launches to `/pos/login` offline without touching `/admin/login`.
- **Phase 6B→6C Continuity:** Preserving `syncEngine.js`, `offlineAuth.js`, and existing `PosCheckoutModal.jsx` structure avoids breaking active Phase 6A guarantees while Phase 6C prepares full billing/receipt/archive isolation.

---

## 4. Phase 6B Workflow & Approval Gate

1. Inspect existing Phase 6A implementation and auth/route/component coupling *(Done)*.
2. Present Phase 6B implementation plan *(this document + summary response)*.
3. **STOP and wait for explicit user approval.**
4. After approval, implement Phase 6B only.
5. Add comprehensive automated tests covering critical local-first paths.
6. Run `node frontend/test-phase-6a.mjs`, `node frontend/test-phase-6b.mjs`, and `npm run build`.
7. Report exact files/functions modified, exact test counts, build output, and remaining risks.
8. **STOP and wait for user approval before starting Phase 6C.**
