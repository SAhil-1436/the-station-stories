# Phase 6F — USB / Serial ESC-POS Thermal Printer Support

**Repository:** `SAhil-1436/the-station-stories` (`main` branch)  
**Prerequisite:** Phase 6E — Full Backup & Restore

---

## 1. Objective & Status

Phase 6F provides direct ESC/POS thermal receipt printing over WebUSB and Web Serial (user-gesture initiated) for 58mm and 80mm thermal printers alongside zero-risk automatic 58mm PDF fallback, safe Hindi transliteration, and zero mutation of committed bills on hardware errors.

---

## 2. Implemented Capabilities

- **Manager-Only Printer Configuration (`frontend/src/db/posDatabase.js`):**
  - `DEFAULT_PRINTER_SETTINGS` defaults to `connectionType: 'PDF_FALLBACK'`, `paperWidth: '58mm'`, `columns: 32`, `autoCut: true`, `openCashDrawer: false`, `baudRate: 9600`.
  - `getLocalPrinterSettings()` & `saveLocalPrinterSettings()` enforce `assertManagerPermission` and persist strictly to `db.appSettings` (`printer_settings`) with zero fake device IDs or names.
- **ESC/POS Command & Formatting Engine (`frontend/src/utils/escposPrinter.js`):**
  - Emits standard `ESC @` (`0x1B 0x40`) init, alignment/bold/double-height codes, `ESC d 4` feed, optional cash drawer pulse (`ESC p`), and `GS V` partial cut (`0x1D 0x56 0x42 0x00`) when `autoCut` is enabled.
  - Supports **58mm (32 columns)** and **80mm (42 or 48 columns)** line wrapping without truncating long dish names or quantities.
  - **Safe Unicode/Hindi & INR Handling:** Converts `₹` -> `Rs.` and runs `transliterateHindiToAscii()` on Devanagari (`\u0900-\u097F`) text so standard single-byte CP437 thermal printers output readable phonetic ASCII instead of corrupted glyphs or `???`.
  - **Financial Honesty:** Omits GST/CGST/SGST/GSTIN lines when tax is disabled and renders exact snapshot CGST/SGST/GSTIN lines when enabled; marks reprints clearly (`** CUSTOMER COPY (REPRINT) **`).
- **Safe User-Gesture Transports (`connectPrinter`, `disconnectPrinter`, `printEscPosReceipt`):**
  - `detectPrinterBrowserSupport()` inspects `navigator.usb` & `navigator.serial` cleanly without auto-prompting on page load.
  - Supports chunked WebUSB `transferOut()` and Web Serial `getWriter().write()`.
  - Handles user cancellation (`NotAllowedError`), missing endpoints, mid-print disconnects (auto-resetting session), and missing drivers safely — falling back cleanly to 58mm PDF download (`downloadReceiptPdf`) when enabled and **never cancelling, rolling back, or duplicating any bill**.
- **UI Integration:**
  - `PosPrinterSettingsModal.jsx` shows live driver support, transport mode selector, paper width (`58mm`/`80mm`), auto-cut/cash-drawer switches, macOS/Windows driver notes, raw ESC/POS preview toggle, non-financial Test Slip button, and Save Settings.
  - Wired into `PosPage.jsx` top bar (`Printer` button + `handleThermalPrint` notice banner) and `PosBillSuccessModal`, `PosReceiptPreviewModal`, and `PosBillHistoryModal`.

---

## 3. Exact Files & Key Symbols Changed

| File | Change | Key Symbols |
| :--- | :--- | :--- |
| `frontend/src/db/posDatabase.js` | Modified | `PRINTER_SETTINGS_KEY`, `DEFAULT_PRINTER_SETTINGS`, `normalizePrinterSettings`, `getLocalPrinterSettings`, `saveLocalPrinterSettings` |
| `frontend/src/utils/escposPrinter.js` | Created | `detectPrinterBrowserSupport`, `transliterateHindiToAscii`, `formatThermalTextSafe`, `wrapThermalText`, `formatThermalColumns`, `buildEscPosReceipt`, `buildEscPosReceiptBytes`, `buildTestPrintReceipt`, `connectPrinter`, `disconnectPrinter`, `tryReconnectAuthorizedPrinter`, `printEscPosReceipt` |
| `frontend/src/components/pos/PosPrinterSettingsModal.jsx` | Created | `PosPrinterSettingsModal` |
| `frontend/src/pages/pos/PosPage.jsx` | Modified | `Printer` button, `printerNotice`, `handleThermalPrint`, `onThermalPrint` modal wiring |
| `frontend/test-phase-6f.mjs` | Created | 14 automated assertions covering ESC/POS bytes, column wrap, Hindi/INR safety, GST honesty, mock WebUSB/Serial, mid-print disconnect, fallback & zero duplicate bills |

---

## 4. Verification Status & Honest Hardware Scope

- **Automated Verification (`node frontend/test-phase-6f.mjs`):** **`PHASE 6F TEST RESULTS: 14 PASSED, 0 FAILED`** (exit code `0`, using simulated WebUSB & Web Serial transport doubles inside real Chromium).
- **Physical Hardware Note:** Direct printing onto physical 58mm/80mm USB thermal hardware on macOS and Windows requires physical counter verification following `docs/pos/TESTING_CHECKLIST.md`.
