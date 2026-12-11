import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * PHASE 6C AUTOMATED TEST SUITE — LOCAL-AUTHORITATIVE BILLING
 *
 * Covers every requirement in Section 6C.8 inside real Chromium + IndexedDB (Dexie v5):
 *  - Dexie v4 -> v5 migration & data preservation
 *  - Offline & backend-unavailable cash checkout (UI + DB)
 *  - Atomic bill + item insertion & rollback / draft preservation on failed checkout
 *  - Duplicate checkout prevention & concurrent atomic IST bill numbering
 *  - IST midnight rollover on bills
 *  - Paise financial math, role-based discount policy (Cashier <=10%, Manager <=100%)
 *  - Historical GST/settings & item price snapshot immutability
 *  - UPI & CARD PENDING_VERIFICATION vs VERIFIED PAID + full PAN rejection
 *  - Bill search, filters, detail retrieval + audit trail (billEvents)
 *  - Bill cancellation before payment + partial/full refund & duplicate refund prevention
 *  - 58mm Receipt reproduction & PDF generation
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
console.log('PHASE 6C AUTOMATED TEST SUITE — LOCAL-AUTHORITATIVE BILLING');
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

async function waitForPageLoad(cdp, targetPath, timeoutMs = 10000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const cur = await cdp.evalAsync('return window.location.pathname;');
    if (cur === targetPath) return cur;
    await sleep(150);
  }
  return await cdp.evalAsync('return window.location.pathname;');
}

async function runPhase6CTests() {
  const chromePath = findChromeBinary();
  if (!chromePath) throw new Error('Chrome/Chromium binary required for Phase 6C browser tests.');

  const vitePort = 5181;
  const debugPort = 9231;
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tss-pos-6c-'));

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

    // =========================================================================
    // 1. DEXIE v4 -> v5 MIGRATION & DATA PRESERVATION
    // =========================================================================
    console.log('\n--- TEST 1: Dexie v4 -> v5 Migration & Historical Backfill ---');
    const v5Mig = await cdp.evalAsync(`
      const DexieMod = await import('/node_modules/dexie/dist/dexie.mjs');
      const Dexie = DexieMod.default || DexieMod.Dexie;
      localStorage.clear();
      await Dexie.delete('StationStoriesPosDb');

      const v4Db = new Dexie('StationStoriesPosDb');
      v4Db.version(4).stores({
        categories: 'id, name, displayOrder, active',
        menuItems: 'id, categoryId, name, price, veg, available',
        customers: 'id, phone, name, loyaltyPoints',
        localBills: '++id, &clientUuid, &localReference, &billNumber, serverBillId, serverBillNumber, status, syncStatus, cashierId, deviceId, billDateIst, createdAt',
        localBillItems: '++id, localBillId, clientUuid, menuItemId, name, unitPrice, quantity, subtotal',
        syncQueue: '++id, clientUuid, entityType, action, status, retryCount, nextRetryAt, createdAt',
        operationRecords: 'operationKey, cashierId, status, clientUuid, createdAt',
        deviceRegistration: 'deviceId, deviceName, registeredAt, isRevoked',
        offlineAuthorization: 'cashierId, deviceId, expiresAt',
        appSettings: 'key, updatedAt',
        backupMetadata: '++id, filename, checksum, createdAt',
        syncMetadata: 'key, lastSyncAt',
        billSequences: 'dateIst, lastSeq, updatedAt',
        archivedBills: '++id, &clientUuid, &billNumber, &localReference, billDateIst, billMonthIst, billYearIst, createdAt, archivedAt',
        archivedBillItems: '++id, archivedBillId, clientUuid, menuItemId',
        draftOrder: 'key, updatedAt',
        localStaff: '++id, &username, role, active, createdAt',
      });
      await v4Db.open();

      await v4Db.appSettings.put({
        key: 'restaurant_settings',
        value: {
          restaurantName: 'Legacy Station Kitchen',
          address: 'Platform 2',
          phone: '9000011111',
          gstEnabled: true,
          gstin: '27LEGACY12345Z1',
          cgstRate: 2.5,
          sgstRate: 2.5,
          footerText: 'Old Footer',
        },
        updatedAt: Date.now(),
      });
      await v4Db.categories.add({ id: 1, name: 'Chai', displayOrder: 1, active: true });
      await v4Db.menuItems.add({ id: 5, categoryId: 1, name: 'Adrak Chai', price: 30, pricePaise: 3000, veg: true, available: true });
      await v4Db.localBills.add({
        clientUuid: '44444444-4444-4444-8444-444444444444',
        localReference: 'TSS-20261210-0001',
        billNumber: 'TSS-20261210-0001',
        status: 'PAID',
        subtotalPaise: 6000,
        discountPaise: 0,
        taxPaise: 300,
        taxRate: 5,
        grandTotalPaise: 6300,
        subtotal: 60,
        totalTax: 3,
        grandTotal: 63,
        billDateIst: '2026-12-10',
        createdAt: Date.now(),
      });
      await v4Db.localBillItems.add({
        localBillId: 1,
        clientUuid: '44444444-4444-4444-8444-444444444444',
        menuItemId: 5,
        name: 'Adrak Chai',
        unitPricePaise: 3000,
        unitPrice: 30,
        quantity: 2,
        subtotalPaise: 6000,
        subtotal: 60,
      });
      v4Db.close();

      const mod = await import('/src/db/posDatabase.js');
      await mod.db.open();
      const bill = await mod.db.localBills.where('billNumber').equals('TSS-20261210-0001').first();
      const item = await mod.db.localBillItems.where('clientUuid').equals('44444444-4444-4444-8444-444444444444').first();
      const hasBillEvents = mod.db.tables.some((t) => t.name === 'billEvents');
      const hasCloudQueue = mod.db.tables.some((t) => t.name === 'cloudBackupQueue');

      return {
        verno: mod.db.verno,
        hasBillEvents,
        hasCloudQueue,
        paymentStatus: bill?.paymentStatus,
        refundedTotalPaise: bill?.refundedTotalPaise,
        cgstPaise: bill?.cgstPaise,
        sgstPaise: bill?.sgstPaise,
        snapshotName: bill?.settingsSnapshot?.restaurantName,
        itemCatId: item?.categoryId,
      };
    `);

    assert(v5Mig.verno === 5 && v5Mig.hasBillEvents && v5Mig.hasCloudQueue, `Dexie cleanly upgraded v4 -> v5 with billEvents & cloudBackupQueue (verno=${v5Mig.verno})`);
    assert(v5Mig.paymentStatus === 'PAID' && v5Mig.refundedTotalPaise === 0, 'v5 upgrade backfilled paymentStatus & refundedTotalPaise');
    assert(v5Mig.cgstPaise === 150 && v5Mig.sgstPaise === 150 && v5Mig.snapshotName === 'Legacy Station Kitchen', 'v5 upgrade backfilled CGST/SGST paise & historical settingsSnapshot');
    assert(v5Mig.itemCatId === 1, 'v5 upgrade backfilled categoryId on historical bill items');

    // =========================================================================
    // 2. CORE 6C BILLING LOGIC TESTS IN REAL INDEXEDDB
    // =========================================================================
    console.log('\n--- TEST 2: Checkout, Discounts, GST Snapshot, Electronic Payments, Cancel & Refund ---');
    const cResult = await cdp.evalAsync(`
      const dbMod = await import('/src/db/posDatabase.js');
      const authMod = await import('/src/utils/offlineAuth.js');
      const pdfMod = await import('/src/utils/receiptPdfGenerator.js');

      await dbMod.db.localStaff.clear();
      await dbMod.db.customers.clear();

      const mgr = await authMod.setupFirstLocalManager({ username: 'mgr', fullName: 'Main Manager', pin: '1234' });
      const cashier = await authMod.saveLocalStaffWithPin(
        { username: 'cash1', fullName: 'Ravi Cashier', role: 'CASHIER', pin: '4321' },
        { actorRole: 'MANAGER', actorId: mgr.id }
      );
      const mgrOpts = { actorRole: 'MANAGER', actorId: mgr.id };

      // Configure restaurant settings (GST 2.5% + 2.5%) & add catalog item
      await dbMod.saveLocalRestaurantSettings(
        {
          restaurantName: 'Station Stories Grill',
          address: 'Counter 1',
          phone: '9876500000',
          gstEnabled: true,
          gstin: '27ABCDE1234F1Z5',
          cgstRate: 2.5,
          sgstRate: 2.5,
          footerText: 'Visit Again',
        },
        mgrOpts
      );
      const cat = await dbMod.saveLocalCategory({ name: 'Burgers', displayOrder: 1 }, mgrOpts);
      const dish = await dbMod.saveLocalMenuItem({ name: 'Station Burger', categoryId: cat.id, pricePaise: 10000, veg: true }, mgrOpts);
      const cust = await dbMod.saveLocalCustomer({ name: 'Anita', phone: '9111222333' });

      // Save draft cart, then attempt a failing checkout (under-tender cash) -> draft must survive & zero bills added
      await dbMod.saveDraftOrder({
        cart: [{ id: dish.id, name: dish.name, unitPricePaise: 10000, price: 100, quantity: 2 }],
        orderType: 'DINE_IN',
        cabinTableRef: 'Table 2',
      });
      const beforeFailCount = await dbMod.db.localBills.count();
      let underTenderRejected = false;
      try {
        await dbMod.createLocalBill({
          cashierId: cashier.id,
          cashierName: cashier.fullName,
          actorRole: 'CASHIER',
          paymentMethod: 'CASH',
          cashTenderedPaise: 5000, // under ₹210
          items: [{ menuItemId: dish.id, name: dish.name, unitPricePaise: 10000, quantity: 2 }],
        });
      } catch {
        underTenderRejected = true;
      }
      const afterFailCount = await dbMod.db.localBills.count();
      const draftAfterFail = await dbMod.getDraftOrder();

      // Discount policy: Cashier > 10% rejected; Cashier 10% succeeds
      let cashierOverDiscountRejected = false;
      try {
        await dbMod.createLocalBill({
          cashierId: cashier.id,
          cashierName: cashier.fullName,
          actorRole: 'CASHIER',
          paymentMethod: 'CASH',
          discountType: 'PERCENT',
          discountValue: 15, // >10% cashier limit
          items: [{ menuItemId: dish.id, name: dish.name, unitPricePaise: 10000, quantity: 1 }],
        });
      } catch {
        cashierOverDiscountRejected = true;
      }

      // Cashier 10% discount CASH bill with customer attachment
      const tsDec11MorningIst = Date.parse('2026-12-11T05:00:00.000Z');
      const cashBill = await dbMod.createLocalBill({
        clientUuid: 'uuid-cash-1',
        cashierId: cashier.id,
        cashierName: cashier.fullName,
        actorRole: 'CASHIER',
        orderType: 'TAKEAWAY',
        customerName: cust.name,
        customerPhone: cust.phone,
        paymentMethod: 'CASH',
        discountType: 'PERCENT',
        discountValue: 10, // ₹10 discount on ₹100 = ₹90 taxable -> 5% GST = ₹4.50 -> ₹94.50 (9450p)
        cashTenderedPaise: 10000, // ₹100 -> change ₹5.50 (550p)
        createdAt: tsDec11MorningIst,
        items: [{ menuItemId: dish.id, name: dish.name, unitPricePaise: 10000, quantity: 1 }],
      });

      // Duplicate idempotency retry -> returns same bill, no second bill
      const dupRetry = await dbMod.createLocalBill({
        clientUuid: 'uuid-cash-1',
        cashierId: cashier.id,
        paymentMethod: 'CASH',
        cashTenderedPaise: 10000,
        items: [{ menuItemId: dish.id, name: dish.name, unitPricePaise: 10000, quantity: 1 }],
      });

      // Concurrent atomic bill number generation (3 simultaneous bills on Dec 11 IST)
      const [conc1, conc2, conc3] = await Promise.all([
        dbMod.createLocalBill({
          cashierId: mgr.id,
          cashierName: mgr.fullName,
          actorRole: 'MANAGER',
          paymentMethod: 'CASH',
          createdAt: tsDec11MorningIst,
          items: [{ menuItemId: dish.id, name: dish.name, unitPricePaise: 10000, quantity: 1 }],
        }),
        dbMod.createLocalBill({
          cashierId: mgr.id,
          cashierName: mgr.fullName,
          actorRole: 'MANAGER',
          paymentMethod: 'UPI',
          paymentVerified: false, // PENDING_VERIFICATION
          createdAt: tsDec11MorningIst,
          items: [{ menuItemId: dish.id, name: dish.name, unitPricePaise: 10000, quantity: 1 }],
        }),
        dbMod.createLocalBill({
          cashierId: mgr.id,
          cashierName: mgr.fullName,
          actorRole: 'MANAGER',
          paymentMethod: 'CARD',
          paymentVerified: true,
          paymentReference: 'APPR-882211',
          createdAt: tsDec11MorningIst,
          items: [{ menuItemId: dish.id, name: dish.name, unitPricePaise: 10000, quantity: 1 }],
        }),
      ]);

      // IST midnight boundary check: 18:29:59Z (23:59:59 IST Dec 11) vs 18:30:05Z (00:00:05 IST Dec 12)
      const beforeMidnightBill = await dbMod.createLocalBill({
        cashierId: mgr.id,
        actorRole: 'MANAGER',
        paymentMethod: 'CASH',
        createdAt: Date.parse('2026-12-11T18:29:59.000Z'),
        items: [{ menuItemId: dish.id, name: dish.name, unitPricePaise: 10000, quantity: 1 }],
      });
      const afterMidnightBill = await dbMod.createLocalBill({
        cashierId: mgr.id,
        actorRole: 'MANAGER',
        paymentMethod: 'CASH',
        createdAt: Date.parse('2026-12-11T18:30:05.000Z'),
        items: [{ menuItemId: dish.id, name: dish.name, unitPricePaise: 10000, quantity: 1 }],
      });

      // Full card PAN rejection check
      let panRejected = false;
      try {
        await dbMod.createLocalBill({
          cashierId: mgr.id,
          paymentMethod: 'CARD',
          paymentVerified: true,
          paymentReference: '4111 1111 1111 1111',
          items: [{ menuItemId: dish.id, name: dish.name, unitPricePaise: 10000, quantity: 1 }],
        });
      } catch {
        panRejected = true;
      }

      // Change menu price & restaurant settings AFTER billing -> reproduce historical cashBill receipt
      await dbMod.saveLocalMenuItem({ id: dish.id, name: 'Station Burger V2', categoryId: cat.id, pricePaise: 25000 }, mgrOpts);
      await dbMod.saveLocalRestaurantSettings({ restaurantName: 'NEW NAME', gstEnabled: false, cgstRate: 0, sgstRate: 0 }, mgrOpts);

      const cashDetails = await dbMod.getLocalBillDetails(cashBill.clientUuid);
      const settingsNow = await dbMod.getLocalRestaurantSettings();
      const reproducedReceipt = dbMod.buildReceiptPayloadFromBill(cashDetails, settingsNow);

      // Search & Filter checks
      const byPhone = await dbMod.queryLocalBills({ search: '9111222333' });
      const byPending = await dbMod.queryLocalBills({ status: 'PENDING_VERIFICATION' });
      const byDec12 = await dbMod.queryLocalBills({ dateIst: '2026-12-12' });

      // Cancel test: Paid bill cannot be cancelled; Pending bill CAN be cancelled
      let cancelPaidBlocked = false;
      try {
        await dbMod.cancelLocalBill({ clientUuid: cashBill.clientUuid, reason: 'Oops', actorId: mgr.id, actorRole: 'MANAGER' });
      } catch {
        cancelPaidBlocked = true;
      }
      const cancelledPending = await dbMod.cancelLocalBill({
        clientUuid: conc2.clientUuid,
        reason: 'Customer did not pay UPI',
        actorId: mgr.id,
        actorRole: 'MANAGER',
      });

      // Partial + Full refund test & duplicate/over-refund guard
      const partRefund = await dbMod.refundLocalBill({
        clientUuid: cashBill.clientUuid,
        refundAmountPaise: 4000, // ₹40 out of ₹94.50
        refundMode: 'CASH_DRAWER',
        reason: 'Partial item issue',
        actorId: mgr.id,
        actorRole: 'MANAGER',
      });

      let overRefundBlocked = false;
      try {
        await dbMod.refundLocalBill({
          clientUuid: cashBill.clientUuid,
          refundAmountPaise: 6000, // exceeds ₹54.50 remaining
          reason: 'Too much',
          actorId: mgr.id,
          actorRole: 'MANAGER',
        });
      } catch {
        overRefundBlocked = true;
      }

      const fullRefund = await dbMod.refundLocalBill({
        clientUuid: cashBill.clientUuid,
        refundAmountPaise: 5450,
        reason: 'Remaining refund',
        actorId: mgr.id,
        actorRole: 'MANAGER',
      });

      let dupRefundBlocked = false;
      try {
        await dbMod.refundLocalBill({
          clientUuid: cashBill.clientUuid,
          refundAmountPaise: 100,
          reason: 'Extra',
          actorId: mgr.id,
          actorRole: 'MANAGER',
        });
      } catch {
        dupRefundBlocked = true;
      }

      const finalDetails = await dbMod.getLocalBillDetails(cashBill.clientUuid);
      const custUpdated = await dbMod.lookupLocalCustomerByPhone('9111222333');

      // Test verifyPendingLocalBillPayment cleanly
      const newPendingCard = await dbMod.createLocalBill({
        cashierId: cashier.id,
        cashierName: cashier.fullName,
        actorRole: 'CASHIER',
        paymentMethod: 'CARD',
        paymentVerified: false,
        createdAt: tsDec11MorningIst,
        items: [{ menuItemId: dish.id, name: dish.name, unitPricePaise: 25000, quantity: 1 }],
      });
      const verifiedCard = await dbMod.verifyPendingLocalBillPayment({
        clientUuid: newPendingCard.clientUuid,
        paymentReference: 'EDC-9988',
        actorId: cashier.id,
        actorName: cashier.fullName,
        actorRole: 'CASHIER',
      });

      // PDF generation test (html2canvas + jsPDF mock verification hook check -> run actual generate PDF)
      let pdfOk = false;
      try {
        const res = await pdfMod.downloadReceiptPdf(reproducedReceipt);
        pdfOk = Boolean(res?.success && res.filename.startsWith('TSS-BILL-'));
      } catch (e) {
        pdfOk = false;
      }

      return {
        underTenderRejected,
        noPartialBillOnFail: beforeFailCount === afterFailCount,
        draftPreservedOnFail: Boolean(draftAfterFail?.cart?.length === 1),
        cashierOverDiscountRejected,
        cashMathOk: cashBill.subtotalPaise === 10000 && cashBill.discountPaise === 1000 && cashBill.taxPaise === 450 && cashBill.grandTotalPaise === 9450 && cashBill.changePaise === 550,
        draftClearedAfterSuccess: !(await dbMod.getDraftOrder()),
        dupPrevented: dupRetry.isDuplicatePrevented === true && dupRetry.billNumber === cashBill.billNumber,
        concurrentUniqueNums: new Set([conc1.billNumber, conc2.billNumber, conc3.billNumber]).size === 3,
        istMidnightRollover: beforeMidnightBill.billDateIst === '2026-12-11' && afterMidnightBill.billDateIst === '2026-12-12' && afterMidnightBill.billNumber === 'TSS-20261212-0001',
        upiPendingOk: conc2.status === 'PENDING_VERIFICATION' && conc2.paymentStatus === 'PENDING_VERIFICATION',
        cardPaidWithRefOk: conc3.status === 'PAID' && conc3.paymentReference === 'APPR-882211',
        panRejected,
        historicalSnapshotPreserved: reproducedReceipt.restaurantName === 'Station Stories Grill' && reproducedReceipt.gstin === '27ABCDE1234F1Z5' && cashDetails.items[0].name === 'Station Burger' && cashDetails.items[0].unitPricePaise === 10000,
        searchByPhoneOk: byPhone.length === 1 && byPhone[0].billNumber === cashBill.billNumber,
        filterPendingOk: byPending.length === 1 && byPending[0].clientUuid === conc2.clientUuid,
        filterDec12Ok: byDec12.length === 1 && byDec12[0].billDateIst === '2026-12-12',
        cancelPaidBlocked,
        cancelledPendingOk: cancelledPending.status === 'CANCELLED' && cancelledPending.grandTotalPaise === 10500,
        partialRefundOk: partRefund.status === 'PARTIALLY_REFUNDED' && partRefund.refundedTotalPaise === 4000,
        overRefundBlocked,
        fullRefundOk: fullRefund.status === 'REFUNDED' && fullRefund.refundedTotalPaise === 9450 && fullRefund.grandTotalPaise === 9450,
        dupRefundBlocked,
        auditEventsRecorded: finalDetails.events.length === 3, // CREATED + PARTIAL_REFUNDED + REFUNDED
        customerStatsUpdated: custUpdated?.visitCount === 1 && custUpdated?.totalSpentPaise === 9450,
        verifyPendingOk: newPendingCard.status === 'PENDING_VERIFICATION' && verifiedCard.status === 'PAID' && verifiedCard.paymentReference === 'EDC-9988',
        pdfOk,
      };
    `);

    assert(cResult.underTenderRejected && cResult.noPartialBillOnFail && cResult.draftPreservedOnFail, 'Failed checkout rolls back atomically with zero partial bills & preserves draft');
    assert(cResult.cashierOverDiscountRejected && cResult.cashMathOk && cResult.draftClearedAfterSuccess, 'Role discount policy, CGST/SGST paise math & post-commit draft clear work');
    assert(cResult.dupPrevented && cResult.concurrentUniqueNums, 'Duplicate idempotency prevented & concurrent bills get distinct monotonic numbers');
    assert(cResult.istMidnightRollover, 'IST midnight rollover transitions Dec 11 -> Dec 12 TSS-20261212-0001 cleanly');
    assert(cResult.upiPendingOk && cResult.cardPaidWithRefOk && cResult.panRejected, 'UPI/Card pending vs verified differentiation enforced & full card PANs blocked');
    assert(cResult.historicalSnapshotPreserved, 'Historical receipt & item prices stay immutable after menu/settings changes');
    assert(cResult.searchByPhoneOk && cResult.filterPendingOk && cResult.filterDec12Ok, 'Bill search by phone & filters by status/IST date return accurate rows');
    assert(cResult.cancelPaidBlocked && cResult.cancelledPendingOk, 'Cancel allowed on pending bills while blocking cancel on PAID bills (preserving amounts)');
    assert(cResult.partialRefundOk && cResult.overRefundBlocked && cResult.fullRefundOk && cResult.dupRefundBlocked, 'Partial & full refund work safely; over-refund & duplicate refund rejected');
    assert(cResult.auditEventsRecorded && cResult.customerStatsUpdated && cResult.verifyPendingOk, 'Immutable billEvents log, customer stats increment, and pending payment verification work');
    assert(cResult.pdfOk, '58mm Thermal Receipt PDF generates cleanly from historical bill snapshot');

    // =========================================================================
    // 3. UI END-TO-END CHECKOUT & BILL HISTORY WITH BACKEND OFF (/api/* ABORTED)
    // =========================================================================
    console.log('\n--- TEST 3: Live POS UI Checkout + Bill History Offline (No Backend) ---');
    await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*/api/*' }] });
    let blockedApiCount = 0;
    pageWs.addEventListener('message', (event) => {
      try {
        const msg = JSON.parse(event.data);
        if (msg.method === 'Fetch.requestPaused') {
          blockedApiCount += 1;
          cdp.send('Fetch.failRequest', { requestId: msg.params.requestId, errorReason: 'ConnectionRefused' }).catch(() => {});
        }
      } catch {}
    });

    await cdp.send('Page.navigate', { url: `http://localhost:${vitePort}/pos/login` });
    await waitForPageLoad(cdp, '/pos/login');
    await sleep(500);

    // Log in as Manager 'mgr' / PIN '1234'
    await cdp.evalAsync(`
      const inputs = Array.from(document.querySelectorAll('input'));
      const setVal = (el, val) => {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        setter.call(el, val);
        el.dispatchEvent(new Event('input', { bubbles: true }));
      };
      setVal(inputs[0], 'mgr');
      setVal(inputs[1], '1234');
      document.querySelector('button[type="submit"]').click();
    `);

    const posPath = await waitForPageLoad(cdp, '/pos');
    await sleep(600);

    // Click item in grid, switch Takeaway, open Checkout, confirm Cash, Finalize, open Bill History
    const uiRes = await cdp.evalAsync(`
      const dishBtn = Array.from(document.querySelectorAll('button')).find(b => b.textContent.includes('Station Burger V2'));
      dishBtn.click();
      return {
        hasCheckoutBtn: Array.from(document.querySelectorAll('button')).some(b => b.textContent.includes('Proceed to Checkout')),
      };
    `);
    assert(posPath === '/pos' && uiRes.hasCheckoutBtn, 'Offline POS loads local catalog and adds dish to cart with zero backend');

    await sleep(250);
    await cdp.evalAsync(`
      const takeawayBtn = Array.from(document.querySelectorAll('button')).find(b => b.textContent.includes('Takeaway'));
      takeawayBtn.click();
      const checkoutBtn = Array.from(document.querySelectorAll('button')).find(b => b.textContent.includes('Proceed to Checkout'));
      checkoutBtn.click();
    `);
    await sleep(300);
    await cdp.evalAsync(`
      const dialog = document.querySelector('[role="dialog"]');
      const cb = dialog.querySelector('input[type="checkbox"]');
      cb.click();
    `);
    await sleep(150);
    await cdp.evalAsync(`
      const dialog = document.querySelector('[role="dialog"]');
      const finalizeBtn = Array.from(dialog.querySelectorAll('button')).find(b => b.textContent.includes('Finalize Paid Bill'));
      finalizeBtn.click();
    `);
    await sleep(500);

    const successText = await cdp.evalAsync('return document.body.textContent;');
    assert(successText.includes('Bill Saved Successfully') && successText.includes('TSS-'), 'UI cash checkout completes locally offline with TSS- bill number');

    // Close success modal -> open Bill History modal
    await cdp.evalAsync(`
      const startNewBtn = Array.from(document.querySelectorAll('button')).find(b => b.textContent.includes('Start New Order'));
      startNewBtn.click();
    `);
    await sleep(300);
    await cdp.evalAsync(`
      const histBtn = Array.from(document.querySelectorAll('button')).find(b => b.textContent.includes('Bill History'));
      histBtn.click();
    `);
    await sleep(400);
    const historyText = await cdp.evalAsync('return document.body.textContent;');
    assert(historyText.includes('Local Bill History & Adjustments') && historyText.includes('Station Burger V2'), 'Bill History modal lists offline bills immediately without backend');
    assert(blockedApiCount === 0, `Phase 6C POS UI flow executed ZERO backend /api/* calls (blockedApiCount=${blockedApiCount})`);

    await cdp.send('Fetch.disable');
  } finally {
    try { if (pageWs) pageWs.close(); } catch {}
    try { chrome.kill('SIGKILL'); } catch {}
    try { vite.kill('SIGKILL'); } catch {}
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
  }
}

try {
  await runPhase6CTests();
} catch (err) {
  failed += 1;
  console.error('Fatal Phase 6C error:', err);
}

console.log('\n================================================================');
console.log(`PHASE 6C TEST RESULTS: ${passed} PASSED, ${failed} FAILED`);
console.log('================================================================');
process.exit(failed > 0 ? 1 : 0);
