# The Station Stories POS — Physical Counter & Pre-Rollout Testing Checklist

Use this checklist on the **actual restaurant macOS and/or Windows counter computer** before live service.

*(Note: Items marked `[Automated Verified]` passed in headless Chromium CDP + Node; physical OS/hardware checks below must be signed off manually on target hardware.)*

---

## 1. Installation & Offline Resilience
- [ ] Open POS in Chrome or Microsoft Edge over HTTPS or `localhost` on target **macOS** / **Windows** machine. `[Automated Chromium verified production dist offline reload on localhost; physical macOS/Windows desktop window install manual]`
- [ ] Click **Install** (PWA desktop app icon) and verify standalone POS window opens cleanly.
- [ ] Complete First-Time Manager setup -> verify PIN works and `/pos/login` opens without any internet or backend connection. `[Automated Verified against production dist]`
- [ ] Turn Wi-Fi / Ethernet OFF -> create a menu item, ring a Cash bill, reload the installed PWA window, quit and reopen Chrome/Edge -> confirm item and bill remain persisted cleanly in IndexedDB. `[Service Worker offline Page.reload() with HTTP server shut down Automated Verified in Chromium; full OS quit/reboot check manual]`
- [ ] Confirm storage persistence badge shows `Persistent Storage Active` (`navigator.storage.persist()`). `[Automated Verified in Chromium; verify persistent quota on target OS]`

## 2. Role Security & Billing Integrity
- [ ] Verify Cashier PIN cannot open **Menu & Categories**, **Staff**, **Settings**, **Reports & Archive**, **Restore Backup**, or **Cancel/Refund**. `[Automated Verified]`
- [ ] Verify Cashier discount caps cleanly at 10%; Manager discount applies cleanly. `[Automated Verified]`
- [ ] Complete Cash order (test exact tender + cash change return), Verified UPI order (with UTR ref), and Pending Verification UPI/Card order -> verify statuses in **Bill History**. `[Automated Verified]`
- [ ] Perform Manager partial refund & verify remaining balance + `billEvents` audit log. `[Automated Verified]`
- [ ] Verify 58mm PDF receipt prints clean English details without missing/fabricated GSTIN or fake address. `[Automated Verified]`

## 3. Reports & 1-Year Archive
- [ ] Verify Today / Daily / Monthly / Yearly reports agree with test Cash/UPI/Card bills + refunds in IST. `[Automated Verified]`
- [ ] Download CSV and A4 PDF sales reports and confirm totals open cleanly on Excel / Preview / Acrobat.

## 4. USB Thermal Printer Hardware Test (Physical Device Required)
- [ ] Open **Printer** settings (Manager) -> choose **Serial / COM** or **Direct USB (WebUSB)**.
- [ ] Click **Pair / Connect Printer** -> approve OS permission dialog.
- [ ] Click **Print Test Slip** -> confirm physical 58mm or 80mm thermal paper feeds cleanly, characters align within margins, Hindi/Rupee items print legibly without garbled characters, and paper cuts automatically (if supported).
- [ ] Print a real receipt from **Bill Success Modal** and reprint from **Bill History** -> verify exact bill number is preserved with `CUSTOMER COPY (REPRINT)` and no duplicate bill row is added.
- [ ] Unplug USB printer mid-session -> attempt print -> confirm clear warning appears, **58mm PDF fallback downloads**, and zero bill data is lost.

## 5. USB Drive Backup & Restore Drill (Physical USB Stick Required)
- [ ] Plug in physical FAT32/exFAT USB stick -> open **USB Backup** -> click **Save Full Backup (USB / Folder)** -> confirm `.json` writes cleanly onto the USB drive.
- [ ] Click **Check File Integrity** on that USB file -> verify green SHA-256 pass.
- [ ] On a secondary test browser profile (simulating counter replacement), open **Restore Backup** -> select USB `.json` -> verify Merge Preview counts -> confirm restore recovers all active bills, archived bills, staff PINs, catalog & customers cleanly.

## 6. Regression Check on Other Modules
- [ ] Open `/` (Public Website) and verify Menu, About, Contact, and QR Menu still behave normally. `[Automated Verified]`
- [ ] Open `/admin` and verify Admin login portal loads normally. `[Automated Verified]`
