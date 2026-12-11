# Phase 6C — Local-Authoritative Billing, Bill History, Cancel/Refund & Receipts

**Repository:** `SAhil-1436/the-station-stories` (`main` branch)  
**Prerequisite:** Phase 6B Hardening  
**Schema Version:** Dexie `v5` (`CURRENT_SCHEMA_VERSION = 5`)

---

## 1. Objective & Status

Phase 6C makes IndexedDB (`StationStoriesPosDb`) the sole authoritative database for POS checkout, bill numbering, payment status, GST/discount snapshots, bill history, void/cancellation, partial/full refunds, immutable audit events, and 58mm receipt generation — completely eliminating runtime dependence on backend `/api/v1/pos/bills` checkout or receipt APIs.

---

## 2. Dexie `v4 → v5` Migration

Implemented in `frontend/src/db/posDatabase.js`:
- Upgrades schema cleanly (`db.version(5).stores().upgrade()`) without `db.delete()`.
- **New stores:**
  - `billEvents`: `'++id, billClientUuid, billNumber, eventType, createdAt, actorId'`
  - `cloudBackupQueue`: `'++id, &backupUuid, sha256, status, createdAt'`
- **Preservation & historical backfill:**
  - Existing `localBills` gain safe defaults for `paymentStatus`, `refundedTotalPaise` / derived `refundedTotal`, `cgstRate`/`sgstRate`/`cgstPaise`/`sgstPaise`, and `settingsSnapshot`.
  - Existing `localBillItems` preserve original `name`, `unitPricePaise`, `subtotalPaise`, and `notes` snapshots, with `categoryId` and `categoryName` fields backfilled cleanly.
  - Existing `localBills`, `billSequences`, `categories`, `menuItems`, `customers`, `localStaff`, `appSettings`, and `draftOrder` remain intact.

---

## 3. Core Billing, Payment, Discount & Cancellation/Refund Features

- **100% Local Authoritative Checkout (`PosCheckoutModal.jsx` + `createLocalBill()`):**
  - Single Dexie `'rw'` transaction (`[db.localBills, db.localBillItems, db.billEvents, db.billSequences, db.customers, db.draftOrder, db.syncQueue, db.appSettings]`) ensures atomic commit/rollback; draft order clears only after commit succeeds.
  - Eliminates online/offline `TSS-YYYYMMDD-XXXX` bill number collision because POS issues bill numbers strictly via `allocateNextLocalBillNumberInTx()` using `Asia/Kolkata` dates.
  - Enforces unique `clientUuid` / idempotency keys cleanly at IndexedDB index level.
- **Payment Status Honesty:**
  - `CASH`: Verified immediately on cashier tender confirmation (`paymentStatus: 'PAID'`), computing exact change in integer paise.
  - `UPI` & `CARD`: Explicitly differentiates **Confirmed/Verified** (requires non-empty sanitized reference / last-4 digits — rejects full 12+ digit card PANs in `sanitizePaymentReference()`) -> `'PAID'` vs **Pending Verification** -> `'PENDING_VERIFICATION'` (later confirmable via `verifyPendingLocalBillPayment()`).
- **GST & Discount Snapshots:**
  - `validateDiscountInput()`: Supports `NONE`, `FIXED`, and `PERCENT`; enforces `CASHIER_MAX_DISCOUNT_PERCENT = 10` for Cashiers unless authorized Manager.
  - Computes `calculateOrderTotals()` strictly in integer paise, splitting enabled GST evenly into `cgstPaise` and `sgstPaise` alongside historical `settingsSnapshot`.
- **Bill History, Cancel & Refund (`PosBillHistoryModal.jsx`):**
  - `queryLocalBills()` & `getLocalBillDetails()`: Search/filter across bill number, phone, customer, cashier, payment method, status, and IST dates (plus archived bills when toggled).
  - `cancelLocalBill()`: Manager-only void on unsettled/pending bills only; paid bills cannot be cancelled and must follow `refundLocalBill()`.
  - `refundLocalBill()`: Manager-only partial or full refund with strict over-refund guards, updating `refundedTotalPaise` / `status` (`PARTIALLY_REFUNDED` | `REFUNDED`) and writing immutable `billEvents` entries.
- **Receipts (`PosBillSuccessModal.jsx`, `PosReceiptPreviewModal.jsx`, `receiptPdfGenerator.js`):**
  - Removed legacy `posApi` dependency and fake address/phone/GSTIN strings; `buildReceiptPayloadFromBill()` reads historical snapshots cleanly and omits blank business fields.

---

## 4. Exact Files & Key Symbols Changed

| File | Change | Key Symbols |
| :--- | :--- | :--- |
| `frontend/src/db/posDatabase.js` | Modified | `CURRENT_SCHEMA_VERSION = 5`, `db.version(5)`, `CASHIER_MAX_DISCOUNT_PERCENT`, `validateDiscountInput`, `sanitizePaymentReference`, `calculateOrderTotals`, `createLocalBill`, `queryLocalBills`, `getLocalBillDetails`, `verifyPendingLocalBillPayment`, `cancelLocalBill`, `refundLocalBill`, `buildReceiptPayloadFromBill` |
| `frontend/src/components/pos/PosCheckoutModal.jsx` | Modified | Local-only checkout flow, CASH/UPI/CARD pending vs verified |
| `frontend/src/components/pos/PosBillSuccessModal.jsx` | Modified | Local bill receipt handoff, removed fake address/GSTIN fallbacks |
| `frontend/src/components/pos/PosReceiptPreviewModal.jsx` | Modified | Local bill snapshot preview, 58mm PDF download |
| `frontend/src/utils/receiptPdfGenerator.js` | Modified | CGST/SGST rows, payment/refund/cancel banners, no fake offline disclaimers |
| `frontend/src/components/pos/PosBillHistoryModal.jsx` | Created | History search/filters, audit timeline, verify payment, cancel & refund |
| `frontend/src/pages/pos/PosPage.jsx` | Modified | Discount UI controls, Bill History button, removed `ambiguousMarker` banner |
| `frontend/test-phase-6a.mjs` | Modified | Updated Part A5 contract test for local-only `createLocalBill()` |
| `frontend/test-phase-6c.mjs` | Created | End-to-end IndexedDB migration, billing, cancel/refund & UI verification |

---

## 5. Verification Results

- **`node frontend/test-phase-6c.mjs`:** **`PHASE 6C TEST RESULTS: 19 PASSED, 0 FAILED`** (exit code `0`).
- **Offline UI Check:** Confirmed `blockedApiCount=0` during live checkout + Bill History inspection.
- **Production Build (`npm run build`):** Succeeded cleanly (`exit 0`, PWA precache intact).
