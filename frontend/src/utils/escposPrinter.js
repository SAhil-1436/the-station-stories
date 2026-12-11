/**
 * USB / Serial ESC/POS Thermal Printer Driver & Formatter (Phase 6F)
 *
 * Non-negotiable safety rules:
 * 1. Never triggers USB/Serial permission prompts automatically on startup.
 * 2. Print failures MUST NEVER prevent, cancel, roll back, or duplicate committed bills.
 * 3. Uses safe ASCII/phonetic transliteration for Hindi/Unicode text and 'Rs.' for INR
 *    so raw single-byte thermal printers never emit corrupted characters or question marks.
 * 4. Always leaves 58mm PDF fallback available when browser/OS/printer transport is unavailable.
 */

import { getLocalPrinterSettings, normalizePrinterSettings } from '../db/posDatabase.js';

// Standard ESC/POS control sequences
export const ESC = 0x1b;
export const GS = 0x1d;
export const LF = 0x0a;

export const CMD_INIT = new Uint8Array([ESC, 0x40]); // ESC @
export const CMD_CODEPAGE_PC437 = new Uint8Array([ESC, 0x74, 0x00]); // ESC t 0
export const CMD_ALIGN_LEFT = new Uint8Array([ESC, 0x61, 0x00]);
export const CMD_ALIGN_CENTER = new Uint8Array([ESC, 0x61, 0x01]);
export const CMD_ALIGN_RIGHT = new Uint8Array([ESC, 0x61, 0x02]);
export const CMD_BOLD_ON = new Uint8Array([ESC, 0x45, 0x01]);
export const CMD_BOLD_OFF = new Uint8Array([ESC, 0x45, 0x00]);
export const CMD_DOUBLE_ON = new Uint8Array([GS, 0x21, 0x11]); // 2x width & height
export const CMD_DOUBLE_HEIGHT = new Uint8Array([GS, 0x21, 0x01]);
export const CMD_NORMAL_SIZE = new Uint8Array([GS, 0x21, 0x00]);
export const CMD_FEED_4 = new Uint8Array([ESC, 0x64, 0x04]);
export const CMD_CUT_PARTIAL = new Uint8Array([GS, 0x56, 0x42, 0x00]); // GS V 66 0
export const CMD_CASH_DRAWER = new Uint8Array([ESC, 0x70, 0x00, 0x19, 0xfa]);

// Active in-memory hardware session (lost safely on tab close; reacquired on gesture or getDevices/getPorts)
let activeConnection = {
  type: null, // 'USB' | 'SERIAL'
  usbDevice: null,
  usbInterfaceNumber: null,
  usbEndpointNumber: null,
  serialPort: null,
  label: '',
  connectedAt: null,
};

/**
 * Checks WebUSB and Web Serial browser support cleanly without prompting the user.
 */
export function detectPrinterBrowserSupport(nav = typeof navigator !== 'undefined' ? navigator : null) {
  const webUsbSupported = Boolean(nav?.usb && typeof nav.usb.requestDevice === 'function');
  const webSerialSupported = Boolean(nav?.serial && typeof nav.serial.requestPort === 'function');
  return {
    webUsbSupported,
    webSerialSupported,
    anyDirectTransport: webUsbSupported || webSerialSupported,
    recommendation: webSerialSupported
      ? 'Web Serial (Recommended on Windows & macOS COM/USB serial bridges)'
      : (webUsbSupported
        ? 'WebUSB (Supported — Windows may require WinUSB driver if OS printer spooler claims device)'
        : 'Browser does not support WebUSB or Web Serial. Use Chromium/Edge/Chrome or 58mm PDF fallback.'),
  };
}

export function getPrinterConnectionStatus() {
  const connected = Boolean(
    (activeConnection.type === 'USB' && activeConnection.usbDevice && activeConnection.usbDevice.opened !== false) ||
    (activeConnection.type === 'SERIAL' && activeConnection.serialPort && activeConnection.serialPort.writable)
  );
  return {
    connected,
    type: activeConnection.type,
    label: activeConnection.label || '',
    connectedAt: activeConnection.connectedAt,
  };
}

// ---------------------------------------------------------------------------
// Devanagari / Hindi + Special Character -> Safe CP437 / Printable ASCII
// ---------------------------------------------------------------------------

const DEVANAGARI_DIGITS = {
  '०': '0', '१': '1', '२': '2', '३': '3', '४': '4',
  '५': '5', '६': '6', '७': '7', '८': '8', '९': '9',
};

const DEVANAGARI_VOWELS = {
  'अ': 'a', 'आ': 'aa', 'इ': 'i', 'ई': 'ee', 'उ': 'u', 'ऊ': 'oo',
  'ऋ': 'ri', 'ए': 'e', 'ऐ': 'ai', 'ओ': 'o', 'औ': 'au', 'अं': 'an', 'अः': 'ah',
};

const DEVANAGARI_MATRAS = {
  'ा': 'a', 'ि': 'i', 'ी': 'ee', 'ु': 'u', 'ू': 'oo',
  'ृ': 'ri', 'े': 'e', 'ै': 'ai', 'ो': 'o', 'ौ': 'au',
  'ं': 'n', 'ँ': 'n', 'ः': 'h',
};

const DEVANAGARI_CONSONANTS = {
  'क': 'k', 'ख': 'kh', 'ग': 'g', 'घ': 'gh', 'ङ': 'ng',
  'च': 'ch', 'छ': 'chh', 'ज': 'j', 'झ': 'jh', 'ञ': 'ny',
  'ट': 't', 'ठ': 'th', 'ड': 'd', 'ढ': 'dh', 'ण': 'n',
  'त': 't', 'थ': 'th', 'द': 'd', 'ध': 'dh', 'न': 'n',
  'प': 'p', 'फ': 'ph', 'ब': 'b', 'भ': 'bh', 'म': 'm',
  'य': 'y', 'र': 'r', 'ल': 'l', 'व': 'v', 'श': 'sh',
  'ष': 'sh', 'स': 's', 'ह': 'h',
  'क़': 'q', 'ख़': 'kh', 'ग़': 'gh', 'ज़': 'z', 'ड़': 'r', 'ढ़': 'rh', 'फ़': 'f',
  'क्ष': 'ksh', 'त्र': 'tr', 'ज्ञ': 'gya',
};

/**
 * Converts Hindi Devanagari words into readable phonetic ASCII so ESC/POS byte streams
 * never print '?' or garbled high-ASCII symbols on standard thermal hardware.
 */
export function transliterateHindiToAscii(input) {
  if (!input) return '';
  const text = String(input);
  let out = '';
  const chars = Array.from(text);

  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    const next = chars[i + 1];

    // Check nukta compound (e.g., ज + ़)
    if (next === '़' && DEVANAGARI_CONSONANTS[ch + next]) {
      const base = DEVANAGARI_CONSONANTS[ch + next];
      i += 1;
      const afterNukta = chars[i + 1];
      if (afterNukta === '्') {
        out += base;
        i += 1;
      } else if (afterNukta && DEVANAGARI_MATRAS[afterNukta] !== undefined) {
        out += base + DEVANAGARI_MATRAS[afterNukta];
        i += 1;
      } else {
        out += base + (i === chars.length - 1 || chars[i + 1] === ' ' ? '' : 'a');
      }
      continue;
    }

    if (DEVANAGARI_DIGITS[ch]) {
      out += DEVANAGARI_DIGITS[ch];
      continue;
    }
    if (DEVANAGARI_VOWELS[ch]) {
      out += DEVANAGARI_VOWELS[ch];
      continue;
    }
    if (DEVANAGARI_CONSONANTS[ch]) {
      const base = DEVANAGARI_CONSONANTS[ch];
      if (next === '्') {
        // Halant suppresses inherent 'a'
        out += base;
        i += 1;
      } else if (next && DEVANAGARI_MATRAS[next] !== undefined) {
        out += base + DEVANAGARI_MATRAS[next];
        i += 1;
      } else {
        // Inherent 'a' unless end of word
        const endOfWord = !next || /[\s,.;:!?()\-/]/.test(next);
        out += base + (endOfWord ? '' : 'a');
      }
      continue;
    }
    if (DEVANAGARI_MATRAS[ch] !== undefined) {
      out += DEVANAGARI_MATRAS[ch];
      continue;
    }
    if (ch === '्' || ch === '़' || ch === '।') {
      if (ch === '।') out += '.';
      continue;
    }
    out += ch;
  }

  return out;
}

/**
 * Sanitizes strings for 7-bit printable ASCII ESC/POS streams.
 */
export function formatThermalTextSafe(text) {
  if (text === null || text === undefined) return '';
  let str = String(text)
    .replace(/₹/g, 'Rs.')
    .replace(/[—–]/g, '-')
    .replace(/[’‘]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/\u00A0/g, ' ');

  if (/[\u0900-\u097F]/.test(str)) {
    str = transliterateHindiToAscii(str);
  }

  // Strip control / unprintable non-ASCII bytes cleanly
  return str
    .replace(/[^\x20-\x7E]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function formatThermalAmount(val) {
  const num = Number(val);
  const safe = Number.isFinite(num) ? num : 0;
  return `Rs. ${safe.toFixed(2)}`;
}

/**
 * Wraps text into lines fitting within `width` characters without losing words.
 */
export function wrapThermalText(text, width = 32) {
  const safe = formatThermalTextSafe(text);
  if (!safe) return [];
  const cols = Math.max(16, Number(width) || 32);
  const words = safe.split(' ');
  const lines = [];
  let current = '';

  for (const word of words) {
    if (word.length > cols) {
      if (current) {
        lines.push(current);
        current = '';
      }
      for (let i = 0; i < word.length; i += cols) {
        lines.push(word.slice(i, i + cols));
      }
      continue;
    }
    const candidate = current ? `${current} ${word}` : word;
    if (candidate.length <= cols) {
      current = candidate;
    } else {
      lines.push(current);
      current = word;
    }
  }
  if (current) lines.push(current);
  return lines;
}

/**
 * Formats two-column key/value or item/price line fitting exact column width.
 */
export function formatThermalColumns(left, right, width = 32) {
  const cols = Math.max(16, Number(width) || 32);
  const safeRight = formatThermalTextSafe(right);
  const safeLeft = formatThermalTextSafe(left);

  if (!safeLeft) return [safeRight.padStart(cols).slice(-cols)];
  if (safeLeft.length + 1 + safeRight.length <= cols) {
    const spaces = ' '.repeat(cols - safeLeft.length - safeRight.length);
    return [`${safeLeft}${spaces}${safeRight}`];
  }

  // Put left across wrapped lines, and put right on the final line (or its own right-aligned line)
  const wrappedLeft = wrapThermalText(safeLeft, cols);
  const lastIdx = wrappedLeft.length - 1;
  if (wrappedLeft[lastIdx].length + 1 + safeRight.length <= cols) {
    const spaces = ' '.repeat(cols - wrappedLeft[lastIdx].length - safeRight.length);
    wrappedLeft[lastIdx] = `${wrappedLeft[lastIdx]}${spaces}${safeRight}`;
    return wrappedLeft;
  }

  wrappedLeft.push(safeRight.padStart(cols));
  return wrappedLeft;
}

function encodeAscii(str) {
  const safe = String(str || '');
  const out = new Uint8Array(safe.length);
  for (let i = 0; i < safe.length; i++) {
    const code = safe.charCodeAt(i);
    out[i] = code >= 0x20 && code <= 0x7e ? code : 0x20;
  }
  return out;
}

function concatBytes(chunks) {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

/**
 * Generates both human-readable line layout and raw ESC/POS command buffer
 * from a receipt DTO (from buildReceiptPayloadFromBill or getLocalBillDetails).
 */
export function buildEscPosReceipt(receipt = {}, rawConfig = {}) {
  const config = normalizePrinterSettings(rawConfig);
  const cols = config.paperWidth === '80mm' ? (config.columns || 42) : (config.columns || 32);
  const divider = '-'.repeat(cols);
  const eqDivider = '='.repeat(cols);

  const chunks = [];
  const lines = [];

  const pushCmd = (cmd) => chunks.push(cmd);
  const pushLine = (str = '') => {
    lines.push(str);
    chunks.push(encodeAscii(str));
    chunks.push(new Uint8Array([LF]));
  };

  pushCmd(CMD_INIT);
  pushCmd(CMD_CODEPAGE_PC437);

  // Header
  pushCmd(CMD_ALIGN_CENTER);
  if (receipt.status === 'CANCELLED') {
    pushCmd(CMD_BOLD_ON);
    pushLine('*** BILL CANCELLED ***');
    pushCmd(CMD_BOLD_OFF);
  } else if (receipt.paymentStatus === 'PENDING_VERIFICATION') {
    pushCmd(CMD_BOLD_ON);
    pushLine('** PAYMENT PENDING VERIFICATION **');
    pushCmd(CMD_BOLD_OFF);
  } else if (receipt.status === 'REFUNDED' || receipt.status === 'PARTIALLY_REFUNDED') {
    pushCmd(CMD_BOLD_ON);
    pushLine(`*** ${receipt.status.replace(/_/g, ' ')} ***`);
    pushCmd(CMD_BOLD_OFF);
  }

  pushCmd(CMD_BOLD_ON);
  pushCmd(CMD_DOUBLE_HEIGHT);
  for (const l of wrapThermalText(receipt.restaurantName || 'The Station Stories', cols)) {
    pushLine(l);
  }
  pushCmd(CMD_NORMAL_SIZE);
  pushCmd(CMD_BOLD_OFF);

  if (receipt.tagline) {
    for (const l of wrapThermalText(receipt.tagline, cols)) pushLine(l);
  }
  if (receipt.address) {
    for (const l of wrapThermalText(receipt.address, cols)) pushLine(l);
  }
  if (receipt.phone) {
    for (const l of wrapThermalText(`Tel: ${receipt.phone}`, cols)) pushLine(l);
  }
  if (receipt.gstin) {
    for (const l of wrapThermalText(`GSTIN: ${receipt.gstin}`, cols)) pushLine(l);
  }

  pushCmd(CMD_ALIGN_LEFT);
  pushLine(divider);

  // Bill Metadata
  for (const l of formatThermalColumns('Bill:', receipt.billNumber || 'DRAFT', cols)) pushLine(l);
  for (const l of formatThermalColumns('Date:', `${receipt.date || ''} ${receipt.time || ''}`.trim(), cols)) pushLine(l);
  for (const l of formatThermalColumns('Type:', receipt.orderType === 'DINE_IN' ? 'DINE IN' : (receipt.orderType || 'TAKEAWAY'), cols)) pushLine(l);
  if (receipt.cabinTableRef) {
    for (const l of formatThermalColumns('Table/Ref:', receipt.cabinTableRef, cols)) pushLine(l);
  }
  if (receipt.customerName) {
    for (const l of formatThermalColumns('Customer:', receipt.customerName, cols)) pushLine(l);
  }
  if (receipt.cashierName) {
    for (const l of formatThermalColumns('Cashier:', receipt.cashierName, cols)) pushLine(l);
  }

  pushLine(divider);
  pushCmd(CMD_BOLD_ON);
  for (const l of formatThermalColumns('ITEM / QTY', 'AMOUNT', cols)) pushLine(l);
  pushCmd(CMD_BOLD_OFF);
  pushLine(divider);

  // Items
  const items = Array.isArray(receipt.items) ? receipt.items : [];
  for (const item of items) {
    const itemName = formatThermalTextSafe(item.name || 'Item');
    const qty = Number(item.quantity || 1);
    const unitAmt = formatThermalAmount(item.unitPrice ?? 0);
    const subAmt = formatThermalAmount(item.subtotal ?? 0);

    for (const nameLine of wrapThermalText(itemName, cols)) {
      pushLine(nameLine);
    }
    for (const amtLine of formatThermalColumns(`  ${qty} x ${unitAmt}`, subAmt, cols)) {
      pushLine(amtLine);
    }
    if (item.notes) {
      for (const noteLine of wrapThermalText(`  Note: ${item.notes}`, cols)) {
        pushLine(noteLine);
      }
    }
  }

  pushLine(divider);

  // Totals
  for (const l of formatThermalColumns('Subtotal', formatThermalAmount(receipt.subtotal), cols)) pushLine(l);

  const discountVal = Number(receipt.discountAmount || 0);
  if (discountVal > 0) {
    for (const l of formatThermalColumns('Discount', `-${formatThermalAmount(discountVal)}`, cols)) pushLine(l);
  }

  const totalTax = Number(receipt.totalTax || 0);
  if (totalTax > 0) {
    const cgstAmt = Number(receipt.cgstAmount || 0);
    const sgstAmt = Number(receipt.sgstAmount || 0);
    if (cgstAmt > 0 || sgstAmt > 0) {
      for (const l of formatThermalColumns(`CGST (${receipt.cgstRate || 0}%)`, formatThermalAmount(cgstAmt), cols)) pushLine(l);
      for (const l of formatThermalColumns(`SGST (${receipt.sgstRate || 0}%)`, formatThermalAmount(sgstAmt), cols)) pushLine(l);
    } else {
      for (const l of formatThermalColumns(`GST (${receipt.taxRate || 0}%)`, formatThermalAmount(totalTax), cols)) pushLine(l);
    }
  }

  pushLine(eqDivider);
  pushCmd(CMD_BOLD_ON);
  pushCmd(CMD_DOUBLE_HEIGHT);
  for (const l of formatThermalColumns('GRAND TOTAL', formatThermalAmount(receipt.grandTotal), cols)) pushLine(l);
  pushCmd(CMD_NORMAL_SIZE);
  pushCmd(CMD_BOLD_OFF);
  pushLine(eqDivider);

  // Payment Summary
  for (const l of formatThermalColumns('Payment:', receipt.paymentMethod || 'CASH', cols)) pushLine(l);
  if (receipt.paymentStatus === 'PENDING_VERIFICATION') {
    for (const l of formatThermalColumns('Pay Status:', 'PENDING VERIFY', cols)) pushLine(l);
  }
  if (receipt.paymentReference) {
    for (const l of formatThermalColumns('Pay Ref:', receipt.paymentReference, cols)) pushLine(l);
  }
  if (receipt.cashTendered != null && receipt.paymentMethod === 'CASH') {
    for (const l of formatThermalColumns('Cash Tendered:', formatThermalAmount(receipt.cashTendered), cols)) pushLine(l);
    for (const l of formatThermalColumns('Change Returned:', formatThermalAmount(receipt.changeReturned || 0), cols)) pushLine(l);
  }
  if (Number(receipt.refundedTotal || 0) > 0) {
    for (const l of formatThermalColumns('Refunded:', `-${formatThermalAmount(receipt.refundedTotal)}`, cols)) pushLine(l);
  }

  pushLine(divider);
  pushCmd(CMD_ALIGN_CENTER);

  if (receipt.footerText) {
    for (const l of wrapThermalText(receipt.footerText, cols)) pushLine(l);
  }
  if (receipt.isReprint) {
    pushLine('** CUSTOMER COPY (REPRINT) **');
  }
  pushLine('Thank you for dining with us');

  pushCmd(CMD_FEED_4);
  if (config.openCashDrawer) {
    pushCmd(CMD_CASH_DRAWER);
  }
  if (config.autoCut !== false) {
    pushCmd(CMD_CUT_PARTIAL);
  }

  return {
    bytes: concatBytes(chunks),
    lines,
    previewText: lines.join('\n'),
    paperWidth: config.paperWidth,
    columns: cols,
  };
}

export function buildEscPosReceiptBytes(receipt, config) {
  return buildEscPosReceipt(receipt, config).bytes;
}

export function buildTestPrintReceipt(restaurantSettings = {}) {
  const now = new Date();
  return {
    restaurantName: restaurantSettings.restaurantName || 'The Station Stories',
    tagline: restaurantSettings.tagline || '',
    address: restaurantSettings.address || '',
    phone: restaurantSettings.phone || '',
    gstin: restaurantSettings.gstEnabled ? (restaurantSettings.gstin || '') : '',
    billNumber: 'PRINTER-TEST-SLIP',
    date: now.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }),
    time: now.toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: true }),
    orderType: 'TEST',
    cashierName: 'Hardware Test',
    items: [
      { name: 'Test English Item / Masala Chai', quantity: 1, unitPrice: 100, subtotal: 100 },
      { name: 'समोसा टेस्ट (Hindi Safe Print)', quantity: 2, unitPrice: 40, subtotal: 80 },
    ],
    subtotal: 180,
    discountAmount: 0,
    totalTax: 0,
    grandTotal: 180,
    paymentMethod: 'TEST',
    footerText: 'Printer connection & formatting verified',
    isReprint: false,
  };
}

// ---------------------------------------------------------------------------
// USB & Serial Hardware Transport (User Gesture Only)
// ---------------------------------------------------------------------------

function findBulkOutEndpoint(device) {
  const config = device.configuration || device.configurations?.[0];
  if (!config) return null;
  for (const iface of config.interfaces || []) {
    for (const alt of iface.alternates || []) {
      const ep = (alt.endpoints || []).find((e) => e.direction === 'out' && e.type === 'bulk')
        || (alt.endpoints || []).find((e) => e.direction === 'out');
      if (ep) {
        return {
          interfaceNumber: iface.interfaceNumber,
          endpointNumber: ep.endpointNumber,
        };
      }
    }
  }
  return null;
}

/**
 * Connects to a USB or Serial printer ONLY on explicit user gesture.
 */
export async function connectPrinter(rawConfig = {}, transportOverrides = {}) {
  const config = normalizePrinterSettings(rawConfig);
  const nav = transportOverrides.navigator || (typeof navigator !== 'undefined' ? navigator : null);

  if (config.connectionType === 'PDF_FALLBACK') {
    throw new Error('Printer transport is set to 58mm PDF Fallback. Select USB or Serial first to connect hardware.');
  }

  if (config.connectionType === 'USB') {
    const usb = transportOverrides.usb || nav?.usb;
    if (!usb || typeof usb.requestDevice !== 'function') {
      throw new Error('WebUSB is not supported in this browser. Try Web Serial or use 58mm PDF fallback.');
    }

    let device;
    try {
      device = await usb.requestDevice({ filters: [] });
    } catch (err) {
      if (err?.name === 'NotFoundError' || err?.name === 'NotAllowedError') {
        throw new Error('Printer selection cancelled or USB permission denied.');
      }
      throw new Error(err?.message || 'Unable to request USB printer device.');
    }

    if (!device) {
      throw new Error('No USB printer was selected.');
    }

    await device.open();
    if (!device.configuration && typeof device.selectConfiguration === 'function') {
      await device.selectConfiguration(1);
    }

    const epInfo = findBulkOutEndpoint(device);
    if (!epInfo) {
      try { await device.close(); } catch { /* ignore */ }
      throw new Error('Selected USB device does not expose a printable OUT endpoint (or requires WinUSB driver on Windows).');
    }

    if (typeof device.claimInterface === 'function') {
      await device.claimInterface(epInfo.interfaceNumber);
    }

    const label = [device.manufacturerName, device.productName].filter(Boolean).join(' ')
      || `USB VID:0x${Number(device.vendorId || 0).toString(16)} PID:0x${Number(device.productId || 0).toString(16)}`;

    activeConnection = {
      type: 'USB',
      usbDevice: device,
      usbInterfaceNumber: epInfo.interfaceNumber,
      usbEndpointNumber: epInfo.endpointNumber,
      serialPort: null,
      label,
      connectedAt: Date.now(),
    };

    return {
      connected: true,
      type: 'USB',
      label,
      vendorId: device.vendorId || null,
      productId: device.productId || null,
    };
  }

  if (config.connectionType === 'SERIAL') {
    const serial = transportOverrides.serial || nav?.serial;
    if (!serial || typeof serial.requestPort !== 'function') {
      throw new Error('Web Serial is not supported in this browser. Try Chrome/Edge or use 58mm PDF fallback.');
    }

    let port;
    try {
      port = await serial.requestPort({});
    } catch (err) {
      if (err?.name === 'NotFoundError' || err?.name === 'NotAllowedError') {
        throw new Error('Serial port selection cancelled or permission denied.');
      }
      throw new Error(err?.message || 'Unable to select Serial printer port.');
    }

    if (!port) {
      throw new Error('No Serial port was selected.');
    }

    if (!port.readable && !port.writable && typeof port.open === 'function') {
      await port.open({ baudRate: config.baudRate || 9600 });
    } else if (typeof port.open === 'function' && !port.writable) {
      await port.open({ baudRate: config.baudRate || 9600 });
    }

    const info = typeof port.getInfo === 'function' ? (port.getInfo() || {}) : {};
    const label = info.usbVendorId
      ? `Serial Port (VID:0x${Number(info.usbVendorId).toString(16)} PID:0x${Number(info.usbProductId || 0).toString(16)})`
      : 'Serial Thermal Printer';

    activeConnection = {
      type: 'SERIAL',
      usbDevice: null,
      usbInterfaceNumber: null,
      usbEndpointNumber: null,
      serialPort: port,
      label,
      connectedAt: Date.now(),
    };

    return {
      connected: true,
      type: 'SERIAL',
      label,
      vendorId: info.usbVendorId || null,
      productId: info.usbProductId || null,
    };
  }

  throw new Error(`Unsupported printer transport type: ${config.connectionType}`);
}

export async function disconnectPrinter() {
  try {
    if (activeConnection.usbDevice && typeof activeConnection.usbDevice.close === 'function') {
      await activeConnection.usbDevice.close();
    }
    if (activeConnection.serialPort && typeof activeConnection.serialPort.close === 'function') {
      await activeConnection.serialPort.close();
    }
  } catch {
    // Ignore hardware cleanup errors if device already unplugged
  } finally {
    activeConnection = {
      type: null,
      usbDevice: null,
      usbInterfaceNumber: null,
      usbEndpointNumber: null,
      serialPort: null,
      label: '',
      connectedAt: null,
    };
  }
  return { connected: false };
}

/**
 * Attempts silent reconnection ONLY to already-permitted USB/Serial devices (never triggers prompt).
 */
export async function tryReconnectAuthorizedPrinter(rawConfig = {}, transportOverrides = {}) {
  const config = normalizePrinterSettings(rawConfig);
  const nav = transportOverrides.navigator || (typeof navigator !== 'undefined' ? navigator : null);

  if (config.connectionType === 'USB') {
    const usb = transportOverrides.usb || nav?.usb;
    if (!usb || typeof usb.getDevices !== 'function') return { connected: false };
    const devices = await usb.getDevices();
    const matched = (config.vendorId && config.productId)
      ? devices.find((d) => d.vendorId === config.vendorId && d.productId === config.productId)
      : devices[0];
    if (!matched) return { connected: false };

    await matched.open();
    if (!matched.configuration && typeof matched.selectConfiguration === 'function') {
      await matched.selectConfiguration(1);
    }
    const epInfo = findBulkOutEndpoint(matched);
    if (!epInfo) return { connected: false };
    if (typeof matched.claimInterface === 'function') {
      await matched.claimInterface(epInfo.interfaceNumber);
    }
    const label = [matched.manufacturerName, matched.productName].filter(Boolean).join(' ') || 'Authorized USB Printer';
    activeConnection = {
      type: 'USB',
      usbDevice: matched,
      usbInterfaceNumber: epInfo.interfaceNumber,
      usbEndpointNumber: epInfo.endpointNumber,
      serialPort: null,
      label,
      connectedAt: Date.now(),
    };
    return { connected: true, type: 'USB', label };
  }

  if (config.connectionType === 'SERIAL') {
    const serial = transportOverrides.serial || nav?.serial;
    if (!serial || typeof serial.getPorts !== 'function') return { connected: false };
    const ports = await serial.getPorts();
    const port = ports[0];
    if (!port) return { connected: false };
    if (!port.writable && typeof port.open === 'function') {
      await port.open({ baudRate: config.baudRate || 9600 });
    }
    activeConnection = {
      type: 'SERIAL',
      usbDevice: null,
      usbInterfaceNumber: null,
      usbEndpointNumber: null,
      serialPort: port,
      label: config.printerLabel || 'Authorized Serial Printer',
      connectedAt: Date.now(),
    };
    return { connected: true, type: 'SERIAL', label: activeConnection.label };
  }

  return { connected: false };
}

async function sendBytesOverActiveTransport(bytes) {
  if (activeConnection.type === 'USB' && activeConnection.usbDevice) {
    const dev = activeConnection.usbDevice;
    if (dev.opened === false) {
      throw new Error('USB printer disconnected. Reconnect in Printer Settings or use 58mm PDF fallback.');
    }
    try {
      // Send in 512-byte safe bulk chunks
      const chunkSize = 512;
      for (let i = 0; i < bytes.length; i += chunkSize) {
        const slice = bytes.slice(i, i + chunkSize);
        const res = await dev.transferOut(activeConnection.usbEndpointNumber, slice);
        if (res && res.status && res.status !== 'ok') {
          throw new Error(`USB transfer failed with status: ${res.status}`);
        }
      }
      return true;
    } catch (err) {
      await disconnectPrinter();
      throw new Error(err?.message || 'USB write failed — printer may have been unplugged.');
    }
  }

  if (activeConnection.type === 'SERIAL' && activeConnection.serialPort) {
    const port = activeConnection.serialPort;
    if (!port.writable) {
      await disconnectPrinter();
      throw new Error('Serial printer port is closed or disconnected.');
    }
    const writer = port.writable.getWriter();
    try {
      await writer.write(bytes);
      return true;
    } catch (err) {
      await disconnectPrinter();
      throw new Error(err?.message || 'Serial write failed — check cable and baud rate.');
    } finally {
      try { writer.releaseLock(); } catch { /* ignore */ }
    }
  }

  throw new Error('No thermal printer is connected.');
}

/**
 * Prints an ESC/POS receipt safely without touching persisted bill records.
 * On transport error or PDF_FALLBACK mode, never rolls back or alters bill state.
 */
export async function printEscPosReceipt(receipt, options = {}) {
  const config = options.config
    ? normalizePrinterSettings(options.config)
    : await getLocalPrinterSettings();

  const built = buildEscPosReceipt(receipt, config);

  if (config.connectionType === 'PDF_FALLBACK') {
    if (options.autoPdfFallback && typeof options.downloadPdfFallback === 'function') {
      await options.downloadPdfFallback(receipt);
      return {
        printed: false,
        usedPdfFallback: true,
        bytesLength: built.bytes.length,
        lines: built.lines,
        message: 'Thermal hardware mode is set to 58mm PDF Fallback; downloaded PDF receipt.',
      };
    }
    return {
      printed: false,
      usedPdfFallback: false,
      fallbackSuggested: true,
      bytesLength: built.bytes.length,
      lines: built.lines,
      error: 'No USB/Serial printer configured (mode is PDF Fallback).',
    };
  }

  // Ensure connection (check active first, else silent authorized reconnect, else optional prompt ONLY on explicit gesture)
  let status = getPrinterConnectionStatus();
  if (!status.connected || status.type !== config.connectionType) {
    const silent = await tryReconnectAuthorizedPrinter(config, options.transportOverrides);
    if (!silent.connected && options.allowPromptOnPrint) {
      await connectPrinter(config, options.transportOverrides);
    }
    status = getPrinterConnectionStatus();
  }

  if (!status.connected) {
    if (options.autoPdfFallback && typeof options.downloadPdfFallback === 'function') {
      await options.downloadPdfFallback(receipt);
      return {
        printed: false,
        usedPdfFallback: true,
        bytesLength: built.bytes.length,
        error: 'Thermal printer not connected; downloaded 58mm PDF fallback instead.',
      };
    }
    return {
      printed: false,
      usedPdfFallback: false,
      fallbackSuggested: true,
      bytesLength: built.bytes.length,
      error: 'Thermal printer is not connected. Connect in Printer Settings or download 58mm PDF.',
    };
  }

  try {
    await sendBytesOverActiveTransport(built.bytes);
    return {
      printed: true,
      usedPdfFallback: false,
      transport: status.type,
      printerLabel: status.label,
      bytesLength: built.bytes.length,
      lines: built.lines,
    };
  } catch (err) {
    if (options.autoPdfFallback && typeof options.downloadPdfFallback === 'function') {
      try {
        await options.downloadPdfFallback(receipt);
      } catch {
        // Ignore secondary PDF failure
      }
      return {
        printed: false,
        usedPdfFallback: true,
        bytesLength: built.bytes.length,
        error: err.message || 'Thermal print failed; saved 58mm PDF fallback.',
      };
    }
    return {
      printed: false,
      usedPdfFallback: false,
      fallbackSuggested: true,
      bytesLength: built.bytes.length,
      error: err.message || 'Thermal print failed.',
    };
  }
}
