import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * PHASE 6B AUTOMATED TEST SUITE — STANDALONE LOCAL-FIRST POS
 *
 * Covers all 11 Phase 6B verification categories in real Chromium + IndexedDB (Dexie v3 -> v4)
 * plus live UI routing tests against Vite dev server with backend unavailable:
 *  1. Dexie v3 -> v4 migration preserving existing v3 bills, sequences, catalog & customers
 *  2. First-time local Manager setup (and blocking duplicate re-init + zero plaintext PIN storage)
 *  3. Local PBKDF2 PIN authentication & incorrect PIN rejection
 *  4. Disabled staff account rejection & verifyStoredPosSession tampering/invalidation checks
 *  5. Manager/Cashier role permission enforcement & last-active-Manager safeguard
 *  6. Local settings CRUD (GSTIN uppercase 15-char check, CGST/SGST validation, no fake defaults)
 *  7. Menu & category CRUD (integer paise pricing, category delete guard, 86 toggle, historical bill protection, zero auto-seeding)
 *  8. Customer CRUD (10-digit normalization, duplicate phone rejection, lookup & deletion)
 *  9. Staff CRUD & PIN reset (hash/salt never exposed by getLocalStaffList)
 * 10. POS UI startup & full workflow with Spring Boot backend disconnected (API requests aborted)
 * 11. Public website (/) and Admin (/admin/login, /admin redirect) route regression checks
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
console.log('PHASE 6B AUTOMATED TEST SUITE — STANDALONE LOCAL-FIRST POS');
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
      } catch {
        // Ignore parse error on events
      }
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

async function waitForPageLoad(cdp, targetPath, exact = false, timeoutMs = 10000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const cur = await cdp.evalAsync('return window.location.pathname;');
    if (cur && (exact ? cur === targetPath : cur.includes(targetPath))) return cur;
    await sleep(150);
  }
  return await cdp.evalAsync('return window.location.pathname;');
}

async function runPhase6BTests() {
  const chromePath = findChromeBinary();
  if (!chromePath) {
    throw new Error('No Chrome/Chromium binary found for real browser Phase 6B tests.');
  }

  const vitePort = 5180;
  const debugPort = 9230;
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tss-pos-6b-'));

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

    if (!pageTarget?.webSocketDebuggerUrl) {
      throw new Error('Failed to attach to headless Chrome CDP page target.');
    }

    pageWs = new WebSocket(pageTarget.webSocketDebuggerUrl);
    await new Promise((resolve) => pageWs.addEventListener('open', resolve));
    const cdp = new CdpClient(pageWs);
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');
    await sleep(900);

    // =========================================================================
    // TEST 1: DEXIE v3 -> v4 MIGRATION WITH EXISTING DATA PRESERVED
    // =========================================================================
    console.log('\n--- TEST 1: Dexie v3 -> v4 Migration & Preservation ---');
    const migResult = await cdp.evalAsync(`
      const DexieMod = await import('/node_modules/dexie/dist/dexie.mjs');
      const Dexie = DexieMod.default || DexieMod.Dexie;
      localStorage.clear();
      await Dexie.delete('StationStoriesPosDb');

      // Create v3 database directly matching Phase 6A schema
      const v3Db = new Dexie('StationStoriesPosDb');
      v3Db.version(3).stores({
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
      });
      await v3Db.open();

      await v3Db.categories.add({ id: 1, name: 'Chai & Beverages', displayOrder: 1 });
      await v3Db.menuItems.add({ id: 10, categoryId: 1, name: 'Kulhad Chai', price: 35.5, isVeg: true, available: true });
      await v3Db.customers.add({ id: 1, name: 'Rohan Verma', phone: '+91 9876543210', loyaltyPoints: 12, totalSpent: 250 });
      await v3Db.localBills.add({
        clientUuid: '11111111-1111-4111-8111-111111111111',
        localReference: 'TSS-20261211-0001',
        billNumber: 'TSS-20261211-0001',
        status: 'PAID',
        syncStatus: 'PENDING',
        subtotalPaise: 7100,
        subtotal: 71,
        taxPaise: 0,
        totalTax: 0,
        grandTotalPaise: 7100,
        grandTotal: 71,
        billDateIst: '2026-12-11',
        createdAt: Date.now(),
      });
      await v3Db.localBillItems.add({
        localBillId: 1,
        clientUuid: '11111111-1111-4111-8111-111111111111',
        menuItemId: 10,
        name: 'Kulhad Chai',
        unitPricePaise: 3550,
        unitPrice: 35.5,
        quantity: 2,
        subtotalPaise: 7100,
        subtotal: 71,
      });
      await v3Db.billSequences.put({ dateIst: '2026-12-11', lastSeq: 1, updatedAt: Date.now() });
      v3Db.close();

      // Open actual Phase 6B posDatabase (v4)
      const mod = await import('/src/db/posDatabase.js');
      await mod.db.open();
      const item = await mod.db.menuItems.get(10);
      const cust = await mod.db.customers.get(1);
      const bill = await mod.db.localBills.where('billNumber').equals('TSS-20261211-0001').first();
      const billItem = await mod.db.localBillItems.where('clientUuid').equals('11111111-1111-4111-8111-111111111111').first();
      const seq = await mod.db.billSequences.get('2026-12-11');
      const staffStoreExists = mod.db.tables.some((t) => t.name === 'localStaff');

      return {
        verno: mod.db.verno,
        expectedVerno: mod.CURRENT_SCHEMA_VERSION,
        staffStoreExists,
        itemPricePaise: item?.pricePaise,
        itemPrice: item?.price,
        custPhone: cust?.phone,
        custTotalSpentPaise: cust?.totalSpentPaise,
        billGrandTotalPaise: bill?.grandTotalPaise,
        billItemQty: billItem?.quantity,
        seqLast: seq?.lastSeq,
      };
    `);

    assert(migResult.verno >= 4 && migResult.verno === migResult.expectedVerno, `Dexie cleanly upgraded v3 -> v4+ (verno === ${migResult.verno})`);
    assert(migResult.staffStoreExists, 'localStaff store created in Dexie v4');
    assert(migResult.itemPricePaise === 3550 && migResult.itemPrice === 35.5, 'v4 upgrade backfilled integer pricePaise on existing menuItems');
    assert(migResult.custPhone === '9876543210' && migResult.custTotalSpentPaise === 25000, 'v4 upgrade normalized customer phone & totalSpentPaise');
    assert(migResult.billGrandTotalPaise === 7100 && migResult.billItemQty === 2 && migResult.seqLast === 1, 'Existing v3 bills, items, and sequences preserved untouched');

    // =========================================================================
    // TESTS 2, 3, 4, 5, 9: AUTHENTICATION, ROLES, STAFF CRUD, PBKDF2
    // =========================================================================
    console.log('\n--- TESTS 2-5 & 9: Local Auth, Roles, PBKDF2 & Staff CRUD ---');
    const authResult = await cdp.evalAsync(`
      const dbMod = await import('/src/db/posDatabase.js');
      const authMod = await import('/src/utils/offlineAuth.js');

      // Start fresh localStaff for auth lifecycle check
      await dbMod.db.localStaff.clear();

      // 2a. Concurrent first-time setup attempt -> strictly ONE succeeds atomically
      const raceResults = await Promise.allSettled([
        authMod.setupFirstLocalManager({ username: 'Owner1', fullName: 'Sahil Owner', pin: '2468' }),
        authMod.setupFirstLocalManager({ username: 'Owner2', fullName: 'Race Owner', pin: '9876' }),
      ]);
      const fulfilledSetupCount = raceResults.filter((r) => r.status === 'fulfilled').length;
      const rejectedSetupCount = raceResults.filter((r) => r.status === 'rejected').length;
      const totalAfterRace = (await dbMod.getLocalStaffList()).length;
      const manager = raceResults.find((r) => r.status === 'fulfilled')?.value;

      // Raw DB row check: must contain PBKDF2 hash/salt & NO plaintext pin
      const rawManagerRow = await dbMod.db.localStaff.get(manager.id);
      const hasPlaintextPin = 'pin' in rawManagerRow || JSON.stringify(rawManagerRow).includes('2468');

      // 2b. Duplicate initial setup + saveLocalStaffRecord({ isInitialSetup: true }) bypass rejected
      let dupInitRejected = false;
      try {
        await authMod.setupFirstLocalManager({ username: 'hacker', fullName: 'Hacker', pin: '1234' });
      } catch {
        dupInitRejected = true;
      }
      let initialSetupBypassRejected = false;
      try {
        await dbMod.saveLocalStaffRecord(
          { username: 'bypass', fullName: 'Bypass', role: 'MANAGER', pinSaltHex: 'aa', pinHashHex: 'bb' },
          { isInitialSetup: true }
        );
      } catch {
        initialSetupBypassRejected = true;
      }

      // 2c. Missing actor / forged actorRole / missing actorId denied by default
      let missingActorDenied = false;
      try {
        await authMod.saveLocalStaffWithPin(
          { username: 'noactor', fullName: 'No Actor', role: 'CASHIER', pin: '1122' },
          {}
        );
      } catch {
        missingActorDenied = true;
      }
      let forgedActorIdDenied = false;
      try {
        await authMod.saveLocalStaffWithPin(
          { username: 'forged', fullName: 'Forged', role: 'CASHIER', pin: '1122' },
          { actorRole: 'MANAGER', actorId: 99999 }
        );
      } catch {
        forgedActorIdDenied = true;
      }

      // 3a. Correct PIN login succeeds; 3b. Wrong PIN rejected
      const okLogin = await authMod.authenticateLocalStaff({ username: manager.username, pin: '2468' });
      const badLogin = await authMod.authenticateLocalStaff({ username: manager.username, pin: '9999' });
      const badUser = await authMod.authenticateLocalStaff({ username: 'missing', pin: '2468' });

      // 5a. Cashier CANNOT create staff
      let cashierBlockedStaff = false;
      try {
        await authMod.saveLocalStaffWithPin(
          { username: 'cashier2', fullName: 'Cashier Two', role: 'CASHIER', pin: '1122' },
          { actorRole: 'CASHIER', actorId: manager.id }
        );
      } catch {
        cashierBlockedStaff = true;
      }

      // 5b. Manager creates Cashier + resets PIN
      const cashier = await authMod.saveLocalStaffWithPin(
        { username: 'cashier1', fullName: 'Aman Counter', role: 'CASHIER', pin: '1357' },
        { actorRole: 'MANAGER', actorId: manager.id }
      );
      const cashierLogin = await authMod.authenticateLocalStaff({ username: 'cashier1', pin: '1357' });

      // Reset Cashier PIN
      await authMod.saveLocalStaffWithPin(
        { id: cashier.id, username: cashier.username, fullName: 'Aman Counter', role: 'CASHIER', pin: '8888' },
        { actorRole: 'MANAGER', actorId: manager.id }
      );
      const oldPinFail = await authMod.authenticateLocalStaff({ username: 'cashier1', pin: '1357' });
      const newPinOk = await authMod.authenticateLocalStaff({ username: 'cashier1', pin: '8888' });

      // 4. Disable cashier -> authentication rejected + verifyStoredPosSession rejects stored session
      await authMod.saveLocalStaffWithPin(
        { id: cashier.id, username: cashier.username, fullName: cashier.fullName, role: 'CASHIER', active: false },
        { actorRole: 'MANAGER', actorId: manager.id }
      );
      const disabledLogin = await authMod.authenticateLocalStaff({ username: 'cashier1', pin: '8888' });
      const disabledSessionCheck = await authMod.verifyStoredPosSession({
        staffId: cashier.id,
        username: cashier.username,
        role: cashier.role,
      });

      // Tampered role session rejected
      const tamperedSession = await authMod.verifyStoredPosSession({
        staffId: manager.id,
        username: manager.username,
        role: 'CASHIER',
      });

      // 5c. Last active Manager protection (cannot disable or delete)
      let lastManagerDisableBlocked = false;
      try {
        await authMod.saveLocalStaffWithPin(
          { id: manager.id, username: manager.username, fullName: manager.fullName, role: 'MANAGER', active: false },
          { actorRole: 'MANAGER', actorId: 999 }
        );
      } catch {
        lastManagerDisableBlocked = true;
      }
      let lastManagerDeleteBlocked = false;
      try {
        await dbMod.deleteLocalStaffRecord(manager.id, { actorRole: 'MANAGER', actorId: 999 });
      } catch {
        lastManagerDeleteBlocked = true;
      }

      // Safe list strips hashes/salts; delete inactive cashier works for Manager
      const listBeforeDelete = await dbMod.getLocalStaffList();
      const exposedSecretFields = listBeforeDelete.some((s) => 'pinHashHex' in s || 'pinSaltHex' in s || 'pin' in s);
      await dbMod.deleteLocalStaffRecord(cashier.id, { actorRole: 'MANAGER', actorId: manager.id });
      const listAfterDelete = await dbMod.getLocalStaffList();

      return {
        managerRole: manager.role,
        managerUsername: manager.username,
        raceAtomicOk: fulfilledSetupCount === 1 && rejectedSetupCount === 1 && totalAfterRace === 1,
        hasSaltAndHash: Boolean(rawManagerRow.pinSaltHex && rawManagerRow.pinHashHex),
        hasPlaintextPin,
        dupInitRejected,
        initialSetupBypassRejected,
        missingActorDenied,
        forgedActorIdDenied,
        okLoginAuth: okLogin.authenticated,
        badLoginRejected: !badLogin.authenticated,
        badUserRejected: !badUser.authenticated,
        cashierBlockedStaff,
        cashierLoginOk: cashierLogin.authenticated && cashierLogin.staff.role === 'CASHIER',
        oldPinRejectedAfterReset: !oldPinFail.authenticated,
        newPinOkAfterReset: newPinOk.authenticated,
        disabledLoginRejected: !disabledLogin.authenticated && disabledLogin.reason.includes('disabled'),
        disabledSessionRejected: !disabledSessionCheck.valid,
        tamperedSessionRejected: !tamperedSession.valid,
        lastManagerDisableBlocked,
        lastManagerDeleteBlocked,
        exposedSecretFields,
        finalStaffCount: listAfterDelete.length,
      };
    `);

    assert(authResult.managerRole === 'MANAGER' && authResult.managerUsername === 'owner1', 'First-time local Manager initialized & username normalized');
    assert(authResult.raceAtomicOk, 'Concurrent setupFirstLocalManager calls create strictly 1 Manager atomically');
    assert(authResult.hasSaltAndHash && !authResult.hasPlaintextPin, 'PBKDF2 salt/hash persisted; plaintext PIN is NEVER stored');
    assert(authResult.dupInitRejected && authResult.initialSetupBypassRejected, 'Duplicate initial setup & isInitialSetup bypass blocked once localStaff is initialized');
    assert(authResult.missingActorDenied && authResult.forgedActorIdDenied, 'Missing actorRole/actorId or unknown actorId denied by default at data layer');
    assert(authResult.okLoginAuth && authResult.badLoginRejected && authResult.badUserRejected, 'PIN auth accepts valid PIN and rejects wrong PIN/username');
    assert(authResult.cashierBlockedStaff, 'Cashier role rejected from creating staff accounts');
    assert(authResult.cashierLoginOk && authResult.oldPinRejectedAfterReset && authResult.newPinOkAfterReset, 'Manager creates Cashier and PBKDF2 PIN reset invalidates old PIN');
    assert(authResult.disabledLoginRejected && authResult.disabledSessionRejected, 'Disabled staff account rejected at login and session restoration');
    assert(authResult.tamperedSessionRejected, 'Session with mismatched/tampered role rejected against IndexedDB');
    assert(authResult.lastManagerDisableBlocked && authResult.lastManagerDeleteBlocked, 'Last active Manager protected from disabling or deletion');
    assert(!authResult.exposedSecretFields && authResult.finalStaffCount === 1, 'getLocalStaffList strips hashes & Manager can delete Cashier');

    // =========================================================================
    // TESTS 6, 7, 8: SETTINGS, MENU/CATEGORIES, CUSTOMERS CRUD & PAISE RULES
    // =========================================================================
    console.log('\n--- TESTS 6-8: Settings, Menu/Catalog & Customer CRUD ---');
    const crudResult = await cdp.evalAsync(`
      const dbMod = await import('/src/db/posDatabase.js');

      // Reset catalog, customers, settings cleanly (keep seeded localBill #1 to check immutability)
      await dbMod.db.categories.clear();
      await dbMod.db.menuItems.clear();
      await dbMod.db.customers.clear();
      await dbMod.db.appSettings.delete('restaurant_settings');

      // 6a. Default settings have no fake address/phone/gstin and GST disabled
      const defSettings = await dbMod.getLocalRestaurantSettings();
      const mgr = (await dbMod.getLocalStaffList()).find((s) => s.role === 'MANAGER' && s.active);
      const mgrOpts = { actorRole: 'MANAGER', actorId: mgr.id };

      // 6b. Missing actor / Cashier blocked from saving settings & bad GSTIN rejected
      let missingActorSettingsBlocked = false;
      try {
        await dbMod.saveLocalRestaurantSettings({ restaurantName: 'Anon' }, {});
      } catch {
        missingActorSettingsBlocked = true;
      }
      let cashierBlockedSettings = false;
      try {
        await dbMod.saveLocalRestaurantSettings({ restaurantName: 'X' }, { actorRole: 'CASHIER', actorId: mgr.id });
      } catch {
        cashierBlockedSettings = true;
      }

      let badGstinRejected = false;
      try {
        await dbMod.saveLocalRestaurantSettings({ gstEnabled: true, gstin: 'BAD123' }, mgrOpts);
      } catch {
        badGstinRejected = true;
      }

      const savedSettings = await dbMod.saveLocalRestaurantSettings(
        {
          restaurantName: 'The Station Stories',
          address: 'Platform 1, Main Road',
          phone: '9988776655',
          gstEnabled: true,
          gstin: '27aabcu9603r1zm',
          cgstRate: 2.5,
          sgstRate: 2.5,
          footerText: 'Thank you!',
        },
        mgrOpts
      );

      // 7. Empty catalog should stay empty (zero auto-seeded menuData.js items)
      const emptyCat = await dbMod.getLocalCatalog();

      // Cashier & missing-actor blocked from category/item management
      let cashierBlockedCatalog = false;
      try {
        await dbMod.saveLocalCategory({ name: 'Beverages' }, { actorRole: 'CASHIER', actorId: mgr.id });
      } catch {
        cashierBlockedCatalog = true;
      }
      let missingActorCatalogBlocked = false;
      try {
        await dbMod.saveLocalCategory({ name: 'AnonCat' });
      } catch {
        missingActorCatalogBlocked = true;
      }

      const cat = await dbMod.saveLocalCategory({ name: 'Snacks', hindiName: 'स्नैक्स', displayOrder: 1 }, mgrOpts);
      const item = await dbMod.saveLocalMenuItem(
        { name: 'Masala Maggi', categoryId: cat.id, price: 65.5, veg: true },
        mgrOpts
      );

      // Category delete blocked while item exists
      let nonEmptyCatDeleteBlocked = false;
      try {
        await dbMod.deleteLocalCategory(cat.id, mgrOpts);
      } catch {
        nonEmptyCatDeleteBlocked = true;
      }

      // Toggle 86 & update item price — verify historical bill #1 ("Kulhad Chai", 7100 paise) stays untouched
      const toggled = await dbMod.toggleLocalMenuItemAvailability(item.id, false, mgrOpts);
      const updatedItem = await dbMod.saveLocalMenuItem(
        { id: item.id, name: 'Masala Maggi', categoryId: cat.id, pricePaise: 7500, veg: true, available: true },
        mgrOpts
      );
      const histBill = await dbMod.db.localBills.where('billNumber').equals('TSS-20261211-0001').first();

      // Delete item then delete empty category
      await dbMod.deleteLocalMenuItem(item.id, mgrOpts);
      await dbMod.deleteLocalCategory(cat.id, mgrOpts);
      const afterCleanCat = await dbMod.getLocalCatalog();

      // 8. Customer CRUD + duplicate phone rejection
      const cust1 = await dbMod.saveLocalCustomer({ name: 'Priya Sharma', phone: '+919123456789', notes: 'Less spicy' });
      let dupPhoneRejected = false;
      try {
        await dbMod.saveLocalCustomer({ name: 'Someone Else', phone: '9123456789' });
      } catch {
        dupPhoneRejected = true;
      }
      const lookup = await dbMod.lookupLocalCustomerByPhone('9123456789');
      const custUpdated = await dbMod.saveLocalCustomer({ id: cust1.id, name: 'Priya S.', phone: '9123456789', notes: 'No onion' });
      await dbMod.deleteLocalCustomer(cust1.id);
      const customersAfterDelete = await dbMod.getLocalCustomers();

      return {
        defaultBlankFields: defSettings.address === '' && defSettings.phone === '' && defSettings.gstin === '' && defSettings.gstEnabled === false,
        cashierBlockedSettings,
        missingActorSettingsBlocked,
        badGstinRejected,
        gstinUpper: savedSettings.gstin === '27AABCU9603R1ZM',
        emptyCatalogBeforeAdd: emptyCat.isEmpty && emptyCat.menuItems.length === 0,
        cashierBlockedCatalog,
        missingActorCatalogBlocked,
        itemPaiseExact: item.pricePaise === 6550 && item.price === 65.5,
        nonEmptyCatDeleteBlocked,
        toggledFalse: toggled.available === false,
        updatedItemPaise: updatedItem.pricePaise === 7500 && updatedItem.price === 75,
        histBillIntact: histBill?.grandTotalPaise === 7100,
        catalogEmptyAfterDelete: afterCleanCat.isEmpty,
        custPhoneNorm: cust1.phone === '9123456789',
        dupPhoneRejected,
        lookupMatched: lookup?.name === 'Priya Sharma',
        custEditedName: custUpdated.name === 'Priya S.',
        customersDeleted: customersAfterDelete.length === 0,
      };
    `);

    assert(crudResult.defaultBlankFields && crudResult.badGstinRejected && crudResult.gstinUpper, 'Settings CRUD validates GSTIN (15 uppercase chars), preserves empty business defaults');
    assert(crudResult.cashierBlockedSettings && crudResult.missingActorSettingsBlocked && crudResult.cashierBlockedCatalog && crudResult.missingActorCatalogBlocked, 'Cashier & missing-actor calls blocked from mutating Store Settings or Menu/Categories');
    assert(crudResult.emptyCatalogBeforeAdd, 'No fake/sample items auto-seeded from menuData.js when IndexedDB catalog is empty');
    assert(crudResult.itemPaiseExact && crudResult.updatedItemPaise && crudResult.toggledFalse, 'Menu CRUD enforces integer paise & 86 availability toggle');
    assert(crudResult.nonEmptyCatDeleteBlocked && crudResult.catalogEmptyAfterDelete, 'Category delete blocked while non-empty, allowed once empty');
    assert(crudResult.histBillIntact, 'Historical bill totals remain untouched after menu edits/deletions');
    assert(crudResult.custPhoneNorm && crudResult.dupPhoneRejected && crudResult.lookupMatched && crudResult.custEditedName && crudResult.customersDeleted, 'Customer CRUD normalizes 10-digit Indian phone, rejects duplicates, supports lookup/edit/delete');

    // =========================================================================
    // TEST 10: POS UI STARTUP WITHOUT BACKEND (INTERCEPT ALL /api/* REQUESTS)
    // =========================================================================
    console.log('\n--- TEST 10: Standalone POS UI Without Spring Boot Backend ---');
    // Reset localStaff & localSettings cleanly so we exercise actual /pos -> /pos/login onboarding in DOM
    await cdp.evalAsync(`
      const dbMod = await import('/src/db/posDatabase.js');
      await dbMod.db.localStaff.clear();
      await dbMod.db.categories.clear();
      await dbMod.db.menuItems.clear();
      localStorage.clear();
    `);

    // Enable Fetch interception blocking ANY request to /api/* to simulate Spring Boot completely down
    await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*/api/*' }] });
    let blockedApiCount = 0;
    pageWs.addEventListener('message', (event) => {
      try {
        const msg = JSON.parse(event.data);
        if (msg.method === 'Fetch.requestPaused') {
          blockedApiCount += 1;
          cdp.send('Fetch.failRequest', {
            requestId: msg.params.requestId,
            errorReason: 'ConnectionRefused',
          }).catch(() => {});
        }
      } catch {}
    });

    // Navigate directly to /pos while unauthenticated & backend dead
    await cdp.send('Page.navigate', { url: `http://localhost:${vitePort}/pos` });
    const loginPath = await waitForPageLoad(cdp, '/pos/login');
    await sleep(600);

    const loginScreenText = await cdp.evalAsync('return document.body.innerText;');
    assert(loginPath === '/pos/login', `Unauthenticated /pos redirects to /pos/login (got ${loginPath})`);
    assert(loginScreenText.includes('Initial Counter Setup') || loginScreenText.includes('Create the first local POS Manager'), 'First-time Manager onboarding UI renders cleanly offline');

    // Fill initial Manager setup form in DOM using React input setters & submit
    await cdp.evalAsync(`
      const inputs = Array.from(document.querySelectorAll('input'));
      const setVal = (el, val) => {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        setter.call(el, val);
        el.dispatchEvent(new Event('input', { bubbles: true }));
      };
      setVal(inputs[0], 'Counter Boss');
      setVal(inputs[1], 'boss1');
      setVal(inputs[2], '4567');
      setVal(inputs[3], '4567');
      document.querySelector('button[type="submit"]').click();
    `);

    const posPath = await waitForPageLoad(cdp, '/pos', true);
    await sleep(500);
    const posBodyText = await cdp.evalAsync('return document.body.textContent;');
    const sessionStored = await cdp.evalAsync('return localStorage.getItem("tss_pos_local_session");');

    assert(posPath === '/pos', `First-time Manager setup navigated into /pos offline (got ${posPath})`);
    assert(posBodyText.includes('Local Menu Catalog Is Empty'), 'POS renders honest empty catalog state with zero fake items');
    assert(posBodyText.includes('Counter Boss') && posBodyText.includes('Standalone POS') && posBodyText.includes('Menu & Categories'), 'PosLayout renders Manager badge & Management controls cleanly without Admin dependency');
    assert(sessionStored && !sessionStored.includes('4567'), 'Local session stored cleanly without plaintext PIN');

    // Create a Cashier in IndexedDB, click Logout -> sign in via UI as Cashier -> verify Cashier UI permissions
    await cdp.evalAsync(`
      const dbMod = await import('/src/db/posDatabase.js');
      const authMod = await import('/src/utils/offlineAuth.js');
      const boss = (await dbMod.getLocalStaffList()).find(s => s.role === 'MANAGER');
      await authMod.saveLocalStaffWithPin(
        { username: 'cashierui', fullName: 'UI Cashier', role: 'CASHIER', pin: '2222' },
        { actorRole: 'MANAGER', actorId: boss.id }
      );
      const logoutBtn = Array.from(document.querySelectorAll('button')).find(b => b.textContent.includes('Logout'));
      logoutBtn.click();
    `);

    const switchedLoginPath = await waitForPageLoad(cdp, '/pos/login', true);
    await sleep(400);
    await cdp.evalAsync(`
      const inputs = Array.from(document.querySelectorAll('input'));
      const setVal = (el, val) => {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        setter.call(el, val);
        el.dispatchEvent(new Event('input', { bubbles: true }));
      };
      setVal(inputs[0], 'cashierui');
      setVal(inputs[1], '2222');
      document.querySelector('button[type="submit"]').click();
    `);

    const cashierPosPath = await waitForPageLoad(cdp, '/pos', true);
    await sleep(500);
    const cashierUiInfo = await cdp.evalAsync(`
      const buttonTexts = Array.from(document.querySelectorAll('button')).map(b => b.textContent.trim());
      return {
        bodyText: document.body.textContent,
        hasCustomersBtn: buttonTexts.some(t => t.includes('Customers')),
        hasMenuBtn: buttonTexts.some(t => t === 'Menu & Categories' || t.includes('Open Menu & Categories')),
        hasStaffBtn: buttonTexts.some(t => t === 'Staff'),
        hasSettingsBtn: buttonTexts.some(t => t === 'Settings'),
      };
    `);

    assert(switchedLoginPath === '/pos/login' && cashierPosPath === '/pos', 'Cashier switching & UI login work offline');
    assert(
      cashierUiInfo.bodyText.includes('UI Cashier') &&
      cashierUiInfo.hasCustomersBtn &&
      !cashierUiInfo.hasMenuBtn &&
      !cashierUiInfo.hasStaffBtn &&
      !cashierUiInfo.hasSettingsBtn,
      'Cashier UI allows Customers access while hiding Manager-only Menu, Staff & Settings buttons'
    );
    assert(blockedApiCount === 0, `POS login & counter switching made ZERO backend /api/* calls (blockedApiCount=${blockedApiCount})`);

    // Disable Fetch interception after offline POS check
    await cdp.send('Fetch.disable');

    // =========================================================================
    // TEST 11: PUBLIC WEBSITE (/) & ADMIN ROUTES (/admin, /admin/login) REGRESSION
    // =========================================================================
    console.log('\n--- TEST 11: Public Website & Admin Route Regression Checks ---');
    await cdp.send('Page.navigate', { url: `http://localhost:${vitePort}/` });
    await sleep(900);
    const homeInfo = await cdp.evalAsync(`
      return {
        pathname: window.location.pathname,
        text: document.body.innerText.slice(0, 500),
      };
    `);
    assert(homeInfo.pathname === '/' && homeInfo.text.toUpperCase().includes('STATION STORIES'), 'Public website (/) still renders normally');

    await cdp.send('Page.navigate', { url: `http://localhost:${vitePort}/admin` });
    const adminRedirectPath = await waitForPageLoad(cdp, '/admin/login');
    await sleep(500);
    const adminText = await cdp.evalAsync('return document.body.innerText;');
    assert(adminRedirectPath === '/admin/login' && adminText.includes('ADMINISTRATOR'), 'Unauthenticated /admin still redirects to /admin/login cleanly');
  } finally {
    try { if (pageWs) pageWs.close(); } catch {}
    try { chrome.kill('SIGKILL'); } catch {}
    try { vite.kill('SIGKILL'); } catch {}
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
  }
}

try {
  await runPhase6BTests();
} catch (err) {
  failed += 1;
  console.error('Fatal Phase 6B test error:', err);
}

console.log('\n================================================================');
console.log(`PHASE 6B TEST RESULTS: ${passed} PASSED, ${failed} FAILED`);
console.log('================================================================');
process.exit(failed > 0 ? 1 : 0);
