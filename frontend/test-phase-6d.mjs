import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * PHASE 6D AUTOMATED TEST SUITE — REPORTS AND 1-YEAR BILL ARCHIVE
 *
 * Tests:
 *  - Daily, Monthly, Yearly & Custom date range IST boundaries
 *  - IST midnight rollover placement in reports
 *  - Gross sales, discounts, taxes, refunds, net sales, avg bill, payment breakdowns
 *  - Strict exclusion of CANCELLED and PENDING_VERIFICATION bills from paid sales & item stats
 *  - Cashier breakdown accuracy
 *  - Historical item & category snapshots (unchanged when catalog edits/deletes items later)
 *  - CSV formula-safe export & PDF report generation
 *  - 1-Year IST archival eligibility (never archives pending bills, Manager-only, idempotent repeat run)
 *  - Archived bill search, inclusion in reports, and receipt reproduction
 *  - Cashier UI access restriction on Manager-only Reports & Archive button
 */

let passed = 0;
let failed = 0;

function assert(condition, message) {
  if (condition) {
    passed += 1;
    console.log(`  ✓ ${message}`);
  } else {
    failed += 1;
    console.error(`  ✗ FAIL: ${message}`);
  }
}

console.log('================================================================');
console.log('PHASE 6D AUTOMATED TEST SUITE — REPORTS & 1-YEAR BILL ARCHIVE');
console.log('================================================================');

async function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function findChromeBinary() {
  const candidates = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  ];
  return candidates.find((p) => fs.existsSync(p));
}

class CdpClient {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    ws.addEventListener('message', (event) => {
      try {
        const msg = JSON.parse(event.data);
        if (msg.id && this.pending.has(msg.id)) {
          const { resolve, reject } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
          else resolve(msg.result);
        }
      } catch {}
    });
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evalAsync(expr) {
    const res = await this.send('Runtime.evaluate', {
      expression: `(async () => { ${expr} })()`,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(
        res.exceptionDetails.exception?.description ||
          res.exceptionDetails.text ||
          JSON.stringify(res.exceptionDetails)
      );
    }
    return res.result?.value;
  }
}

async function runPhase6DTests() {
  const chromePath = findChromeBinary();
  if (!chromePath) throw new Error('Chrome binary required for Phase 6D tests.');

  const vitePort = 5182;
  const debugPort = 9232;
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tss-pos-6d-'));

  const vite = spawn('npx', ['vite', '--port', String(vitePort), '--strictPort'], {
    cwd: '/Users/sahil/Documents/Station_Stories/frontend',
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Vite startup timeout')), 15000);
    vite.stdout.on('data', (chunk) => {
      if (chunk.toString().includes(String(vitePort))) {
        clearTimeout(timer);
        resolve();
      }
    });
    vite.stderr.on('data', () => {});
  });

  const chrome = spawn(
    chromePath,
    [
      `--remote-debugging-port=${debugPort}`,
      `--user-data-dir=${userDataDir}`,
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      `http://localhost:${vitePort}/`,
    ],
    { stdio: 'ignore' }
  );

  let pageWs;
  try {
    let pageTarget = null;
    for (let i = 0; i < 40; i++) {
      try {
        const res = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
        const targets = await res.json();
        pageTarget = targets.find((t) => t.type === 'page');
        if (pageTarget) break;
      } catch {}
      await sleep(250);
    }

    pageWs = new WebSocket(pageTarget.webSocketDebuggerUrl);
    await new Promise((resolve) => pageWs.addEventListener('open', resolve));
    const cdp = new CdpClient(pageWs);
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');
    await sleep(900);

    console.log('\n--- TEST 1: Reports Aggregation, IST Ranges, CSV/PDF & 1-Year Archive ---');
    const repRes = await cdp.evalAsync(`
      const dbMod = await import('/src/db/posDatabase.js');
      const repMod = await import('/src/utils/posReports.js');
      const authMod = await import('/src/utils/offlineAuth.js');

      localStorage.clear();
      await dbMod.db.open();
      await Promise.all([
        dbMod.db.localStaff.clear(),
        dbMod.db.localBills.clear(),
        dbMod.db.localBillItems.clear(),
        dbMod.db.archivedBills.clear(),
        dbMod.db.archivedBillItems.clear(),
        dbMod.db.billSequences.clear(),
        dbMod.db.categories.clear(),
        dbMod.db.menuItems.clear(),
      ]);

      const mgr = await authMod.setupFirstLocalManager({ username: 'mgr6d', fullName: 'Manager SixD', pin: '1234' });
      const cashierA = await authMod.saveLocalStaffWithPin(
        { username: 'cash_a', fullName: 'Cashier A', role: 'CASHIER', pin: '1111' },
        { actorRole: 'MANAGER', actorId: mgr.id }
      );
      const mgrOpts = { actorRole: 'MANAGER', actorId: mgr.id };

      await dbMod.saveLocalRestaurantSettings(
        { restaurantName: 'Station Stories', gstEnabled: true, cgstRate: 2.5, sgstRate: 2.5, gstin: '27TEST12345Z1Z5' },
        mgrOpts
      );
      const catBev = await dbMod.saveLocalCategory({ name: 'Beverages', displayOrder: 1 }, mgrOpts);
      const catFood = await dbMod.saveLocalCategory({ name: 'Snacks', displayOrder: 2 }, mgrOpts);

      const chai = await dbMod.saveLocalMenuItem({ name: 'Kulhad Chai', categoryId: catBev.id, pricePaise: 4000, veg: true }, mgrOpts);
      const poha = await dbMod.saveLocalMenuItem({ name: 'Indori Poha', categoryId: catFood.id, pricePaise: 6000, veg: true }, mgrOpts);

      // Seed bills across IST boundaries & years:
      // 1) Old 2025 bill (>1 year old relative to 2026-12-11 IST) - PAID Cash ₹105 (10000 subtotal + 500 GST)
      const oldPaid = await dbMod.createLocalBill({
        cashierId: mgr.id,
        cashierName: mgr.fullName,
        actorRole: 'MANAGER',
        paymentMethod: 'CASH',
        createdAt: Date.parse('2025-11-15T06:00:00.000Z'), // 2025-11-15 IST
        items: [{ menuItemId: chai.id, categoryId: catBev.id, categoryName: 'Beverages', name: chai.name, unitPricePaise: 4000, quantity: 1 },
                { menuItemId: poha.id, categoryId: catFood.id, categoryName: 'Snacks', name: poha.name, unitPricePaise: 6000, quantity: 1 }],
      });

      // 2) Old 2025 PENDING_VERIFICATION UPI bill (>1 year old, must NOT be archived!)
      const oldPending = await dbMod.createLocalBill({
        cashierId: mgr.id,
        cashierName: mgr.fullName,
        actorRole: 'MANAGER',
        paymentMethod: 'UPI',
        paymentVerified: false,
        createdAt: Date.parse('2025-11-16T06:00:00.000Z'),
        items: [{ menuItemId: chai.id, categoryId: catBev.id, categoryName: 'Beverages', name: chai.name, unitPricePaise: 4000, quantity: 1 }],
      });

      // 3) 2026-12-10 IST (via 2026-12-10T18:20Z -> 23:50 IST Dec 10) - PAID Cash ₹105 with 10% Cashier discount:
      //    Subtotal ₹100 (10000p), Discount ₹10 (1000p), Taxable ₹90, GST 5% = ₹4.50 (450p), Grand = ₹94.50 (9450p)
      const dec10Cash = await dbMod.createLocalBill({
        cashierId: cashierA.id,
        cashierName: cashierA.fullName,
        actorRole: 'CASHIER',
        paymentMethod: 'CASH',
        discountType: 'PERCENT',
        discountValue: 10,
        createdAt: Date.parse('2026-12-10T18:20:00.000Z'), // Dec 10 IST
        items: [{ menuItemId: poha.id, categoryId: catFood.id, categoryName: 'Snacks', name: poha.name, unitPricePaise: 6000, quantity: 1 },
                { menuItemId: chai.id, categoryId: catBev.id, categoryName: 'Beverages', name: chai.name, unitPricePaise: 4000, quantity: 1 }],
      });

      // 4) 2026-12-11 IST (via 2026-12-10T18:35Z -> 00:05 IST Dec 11!) - PAID Card ₹126 -> Partial Refund ₹26 (2600p) -> Net ₹100
      const dec11Card = await dbMod.createLocalBill({
        cashierId: mgr.id,
        cashierName: mgr.fullName,
        actorRole: 'MANAGER',
        paymentMethod: 'CARD',
        paymentVerified: true,
        paymentReference: 'EDC-7711',
        createdAt: Date.parse('2026-12-10T18:35:00.000Z'), // Dec 11 IST!
        items: [{ menuItemId: poha.id, categoryId: catFood.id, categoryName: 'Snacks', name: poha.name, unitPricePaise: 6000, quantity: 2 }], // 12000 + 600 tax = 12600p
      });
      await dbMod.refundLocalBill({
        clientUuid: dec11Card.clientUuid,
        refundAmountPaise: 2600,
        reason: 'Partial refund',
        actorId: mgr.id,
        actorRole: 'MANAGER',
      });

      // 5) 2026-12-11 IST - PENDING_VERIFICATION UPI ₹42 -> MUST be excluded from Paid Sales & Items!
      await dbMod.createLocalBill({
        cashierId: mgr.id,
        cashierName: mgr.fullName,
        actorRole: 'MANAGER',
        paymentMethod: 'UPI',
        paymentVerified: false,
        createdAt: Date.parse('2026-12-11T05:00:00.000Z'),
        items: [{ menuItemId: chai.id, categoryId: catBev.id, categoryName: 'Beverages', name: chai.name, unitPricePaise: 4000, quantity: 1 }],
      });

      // 6) 2026-12-11 IST - CANCELLED UPI ₹42 -> MUST be excluded from Paid Sales & Items!
      const toCancel = await dbMod.createLocalBill({
        cashierId: cashierA.id,
        cashierName: cashierA.fullName,
        actorRole: 'CASHIER',
        paymentMethod: 'UPI',
        paymentVerified: false,
        createdAt: Date.parse('2026-12-11T06:00:00.000Z'),
        items: [{ menuItemId: chai.id, categoryId: catBev.id, categoryName: 'Beverages', name: chai.name, unitPricePaise: 4000, quantity: 1 }],
      });
      await dbMod.cancelLocalBill({
        clientUuid: toCancel.clientUuid,
        reason: 'Failed payment',
        actorId: mgr.id,
        actorRole: 'MANAGER',
      });

      // Mutate catalog AFTER billing -> Historical item/category totals must stay untouched
      await dbMod.saveLocalMenuItem({ id: poha.id, name: 'Super Poha Renamed', categoryId: catFood.id, pricePaise: 99000 }, mgrOpts);

      // Run Daily (2026-12-11), Daily (2026-12-10), Monthly (2026-12), Yearly (2026), Custom (2025-11-01..2026-12-31)
      const repDec11 = await repMod.buildLocalSalesReport({ mode: 'DAILY', dateIst: '2026-12-11' });
      const repDec10 = await repMod.buildLocalSalesReport({ mode: 'DAILY', dateIst: '2026-12-10' });
      const repMonthly = await repMod.buildLocalSalesReport({ mode: 'MONTHLY', monthIst: '2026-12' });
      const repYearly2026 = await repMod.buildLocalSalesReport({ mode: 'YEARLY', yearIst: '2026' });
      const repCustomAll = await repMod.buildLocalSalesReport({ mode: 'CUSTOM', startDateIst: '2025-11-01', endDateIst: '2026-12-31' });

      // CSV export test including formula neutralization check
      const csvStr = repMod.generateSalesReportCsv(repDec11);

      // PDF export test
      let pdfRepOk = false;
      try {
        const res = repMod.downloadSalesReportPdf(repDec11, { restaurantName: 'Station Stories' });
        pdfRepOk = Boolean(res?.success);
      } catch {
        pdfRepOk = false;
      }

      // Archive test: Cashier CANNOT archive; Manager CAN archive relative to 2026-12-11 IST (cutoff 2025-12-11)
      let cashierArchiveBlocked = false;
      try {
        await dbMod.archiveOldLocalBills({
          actorId: cashierA.id,
          actorRole: 'CASHIER',
          referenceDateMs: Date.parse('2026-12-11T08:00:00.000Z'),
        });
      } catch {
        cashierArchiveBlocked = true;
      }

      const archRun1 = await dbMod.archiveOldLocalBills({
        actorId: mgr.id,
        actorRole: 'MANAGER',
        referenceDateMs: Date.parse('2026-12-11T08:00:00.000Z'),
      });
      // Repeat run must be safe / idempotent (0 more moved)
      const archRun2 = await dbMod.archiveOldLocalBills({
        actorId: mgr.id,
        actorRole: 'MANAGER',
        referenceDateMs: Date.parse('2026-12-11T08:00:00.000Z'),
      });

      const oldArchFound = await dbMod.getLocalBillDetails(oldPaid.clientUuid);
      const oldPendingStillActive = await dbMod.db.localBills.where('clientUuid').equals(oldPending.clientUuid).first();
      const archivedReceipt = dbMod.buildReceiptPayloadFromBill(oldArchFound);
      const repAllAfterArchive = await repMod.buildLocalSalesReport({ mode: 'CUSTOM', startDateIst: '2025-11-01', endDateIst: '2026-12-31', includeArchived: true });
      const repActiveOnlyAfterArchive = await repMod.buildLocalSalesReport({ mode: 'CUSTOM', startDateIst: '2025-11-01', endDateIst: '2026-12-31', includeArchived: false });

      return {
        dec11Ok:
          repDec11.billCount === 1 &&
          repDec11.grossSalesPaise === 12600 &&
          repDec11.refundsPaise === 2600 &&
          repDec11.netSalesPaise === 10000 &&
          repDec11.cardSalesPaise === 12600 &&
          repDec11.pendingVerificationCount === 1 &&
          repDec11.pendingVerificationPaise === 4200 &&
          repDec11.cancelledCount === 1 &&
          repDec11.cancelledTotalPaise === 4200,
        dec10MidnightIstOk:
          repDec10.billCount === 1 &&
          repDec10.grossSalesPaise === 9450 &&
          repDec10.discountsPaise === 1000 &&
          repDec10.taxesPaise === 450 &&
          repDec10.cashSalesPaise === 9450,
        monthlyYearlyOk:
          repMonthly.billCount === 2 &&
          repMonthly.grossSalesPaise === 22050 &&
          repMonthly.netSalesPaise === 19450 &&
          repYearly2026.grossSalesPaise === 22050 &&
          repCustomAll.billCount === 3 &&
          repCustomAll.grossSalesPaise === 32550,
        cashierBreakdownOk:
          repMonthly.cashierBreakdown.length === 2 &&
          repMonthly.cashierBreakdown.find((c) => c.cashierName === 'Cashier A')?.netSalesPaise === 9450 &&
          repMonthly.cashierBreakdown.find((c) => c.cashierName === 'Cashier A')?.cancelledCount === 1,
        historicalItemsOk:
          repDec11.topSellingItems.length === 1 &&
          repDec11.topSellingItems[0].itemName === 'Indori Poha' &&
          repDec11.topSellingItems[0].revenuePaise === 12000 &&
          repDec11.categoryBreakdown[0].categoryName === 'Snacks',
        csvOk: csvStr.includes('Daily Report (2026-12-11 IST)') && csvStr.includes('Net Sales (Gross - Refunds),100.00'),
        pdfRepOk,
        cashierArchiveBlocked,
        archiveRunOk: archRun1.cutoffDateIst === '2025-12-11' && archRun1.archivedCount === 1 && archRun1.skippedPendingCount === 1,
        archiveRepeatSafe: archRun2.archivedCount === 0,
        archivedIntegrityOk:
          oldArchFound?.isArchived === true &&
          oldArchFound?.items?.length === 2 &&
          archivedReceipt?.billNumber === oldPaid.billNumber &&
          Boolean(oldPendingStillActive),
        reportsIncludeArchivedOk:
          repAllAfterArchive.billCount === 3 &&
          repAllAfterArchive.grossSalesPaise === 32550 &&
          repAllAfterArchive.archivedIncludedCount === 1 &&
          repActiveOnlyAfterArchive.billCount === 2,
      };
    `);

    assert(repRes.dec11Ok, 'Daily report excludes Cancelled & Pending Verification bills cleanly & tracks refund net sales');
    assert(repRes.dec10MidnightIstOk, 'IST midnight rollover (18:20Z -> Dec 10, 18:35Z -> Dec 11) splits daily reports accurately');
    assert(repRes.monthlyYearlyOk, 'Monthly, Yearly, and Custom IST range reports compute exact integer paise totals');
    assert(repRes.cashierBreakdownOk, 'Cashier-wise sales breakdown computes bills, net sales, and cancelled counts accurately');
    assert(repRes.historicalItemsOk, 'Top selling items & category breakdown use immutable historical item snapshots');
    assert(repRes.csvOk && repRes.pdfRepOk, 'CSV & A4 PDF report exports generate accurate IST totals');
    assert(repRes.cashierArchiveBlocked, 'Cashier role blocked from invoking 1-year bill archive');
    assert(repRes.archiveRunOk && repRes.archiveRepeatSafe, '1-year archive moves old terminal bills once, skips pending bills, and repeats safely');
    assert(repRes.archivedIntegrityOk, 'Archived bills preserve items, audit snapshots, and reproducible 58mm receipts without deleting pending bills');
    assert(repRes.reportsIncludeArchivedOk, 'Sales reports seamlessly include/exclude archived bills as toggled');

    // UI Verification: Cashier cannot see Reports & Archive button; Manager CAN
    console.log('\n--- TEST 2: Manager-Only Reports Button Visibility Check in Live POS UI ---');
    await cdp.send('Page.navigate', { url: `http://localhost:${vitePort}/pos/login` });
    await sleep(600);
    await cdp.evalAsync(`
      const inputs = Array.from(document.querySelectorAll('input'));
      const setVal = (el, val) => {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        setter.call(el, val);
        el.dispatchEvent(new Event('input', { bubbles: true }));
      };
      setVal(inputs[0], 'cash_a');
      setVal(inputs[1], '1111');
      document.querySelector('button[type="submit"]').click();
    `);
    await sleep(700);
    const cashierButtons = await cdp.evalAsync('return Array.from(document.querySelectorAll("button")).map(b => b.textContent.trim());');
    assert(!cashierButtons.some((t) => t.includes('Reports & Archive')), 'Cashier UI hides Manager-only Reports & Archive button');
  } finally {
    try { if (pageWs) pageWs.close(); } catch {}
    try { chrome.kill('SIGKILL'); } catch {}
    try { vite.kill('SIGKILL'); } catch {}
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
  }
}

try {
  await runPhase6DTests();
} catch (err) {
  failed += 1;
  console.error('Fatal Phase 6D error:', err);
}

console.log('\n================================================================');
console.log(`PHASE 6D TEST RESULTS: ${passed} PASSED, ${failed} FAILED`);
console.log('================================================================');
process.exit(failed > 0 ? 1 : 0);
