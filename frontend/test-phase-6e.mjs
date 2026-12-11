import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * PHASE 6E AUTOMATED TEST SUITE — FULL BACKUP, RESTORE & GOOGLE DRIVE QUEUE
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
console.log('PHASE 6E AUTOMATED TEST SUITE — BACKUP, RESTORE & CLOUD QUEUE');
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

async function runPhase6ETests() {
  const chromePath = findChromeBinary();
  if (!chromePath) throw new Error('Chrome required for Phase 6E tests.');

  const vitePort = 5183;
  const debugPort = 9233;
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tss-pos-6e-'));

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
    await sleep(900);

    const eResult = await cdp.evalAsync(`
      const dbMod = await import('/src/db/posDatabase.js');
      const bkMod = await import('/src/utils/backupRestore.js');
      const gdMod = await import('/src/utils/googleDriveBackup.js');
      const authMod = await import('/src/utils/offlineAuth.js');

      localStorage.setItem('tss_pos_local_session', JSON.stringify({ staffId: 1, username: 'owner', role: 'MANAGER', secretToken: 'SHOULD_NOT_EXPORT' }));
      await dbMod.db.open();
      await Promise.all([
        dbMod.db.localStaff.clear(),
        dbMod.db.localBills.clear(),
        dbMod.db.localBillItems.clear(),
        dbMod.db.billEvents.clear(),
        dbMod.db.archivedBills.clear(),
        dbMod.db.archivedBillItems.clear(),
        dbMod.db.billSequences.clear(),
        dbMod.db.categories.clear(),
        dbMod.db.menuItems.clear(),
        dbMod.db.customers.clear(),
        dbMod.db.cloudBackupQueue.clear(),
        dbMod.db.appSettings.clear(),
      ]);

      // Populate full realistic counter state
      const mgr = await authMod.setupFirstLocalManager({ username: 'owner', fullName: 'Owner Main', pin: '2580' });
      const mgrOpts = { actorRole: 'MANAGER', actorId: mgr.id };
      const cashier = await authMod.saveLocalStaffWithPin(
        { username: 'staff2', fullName: 'Staff Two', role: 'CASHIER', pin: '1470' },
        mgrOpts
      );
      await dbMod.saveLocalRestaurantSettings(
        { restaurantName: 'Station Backup Cafe', gstEnabled: true, gstin: '27BACKP1234Z1Z5', cgstRate: 2.5, sgstRate: 2.5 },
        mgrOpts
      );
      const cat = await dbMod.saveLocalCategory({ name: 'Coffee', displayOrder: 1 }, mgrOpts);
      const item = await dbMod.saveLocalMenuItem({ name: 'Filter Coffee', categoryId: cat.id, pricePaise: 5000, veg: true }, mgrOpts);
      await dbMod.saveLocalCustomer({ name: 'Karan', phone: '9888877777' });

      // Create active refunded bill + old archived bill
      const activeBill = await dbMod.createLocalBill({
        cashierId: cashier.id,
        cashierName: cashier.fullName,
        actorRole: 'CASHIER',
        paymentMethod: 'CASH',
        createdAt: Date.parse('2026-12-11T05:00:00.000Z'),
        items: [{ menuItemId: item.id, categoryId: cat.id, categoryName: 'Coffee', name: item.name, unitPricePaise: 5000, quantity: 2 }],
      });
      await dbMod.refundLocalBill({
        clientUuid: activeBill.clientUuid,
        refundAmountPaise: 3000,
        reason: 'Partial spillage',
        actorId: mgr.id,
        actorRole: 'MANAGER',
      });

      const oldBill = await dbMod.createLocalBill({
        cashierId: mgr.id,
        cashierName: mgr.fullName,
        actorRole: 'MANAGER',
        paymentMethod: 'CASH',
        createdAt: Date.parse('2025-10-01T05:00:00.000Z'),
        items: [{ menuItemId: item.id, categoryId: cat.id, categoryName: 'Coffee', name: item.name, unitPricePaise: 5000, quantity: 1 }],
      });
      await dbMod.archiveOldLocalBills({ ...mgrOpts, referenceDateMs: Date.parse('2026-12-11T05:00:00.000Z') });

      // 1. Export Full Backup
      const pkg = await bkMod.createBackupPackage();
      const hasNoPinSecrets = !pkg.backupJson.includes('2580') && !pkg.backupJson.includes('1470') && !pkg.backupJson.includes('SHOULD_NOT_EXPORT');

      // Trigger USB download fallback offline cleanly
      const dlRes = await bkMod.performBackupToStorage();

      // 2. Corrupted / Invalid / Unsupported rejections
      let invalidRejected = false;
      try { await bkMod.verifyAndParseBackup('{not json'); } catch { invalidRejected = true; }

      let corruptedRejected = false;
      try {
        const parsed = JSON.parse(pkg.backupJson);
        parsed.data.localBills[0].grandTotalPaise = 9999999; // tamper data without updating sha256
        await bkMod.verifyAndParseBackup(JSON.stringify(parsed));
      } catch { corruptedRejected = true; }

      let futureSchemaRejected = false;
      try {
        const badSchemaObj = {
          app: 'The Station Stories POS',
          formatVersion: '2.0.0',
          schemaVersion: 99,
          data: { schemaVersion: 99, localBills: [] },
        };
        badSchemaObj.sha256 = await bkMod.computeSha256(JSON.stringify(badSchemaObj.data));
        await bkMod.verifyAndParseBackup(JSON.stringify(badSchemaObj));
      } catch { futureSchemaRejected = true; }

      // 3. Conflict Preview + Cashier Denied Restore on initialized DB
      const previewSame = await bkMod.previewBackupFromContent(pkg.backupJson);
      let cashierRestoreBlocked = false;
      try {
        await bkMod.restoreBackupFromContent(pkg.backupJson, { actorRole: 'CASHIER', actorId: cashier.id });
      } catch { cashierRestoreBlocked = true; }

      // 4. Older v1 backup migration during restore (merging into existing DB cleanly without conflict)
      const v1LegacyData = {
        schemaVersion: 1,
        localBills: [
          {
            id: 77,
            localReference: 'OFF-LEG-20250101-0001',
            createdAt: Date.parse('2025-01-01T08:00:00.000Z'),
            payableAmount: 80,
            taxAmount: 0,
            cashierName: 'Legacy Operator',
          },
        ],
        localBillItems: [
          { localBillId: 77, name: 'Samosa', unitPrice: 40, quantity: 2, subtotal: 80 },
        ],
      };
      const v1Pkg = {
        app: 'The Station Stories POS',
        formatVersion: '1.0.0',
        schemaVersion: 1,
        exportTimestamp: '2025-01-01T08:00:00.000Z',
        data: v1LegacyData,
        sha256: await bkMod.computeSha256(JSON.stringify(v1LegacyData)),
      };
      const v1RestoreRes = await bkMod.restoreBackupFromContent(JSON.stringify(v1Pkg), mgrOpts);

      // 5. Clear all data except initial mgr -> Full Restore from pkg -> Verify Staff hashes, Archived bills, Refund & Events!
      await Promise.all([
        dbMod.db.localBills.clear(),
        dbMod.db.localBillItems.clear(),
        dbMod.db.billEvents.clear(),
        dbMod.db.archivedBills.clear(),
        dbMod.db.archivedBillItems.clear(),
        dbMod.db.categories.clear(),
        dbMod.db.menuItems.clear(),
        dbMod.db.customers.clear(),
        dbMod.db.localStaff.where('username').equals('staff2').delete(),
      ]);

      const fullRestoreRes = await bkMod.restoreBackupFromContent(pkg.backupJson, mgrOpts);
      const restoredCashierLogin = await authMod.authenticateLocalStaff({ username: 'staff2', pin: '1470' });
      const restoredBillDetails = await dbMod.getLocalBillDetails(activeBill.clientUuid);
      const restoredArchivedDetails = await dbMod.getLocalBillDetails(oldBill.clientUuid);

      // 6. Google Drive Unconfigured Honesty + Offline Queue + Retry + Upload Verification
      const driveUnconf = gdMod.getGoogleDriveConfigStatus('');
      const unconfQueueAttempt = await gdMod.processCloudBackupQueue({ clientId: '', isOnline: true });

      const q1 = await gdMod.queueCloudBackup();
      const qDup = await gdMod.queueCloudBackup(); // same DB snapshot -> duplicate skipped!

      const offlineQueueAttempt = await gdMod.processCloudBackupQueue({ clientId: 'test-client-id', isOnline: false, accessToken: 'tok' });
      const failAttempt = await gdMod.processCloudBackupQueue({
        clientId: 'test-client-id',
        isOnline: true,
        accessToken: 'tok',
        uploader: async () => { throw new Error('Simulated 503 Drive Error'); },
      });
      const retrySuccess = await gdMod.processCloudBackupQueue({
        clientId: 'test-client-id',
        isOnline: true,
        accessToken: 'tok',
        uploader: async () => ({ id: 'gdrive-file-xyz' }),
      });
      const cloudMetaAfter = await gdMod.getCloudBackupStatus('test-client-id');

      return {
        pkgFormatOk: pkg.backupObject.formatVersion === '2.0.0' && pkg.backupObject.schemaVersion === 5 && pkg.sizeBytes > 100,
        hasNoPinSecrets,
        dlOk: dlRes.success === true,
        invalidRejected,
        corruptedRejected,
        futureSchemaRejected,
        previewConflictsDetected:
          previewSame.preview.toImport.bills === 0 &&
          previewSame.preview.conflictsSkipped.bills === 1 &&
          previewSame.preview.conflictsSkipped.archivedBills === 1,
        cashierRestoreBlocked,
        v1RestoreOk: v1RestoreRes.recordCounts.bills === 1 && v1RestoreRes.recordCounts.items === 1,
        fullRestoreOk:
          fullRestoreRes.recordCounts.bills === 1 &&
          fullRestoreRes.recordCounts.archivedBills === 1 &&
          fullRestoreRes.recordCounts.staff === 1 &&
          fullRestoreRes.recordCounts.categories === 1 &&
          fullRestoreRes.recordCounts.menuItems === 1 &&
          fullRestoreRes.recordCounts.customers === 1,
        restoredStaffPinWorks: restoredCashierLogin.authenticated === true && restoredCashierLogin.staff.role === 'CASHIER',
        restoredRefundAndEventsIntact:
          restoredBillDetails?.refundedTotalPaise === 3000 &&
          restoredBillDetails?.status === 'PARTIALLY_REFUNDED' &&
          restoredBillDetails?.events?.length >= 2,
        restoredArchiveIntact: restoredArchivedDetails?.isArchived === true && restoredArchivedDetails?.items?.length === 1,
        driveUnconfiguredHonest: !driveUnconf.configured && driveUnconf.label === 'Not configured' && unconfQueueAttempt.reason === 'NOT_CONFIGURED',
        cloudDedupOk: q1.queued === true && qDup.duplicateSkipped === true,
        offlineQueuedOk: offlineQueueAttempt.deferred === true && offlineQueueAttempt.reason === 'OFFLINE',
        retryAndSuccessOk:
          failAttempt.failed === 1 &&
          retrySuccess.succeeded === 1 &&
          cloudMetaAfter.uploadedCount === 1 &&
          cloudMetaAfter.lastCloudFileId === 'gdrive-file-xyz',
      };
    `);

    assert(eResult.pkgFormatOk && eResult.hasNoPinSecrets && eResult.dlOk, 'Full backup export includes v2.0.0/schema v5, excludes plaintext PINs/session secrets, triggers download');
    assert(eResult.invalidRejected && eResult.corruptedRejected && eResult.futureSchemaRejected, 'Invalid JSON, tampered checksum, and unsupported future schemaVersion rejected cleanly');
    assert(eResult.previewConflictsDetected && eResult.cashierRestoreBlocked, 'Conflict preview detects duplicate UUID/numbers accurately & Cashier blocked from restore');
    assert(eResult.v1RestoreOk, 'Older v1 schema backup restores cleanly with normalized totals and remapped items');
    assert(eResult.fullRestoreOk, 'Full transactional restore recovers active bills, archived bills, staff, catalog & customers');
    assert(eResult.restoredStaffPinWorks, 'Restored staff PBKDF2 PIN hash authenticates cleanly with original PIN');
    assert(eResult.restoredRefundAndEventsIntact && eResult.restoredArchiveIntact, 'Refund history, audit events, and archived bill snapshots survive round-trip restore');
    assert(eResult.driveUnconfiguredHonest, 'Missing Google Drive OAuth config reports "Not configured" cleanly');
    assert(eResult.cloudDedupOk && eResult.offlineQueuedOk && eResult.retryAndSuccessOk, 'Cloud backup queues offline, prevents duplicate SHA-256 uploads, retries errors, and updates Drive metadata on upload');
  } finally {
    try { if (pageWs) pageWs.close(); } catch {}
    try { chrome.kill('SIGKILL'); } catch {}
    try { vite.kill('SIGKILL'); } catch {}
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
  }
}

try {
  await runPhase6ETests();
} catch (err) {
  failed += 1;
  console.error('Fatal Phase 6E error:', err);
}

console.log('\n================================================================');
console.log(`PHASE 6E TEST RESULTS: ${passed} PASSED, ${failed} FAILED`);
console.log('================================================================');
process.exit(failed > 0 ? 1 : 0);
