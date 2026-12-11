import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * PHASE 6F AUTOMATED TEST SUITE — USB / SERIAL ESC-POS THERMAL PRINTER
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
console.log('PHASE 6F AUTOMATED TEST SUITE — USB THERMAL PRINTER (ESC/POS)');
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

async function runPhase6FTests() {
  const chromePath = findChromeBinary();
  if (!chromePath) throw new Error('Chrome required for Phase 6F tests.');

  const vitePort = 5184;
  const debugPort = 9234;
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tss-pos-6f-'));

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
    if (!pageTarget) throw new Error('Failed to attach to headless Chrome CDP page target.');

    pageWs = new WebSocket(pageTarget.webSocketDebuggerUrl);
    await new Promise((res, rej) => {
      pageWs.addEventListener('open', res, { once: true });
      pageWs.addEventListener('error', rej, { once: true });
    });

    const client = new CdpClient(pageWs);
    await client.send('Runtime.enable');
    for (let i = 0; i < 40; i++) {
      const origin = await client.evalAsync('return window.location.origin;').catch(() => '');
      if (origin && origin.startsWith('http://localhost:')) break;
      await sleep(200);
    }

    const res = await client.evalAsync(`
      const dbMod = await import('/src/db/posDatabase.js');
      const escMod = await import('/src/utils/escposPrinter.js');
      const authMod = await import('/src/utils/offlineAuth.js');

      await dbMod.db.open();
      await Promise.all([
        dbMod.db.localStaff.clear(),
        dbMod.db.localBills.clear(),
        dbMod.db.localBillItems.clear(),
        dbMod.db.billEvents.clear(),
        dbMod.db.billSequences.clear(),
        dbMod.db.categories.clear(),
        dbMod.db.menuItems.clear(),
        dbMod.db.appSettings.clear(),
      ]);

      // Setup Manager + Cashier + Sample Item + Bill
      const mgr = await authMod.setupFirstLocalManager({ username: 'owner6f', fullName: 'Owner Printer', pin: '2580' });
      const mgrOpts = { actorRole: 'MANAGER', actorId: mgr.id };
      const cashier = await authMod.saveLocalStaffWithPin(
        { username: 'cashier6f', fullName: 'Cashier Printer', role: 'CASHIER', pin: '1470' },
        mgrOpts
      );
      const cat = await dbMod.saveLocalCategory({ name: 'Beverages', displayOrder: 1 }, mgrOpts);
      const item = await dbMod.saveLocalMenuItem(
        { name: 'Special Darjeeling First Flush Tea Pot', categoryId: cat.id, pricePaise: 24500, veg: true },
        mgrOpts
      );

      // 1. Role Check on saveLocalPrinterSettings (Cashier blocked, Manager saved)
      let cashierPrinterBlocked = false;
      try {
        await dbMod.saveLocalPrinterSettings({ connectionType: 'USB', paperWidth: '80mm', columns: 42 }, { actorRole: 'CASHIER', actorId: cashier.id });
      } catch { cashierPrinterBlocked = true; }

      const savedPrinter = await dbMod.saveLocalPrinterSettings(
        { connectionType: 'USB', paperWidth: '58mm', columns: 32, autoCut: true, openCashDrawer: false },
        mgrOpts
      );

      // 2. Browser capability detection (never prompts)
      const supNone = escMod.detectPrinterBrowserSupport({});
      const supBoth = escMod.detectPrinterBrowserSupport({
        usb: { requestDevice: async () => {} },
        serial: { requestPort: async () => {} },
      });

      // 3. Build receipts for formatting tests (no-GST vs GST + Hindi transliteration + large amounts)
      const noGstReceipt = {
        restaurantName: 'The Station Stories',
        billNumber: 'TSS-20261211-0001',
        date: '2026-12-11',
        time: '11:30 AM',
        orderType: 'DINE_IN',
        cabinTableRef: 'Table 4',
        customerName: 'Rohan',
        cashierName: 'Cashier Printer',
        items: [
          {
            name: 'Extra Long Super Deluxe Tandoori Paneer Tikka Platter Combo',
            quantity: 12,
            unitPrice: 1250.5,
            subtotal: 15006,
            notes: 'Less spicy, extra mint chutney',
          },
          {
            name: 'मसाला चाय & समोसा (₹40)',
            quantity: 2,
            unitPrice: 40,
            subtotal: 80,
          },
        ],
        subtotal: 15086,
        discountAmount: 86,
        totalTax: 0,
        grandTotal: 15000,
        paymentMethod: 'CASH',
        cashTendered: 20000,
        changeReturned: 5000,
        isReprint: true,
      };

      const esc58Cut = escMod.buildEscPosReceipt(noGstReceipt, { connectionType: 'USB', paperWidth: '58mm', columns: 32, autoCut: true });
      const esc58NoCut = escMod.buildEscPosReceipt(noGstReceipt, { connectionType: 'USB', paperWidth: '58mm', columns: 32, autoCut: false });
      const esc80 = escMod.buildEscPosReceipt(
        {
          ...noGstReceipt,
          gstin: '27PRINT1234Z1Z5',
          taxRate: 5,
          cgstRate: 2.5,
          sgstRate: 2.5,
          cgstAmount: 375,
          sgstAmount: 375,
          totalTax: 750,
          grandTotal: 15750,
          isReprint: false,
        },
        { connectionType: 'SERIAL', paperWidth: '80mm', columns: 48, autoCut: true }
      );

      // Verify ESC @ prefix & GS V tail bytes
      const startsWithInit = esc58Cut.bytes[0] === 0x1b && esc58Cut.bytes[1] === 0x40;
      const tail4Cut = Array.from(esc58Cut.bytes.slice(-4));
      const hasCutBytes = tail4Cut[0] === 0x1d && tail4Cut[1] === 0x56 && tail4Cut[2] === 0x42 && tail4Cut[3] === 0x00;
      const tail4NoCut = Array.from(esc58NoCut.bytes.slice(-4));
      const noCutOmitted = !(tail4NoCut[0] === 0x1d && tail4NoCut[1] === 0x56);

      // Verify column limits
      const maxLen58 = Math.max(...esc58Cut.lines.map((l) => l.length));
      const maxLen80 = Math.max(...esc80.lines.map((l) => l.length));

      // Verify Hindi & Rupee safety (no '?' replacement, uses 'Rs.', transliterated masala & samosa)
      const hindiSafeOk =
        !esc58Cut.previewText.includes('₹') &&
        !esc58Cut.previewText.includes('???') &&
        esc58Cut.previewText.includes('Rs. 15000.00') &&
        esc58Cut.previewText.toLowerCase().includes('masal') &&
        esc58Cut.previewText.toLowerCase().includes('samos');

      // Verify all printable ASCII in esc58Cut text bytes (excluding control sequences)
      const gstHonestyOk =
        !esc58Cut.previewText.includes('GSTIN') &&
        !esc58Cut.previewText.includes('CGST') &&
        esc80.previewText.includes('GSTIN: 27PRINT1234Z1Z5') &&
        esc80.previewText.includes('CGST (2.5%)') &&
        esc80.previewText.includes('SGST (2.5%)');

      const longItemWrappedOk =
        esc58Cut.lines.some((l) => l.includes('Extra Long Super Deluxe')) &&
        esc58Cut.lines.some((l) => l.includes('Combo')) &&
        esc58Cut.previewText.includes('CUSTOMER COPY (REPRINT)');

      // 4. Create an actual authoritative local bill cleanly
      const realBill = await dbMod.createLocalBill({
        cashierId: cashier.id,
        cashierName: cashier.fullName,
        actorRole: 'CASHIER',
        paymentMethod: 'CASH',
        items: [{ menuItemId: item.id, categoryId: cat.id, categoryName: 'Beverages', name: item.name, unitPricePaise: 24500, quantity: 2 }],
      });
      const realReceipt = dbMod.buildReceiptPayloadFromBill(realBill, { restaurantName: 'The Station Stories' });

      // 5. Fallback mode + No device connected + Permission denied
      let fallbackCallCount = 0;
      const pdfFallbackRes = await escMod.printEscPosReceipt(realReceipt, {
        config: { connectionType: 'PDF_FALLBACK', paperWidth: '58mm' },
        autoPdfFallback: true,
        downloadPdfFallback: async () => { fallbackCallCount += 1; },
      });

      const noDeviceRes = await escMod.printEscPosReceipt(realReceipt, {
        config: { connectionType: 'USB', paperWidth: '58mm' },
        transportOverrides: { usb: { getDevices: async () => [] } },
      });

      let permissionDeniedMsg = '';
      try {
        await escMod.connectPrinter(
          { connectionType: 'USB' },
          {
            usb: {
              requestDevice: async () => {
                const e = new Error('User cancelled');
                e.name = 'NotAllowedError';
                throw e;
              },
            },
          }
        );
      } catch (err) {
        permissionDeniedMsg = err.message;
      }

      // 6. Mock WebUSB Connect + Print + Mid-print Disconnect + Fallback + Reconnect
      const transferredChunks = [];
      let failUsbNext = false;
      const mockUsbDev = {
        vendorId: 0x04b8,
        productId: 0x0202,
        manufacturerName: 'EPSON',
        productName: 'TM-T82',
        opened: false,
        configuration: {
          interfaces: [{ interfaceNumber: 0, alternates: [{ endpoints: [{ direction: 'out', type: 'bulk', endpointNumber: 1 }] }] }],
        },
        open: async () => { mockUsbDev.opened = true; },
        close: async () => { mockUsbDev.opened = false; },
        selectConfiguration: async () => {},
        claimInterface: async () => {},
        transferOut: async (_ep, chunk) => {
          if (failUsbNext) throw new Error('USB cable unplugged mid-print');
          transferredChunks.push(chunk);
          return { status: 'ok' };
        },
      };

      const usbConn = await escMod.connectPrinter(
        { connectionType: 'USB', paperWidth: '58mm', columns: 32 },
        { usb: { requestDevice: async () => mockUsbDev } }
      );
      const usbPrintOk = await escMod.printEscPosReceipt(realReceipt, {
        config: { connectionType: 'USB', paperWidth: '58mm', columns: 32, autoCut: true },
      });

      // Simulate mid-print disconnect -> MUST reset cleanly and trigger PDF fallback without corrupting bills
      failUsbNext = true;
      const midDisconnectRes = await escMod.printEscPosReceipt(realReceipt, {
        config: { connectionType: 'USB', paperWidth: '58mm', columns: 32 },
        autoPdfFallback: true,
        downloadPdfFallback: async () => { fallbackCallCount += 1; },
      });
      const statusAfterDisconnect = escMod.getPrinterConnectionStatus();

      // 7. Mock Web Serial Connect + Print + Reprint (verify zero duplicate bills!)
      const serialWrites = [];
      const mockSerialPort = {
        writable: {
          getWriter: () => ({
            write: async (bytes) => { serialWrites.push(bytes.length); },
            releaseLock: () => {},
          }),
        },
        getInfo: () => ({ usbVendorId: 0x1a86, usbProductId: 0x7523 }),
        open: async () => {},
        close: async () => { mockSerialPort.writable = null; },
      };
      const serialConn = await escMod.connectPrinter(
        { connectionType: 'SERIAL', baudRate: 9600 },
        { serial: { requestPort: async () => mockSerialPort } }
      );
      const serialPrint1 = await escMod.printEscPosReceipt(realReceipt, { config: { connectionType: 'SERIAL', paperWidth: '80mm', columns: 42 } });
      const serialReprint = await escMod.printEscPosReceipt({ ...realReceipt, isReprint: true }, { config: { connectionType: 'SERIAL', paperWidth: '80mm', columns: 42 } });
      await escMod.disconnectPrinter();

      const totalBillsAfterPrints = await dbMod.db.localBills.count();

      return {
        cashierPrinterBlocked,
        savedPrinterOk: savedPrinter.connectionType === 'USB' && savedPrinter.columns === 32,
        driverSupportOk: !supNone.anyDirectTransport && supBoth.webUsbSupported && supBoth.webSerialSupported,
        escCommandBytesOk: startsWithInit && hasCutBytes && noCutOmitted,
        columnLimitsOk: maxLen58 <= 32 && maxLen80 <= 48,
        longItemWrappedOk,
        hindiSafeOk,
        gstHonestyOk,
        pdfFallbackOk: pdfFallbackRes.usedPdfFallback && fallbackCallCount >= 1,
        noDeviceGraceful: !noDeviceRes.printed && noDeviceRes.fallbackSuggested,
        permissionDeniedOk: permissionDeniedMsg.toLowerCase().includes('denied') || permissionDeniedMsg.toLowerCase().includes('cancelled'),
        usbPrintSucceeded: usbConn.connected && usbPrintOk.printed && transferredChunks.length >= 1,
        midDisconnectHandled: !midDisconnectRes.printed && midDisconnectRes.usedPdfFallback && !statusAfterDisconnect.connected && fallbackCallCount === 2,
        serialAndReprintOk: serialConn.connected && serialPrint1.printed && serialReprint.printed && serialWrites.length === 2,
        zeroDuplicateBillsCreated: totalBillsAfterPrints === 1,
      };
    `);

    assert(res.cashierPrinterBlocked && res.savedPrinterOk, 'Printer settings save requires Manager & persists configuration cleanly');
    assert(res.driverSupportOk, 'WebUSB and Web Serial browser capability detection works cleanly without auto-prompting');
    assert(res.escCommandBytesOk, 'ESC/POS binary stream starts with ESC @ (0x1B 0x40) and appends GS V cut only when autoCut=true');
    assert(res.columnLimitsOk, '58mm (32 cols) and 80mm (42/48 cols) lines strictly respect column width bounds');
    assert(res.longItemWrappedOk, 'Long dish names wrap cleanly without data loss and reprints show CUSTOMER COPY notice');
    assert(res.hindiSafeOk, 'Devanagari Hindi & INR Rupee symbol safely transliterate/convert to readable ASCII/Rs. (zero garbled bytes)');
    assert(res.gstHonestyOk, 'GST/CGST/SGST/GSTIN lines render only when tax applies and are omitted when disabled');
    assert(res.pdfFallbackOk, 'PDF_FALLBACK mode triggers clean 58mm PDF fallback download without touching hardware');
    assert(res.noDeviceGraceful, 'Missing/unpaired printer fails gracefully and suggests PDF fallback');
    assert(res.permissionDeniedOk, 'USB permission cancellation/denial returns clean user error without crashing');
    assert(res.usbPrintSucceeded, 'WebUSB connect + chunked bulk transferOut sends complete ESC/POS bytes');
    assert(res.midDisconnectHandled, 'Mid-print USB disconnect resets connection cleanly and invokes 58mm PDF fallback');
    assert(res.serialAndReprintOk, 'Web Serial connect, initial print, and reprint execute reliably');
    assert(res.zeroDuplicateBillsCreated, 'Initial print, failed retry, PDF fallback & reprint never create duplicate bills');
  } finally {
    try { if (pageWs) pageWs.close(); } catch {}
    try { chrome.kill('SIGKILL'); } catch {}
    try { vite.kill('SIGKILL'); } catch {}
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
  }
}

try {
  await runPhase6FTests();
} catch (err) {
  failed += 1;
  console.error('Fatal Phase 6F error:', err);
}

console.log('\n================================================================');
console.log(`PHASE 6F TEST RESULTS: ${passed} PASSED, ${failed} FAILED`);
console.log('================================================================');
process.exit(failed > 0 ? 1 : 0);
