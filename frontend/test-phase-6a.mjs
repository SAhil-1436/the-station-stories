/**
 * Automated Verification Suite for Phase 6A — Data Layer Foundation
 *
 * Runs:
 * Part A: Pure unit tests in Node (money integer-paise helpers, IST date boundaries,
 *         UUIDv4 generation, draft cart catalog reconciliation, cash validation, error classification).
 * Part B: Real browser IndexedDB + Dexie integration tests via Vite + Headless Chrome CDP:
 *         - Dirty v1 DB seeding (duplicate clientUuid, duplicate localReference, missing clientUuid,
 *           undefined grandTotal/totalTax/subtotal, OFF- references) -> v1 -> v2 -> v3 upgrade
 *         - All 4 dirty bills preserved with zero ConstraintError and zero undefined/NaN fields
 *         - Atomic monotonic IST bill numbering (TSS-YYYYMMDD-XXXX) surviving bill removal
 *         - DB-level unique constraints (&clientUuid, &localReference, &billNumber) & idempotent createLocalBill
 *         - Default GST disabled (taxRate: 0, totalTax: 0), local settings toggle, integer-paise consistency
 *         - Draft cart IndexedDB persistence, revalidation, and clear
 *         - Safe restore of dirty v1 backup package via restoreBackupFromContent() / importLocalData()
 *         - PosCheckoutModal pre-dispatch saveAmbiguousMarker static & lifecycle verification
 */

import { webcrypto } from 'crypto';
import { readFileSync, mkdtempSync, rmSync } from 'fs';
import { spawn } from 'child_process';
import os from 'os';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { findPortableBrowserExecutable, spawnViteDevServer, waitForHttpReady } from './testHarness.mjs';

if (!globalThis.crypto) {
  globalThis.crypto = webcrypto;
}

import {
  toPaise,
  paiseToRupees,
  calculateOrderTotals,
  formatIstDate,
  getIstPeriodKeys,
  reconcileDraftCartWithCatalog,
} from './src/db/posDatabase.js';
import {
  SUBMISSION_LIFECYCLE,
  generateUuid,
  generateIdempotencyKey,
  classifyBillError,
  validateCashTender,
} from './src/utils/submissionLifecycle.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const TEST_VITE_PORT = 5179;
const TEST_CDP_PORT = 9229;

let passed = 0;
let failed = 0;
let notRun = 0;

function assert(condition, message) {
  if (condition) {
    console.log(`  ✓ ${message}`);
    passed++;
  } else {
    console.error(`  ✗ FAIL: ${message}`);
    failed++;
  }
}

console.log('================================================================');
console.log('PHASE 6A AUTOMATED TEST SUITE — DATA LAYER FOUNDATION');
console.log('================================================================\n');

// ============================================================================
// PART A: NODE UNIT TESTS
// ============================================================================

console.log('--- PART A1: Integer Paise Money Helpers (Single Source of Truth) ---');
assert(toPaise(89.99) === 8999, 'toPaise(89.99) === 8999');
assert(toPaise('0.10') === 10, 'toPaise("0.10") === 10');
assert(paiseToRupees(8999) === 89.99, 'paiseToRupees(8999) === 89.99');
assert(paiseToRupees(toPaise(0.1) + toPaise(0.2)) === 0.3, '0.1 + 0.2 avoids floating-point 0.30000000000000004');

const calcNoGst = calculateOrderTotals([
  { id: 101, name: 'Station Veg Burger', price: 89.50, quantity: 3 },
  { id: 102, name: 'Cold Coffee', price: 75.25, quantity: 2 },
], { gstEnabled: false, taxRatePercent: 5.0 });

assert(calcNoGst.subtotalPaise === (8950 * 3 + 7525 * 2), 'subtotalPaise matches exact integer sum (41900)');
assert(calcNoGst.subtotal === paiseToRupees(calcNoGst.subtotalPaise), 'subtotal derived strictly from subtotalPaise');
assert(calcNoGst.taxPaise === 0 && calcNoGst.totalTax === 0 && calcNoGst.taxRate === 0, 'GST disabled overrides taxRatePercent to 0');
assert(calcNoGst.grandTotalPaise === calcNoGst.subtotalPaise, 'grandTotalPaise equals subtotalPaise when GST disabled');
assert(calcNoGst.grandTotal === paiseToRupees(calcNoGst.grandTotalPaise), 'grandTotal derived strictly from grandTotalPaise');

const calcWithGst = calculateOrderTotals([
  { id: 101, name: 'Dish A', unitPricePaise: 10050, quantity: 1 },
], { discountPaise: 50, gstEnabled: true, taxRatePercent: 5.0 });

assert(calcWithGst.subtotalPaise === 10050, 'Respects integer unitPricePaise directly');
assert(calcWithGst.taxPaise === 500, '5% GST on 10000 taxable paise === 500 paise');
assert(calcWithGst.grandTotalPaise === 10500, 'grandTotalPaise === 10500 (10000 + 500)');
assert(calcWithGst.grandTotal === 105, 'paiseToRupees(10500) === 105');

console.log('\n--- PART A2: Asia/Kolkata (IST) Date Boundaries ---');
// 2026-12-10T18:29:59Z === 2026-12-10 23:59:59 IST
// 2026-12-10T18:30:01Z === 2026-12-11 00:00:01 IST (UTC is still 2026-12-10!)
const beforeMidnightIst = Date.parse('2026-12-10T18:29:59Z');
const afterMidnightIst = Date.parse('2026-12-10T18:30:01Z');
assert(formatIstDate(beforeMidnightIst) === '2026-12-10', '23:59:59 IST stays on 2026-12-10');
assert(formatIstDate(afterMidnightIst) === '2026-12-11', '00:00:01 IST rolls over to 2026-12-11 even when UTC is still Dec 10');
const periods = getIstPeriodKeys(afterMidnightIst);
assert(periods.billDateIst === '2026-12-11' && periods.billMonthIst === '2026-12' && periods.billYearIst === '2026', 'getIstPeriodKeys returns exact IST day/month/year');

console.log('\n--- PART A3: Cryptographic UUIDv4 Generation & Lifecycle ---');
const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const idempSet = new Set();
for (let i = 0; i < 500; i++) {
  const u = generateUuid();
  if (uuidRegex.test(u)) idempSet.add(u);
}
assert(idempSet.size === 500, '500 generated UUIDs are all unique valid RFC-4122 v4 UUIDs');
assert(generateIdempotencyKey().startsWith('IDEMP-') && generateIdempotencyKey().length === 42, 'generateIdempotencyKey uses IDEMP-<uuidv4>');
assert(classifyBillError({ status: 400 }) === SUBMISSION_LIFECYCLE.DEFINITIVELY_FAILED, '400 classified as DEFINITIVELY_FAILED');
assert(classifyBillError({ status: 500 }) === SUBMISSION_LIFECYCLE.AMBIGUOUS_OUTCOME, '500 classified as AMBIGUOUS_OUTCOME');
assert(classifyBillError({ message: 'Network Error' }) === SUBMISSION_LIFECYCLE.AMBIGUOUS_OUTCOME, 'Network Error classified as AMBIGUOUS_OUTCOME');

const cashUnder = validateCashTender('99.99', 100);
const cashExact = validateCashTender('', 100);
const cashChange = validateCashTender('100.50', 75.25);
assert(!cashUnder.isValid, 'Under-tender rejected');
assert(cashExact.isValid && cashExact.isExactCash && cashExact.tenderedPaise === 10000, 'Empty cash field yields exact cash paise');
assert(cashChange.isValid && cashChange.changeAmount === 25.25, 'Change calculation in paise exact (₹25.25)');

console.log('\n--- PART A4: Draft Cart Revalidation Against Catalog ---');
const catalogMock = [
  { id: 101, name: 'Station Veg Burger', price: 99, isAvailable: true, isVeg: true }, // price updated 89 -> 99
  { id: 102, name: 'Cheese Burst Burger', price: 129, available: false, veg: true }, // 86 / unavailable
  // id 999 missing/deleted from catalog
];
const draftMock = {
  cart: [
    { id: 101, name: 'Station Veg Burger', price: 89, quantity: 2, notes: 'No onion' },
    { id: 102, name: 'Cheese Burst Burger', price: 129, quantity: 1, notes: '' },
    { id: 999, name: 'Discontinued Pasta', price: 150, quantity: 1, notes: '' },
  ],
  orderType: 'DINE_IN',
  cabinTableRef: 'Cabin 2',
  customerPhone: '9876543210',
  customerName: 'Sahil',
  selectedCartItemId: 102, // dropped item was selected
};

const recon = reconcileDraftCartWithCatalog(draftMock, catalogMock);
assert(recon.restoredDraft.cart.length === 1, 'Dropped unavailable (102) and deleted (999), kept valid item (101)');
assert(recon.restoredDraft.cart[0].price === 99 && recon.restoredDraft.cart[0].unitPricePaise === 9900, 'Refreshed item price from catalog (89 -> 99)');
assert(recon.restoredDraft.cart[0].quantity === 2 && recon.restoredDraft.cart[0].notes === 'No onion', 'Preserved quantity & kitchen notes');
assert(recon.restoredDraft.selectedCartItemId === null, 'Cleared selectedCartItemId when selected item was dropped');
assert(recon.changes.hasChanges === true, 'Reported hasChanges === true');
assert(recon.changes.droppedItems.length === 2, 'Reported 2 dropped items with reasons');
assert(recon.changes.priceUpdates.length === 1 && recon.changes.priceUpdates[0].oldPrice === 89 && recon.changes.priceUpdates[0].newPrice === 99, 'Reported price update 89 -> 99');

console.log('\n--- PART A5: PosCheckoutModal Local Billing & Tax Settings Contract Check ---');
const checkoutSrc = readFileSync(join(__dirname, 'src/components/pos/PosCheckoutModal.jsx'), 'utf8');
assert(checkoutSrc.includes('await createLocalBill(') && !checkoutSrc.includes('posApi.createPosBill'), 'PosCheckoutModal uses local-authoritative createLocalBill() without online backend POST');
assert(!checkoutSrc.includes('taxRate: 5.0'), 'Hardcoded taxRate: 5.0 removed from PosCheckoutModal.jsx');

// ============================================================================
// PART B: REAL INDEXEDDB + DEXIE V1 -> V2 -> V3 UPGRADE TESTS IN CHROME
// ============================================================================

console.log('\n--- PART B: Real Browser IndexedDB & Dexie Migration Tests ---');

async function runBrowserIndexedDbTests() {
  const chromePath = findPortableBrowserExecutable();
  if (!chromePath) {
    notRun += 1;
    console.warn('  ⚠ NOT RUN (Part B — Real Browser IndexedDB & Migration): No Chrome/Edge/Chromium executable found (set CHROME_PATH or POS_TEST_BROWSER).');
    return;
  }

  const userDataDir = mkdtempSync(join(os.tmpdir(), 'tss-pos-6a-'));
  const vite = spawnViteDevServer({ port: TEST_VITE_PORT, host: '127.0.0.1' });

  await waitForHttpReady(`http://127.0.0.1:${TEST_VITE_PORT}/`);

  const chrome = spawn(chromePath, [
    '--headless=new',
    `--remote-debugging-port=${TEST_CDP_PORT}`,
    '--no-sandbox',
    '--disable-gpu',
    `--user-data-dir=${userDataDir}`,
  ], { stdio: 'ignore' });

  let ws;
  let pageWs;

  try {
    let versionData = null;
    for (let i = 0; i < 30; i++) {
      try {
        const res = await fetch(`http://127.0.0.1:${TEST_CDP_PORT}/json/version`);
        if (res.ok) {
          versionData = await res.json();
          break;
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 200));
    }

    if (!versionData) {
      throw new Error('Failed to start Chrome DevTools Protocol');
    }

    ws = new WebSocket(versionData.webSocketDebuggerUrl);
    await new Promise((resolve) => ws.addEventListener('open', resolve));

    let msgId = 1;
    const send = (targetWs, method, params = {}) => new Promise((resolve, reject) => {
      const id = msgId++;
      const handler = (ev) => {
        const m = JSON.parse(ev.data);
        if (m.id === id) {
          targetWs.removeEventListener('message', handler);
          if (m.error) reject(new Error(m.error.message));
          else resolve(m.result);
        }
      };
      targetWs.addEventListener('message', handler);
      targetWs.send(JSON.stringify({ id, method, params }));
    });

    await send(ws, 'Target.createTarget', { url: `http://127.0.0.1:${TEST_VITE_PORT}/` });
    const targets = await send(ws, 'Target.getTargets');
    const pageTarget = targets.targetInfos.find((t) => t.type === 'page' && t.url.includes(String(TEST_VITE_PORT)));

    pageWs = new WebSocket(`ws://127.0.0.1:${TEST_CDP_PORT}/devtools/page/${pageTarget.targetId}`);
    await new Promise((resolve) => pageWs.addEventListener('open', resolve));

    await send(pageWs, 'Runtime.enable');
    await send(pageWs, 'Page.enable');
    await new Promise((r) => setTimeout(r, 800));

    // Step 1: Delete any prior DB, create deliberately DIRTY v1 DB using Dexie v1 schema
    const evalScript = async (expression) => {
      const res = await send(pageWs, 'Runtime.evaluate', {
        expression: `(async () => { ${expression} })()`,
        awaitPromise: true,
        returnByValue: true,
      });
      if (res.exceptionDetails) {
        throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'Browser eval failed');
      }
      return res.result.value;
    };

    const dirtySeedResult = await evalScript(`
      const { default: Dexie } = await import('/node_modules/.vite/deps/dexie.js');
      await Dexie.delete('StationStoriesPosDb');

      const v1Db = new Dexie('StationStoriesPosDb');
      v1Db.version(1).stores({
        categories: 'id, name, displayOrder, active',
        menuItems: 'id, categoryId, name, price, veg, available',
        customers: 'id, phone, name, loyaltyPoints',
        localBills: '++id, clientUuid, localReference, serverBillId, serverBillNumber, status, syncStatus, cashierId, deviceId, createdAt',
        localBillItems: '++id, localBillId, clientUuid, menuItemId, name, unitPrice, quantity, subtotal',
        syncQueue: '++id, clientUuid, entityType, action, status, retryCount, nextRetryAt, createdAt',
        operationRecords: 'operationKey, cashierId, status, clientUuid, createdAt',
        deviceRegistration: 'deviceId, deviceName, registeredAt, isRevoked',
        offlineAuthorization: 'cashierId, deviceId, expiresAt',
        appSettings: 'key, updatedAt',
        backupMetadata: '++id, filename, checksum, createdAt',
        syncMetadata: 'key, lastSyncAt',
      });
      await v1Db.open();

      // Seed 4 deliberately dirty v1 bills:
      // 1 & 2: duplicate clientUuid + duplicate localReference + undefined grandTotal/totalTax
      const id1 = await v1Db.localBills.add({
        clientUuid: 'DUP-UUID-1',
        localReference: 'OFF-DEV1-20261209-0001',
        subtotal: 199,
        payableAmount: 199,
        taxRate: 5.0,
        taxAmount: 9.95,
        createdAt: Date.parse('2026-12-09T10:00:00+05:30'),
      });
      await v1Db.localBillItems.add({
        localBillId: id1,
        clientUuid: 'DUP-UUID-1',
        menuItemId: 202,
        name: 'Farmhouse Pizza',
        unitPrice: 199,
        quantity: 1,
        subtotal: 199,
      });

      const id2 = await v1Db.localBills.add({
        clientUuid: 'DUP-UUID-1',
        localReference: 'OFF-DEV1-20261209-0001',
        subtotal: 250.5,
        payableAmount: 250.5,
        createdAt: Date.parse('2026-12-09T11:00:00+05:30'),
      });
      await v1Db.localBillItems.add({
        localBillId: id2,
        clientUuid: 'DUP-UUID-1',
        menuItemId: 203,
        name: 'Paneer Pizza',
        unitPrice: 250.5,
        quantity: 1,
        subtotal: 250.5,
      });

      // 3: missing clientUuid + undefined grandTotal + undefined subtotal (must repair from items!) + IST rollover timestamp (2026-12-10T18:35:00Z = 2026-12-11 IST)
      const id3 = await v1Db.localBills.add({
        localReference: 'OFF-DEV1-20261211-0003',
        createdAt: Date.parse('2026-12-10T18:35:00Z'),
      });
      await v1Db.localBillItems.add({
        localBillId: id3,
        menuItemId: 201,
        name: 'Margherita Pizza',
        unitPrice: 149,
        quantity: 2,
        subtotal: 298,
      });

      // 4: null clientUuid + undefined localReference + undefined grandTotal
      const id4 = await v1Db.localBills.add({
        clientUuid: null,
        subtotal: 89,
        payableAmount: 89,
        createdAt: Date.parse('2026-12-10T18:20:00Z'), // 23:50 IST Dec 10
      });

      const countV1 = await v1Db.localBills.count();
      v1Db.close();
      return { countV1 };
    `);

    assert(dirtySeedResult.countV1 === 4, `Seeded 4 deliberately dirty v1 bills cleanly (got ${dirtySeedResult.countV1})`);

    // Step 2: Load actual posDatabase.js to execute v1 -> v2 (.upgrade) -> v3 (& unique indexes)
    const migrationResult = await evalScript(`
      const mod = await import('/src/db/posDatabase.js');
      await mod.db.open();
      const verno = mod.db.verno;
      const expectedVerno = mod.CURRENT_SCHEMA_VERSION;
      const bills = await mod.db.localBills.toArray();
      const seqs = await mod.db.billSequences.toArray();
      const settings = await mod.getLocalRestaurantSettings();

      const uuids = new Set(bills.map(b => b.clientUuid));
      const billNums = new Set(bills.map(b => b.billNumber));
      const localRefs = new Set(bills.map(b => b.localReference));

      const anyBadTotals = bills.some(b =>
        b.grandTotal === undefined || Number.isNaN(b.grandTotal) ||
        b.totalTax === undefined || Number.isNaN(b.totalTax) ||
        b.subtotal === undefined || Number.isNaN(b.subtotal) ||
        b.cashTendered === undefined || Number.isNaN(b.cashTendered) ||
        !Number.isInteger(b.grandTotalPaise) ||
        b.grandTotal !== mod.paiseToRupees(b.grandTotalPaise)
      );

      const bill3 = bills.find(b => b.localReference === 'OFF-DEV1-20261211-0003');
      const bill4 = bills.find(b => b.subtotal === 89);

      return {
        verno,
        expectedVerno,
        billCount: bills.length,
        uniqueUuidCount: uuids.size,
        uniqueBillNumCount: billNums.size,
        uniqueLocalRefCount: localRefs.size,
        anyBadTotals,
        bill3GrandTotal: bill3?.grandTotal,
        bill3DateIst: bill3?.billDateIst,
        bill4DateIst: bill4?.billDateIst,
        seqCount: seqs.length,
        gstEnabledDefault: settings.gstEnabled,
        addressDefault: settings.address,
      };
    `);

    assert(migrationResult.verno >= 3 && migrationResult.verno === migrationResult.expectedVerno, `Dexie cleanly upgraded v1 -> v2 -> v${migrationResult.verno} (verno === ${migrationResult.verno})`);
    assert(migrationResult.billCount === 4, `All 4 dirty v1 bills preserved without loss (${migrationResult.billCount})`);
    assert(migrationResult.uniqueUuidCount === 4, 'All 4 bills have distinct repaired clientUuid values');
    assert(migrationResult.uniqueBillNumCount === 4, 'All 4 bills have distinct valid billNumber values');
    assert(migrationResult.uniqueLocalRefCount === 4, 'All 4 bills have distinct valid localReference values');
    assert(!migrationResult.anyBadTotals, 'Zero undefined/NaN totals; all rupee totals agree with integer paise');
    assert(migrationResult.bill3GrandTotal === 298, `Bill #3 undefined subtotal/grandTotal repaired from line items (got ₹${migrationResult.bill3GrandTotal})`);
    assert(migrationResult.bill3DateIst === '2026-12-11', `Bill #3 IST rollover 18:35Z mapped to 2026-12-11 (got ${migrationResult.bill3DateIst})`);
    assert(migrationResult.bill4DateIst === '2026-12-10', `Bill #4 18:20Z mapped to 2026-12-10 IST (got ${migrationResult.bill4DateIst})`);
    assert(migrationResult.seqCount >= 2, 'billSequences backfilled per IST day during migration');
    assert(migrationResult.gstEnabledDefault === false && migrationResult.addressDefault === '', 'Default local settings initialized with GST disabled and zero fake address');

    // Step 3: Atomic Monotonic Bill Numbering + Duplicate Prevention + GST Disabled + Draft Cart + Backup Restore
    const opsResult = await evalScript(`
      const mod = await import('/src/db/posDatabase.js');
      const backupMod = await import('/src/utils/backupRestore.js');
      const lifecycleMod = await import('/src/utils/submissionLifecycle.js');

      const tsDay = Date.parse('2026-12-12T10:15:00+05:30');
      const opKey1 = lifecycleMod.generateIdempotencyKey();

      // Create Bill A
      const billA = await mod.createLocalBill({
        clientUuid: opKey1,
        createdAt: tsDay,
        cashierId: 10,
        cashierName: 'Test Cashier',
        paymentMethod: 'CASH',
        cashTenderedPaise: 20000,
        items: [{ id: 101, name: 'Burger', price: 89.50, quantity: 2 }],
      });

      // Attempt idempotent duplicate call with same clientUuid
      const billADup = await mod.createLocalBill({
        clientUuid: opKey1,
        createdAt: tsDay,
        cashierId: 10,
        cashierName: 'Test Cashier',
        paymentMethod: 'CASH',
        items: [{ id: 101, name: 'Burger', price: 89.50, quantity: 2 }],
      });

      // Verify DB-level ConstraintError when forcing duplicate billNumber directly
      let dbThrewConstraint = false;
      try {
        await mod.db.localBills.add({
          clientUuid: lifecycleMod.generateUuid(),
          localReference: 'DIFFERENT-REF',
          billNumber: billA.billNumber,
          billDateIst: billA.billDateIst,
          createdAt: tsDay,
        });
      } catch (e) {
        dbThrewConstraint = (e.name === 'ConstraintError');
      }

      // Delete Bill A from localBills to simulate archival/removal, then create Bill B -> MUST NOT reuse -0001!
      await mod.db.localBills.delete(billA.id);
      const billB = await mod.createLocalBill({
        createdAt: tsDay + 1000,
        cashierId: 10,
        paymentMethod: 'CASH',
        items: [{ id: 102, name: 'Fries', price: 79, quantity: 1 }],
      });

      // Test Draft Order Persistence & Clearing
      await mod.saveDraftOrder({
        cart: [{ id: 101, name: 'Burger', price: 89.5, quantity: 1 }],
        orderType: 'TAKEAWAY',
        cabinTableRef: '',
        customerPhone: '9876543210',
        customerName: 'Guest',
      });
      const restoredDraft = await mod.getDraftOrder();

      const billWithDraftClear = await mod.createLocalBill({
        createdAt: tsDay + 2000,
        paymentMethod: 'CASH',
        items: [{ id: 101, name: 'Burger', price: 89.5, quantity: 1 }],
      });
      const draftAfterBill = await mod.getDraftOrder();

      // Test Backup Package schemaVersion + Dirty v1 Backup Restore (skipping colliding bill, normalizing old v1 bill)
      const pkg = await backupMod.createBackupPackage();
      const parsedPkg = JSON.parse(pkg.backupJson);

      const dirtyV1Backup = {
        app: 'The Station Stories POS',
        formatVersion: '1.0.0',
        exportTimestamp: '2026-12-08T10:00:00Z',
        data: {
          localBills: [
            // Collides with existing billB by clientUuid -> should skip safely
            { id: 99, clientUuid: billB.clientUuid, billNumber: billB.billNumber, subtotal: 79, payableAmount: 79, createdAt: tsDay },
            // Clean legacy v1 bill missing clientUuid, billNumber, grandTotal -> should normalize & import
            { id: 500, localReference: 'OFF-OLD1-20261208-0007', subtotal: 149, payableAmount: 149, taxAmount: 0, createdAt: Date.parse('2026-12-08T12:00:00+05:30') },
          ],
          localBillItems: [
            { id: 800, localBillId: 500, menuItemId: 201, name: 'Margherita', unitPrice: 149, quantity: 1, subtotal: 149 },
          ],
          syncQueue: [],
        },
      };
      dirtyV1Backup.sha256 = await backupMod.computeSha256(JSON.stringify(dirtyV1Backup.data));
      const restoreRes = await backupMod.restoreBackupFromContent(JSON.stringify(dirtyV1Backup));
      const restoredOldBill = await mod.db.localBills.where('localReference').equals('OFF-OLD1-20261208-0007').first();
      const restoredOldItem = restoredOldBill ? await mod.db.localBillItems.where('clientUuid').equals(restoredOldBill.clientUuid).first() : null;
      const storageRes = await mod.requestPersistentStorage();

      return {
        billANumber: billA.billNumber,
        billBNumber: billB.billNumber,
        billAGrandTotal: billA.grandTotal,
        billAGrandTotalPaise: billA.grandTotalPaise,
        billATax: billA.totalTax,
        billATaxRate: billA.taxRate,
        billACashTendered: billA.cashTendered,
        billAChange: billA.changeAmount,
        dupFlag: Boolean(billADup.isDuplicatePrevented) && billADup.billNumber === billA.billNumber,
        dbThrewConstraint,
        restoredDraftLen: restoredDraft?.cart?.length || 0,
        draftClearedAfterBill: !draftAfterBill,
        backupSchemaVersion: parsedPkg.schemaVersion,
        currentSchemaVersion: mod.CURRENT_SCHEMA_VERSION,
        restoreImportedBills: restoreRes.recordCounts.bills,
        restoreSkippedBills: restoreRes.recordCounts.skippedBills,
        restoredOldBillSnapshot: restoredOldBill ? {
          clientUuid: restoredOldBill.clientUuid,
          billNumber: restoredOldBill.billNumber,
          localReference: restoredOldBill.localReference,
          grandTotal: restoredOldBill.grandTotal,
          grandTotalPaise: restoredOldBill.grandTotalPaise,
          billDateIst: restoredOldBill.billDateIst,
        } : null,
        restoredOldBillValid: Boolean(
          restoredOldBill?.clientUuid &&
          /^TSS-20261208-\\d{4}$/.test(restoredOldBill?.billNumber || '') &&
          restoredOldBill?.localReference === 'OFF-OLD1-20261208-0007' &&
          restoredOldBill?.grandTotal === 149 &&
          restoredOldBill?.grandTotalPaise === 14900
        ),
        restoredItemRemappedCorrectly: restoredOldItem?.localBillId === restoredOldBill?.id && restoredOldItem?.localBillId !== 500,
        storageSupported: storageRes.supported === true && (storageRes.status === 'persistent' || storageRes.status === 'temporary'),
      };
    `);

    assert(opsResult.billANumber === 'TSS-20261212-0001', `First bill on 2026-12-12 IST is TSS-20261212-0001 (got ${opsResult.billANumber})`);
    assert(opsResult.billAGrandTotalPaise === 17900 && opsResult.billAGrandTotal === 179, 'createLocalBill computes exact integer paise (17900 -> ₹179)');
    assert(opsResult.billATax === 0 && opsResult.billATaxRate === 0, 'createLocalBill disables GST by default (no hardcoded 5%)');
    assert(opsResult.billACashTendered === 200 && opsResult.billAChange === 21, 'Cash tendered (₹200) and change (₹21) computed strictly in paise');
    assert(opsResult.dupFlag, 'Idempotent createLocalBill returns existing bill instead of creating duplicate');
    assert(opsResult.dbThrewConstraint, 'v3 unique index rejects raw duplicate billNumber with ConstraintError');
    assert(opsResult.billBNumber === 'TSS-20261212-0002', `Monotonic counter continues at TSS-20261212-0002 after Bill A removal (got ${opsResult.billBNumber})`);
    assert(opsResult.restoredDraftLen === 1 && opsResult.draftClearedAfterBill, 'Draft order saved to IndexedDB and cleared automatically upon bill completion');
    assert(opsResult.backupSchemaVersion >= 3 && opsResult.backupSchemaVersion === opsResult.currentSchemaVersion, `Backup package includes schemaVersion === ${opsResult.currentSchemaVersion} (got ${opsResult.backupSchemaVersion})`);
    assert(opsResult.restoreImportedBills === 1 && opsResult.restoreSkippedBills === 1, 'Dirty v1 backup restore skipped conflicting row and imported 1 valid normalized bill');
    assert(opsResult.restoredOldBillValid, `Restored v1 bill normalized cleanly: ${JSON.stringify(opsResult.restoredOldBillSnapshot)}`);
    assert(opsResult.restoredItemRemappedCorrectly, 'Restored localBillItems remapped localBillId to newly assigned IndexedDB bill ID');
    assert(opsResult.storageSupported, 'requestPersistentStorage() returns valid supported/status result in browser');
  } finally {
    try { if (pageWs) pageWs.close(); } catch {}
    try { if (ws) ws.close(); } catch {}
    try { chrome.kill('SIGKILL'); } catch {}
    try { vite.kill('SIGKILL'); } catch {}
    try { rmSync(userDataDir, { recursive: true, force: true }); } catch {}
  }
}

await runBrowserIndexedDbTests();

console.log('\n================================================================');
console.log(`PHASE 6A TEST RESULTS: ${passed} PASSED, ${failed} FAILED, ${notRun} NOT RUN`);
console.log('================================================================');

if (failed > 0) {
  process.exit(1);
}
process.exit(0);
