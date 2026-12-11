# The Station Stories POS — Final Setup & Operations Guide

---

## 1. Architecture Overview

The Station Stories POS (`/pos` and `/pos/login`) runs as a standalone, offline-first React + Vite Progressive Web App (PWA) backed by **IndexedDB (`StationStoriesPosDb`, schema v5 via Dexie.js)**.
- Independent from `/` (Public Customer Website), `/admin/*` (Online Admin Portal), and Spring Boot.
- Stores orders, immutable bill items, tax/settings snapshots, customers, staff PIN hashes, catalog, 1-year archived bills, audit events, and sequences directly on the counter computer.

---

## 2. First-Time Counter Setup

1. Open Chromium or Microsoft Edge on the restaurant counter computer (HTTPS origin or `http://localhost:<port>` — secure context required for `crypto.subtle` PBKDF2 hashing and service worker).
2. Navigate directly to `/pos` (or `/pos/login`).
3. On a clean database, the **First-Time Manager Setup** screen appears:
   - Enter Manager Username, Full Name, and a 4–8 digit numeric PIN.
   - This atomic operation creates the initial `MANAGER` account and cannot be repeated once staff exist.
4. Click **Settings** (top bar, Manager only):
   - Enter actual restaurant name, tagline, address, phone number, and receipt footer text.
   - Leave GST **disabled** unless the restaurant charges GST; if enabling GST, enter valid CGST % / SGST % (or GST %) and optional 15-character GSTIN.
5. Click **Menu & Categories** (Manager only):
   - Create categories and menu items (prices stored accurately in integer paise).
   - No sample/fake menu items are pre-seeded automatically.
6. Click **Staff** (Manager only):
   - Create `CASHIER` PIN accounts for daily counter staff. Never share the Manager PIN for routine billing.
7. Optionally click **Install App** in the Chromium/Edge address bar to install POS as a desktop PWA window.

---

## 3. Daily Billing, Cancellation, Refunds & Printing

- **Cash / UPI / Card Checkout:**
  - `CASH`: Enter tendered cash (or confirm exact tender) and verify exact change before finalization.
  - `UPI` / `CARD`: Choose **Payment Verified** (requires transaction/UTR reference or last 4 digits — never enter full card numbers) -> bill status `PAID`, OR **Save as Pending Verification** -> status `PENDING_VERIFICATION` until confirmed later inside **Bill History**.
- **Discounts:** Cashiers may apply up to 10% (`CASHIER_MAX_DISCOUNT_PERCENT`); Managers have full discount control.
- **Cancel vs Refund:** Pending bills may be cancelled (`CANCELLED`). Settled `PAID` bills cannot be cancelled and must be processed via **Partial or Full Refund** in **Bill History** (Manager only), creating immutable `billEvents`.
- **Thermal Printer Setup (`Printer` button):**
  - Default mode is **58mm PDF Fallback** (works immediately on all computers).
  - For direct thermal hardware, configure **USB Serial / COM (recommended on Windows & macOS serial bridges)** or **Direct USB (WebUSB)**, set **58mm (32 cols)** or **80mm (42/48 cols)**, click **Pair / Connect Printer**, and run **Print Test Slip**.
  - On Windows, if direct WebUSB reports no accessible OUT endpoint, switch the printer driver to a virtual COM port for Web Serial or use **58mm PDF Fallback**.

---

## 4. Reports & 1-Year IST Archiving

- Open **Reports & Archive** (Manager only) for Today, Daily, Monthly, Yearly, and Custom `Asia/Kolkata` reports, Cashier breakdowns, Top Items, Categories, CSV export, A4 PDF download, and Print view.
- Toggle **Include 1-Year Archive** when viewing yearly totals across archived financial periods.
- Periodically click **Archive Old Bills (1+ Year IST)** to move closed settled/cancelled bills older than 1 year into `archivedBills` (keeping active searches fast while preserving all history, receipts, and audit trails permanently). Pending-verification bills are automatically skipped.

---

## 5. USB Backup, Restore & Optional Google Drive Setup

### Daily USB / Folder Backup (Recommended Every Night)
1. Plug in the restaurant backup USB flash drive.
2. Open **USB Backup** -> **Save Full Backup (USB / Folder)** and pick the USB drive folder (or let it download `.json` directly on browsers without `showDirectoryPicker`).
3. Verify the generated `.json` file periodically using **Check File Integrity** (validates SHA-256 digest without modifying counter data).

### Restoring on a Replacement Computer
1. Open `/pos/login` -> complete temporary Manager setup OR sign in as Manager -> open **USB Backup** -> **Restore Backup**.
2. Select the `.json` file -> review the SHA-256 check and **Merge Preview** (shows exact new bills/archive/catalog/staff counts vs skipped duplicates).
3. Tick the Manager confirmation box and click **Restore & Merge Archive**. Existing records on the counter will never be wiped blindly.

### Enabling Optional Google Drive Backup (Deployment Build Config)
1. Create a Google Cloud OAuth 2.0 **Web application** Client ID with `https://www.googleapis.com/auth/drive.file` scope and add your deployment origin to Authorized JavaScript origins.
2. Set `VITE_GOOGLE_DRIVE_CLIENT_ID=<your-client-id>` in frontend build environment configuration before building. (Never commit `.env` or secrets to Git.)
3. Load the Google Identity Services script if deploying cloud sync; otherwise the POS honestly displays `Not configured` and queues snapshots safely offline in IndexedDB until configured and authorized.
