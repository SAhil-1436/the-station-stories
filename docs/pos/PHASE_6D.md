# Phase 6D — Sales Reports & 1-Year IST Bill Archive

**Repository:** `SAhil-1436/the-station-stories` (`main` branch)  
**Prerequisite:** Phase 6C — Local-Authoritative Billing

---

## 1. Objective & Status

Phase 6D adds local Manager sales analytics across Daily, Monthly, Yearly, Today, and Custom `Asia/Kolkata` (IST) ranges using integer-paise arithmetic, CSV & A4 PDF export, Print view, and safe 1-year bill archiving that moves closed historical bills out of the active `localBills` store without auto-deleting any data.

---

## 2. Implemented Capabilities

- **IST Range Resolution (`resolveIstReportRange()` in `frontend/src/utils/posReports.js`):**
  - Strictly computes inclusive `[startDateIst, endDateIst]` strings (`YYYY-MM-DD`) using `formatIstDate()` in `Asia/Kolkata` (never UTC `toISOString()`).
- **Sales Aggregation (`buildLocalSalesReport()` in `frontend/src/utils/posReports.js`):**
  - Computes in integer paise (`grossSalesPaise`, `discountsPaise`, `taxesPaise`, `refundsPaise`, `netSalesPaise`, `averageBillPaise`).
  - Separately tracks net payment mode totals (`CASH`, `UPI`, `CARD`), `pendingVerificationCount` / `pendingVerificationPaise`, and `cancelledCount` / `cancelledTotalPaise` (never inflating settled sales with cancelled or unverified bills).
  - Aggregates Cashier-wise breakdown, Top Selling Items, and Category breakdown using historical bill & item snapshots.
  - Supports seamless inclusion of archived bills (`includeArchived: true`) so year-end and multi-year totals remain accurate after archiving.
- **Exports (`posReports.js` & `PosReportsModal.jsx`):**
  - CSV download (`generateSalesReportCsv()`, `downloadSalesReportCsv()`)
  - A4 multi-section PDF export via `jsPDF` (`downloadSalesReportPdf()`)
  - Dedicated print stylesheet/window action
- **Safe 1-Year IST Archiving (`frontend/src/db/posDatabase.js`):**
  - `computeIstOneYearCutoffDate()` computes exact 1-year IST cutoff safely across calendar/leap dates.
  - `getArchiveEligibleStats()` previews eligible count without mutating records.
  - `archiveOldLocalBills()` requires `assertManagerPermission`, moves strictly closed terminal bills (`PAID`, `PARTIALLY_REFUNDED`, `REFUNDED`, `CANCELLED`) older than cutoff into `archivedBills` + `archivedBillItems` atomically, **skips pending verification bills**, preserves audit events & receipts, and logs `ARCHIVE_MOVED` in `billEvents`.

---

## 3. Exact Files & Key Symbols Changed

| File | Change | Key Symbols |
| :--- | :--- | :--- |
| `frontend/src/db/posDatabase.js` | Modified | `computeIstOneYearCutoffDate`, `getArchiveEligibleStats`, `archiveOldLocalBills` |
| `frontend/src/utils/posReports.js` | Created | `resolveIstReportRange`, `buildLocalSalesReport`, `generateSalesReportCsv`, `downloadSalesReportCsv`, `downloadSalesReportPdf` |
| `frontend/src/components/pos/PosReportsModal.jsx` | Created | Manager-only Reports & 1-Year Archive modal (Today/Daily/Monthly/Yearly/Custom, exports, archive preview/run) |
| `frontend/src/pages/pos/PosPage.jsx` | Modified | Manager-only `Reports & Archive` button & modal mounting |
| `frontend/test-phase-6d.mjs` | Created | IST rollover, paise math, cashier/item/category breakdowns, CSV/PDF export, Cashier archive block & Manager archive test suite |

---

## 4. Verification Results

- **`node frontend/test-phase-6d.mjs`:** **`PHASE 6D TEST RESULTS: 11 PASSED, 0 FAILED`** (exit code `0`).
- Confirmed Cashiers cannot access the `Reports & Archive` UI trigger or execute `archiveOldLocalBills()`.
