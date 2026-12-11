import Dexie from 'dexie';
import { generateUuid } from '../utils/submissionLifecycle.js';

/**
 * Station Stories POS IndexedDB Database (Dexie.js)
 * Phase 5.4 + Phase 6A Data Layer Foundation
 *
 * Schema History:
 * - v1: Initial 12 stores (non-unique indexes on localBills).
 * - v2: Adds billSequences, archivedBills, archivedBillItems, draftOrder + non-unique billDateIst/billNumber indexes,
 *       and runs .upgrade(tx) to deduplicate/normalize dirty v1 rows and backfill integer-paise totals.
 * - v3: Converts clientUuid, localReference, and billNumber to unique (&) indexes after v2 cleanup.
 * - v4: Adds localStaff store for standalone local PIN authentication & role permissions, and normalizes catalog/customer paise fields.
 * - v5: Adds Phase 6C-6E local-authoritative billing indexes, billEvents audit store, cloudBackupQueue, paymentStatus, refundHistory, and historical settingsSnapshot backfill.
 */
export const CURRENT_SCHEMA_VERSION = 5;
export const db = new Dexie('StationStoriesPosDb');

// Version 1 Schema Definition (Preserved for clean Dexie upgrade path)
db.version(1).stores({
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

// =============================================================================
// MONEY (INTEGER PAISE SINGLE SOURCE OF TRUTH) & IST DATE HELPERS
// =============================================================================

export const DEFAULT_LOCAL_SETTINGS = {
  restaurantName: 'THE STATION STORIES',
  tagline: 'Fast Food & Restaurant',
  address: '',
  phone: '',
  gstEnabled: false,
  gstin: '',
  cgstRate: 0,
  sgstRate: 0,
  currencySymbol: '₹',
  footerText: '',
  updatedAt: null,
};

/**
 * Converts a finite rupee value to integer paise.
 * @param {number|string} rupees
 * @returns {number} Integer paise
 */
export function toPaise(rupees) {
  if (rupees === undefined || rupees === null || rupees === '') return 0;
  const num = Number(rupees);
  if (!Number.isFinite(num)) return 0;
  return Math.round(num * 100);
}

/**
 * Single shared helper converting integer paise to rupee value.
 * Rupee amounts must ALWAYS be derived via this helper from integer paise.
 * @param {number} paise
 * @returns {number}
 */
export function paiseToRupees(paise) {
  if (paise === undefined || paise === null || !Number.isFinite(Number(paise))) {
    return 0;
  }
  return Math.round(Number(paise)) / 100;
}

export const CASHIER_MAX_DISCOUNT_PERCENT = 10;

export function validateDiscountInput({
  subtotalPaise = 0,
  discountType = 'NONE',
  discountValue = 0,
  actorRole = 'MANAGER',
} = {}) {
  const safeSubtotal = Math.max(0, Math.trunc(Number(subtotalPaise || 0)));
  const normalizedType = discountType === 'FIXED' || discountType === 'PERCENT' ? discountType : 'NONE';

  if (normalizedType === 'NONE' || discountValue === '' || discountValue === null || discountValue === undefined) {
    return { discountType: 'NONE', discountValue: 0, discountPaise: 0 };
  }

  const rawNum = Number(discountValue);
  if (!Number.isFinite(rawNum) || rawNum < 0) {
    throw new Error('Discount cannot be negative or invalid.');
  }

  let discountPaise = 0;
  if (normalizedType === 'FIXED') {
    discountPaise = toPaise(rawNum);
    if (discountPaise > safeSubtotal) {
      throw new Error('Fixed discount cannot exceed the order subtotal.');
    }
  } else if (normalizedType === 'PERCENT') {
    if (rawNum > 100) {
      throw new Error('Percentage discount cannot exceed 100%.');
    }
    const bps = Math.round(rawNum * 100);
    discountPaise = Math.round((safeSubtotal * bps) / 10000);
    if (discountPaise > safeSubtotal) {
      discountPaise = safeSubtotal;
    }
  }

  if (discountPaise > 0) {
    if (actorRole === 'CASHIER') {
      const maxCashierPaise = Math.floor((safeSubtotal * CASHIER_MAX_DISCOUNT_PERCENT) / 100);
      if (discountPaise > maxCashierPaise) {
        throw new Error(
          `Permission denied: Cashiers are limited to ${CASHIER_MAX_DISCOUNT_PERCENT}% max discount (₹${paiseToRupees(maxCashierPaise).toFixed(2)}).`
        );
      }
    } else if (actorRole !== 'MANAGER') {
      throw new Error('Permission denied: Valid POS Manager or Cashier role required for discounts.');
    }
  }

  return {
    discountType: discountPaise > 0 ? normalizedType : 'NONE',
    discountValue: discountPaise > 0 ? rawNum : 0,
    discountPaise,
  };
}

/**
 * Computes item line totals and order totals strictly in integer paise,
 * deriving all rupee values through paiseToRupees().
 */
export function calculateOrderTotals(items = [], options = {}) {
  const {
    discountPaise = 0,
    gstEnabled = false,
    taxRatePercent = 0,
    cgstRate: explicitCgstRate,
    sgstRate: explicitSgstRate,
  } = options || {};

  const normalizedItems = (Array.isArray(items) ? items : []).map((item) => {
    const rawUnitPrice = item.unitPrice ?? item.price ?? 0;
    const unitPricePaise = Number.isInteger(item.unitPricePaise)
      ? Math.max(0, item.unitPricePaise)
      : Math.max(0, toPaise(rawUnitPrice));
    const quantity = Math.max(1, Math.trunc(Number(item.quantity || 1)));
    const subtotalPaise = unitPricePaise * quantity;

    return {
      menuItemId: item.menuItemId ?? item.id,
      categoryId: item.categoryId ?? null,
      categoryName: item.categoryName ?? null,
      name: item.name || 'Item',
      unitPricePaise,
      unitPrice: paiseToRupees(unitPricePaise),
      quantity,
      subtotalPaise,
      subtotal: paiseToRupees(subtotalPaise),
      notes: item.notes && String(item.notes).trim() ? String(item.notes).trim() : null,
    };
  });

  const subtotalPaise = normalizedItems.reduce((sum, it) => sum + it.subtotalPaise, 0);
  const safeDiscountPaise = Math.max(0, Math.min(subtotalPaise, Math.trunc(Number(discountPaise || 0))));
  const taxablePaise = subtotalPaise - safeDiscountPaise;

  let cgstRate = 0;
  let sgstRate = 0;
  let effectiveTaxRate = 0;
  let cgstPaise = 0;
  let sgstPaise = 0;
  let taxPaise = 0;

  if (gstEnabled) {
    if (explicitCgstRate !== undefined || explicitSgstRate !== undefined) {
      cgstRate = Math.max(0, Number(explicitCgstRate || 0));
      sgstRate = Math.max(0, Number(explicitSgstRate || 0));
      effectiveTaxRate = Math.round((cgstRate + sgstRate) * 100) / 100;
      if (effectiveTaxRate > 0) {
        cgstPaise = Math.round((taxablePaise * Math.round(cgstRate * 100)) / 10000);
        sgstPaise = Math.round((taxablePaise * Math.round(sgstRate * 100)) / 10000);
        taxPaise = cgstPaise + sgstPaise;
      }
    } else if (Number(taxRatePercent) > 0) {
      effectiveTaxRate = Math.max(0, Number(taxRatePercent));
      cgstRate = Math.round((effectiveTaxRate / 2) * 100) / 100;
      sgstRate = Math.round((effectiveTaxRate - cgstRate) * 100) / 100;
      const taxRateBps = Math.round(effectiveTaxRate * 100);
      taxPaise = Math.round((taxablePaise * taxRateBps) / 10000);
      cgstPaise = Math.floor(taxPaise / 2);
      sgstPaise = taxPaise - cgstPaise;
    }
  }

  const grandTotalPaise = taxablePaise + taxPaise;
  const totalItemUnits = normalizedItems.reduce((sum, it) => sum + it.quantity, 0);

  return {
    normalizedItems,
    totalItemUnits,
    subtotalPaise,
    discountPaise: safeDiscountPaise,
    taxablePaise,
    cgstRate,
    sgstRate,
    cgstPaise,
    sgstPaise,
    taxPaise,
    grandTotalPaise,
    taxRate: effectiveTaxRate,
    subtotal: paiseToRupees(subtotalPaise),
    discountAmount: paiseToRupees(safeDiscountPaise),
    cgstAmount: paiseToRupees(cgstPaise),
    sgstAmount: paiseToRupees(sgstPaise),
    totalTax: paiseToRupees(taxPaise),
    grandTotal: paiseToRupees(grandTotalPaise),
  };
}

/**
 * Formats a timestamp/Date strictly in Asia/Kolkata (IST) as YYYY-MM-DD.
 * Never uses UTC Date.prototype.toISOString().
 */
export function formatIstDate(input = Date.now()) {
  const date = input instanceof Date ? input : new Date(Number.isFinite(Number(input)) ? Number(input) : input);
  const safeDate = isNaN(date.getTime()) ? new Date() : date;

  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(safeDate);

  const year = parts.find((p) => p.type === 'year')?.value;
  const month = parts.find((p) => p.type === 'month')?.value;
  const day = parts.find((p) => p.type === 'day')?.value;
  return `${year}-${month}-${day}`;
}

export function formatIstDateCompact(input = Date.now()) {
  return formatIstDate(input).replace(/-/g, '');
}

export function getIstPeriodKeys(input = Date.now()) {
  const billDateIst = formatIstDate(input);
  return {
    billDateIst,
    billMonthIst: billDateIst.slice(0, 7),
    billYearIst: billDateIst.slice(0, 4),
  };
}

function extractSequenceForDate(billNumOrRef, compactDate) {
  if (!billNumOrRef || typeof billNumOrRef !== 'string') return 0;
  const tssMatch = billNumOrRef.match(new RegExp(`^TSS-${compactDate}-(\\d+)$`));
  if (tssMatch) return parseInt(tssMatch[1], 10) || 0;

  const offMatch = billNumOrRef.match(new RegExp(`-${compactDate}-(\\d+)$`));
  if (offMatch) return parseInt(offMatch[1], 10) || 0;
  return 0;
}

/**
 * Normalizes a legacy/v1 or backup bill record so that:
 * - clientUuid, billNumber, and localReference are guaranteed non-empty and unique within tracker sets.
 * - billDateIst/billMonthIst/billYearIst use Asia/Kolkata.
 * - All totals are stored in integer paise with rupee values derived strictly via paiseToRupees().
 * - Missing/undefined grandTotal/totalTax/cashTendered from earlier bugs are cleanly repaired.
 */
export function normalizeBillRecord(rawBill, itemsForBill = [], trackers = null) {
  const seenUuids = trackers?.seenUuids || new Set();
  const seenBillNumbers = trackers?.seenBillNumbers || new Set();
  const seenLocalRefs = trackers?.seenLocalRefs || new Set();
  const seqByDate = trackers?.seqByDate || new Map();

  const createdAt = (rawBill?.createdAt !== undefined && rawBill?.createdAt !== null && Number.isFinite(Number(rawBill.createdAt)))
    ? Number(rawBill.createdAt)
    : (rawBill?.createdAt ? (Date.parse(rawBill.createdAt) || Date.now()) : Date.now());

  const { billDateIst, billMonthIst, billYearIst } = getIstPeriodKeys(createdAt);
  const compactDate = billDateIst.replace(/-/g, '');

  // 1. UUID normalization
  let clientUuid = (typeof rawBill?.clientUuid === 'string' && rawBill.clientUuid.trim())
    ? rawBill.clientUuid.trim()
    : '';
  if (!clientUuid || seenUuids.has(clientUuid)) {
    clientUuid = generateUuid();
    while (seenUuids.has(clientUuid)) {
      clientUuid = generateUuid();
    }
  }
  seenUuids.add(clientUuid);

  // 2. Sequence & Bill Number / Local Reference normalization
  const existingServerBillNum = typeof rawBill?.serverBillNumber === 'string' ? rawBill.serverBillNumber.trim() : '';
  const existingBillNum = typeof rawBill?.billNumber === 'string' ? rawBill.billNumber.trim() : '';
  const existingLocalRef = typeof rawBill?.localReference === 'string' ? rawBill.localReference.trim() : '';

  const currentMaxForDay = seqByDate.get(billDateIst) || 0;
  const maxSeenInBill = Math.max(
    currentMaxForDay,
    extractSequenceForDate(existingServerBillNum, compactDate),
    extractSequenceForDate(existingBillNum, compactDate),
    extractSequenceForDate(existingLocalRef, compactDate),
  );
  seqByDate.set(billDateIst, maxSeenInBill);

  const allocateUniqueTssNumber = () => {
    let seq = (seqByDate.get(billDateIst) || 0) + 1;
    let candidate = `TSS-${compactDate}-${String(seq).padStart(4, '0')}`;
    while (seenBillNumbers.has(candidate) || seenLocalRefs.has(candidate)) {
      seq += 1;
      candidate = `TSS-${compactDate}-${String(seq).padStart(4, '0')}`;
    }
    seqByDate.set(billDateIst, seq);
    return candidate;
  };

  let billNumber = existingServerBillNum || existingBillNum || '';
  if (!billNumber || seenBillNumbers.has(billNumber)) {
    if (existingLocalRef && existingLocalRef.startsWith('TSS-') && !seenBillNumbers.has(existingLocalRef)) {
      billNumber = existingLocalRef;
    } else {
      billNumber = allocateUniqueTssNumber();
    }
  }
  seenBillNumbers.add(billNumber);

  let localReference = existingLocalRef;
  if (!localReference || seenLocalRefs.has(localReference)) {
    localReference = !seenLocalRefs.has(billNumber) ? billNumber : allocateUniqueTssNumber();
  }
  seenLocalRefs.add(localReference);

  // 3. Financial totals in integer paise
  const itemSumPaise = (Array.isArray(itemsForBill) ? itemsForBill : []).reduce((sum, it) => {
    const unitP = Number.isInteger(it?.unitPricePaise)
      ? Math.max(0, it.unitPricePaise)
      : Math.max(0, toPaise(it?.unitPrice ?? it?.price ?? 0));
    const qty = Math.max(1, Math.trunc(Number(it?.quantity || 1)));
    const lineP = Number.isInteger(it?.subtotalPaise) ? it.subtotalPaise : (unitP * qty);
    return sum + lineP;
  }, 0);

  let subtotalPaise = Number.isInteger(rawBill?.subtotalPaise)
    ? Math.max(0, rawBill.subtotalPaise)
    : (rawBill?.subtotal !== undefined && rawBill?.subtotal !== null && Number.isFinite(Number(rawBill.subtotal))
      ? Math.max(0, toPaise(rawBill.subtotal))
      : itemSumPaise);

  if (subtotalPaise === 0 && itemSumPaise > 0) {
    subtotalPaise = itemSumPaise;
  }

  const discountPaise = Number.isInteger(rawBill?.discountPaise)
    ? Math.max(0, Math.min(subtotalPaise, rawBill.discountPaise))
    : Math.max(0, Math.min(subtotalPaise, toPaise(rawBill?.discountAmount ?? 0)));

  const rawTaxVal = rawBill?.totalTax !== undefined && rawBill?.totalTax !== null
    ? rawBill.totalTax
    : (rawBill?.taxAmount ?? 0);
  const taxPaise = Number.isInteger(rawBill?.taxPaise)
    ? Math.max(0, rawBill.taxPaise)
    : Math.max(0, toPaise(rawTaxVal));

  const taxRate = (rawBill?.taxRate !== undefined && rawBill?.taxRate !== null && Number.isFinite(Number(rawBill.taxRate)))
    ? Math.max(0, Number(rawBill.taxRate))
    : 0;

  let grandTotalPaise;
  if (Number.isInteger(rawBill?.grandTotalPaise)) {
    grandTotalPaise = Math.max(0, rawBill.grandTotalPaise);
  } else if (rawBill?.grandTotal !== undefined && rawBill?.grandTotal !== null && Number.isFinite(Number(rawBill.grandTotal))) {
    grandTotalPaise = Math.max(0, toPaise(rawBill.grandTotal));
  } else if (rawBill?.payableAmount !== undefined && rawBill?.payableAmount !== null && Number.isFinite(Number(rawBill.payableAmount))) {
    grandTotalPaise = Math.max(0, toPaise(rawBill.payableAmount));
  } else {
    grandTotalPaise = Math.max(0, subtotalPaise - discountPaise + taxPaise);
  }

  const changePaise = Number.isInteger(rawBill?.changePaise)
    ? Math.max(0, rawBill.changePaise)
    : Math.max(0, toPaise(rawBill?.changeAmount ?? 0));

  const cashTenderedPaise = Number.isInteger(rawBill?.cashTenderedPaise)
    ? Math.max(0, rawBill.cashTenderedPaise)
    : (rawBill?.cashTendered !== undefined && rawBill?.cashTendered !== null && Number.isFinite(Number(rawBill.cashTendered))
      ? Math.max(0, toPaise(rawBill.cashTendered))
      : grandTotalPaise + changePaise);

  const normalized = {
    ...rawBill,
    clientUuid,
    localReference,
    billNumber,
    serverBillId: rawBill?.serverBillId ?? null,
    serverBillNumber: rawBill?.serverBillNumber ?? null,
    status: rawBill?.status || 'PAID',
    syncStatus: rawBill?.syncStatus || 'PENDING',
    cashierId: rawBill?.cashierId ?? null,
    cashierName: rawBill?.cashierName || 'Counter Staff',
    deviceId: rawBill?.deviceId ?? null,
    orderType: rawBill?.orderType || 'DINE_IN',
    cabinTableRef: rawBill?.cabinTableRef ?? null,
    customerName: rawBill?.customerName || 'Walk-in Customer',
    customerPhone: rawBill?.customerPhone ?? null,
    paymentMethod: rawBill?.paymentMethod || 'CASH',
    subtotalPaise,
    discountPaise,
    taxPaise,
    grandTotalPaise,
    cashTenderedPaise,
    changePaise,
    taxRate,
    subtotal: paiseToRupees(subtotalPaise),
    discountAmount: paiseToRupees(discountPaise),
    totalTax: paiseToRupees(taxPaise),
    grandTotal: paiseToRupees(grandTotalPaise),
    cashTendered: paiseToRupees(cashTenderedPaise),
    changeAmount: paiseToRupees(changePaise),
    notes: rawBill?.notes ?? null,
    isOfflineCreated: rawBill?.isOfflineCreated !== undefined ? Boolean(rawBill.isOfflineCreated) : true,
    billDateIst,
    billMonthIst,
    billYearIst,
    createdAt,
    syncedAt: rawBill?.syncedAt ?? null,
  };

  delete normalized.payableAmount;
  delete normalized.taxAmount;

  return normalized;
}

// =============================================================================
// DEXIE V2 (ADD STORES + CLEAN DATA, NON-UNIQUE INDEXES) -> V3 (UNIQUE INDEXES)
// =============================================================================

db.version(2).stores({
  categories: 'id, name, displayOrder, active',
  menuItems: 'id, categoryId, name, price, veg, available',
  customers: 'id, phone, name, loyaltyPoints',
  localBills: '++id, clientUuid, localReference, billNumber, serverBillId, serverBillNumber, status, syncStatus, cashierId, deviceId, billDateIst, createdAt',
  localBillItems: '++id, localBillId, clientUuid, menuItemId, name, unitPrice, quantity, subtotal',
  syncQueue: '++id, clientUuid, entityType, action, status, retryCount, nextRetryAt, createdAt',
  operationRecords: 'operationKey, cashierId, status, clientUuid, createdAt',
  deviceRegistration: 'deviceId, deviceName, registeredAt, isRevoked',
  offlineAuthorization: 'cashierId, deviceId, expiresAt',
  appSettings: 'key, updatedAt',
  backupMetadata: '++id, filename, checksum, createdAt',
  syncMetadata: 'key, lastSyncAt',
  billSequences: 'dateIst, lastSeq, updatedAt',
  archivedBills: '++id, clientUuid, billNumber, localReference, billDateIst, billMonthIst, billYearIst, createdAt, archivedAt',
  archivedBillItems: '++id, archivedBillId, clientUuid, menuItemId',
  draftOrder: 'key, updatedAt',
}).upgrade(async (tx) => {
  const billsTable = tx.table('localBills');
  const itemsTable = tx.table('localBillItems');
  const seqTable = tx.table('billSequences');
  const settingsTable = tx.table('appSettings');

  const allBills = await billsTable.toArray();
  const allItems = await itemsTable.toArray();

  // Group items by localBillId and clientUuid for subtotal repair & uuid relinking
  const itemsByBillId = new Map();
  const itemsByUuid = new Map();
  for (const it of allItems) {
    if (it.localBillId !== undefined && it.localBillId !== null) {
      if (!itemsByBillId.has(it.localBillId)) itemsByBillId.set(it.localBillId, []);
      itemsByBillId.get(it.localBillId).push(it);
    }
    if (it.clientUuid) {
      if (!itemsByUuid.has(it.clientUuid)) itemsByUuid.set(it.clientUuid, []);
      itemsByUuid.get(it.clientUuid).push(it);
    }
  }

  // Sort oldest-first so earlier bills retain their identifiers on duplicates
  allBills.sort((a, b) => (Number(a.createdAt || 0) - Number(b.createdAt || 0)) || ((a.id || 0) - (b.id || 0)));

  const trackers = {
    seenUuids: new Set(),
    seenBillNumbers: new Set(),
    seenLocalRefs: new Set(),
    seqByDate: new Map(),
  };

  for (const rawBill of allBills) {
    const oldUuid = rawBill.clientUuid;
    const relatedItems = itemsByBillId.get(rawBill.id) || (oldUuid ? itemsByUuid.get(oldUuid) : []) || [];
    const cleaned = normalizeBillRecord(rawBill, relatedItems, trackers);

    await billsTable.put(cleaned);

    // Keep localBillItems linked if clientUuid had to be generated/deduplicated
    if (relatedItems.length > 0 && cleaned.clientUuid !== oldUuid) {
      for (const item of relatedItems) {
        await itemsTable.update(item.id, { clientUuid: cleaned.clientUuid });
      }
    }
  }

  // Persist max sequence per IST day so new bills remain monotonic
  for (const [dateIst, lastSeq] of trackers.seqByDate.entries()) {
    const existing = await seqTable.get(dateIst);
    const finalSeq = Math.max(existing?.lastSeq || 0, lastSeq);
    await seqTable.put({
      dateIst,
      lastSeq: finalSeq,
      updatedAt: Date.now(),
    });
  }

  // Ensure default local restaurant settings record exists (no fake business data)
  const existingSettings = await settingsTable.get('restaurant_settings');
  if (!existingSettings) {
    await settingsTable.put({
      key: 'restaurant_settings',
      value: { ...DEFAULT_LOCAL_SETTINGS, updatedAt: Date.now() },
      updatedAt: Date.now(),
    });
  }
});

// Version 3: Convert deduplicated identifiers to unique (&) indexes safely
db.version(3).stores({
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

// Version 4: Standalone POS (localStaff + integer-paise catalog/customer normalization)
db.version(4).stores({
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
}).upgrade(async (tx) => {
  const categoriesTable = tx.table('categories');
  const menuItemsTable = tx.table('menuItems');
  const customersTable = tx.table('customers');

  const [cats, items, customers] = await Promise.all([
    categoriesTable.toArray(),
    menuItemsTable.toArray(),
    customersTable.toArray(),
  ]);

  for (const cat of cats) {
    await categoriesTable.put({
      ...cat,
      displayOrder: Number.isFinite(Number(cat.displayOrder)) ? Number(cat.displayOrder) : 0,
      active: cat.active !== undefined ? Boolean(cat.active) : true,
    });
  }

  for (const item of items) {
    const pricePaise = Number.isInteger(item.pricePaise)
      ? Math.max(0, item.pricePaise)
      : Math.max(0, toPaise(item.price ?? 0));
    await menuItemsTable.put({
      ...item,
      pricePaise,
      price: paiseToRupees(pricePaise),
      veg: item.veg !== undefined ? Boolean(item.veg) : (item.isVeg !== undefined ? Boolean(item.isVeg) : true),
      available: item.available !== undefined ? Boolean(item.available) : (item.isAvailable !== undefined ? Boolean(item.isAvailable) : true),
      active: item.active !== undefined ? Boolean(item.active) : true,
    });
  }

  for (const cust of customers) {
    const totalSpentPaise = Number.isInteger(cust.totalSpentPaise)
      ? Math.max(0, cust.totalSpentPaise)
      : Math.max(0, toPaise(cust.totalSpent ?? 0));
    const cleanPhone = String(cust.phone || '').replace(/\D/g, '').slice(-10);
    await customersTable.put({
      ...cust,
      phone: cleanPhone || String(cust.phone || ''),
      visitCount: Number.isFinite(Number(cust.visitCount ?? cust.totalVisits))
        ? Number(cust.visitCount ?? cust.totalVisits)
        : 0,
      loyaltyPoints: Number.isFinite(Number(cust.loyaltyPoints)) ? Number(cust.loyaltyPoints) : 0,
      totalSpentPaise,
      totalSpent: paiseToRupees(totalSpentPaise),
    });
  }
});

// Version 5: Local-authoritative billing indexes, payment statuses, snapshots, billEvents audit trail & cloudBackupQueue
db.version(5).stores({
  categories: 'id, name, displayOrder, active',
  menuItems: 'id, categoryId, name, price, veg, available',
  customers: 'id, phone, name, loyaltyPoints',
  localBills: '++id, &clientUuid, &localReference, &billNumber, status, paymentStatus, paymentMethod, cashierId, customerPhone, billDateIst, billMonthIst, billYearIst, createdAt',
  localBillItems: '++id, localBillId, clientUuid, menuItemId, categoryId, name, unitPrice, quantity, subtotal',
  billEvents: '++id, billClientUuid, billNumber, eventType, actorStaffId, businessDateIst, createdAt',
  cloudBackupQueue: '++id, &backupUuid, status, createdAt, updatedAt',
  syncQueue: '++id, clientUuid, entityType, action, status, retryCount, nextRetryAt, createdAt',
  operationRecords: 'operationKey, cashierId, status, clientUuid, createdAt',
  deviceRegistration: 'deviceId, deviceName, registeredAt, isRevoked',
  offlineAuthorization: 'cashierId, deviceId, expiresAt',
  appSettings: 'key, updatedAt',
  backupMetadata: '++id, filename, checksum, createdAt',
  syncMetadata: 'key, lastSyncAt',
  billSequences: 'dateIst, lastSeq, updatedAt',
  archivedBills: '++id, &clientUuid, &billNumber, &localReference, status, paymentStatus, paymentMethod, cashierId, customerPhone, billDateIst, billMonthIst, billYearIst, createdAt, archivedAt',
  archivedBillItems: '++id, archivedBillId, clientUuid, menuItemId, categoryId',
  draftOrder: 'key, updatedAt',
  localStaff: '++id, &username, role, active, createdAt',
}).upgrade(async (tx) => {
  const [bills, archived, items, archivedItems, menuItems, settingsRec] = await Promise.all([
    tx.table('localBills').toArray(),
    tx.table('archivedBills').toArray(),
    tx.table('localBillItems').toArray(),
    tx.table('archivedBillItems').toArray(),
    tx.table('menuItems').toArray(),
    tx.table('appSettings').get('restaurant_settings'),
  ]);

  const fallbackSettingsSnapshot = settingsRec?.value
    ? { ...DEFAULT_LOCAL_SETTINGS, ...settingsRec.value }
    : { ...DEFAULT_LOCAL_SETTINGS };

  const menuById = new Map(menuItems.map((m) => [Number(m.id), m]));

  const upgradeBill = (bill) => {
    const refundedTotalPaise = Number.isInteger(bill.refundedTotalPaise)
      ? Math.max(0, bill.refundedTotalPaise)
      : 0;
    const taxPaise = Number.isInteger(bill.taxPaise) ? Math.max(0, bill.taxPaise) : 0;
    const taxRate = Number.isFinite(Number(bill.taxRate)) ? Math.max(0, Number(bill.taxRate)) : 0;
    const cgstRate = Number.isFinite(Number(bill.cgstRate))
      ? Number(bill.cgstRate)
      : Math.round((taxRate / 2) * 100) / 100;
    const sgstRate = Number.isFinite(Number(bill.sgstRate))
      ? Number(bill.sgstRate)
      : Math.round((taxRate - cgstRate) * 100) / 100;
    const cgstPaise = Number.isInteger(bill.cgstPaise) ? bill.cgstPaise : Math.floor(taxPaise / 2);
    const sgstPaise = Number.isInteger(bill.sgstPaise) ? bill.sgstPaise : (taxPaise - cgstPaise);

    const status = bill.status || 'PAID';
    const paymentStatus = bill.paymentStatus || (
      status === 'CANCELLED'
        ? 'CANCELLED'
        : status === 'REFUNDED'
        ? 'REFUNDED'
        : status === 'PARTIALLY_REFUNDED'
        ? 'PARTIALLY_REFUNDED'
        : status === 'PENDING_VERIFICATION'
        ? 'PENDING_VERIFICATION'
        : 'PAID'
    );

    const { billDateIst, billMonthIst, billYearIst } = bill.billDateIst
      ? {
          billDateIst: bill.billDateIst,
          billMonthIst: bill.billMonthIst || bill.billDateIst.slice(0, 7),
          billYearIst: bill.billYearIst || bill.billDateIst.slice(0, 4),
        }
      : getIstPeriodKeys(bill.createdAt || Date.now());

    return {
      ...bill,
      status,
      paymentStatus,
      billDateIst,
      billMonthIst,
      billYearIst,
      cgstRate,
      sgstRate,
      cgstPaise,
      sgstPaise,
      cgstAmount: paiseToRupees(cgstPaise),
      sgstAmount: paiseToRupees(sgstPaise),
      discountType: bill.discountType || (bill.discountPaise > 0 ? 'FIXED' : 'NONE'),
      refundedTotalPaise,
      refundedTotal: paiseToRupees(refundedTotalPaise),
      paymentReference: bill.paymentReference ?? null,
      refundHistory: Array.isArray(bill.refundHistory) ? bill.refundHistory : [],
      settingsSnapshot: bill.settingsSnapshot || {
        restaurantName: fallbackSettingsSnapshot.restaurantName || '',
        tagline: fallbackSettingsSnapshot.tagline || '',
        address: fallbackSettingsSnapshot.address || '',
        phone: fallbackSettingsSnapshot.phone || '',
        gstEnabled: Boolean(taxRate > 0 || fallbackSettingsSnapshot.gstEnabled),
        gstin: fallbackSettingsSnapshot.gstin || '',
        cgstRate,
        sgstRate,
        footerText: fallbackSettingsSnapshot.footerText || '',
      },
    };
  };

  for (const b of bills) {
    await tx.table('localBills').put(upgradeBill(b));
  }
  for (const ab of archived) {
    await tx.table('archivedBills').put(upgradeBill(ab));
  }

  for (const it of items) {
    const m = menuById.get(Number(it.menuItemId));
    if (it.categoryId === undefined || !it.categoryName) {
      await tx.table('localBillItems').put({
        ...it,
        categoryId: it.categoryId ?? m?.categoryId ?? null,
        categoryName: it.categoryName ?? m?.categoryName ?? 'Uncategorized',
      });
    }
  }

  for (const ait of archivedItems) {
    const m = menuById.get(Number(ait.menuItemId));
    if (ait.categoryId === undefined || !ait.categoryName) {
      await tx.table('archivedBillItems').put({
        ...ait,
        categoryId: ait.categoryId ?? m?.categoryId ?? null,
        categoryName: ait.categoryName ?? m?.categoryName ?? 'Uncategorized',
      });
    }
  }
});

// =============================================================================
// STORAGE PERSISTENCE & LOCAL SETTINGS
// =============================================================================

/**
 * Requests browser persistent storage to protect IndexedDB from automatic eviction.
 * Logs a warning if denied or unsupported.
 */
export async function requestPersistentStorage() {
  if (typeof navigator === 'undefined' || !navigator.storage) {
    console.warn('[POS Storage] navigator.storage API is unavailable in this environment.');
    return { supported: false, persisted: false, status: 'unsupported' };
  }

  try {
    let persisted = false;
    if (typeof navigator.storage.persisted === 'function') {
      persisted = await navigator.storage.persisted();
    }
    if (!persisted && typeof navigator.storage.persist === 'function') {
      persisted = await navigator.storage.persist();
    }

    if (!persisted) {
      console.warn(
        '[POS Storage] Persistent storage was NOT granted by browser. Local bills remain in IndexedDB, but regular USB/cloud backups are recommended.'
      );
    }

    return {
      supported: true,
      persisted: Boolean(persisted),
      status: persisted ? 'persistent' : 'temporary',
    };
  } catch (err) {
    console.warn('[POS Storage] Failed to request persistent storage:', err);
    return { supported: true, persisted: false, status: 'temporary', error: err.message };
  }
}

export async function getLocalRestaurantSettings() {
  try {
    const rec = await db.appSettings.get('restaurant_settings');
    if (rec && rec.value && typeof rec.value === 'object') {
      return { ...DEFAULT_LOCAL_SETTINGS, ...rec.value };
    }
  } catch (err) {
    console.warn('Error loading local restaurant settings:', err);
  }
  return { ...DEFAULT_LOCAL_SETTINGS };
}

export async function saveLocalRestaurantSettings(settings = {}, options = {}) {
  await assertManagerPermission(options, 'modify restaurant settings');

  const existing = await getLocalRestaurantSettings();
  const nextGstEnabled = Boolean(
    settings.gstEnabled !== undefined ? settings.gstEnabled : existing.gstEnabled
  );
  const normalizedGstin = String(
    settings.gstin !== undefined ? settings.gstin : (existing.gstin || '')
  )
    .trim()
    .toUpperCase();

  if (nextGstEnabled && normalizedGstin && !/^[0-9A-Z]{15}$/.test(normalizedGstin)) {
    throw new Error('GSTIN must be exactly 15 alphanumeric characters.');
  }

  const rawCgst = settings.cgstRate !== undefined ? Number(settings.cgstRate) : Number(existing.cgstRate || 0);
  const rawSgst = settings.sgstRate !== undefined ? Number(settings.sgstRate) : Number(existing.sgstRate || 0);
  if (!Number.isFinite(rawCgst) || rawCgst < 0 || rawCgst > 50 || !Number.isFinite(rawSgst) || rawSgst < 0 || rawSgst > 50) {
    throw new Error('CGST and SGST rates must be valid percentages between 0 and 50.');
  }

  const merged = {
    ...existing,
    ...settings,
    restaurantName: String(
      settings.restaurantName !== undefined ? settings.restaurantName : (existing.restaurantName || '')
    ).trim(),
    tagline: String(settings.tagline !== undefined ? settings.tagline : (existing.tagline || '')).trim(),
    address: String(settings.address !== undefined ? settings.address : (existing.address || '')).trim(),
    phone: String(settings.phone !== undefined ? settings.phone : (existing.phone || '')).trim(),
    footerText: String(
      settings.footerText !== undefined ? settings.footerText : (existing.footerText || '')
    ).trim(),
    gstEnabled: nextGstEnabled,
    gstin: normalizedGstin,
    cgstRate: nextGstEnabled ? Math.round(rawCgst * 100) / 100 : 0,
    sgstRate: nextGstEnabled ? Math.round(rawSgst * 100) / 100 : 0,
    updatedAt: Date.now(),
  };

  await db.appSettings.put({
    key: 'restaurant_settings',
    value: merged,
    updatedAt: merged.updatedAt,
  });

  return merged;
}

// =============================================================================
// IN-PROGRESS DRAFT CART PERSISTENCE & CATALOG REVALIDATION
// =============================================================================

export async function saveDraftOrder(draft = {}) {
  const record = {
    key: 'active_draft',
    cart: Array.isArray(draft.cart) ? draft.cart : [],
    orderType: draft.orderType === 'TAKEAWAY' ? 'TAKEAWAY' : 'DINE_IN',
    cabinTableRef: typeof draft.cabinTableRef === 'string' ? draft.cabinTableRef : '',
    customerPhone: typeof draft.customerPhone === 'string' ? draft.customerPhone : '',
    customerName: typeof draft.customerName === 'string' ? draft.customerName : '',
    selectedCartItemId: draft.selectedCartItemId ?? null,
    updatedAt: Date.now(),
  };
  await db.draftOrder.put(record);
  return record;
}

export async function getDraftOrder() {
  return await db.draftOrder.get('active_draft');
}

export async function clearDraftOrder() {
  await db.draftOrder.delete('active_draft');
}

/**
 * Revalidates a persisted draft order against the current cached catalog:
 * - Drops items that no longer exist in catalog or are marked unavailable (86).
 * - Refreshes item prices from the catalog (integer paise -> paiseToRupees).
 * - Reports exact dropped items and price changes for cashier transparency.
 */
export function reconcileDraftCartWithCatalog(draft, catalogItems = []) {
  if (!draft) {
    return {
      restoredDraft: null,
      changes: { droppedItems: [], priceUpdates: [], hasChanges: false },
    };
  }

  const rawCart = Array.isArray(draft.cart) ? draft.cart : [];
  const droppedItems = [];
  const priceUpdates = [];
  const validatedCart = [];

  for (const draftItem of rawCart) {
    const match = catalogItems.find((m) => Number(m.id) === Number(draftItem.id));
    if (!match) {
      droppedItems.push({
        id: draftItem.id,
        name: draftItem.name || `Item #${draftItem.id}`,
        reason: 'removed',
      });
      continue;
    }

    const isAvailable = match.available ?? match.isAvailable ?? true;
    if (!isAvailable) {
      droppedItems.push({
        id: match.id,
        name: match.name || draftItem.name,
        reason: 'unavailable',
      });
      continue;
    }

    const oldPricePaise = toPaise(draftItem.price ?? draftItem.unitPrice ?? 0);
    const catalogPricePaise = toPaise(match.price ?? 0);
    const newPriceRupees = paiseToRupees(catalogPricePaise);

    if (catalogPricePaise !== oldPricePaise) {
      priceUpdates.push({
        id: match.id,
        name: match.name,
        oldPrice: paiseToRupees(oldPricePaise),
        newPrice: newPriceRupees,
      });
    }

    validatedCart.push({
      id: match.id,
      name: match.name,
      hindiName: match.hindiName,
      price: newPriceRupees,
      unitPricePaise: catalogPricePaise,
      veg: match.veg ?? match.isVeg ?? true,
      quantity: Math.max(1, Math.trunc(Number(draftItem.quantity || 1))),
      notes: typeof draftItem.notes === 'string' ? draftItem.notes : '',
    });
  }

  const hasChanges = droppedItems.length > 0 || priceUpdates.length > 0;
  const selectedStillExists = validatedCart.some((i) => Number(i.id) === Number(draft.selectedCartItemId));

  return {
    restoredDraft: {
      cart: validatedCart,
      orderType: draft.orderType === 'TAKEAWAY' ? 'TAKEAWAY' : 'DINE_IN',
      cabinTableRef: typeof draft.cabinTableRef === 'string' ? draft.cabinTableRef : '',
      customerPhone: typeof draft.customerPhone === 'string' ? draft.customerPhone : '',
      customerName: typeof draft.customerName === 'string' ? draft.customerName : '',
      selectedCartItemId: selectedStillExists ? draft.selectedCartItemId : null,
    },
    changes: {
      droppedItems,
      priceUpdates,
      hasChanges,
    },
  };
}

// =============================================================================
// CATALOG CACHING
// =============================================================================

export async function cacheCatalog(categories = [], menuItems = []) {
  return await db.transaction('rw', db.categories, db.menuItems, db.syncMetadata, async () => {
    await db.categories.clear();
    await db.menuItems.clear();

    if (categories.length > 0) {
      await db.categories.bulkAdd(categories);
    }
    if (menuItems.length > 0) {
      await db.menuItems.bulkAdd(menuItems);
    }

    await db.syncMetadata.put({
      key: 'catalog',
      lastSyncAt: Date.now(),
      categoryCount: categories.length,
      itemCount: menuItems.length,
    });
  });
}

export async function getCachedCatalog() {
  const [categories, menuItems, meta] = await Promise.all([
    db.categories.orderBy('displayOrder').toArray(),
    db.menuItems.toArray(),
    db.syncMetadata.get('catalog'),
  ]);

  return {
    categories,
    menuItems,
    lastSyncAt: meta ? meta.lastSyncAt : null,
    isCached: categories.length > 0 || menuItems.length > 0,
  };
}

// =============================================================================
// ATOMIC MONOTONIC IST BILL NUMBERING & LOCAL BILL CREATION
// =============================================================================

/**
 * Generates the next atomic, monotonic local bill number in IST: TSS-YYYYMMDD-XXXX.
 * Uses billSequences store inside a Dexie rw transaction so archival/deletion
 * cannot reset numbering and midnight rollover uses Asia/Kolkata.
 *
 * NOTE / KNOWN ISSUE (Phase 6A -> Phase 6C):
 * Local bills use the same TSS-YYYYMMDD-XXXX pattern as the Spring Boot backend
 * (BillService.java). While the online billing path remains active in Phase 6A/6B,
 * online and offline billing on the same day could issue colliding bill numbers.
 * Phase 6C will resolve this by removing the online billing path / unifying local sequences.
 */
export async function getNextBillNumber(timestampMs = Date.now()) {
  return await db.transaction(
    'rw',
    [db.billSequences, db.localBills, db.archivedBills],
    async () => {
      return await allocateNextBillNumberInCurrentTx(timestampMs);
    }
  );
}

async function allocateNextBillNumberInCurrentTx(timestampMs = Date.now()) {
  const { billDateIst, billMonthIst, billYearIst } = getIstPeriodKeys(timestampMs);
  const compactDate = billDateIst.replace(/-/g, '');

  const seqRecord = await db.billSequences.get(billDateIst);
  let maxSeq = seqRecord?.lastSeq || 0;

  // Safeguard: ensure sequence also exceeds any restored/legacy bill for that IST day
  const [activeForDay, archivedForDay] = await Promise.all([
    db.localBills.where('billDateIst').equals(billDateIst).toArray(),
    db.archivedBills.where('billDateIst').equals(billDateIst).toArray(),
  ]);

  for (const row of [...activeForDay, ...archivedForDay]) {
    maxSeq = Math.max(
      maxSeq,
      extractSequenceForDate(row.billNumber, compactDate),
      extractSequenceForDate(row.localReference, compactDate)
    );
  }

  let nextSeq = maxSeq + 1;
  let billNumber = `TSS-${compactDate}-${String(nextSeq).padStart(4, '0')}`;

  // Loop until guaranteed non-colliding in both active and archived stores
  // (protects against pre-seeded/restored higher bill numbers)
  while (
    (await db.localBills.where('billNumber').equals(billNumber).first()) ||
    (await db.localBills.where('localReference').equals(billNumber).first()) ||
    (await db.archivedBills.where('billNumber').equals(billNumber).first())
  ) {
    nextSeq += 1;
    billNumber = `TSS-${compactDate}-${String(nextSeq).padStart(4, '0')}`;
  }

  await db.billSequences.put({
    dateIst: billDateIst,
    lastSeq: nextSeq,
    updatedAt: Date.now(),
  });

  return {
    billNumber,
    billDateIst,
    billMonthIst,
    billYearIst,
    seq: nextSeq,
  };
}

/**
 * @deprecated Retained temporarily for backwards compatibility; delegates to IST atomic generator.
 */
export async function generateProvisionalReference() {
  const { billNumber } = await getNextBillNumber(Date.now());
  return billNumber;
}

export function sanitizePaymentReference(rawRef, paymentMethod = 'CASH') {
  if (rawRef === undefined || rawRef === null) return null;
  const trimmed = String(rawRef).trim().slice(0, 64);
  if (!trimmed) return null;
  if (paymentMethod === 'CARD') {
    const digitsOnly = trimmed.replace(/\D/g, '');
    if (digitsOnly.length >= 13 && digitsOnly.length <= 19) {
      throw new Error('Never enter full card numbers. Record only the terminal approval code / last 4 digits.');
    }
  }
  return trimmed;
}

/**
 * Formats an IST timestamp string for human-readable audit & receipt displays.
 */
export function formatIstDateTime(input = Date.now()) {
  const d = new Date(Number.isFinite(Number(input)) ? Number(input) : input);
  const safe = isNaN(d.getTime()) ? new Date() : d;
  return {
    dateIst: formatIstDate(safe),
    timeIst: safe.toLocaleTimeString('en-IN', {
      timeZone: 'Asia/Kolkata',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: true,
    }),
  };
}

/**
 * Persists a local-authoritative POS bill atomically in IndexedDB (Phase 6C):
 * - Integer paise single source of truth (subtotal, discount, cgst/sgst, totalTax, grandTotal)
 * - Role-validated discount policy & historical item + settings snapshots
 * - Atomic monotonic IST TSS-YYYYMMDD-XXXX bill number + crypto UUID idempotency
 * - Explicit payment status differentiation: PAID vs PENDING_VERIFICATION for UPI/CARD
 * - Immutable billEvents audit log & atomic active_draft cleanup
 */
export async function createLocalBill(billPayload) {
  if (!billPayload || !Array.isArray(billPayload.items) || billPayload.items.length === 0) {
    throw new Error('Cannot create bill with empty items.');
  }

  const now = Number.isFinite(Number(billPayload.createdAt))
    ? Number(billPayload.createdAt)
    : Date.now();

  const clientUuid = (typeof billPayload.clientUuid === 'string' && billPayload.clientUuid.trim())
    ? billPayload.clientUuid.trim()
    : generateUuid();

  const paymentMethod = ['CASH', 'UPI', 'CARD'].includes(billPayload.paymentMethod)
    ? billPayload.paymentMethod
    : (billPayload.paymentMethod || 'CASH');

  if (!['CASH', 'UPI', 'CARD'].includes(paymentMethod)) {
    throw new Error(`Unsupported payment method: ${paymentMethod}`);
  }

  const sanitizedRef = sanitizePaymentReference(billPayload.paymentReference, paymentMethod);

  return await db.transaction(
    'rw',
    [
      db.localBills,
      db.localBillItems,
      db.billSequences,
      db.archivedBills,
      db.billEvents,
      db.menuItems,
      db.categories,
      db.customers,
      db.syncQueue,
      db.operationRecords,
      db.draftOrder,
      db.appSettings,
    ],
    async () => {
      // 1. Idempotency guard: if clientUuid already committed, return existing bill
      const existingBill = await db.localBills.where('clientUuid').equals(clientUuid).first();
      if (existingBill) {
        const existingItems = await db.localBillItems
          .where('clientUuid')
          .equals(clientUuid)
          .toArray();
        return {
          ...existingBill,
          items: existingItems,
          isDuplicatePrevented: true,
        };
      }

      // 2. Load authoritative local settings & capture immutable snapshot
      const settingsRec = await db.appSettings.get('restaurant_settings');
      const localSettings = settingsRec?.value
        ? { ...DEFAULT_LOCAL_SETTINGS, ...settingsRec.value }
        : { ...DEFAULT_LOCAL_SETTINGS };

      const gstEnabled = billPayload.gstEnabled !== undefined
        ? Boolean(billPayload.gstEnabled)
        : Boolean(localSettings.gstEnabled);

      const cgstRate = gstEnabled
        ? Number(billPayload.cgstRate !== undefined ? billPayload.cgstRate : (localSettings.cgstRate || 0))
        : 0;
      const sgstRate = gstEnabled
        ? Number(billPayload.sgstRate !== undefined ? billPayload.sgstRate : (localSettings.sgstRate || 0))
        : 0;
      const configuredTaxRate = Number(cgstRate) + Number(sgstRate);
      const taxRatePercent = billPayload.taxRate !== undefined && billPayload.taxRate !== null
        ? Number(billPayload.taxRate)
        : configuredTaxRate;

      // Enrich item category snapshots from IndexedDB catalog if not already attached
      const [allMenu, allCats] = await Promise.all([db.menuItems.toArray(), db.categories.toArray()]);
      const menuById = new Map(allMenu.map((m) => [Number(m.id), m]));
      const catById = new Map(allCats.map((c) => [Number(c.id), c.name]));

      const enrichedItems = billPayload.items.map((item) => {
        const menuRec = menuById.get(Number(item.menuItemId ?? item.id));
        const categoryId = item.categoryId ?? menuRec?.categoryId ?? null;
        const categoryName = item.categoryName ?? menuRec?.categoryName ?? (categoryId ? catById.get(Number(categoryId)) : null) ?? 'Uncategorized';
        return {
          ...item,
          categoryId,
          categoryName,
        };
      });

      const baseTotals = calculateOrderTotals(enrichedItems, { discountPaise: 0, gstEnabled: false });

      // Validate discount in integer paise with role policy
      let discountType = 'NONE';
      let discountValue = 0;
      let discountPaise = 0;

      if (billPayload.discountType && billPayload.discountType !== 'NONE') {
        const validated = validateDiscountInput({
          subtotalPaise: baseTotals.subtotalPaise,
          discountType: billPayload.discountType,
          discountValue: billPayload.discountValue,
          actorRole: billPayload.actorRole || 'MANAGER',
        });
        discountType = validated.discountType;
        discountValue = validated.discountValue;
        discountPaise = validated.discountPaise;
      } else {
        const rawDiscountPaise = Number.isInteger(billPayload.discountPaise)
          ? billPayload.discountPaise
          : toPaise(billPayload.discountAmount || 0);
        if (rawDiscountPaise > 0) {
          const validated = validateDiscountInput({
            subtotalPaise: baseTotals.subtotalPaise,
            discountType: 'FIXED',
            discountValue: paiseToRupees(rawDiscountPaise),
            actorRole: billPayload.actorRole || 'MANAGER',
          });
          discountType = 'FIXED';
          discountValue = validated.discountValue;
          discountPaise = validated.discountPaise;
        }
      }

      // 3. Calculate order financials strictly in integer paise
      const totals = calculateOrderTotals(enrichedItems, {
        discountPaise,
        gstEnabled,
        taxRatePercent,
        cgstRate: billPayload.taxRate !== undefined ? undefined : cgstRate,
        sgstRate: billPayload.taxRate !== undefined ? undefined : sgstRate,
      });

      // 4. Cash tender & electronic payment verification semantics
      const hasExplicitTendered =
        billPayload.cashTenderedPaise !== undefined ||
        (billPayload.cashTendered !== undefined && billPayload.cashTendered !== null && billPayload.cashTendered !== '');

      const rawTenderedPaise = Number.isInteger(billPayload.cashTenderedPaise)
        ? billPayload.cashTenderedPaise
        : (hasExplicitTendered ? toPaise(billPayload.cashTendered) : totals.grandTotalPaise);

      if (!Number.isFinite(rawTenderedPaise) || rawTenderedPaise < 0) {
        throw new Error('Invalid cash tendered amount.');
      }

      if (paymentMethod === 'CASH' && rawTenderedPaise < totals.grandTotalPaise) {
        throw new Error('Cash tendered cannot be less than grand total.');
      }

      const changePaise = paymentMethod === 'CASH'
        ? Math.max(0, rawTenderedPaise - totals.grandTotalPaise)
        : 0;

      // CRITICAL 6C.3: Never mark offline/unverified UPI/CARD as PAID unless explicitly verified with reference
      let billStatus = 'PAID';
      let paymentStatus = 'PAID';
      if (paymentMethod === 'UPI' || paymentMethod === 'CARD') {
        const isExplicitlyVerified = billPayload.paymentVerified === true && Boolean(sanitizedRef);
        billStatus = isExplicitlyVerified ? 'PAID' : 'PENDING_VERIFICATION';
        paymentStatus = billStatus;
      }

      // 5. Allocate atomic monotonic IST bill number
      const { billNumber, billDateIst, billMonthIst, billYearIst } =
        await allocateNextBillNumberInCurrentTx(now);

      const localReference = (typeof billPayload.localReference === 'string' && billPayload.localReference.trim())
        ? billPayload.localReference.trim()
        : billNumber;

      const settingsSnapshot = {
        restaurantName: localSettings.restaurantName || '',
        tagline: localSettings.tagline || '',
        address: localSettings.address || '',
        phone: localSettings.phone || '',
        gstEnabled,
        gstin: gstEnabled ? (localSettings.gstin || '') : '',
        cgstRate: totals.cgstRate,
        sgstRate: totals.sgstRate,
        footerText: localSettings.footerText || '',
      };

      const cleanCustomerPhone = billPayload.customerPhone ? normalizeIndianPhone(billPayload.customerPhone) : null;

      const billRecord = {
        clientUuid,
        localReference,
        billNumber,
        serverBillId: null,
        serverBillNumber: null,
        status: billStatus,
        paymentStatus,
        syncStatus: 'LOCAL_ONLY',
        cashierId: billPayload.cashierId ?? null,
        cashierName: billPayload.cashierName || 'Counter Staff',
        deviceId: billPayload.deviceId || 'LOCAL-COUNTER-1',
        orderType: billPayload.orderType === 'TAKEAWAY' ? 'TAKEAWAY' : 'DINE_IN',
        cabinTableRef: billPayload.cabinTableRef || null,
        customerName: billPayload.customerName || 'Walk-in Customer',
        customerPhone: cleanCustomerPhone || null,
        paymentMethod,
        paymentReference: sanitizedRef,
        subtotalPaise: totals.subtotalPaise,
        discountType,
        discountValue,
        discountPaise: totals.discountPaise,
        cgstRate: totals.cgstRate,
        sgstRate: totals.sgstRate,
        cgstPaise: totals.cgstPaise,
        sgstPaise: totals.sgstPaise,
        taxPaise: totals.taxPaise,
        grandTotalPaise: totals.grandTotalPaise,
        refundedTotalPaise: 0,
        cashTenderedPaise: paymentMethod === 'CASH' ? rawTenderedPaise : totals.grandTotalPaise,
        changePaise,
        taxRate: totals.taxRate,
        subtotal: totals.subtotal,
        discountAmount: totals.discountAmount,
        cgstAmount: totals.cgstAmount,
        sgstAmount: totals.sgstAmount,
        totalTax: totals.totalTax,
        grandTotal: totals.grandTotal,
        refundedTotal: 0,
        cashTendered: paiseToRupees(paymentMethod === 'CASH' ? rawTenderedPaise : totals.grandTotalPaise),
        changeAmount: paiseToRupees(changePaise),
        refundHistory: [],
        settingsSnapshot,
        notes: billPayload.notes || null,
        isOfflineCreated: true,
        isLocalAuthoritative: true,
        billDateIst,
        billMonthIst,
        billYearIst,
        billDate: billDateIst,
        createdAt: now,
        syncedAt: null,
      };

      const localBillId = await db.localBills.add(billRecord);

      const itemsToSave = totals.normalizedItems.map((item) => ({
        localBillId,
        clientUuid,
        menuItemId: item.menuItemId,
        categoryId: item.categoryId,
        categoryName: item.categoryName,
        name: item.name,
        unitPricePaise: item.unitPricePaise,
        unitPrice: item.unitPrice,
        quantity: item.quantity,
        subtotalPaise: item.subtotalPaise,
        subtotal: item.subtotal,
        notes: item.notes,
      }));

      await db.localBillItems.bulkAdd(itemsToSave);

      // Update local customer loyalty metrics atomically if customer exists & bill is PAID
      if (paymentStatus === 'PAID' && cleanCustomerPhone && cleanCustomerPhone.length === 10) {
        const cust = await db.customers.where('phone').equals(cleanCustomerPhone).first();
        if (cust) {
          const nextSpentPaise = (Number.isInteger(cust.totalSpentPaise) ? cust.totalSpentPaise : toPaise(cust.totalSpent ?? 0)) + totals.grandTotalPaise;
          await db.customers.update(cust.id, {
            visitCount: (cust.visitCount || 0) + 1,
            totalSpentPaise: nextSpentPaise,
            totalSpent: paiseToRupees(nextSpentPaise),
            updatedAt: now,
          });
        }
      }

      // Record immutable audit event
      await db.billEvents.add({
        billClientUuid: clientUuid,
        billNumber,
        eventType: 'CREATED',
        statusAfter: billStatus,
        paymentMethod,
        paymentReference: sanitizedRef,
        amountPaise: totals.grandTotalPaise,
        actorStaffId: billPayload.cashierId ?? null,
        actorName: billPayload.cashierName || 'Counter Staff',
        reason: billPayload.orderNotes || null,
        businessDateIst: billDateIst,
        createdAt: now,
      });

      await db.operationRecords.put({
        operationKey: clientUuid,
        cashierId: billPayload.cashierId ?? null,
        status: 'SUCCEEDED',
        clientUuid,
        billNumber,
        createdAt: now,
      });

      // Clear active draft cart atomically upon successful bill persistence
      await db.draftOrder.delete('active_draft');

      return {
        ...billRecord,
        id: localBillId,
        items: itemsToSave,
      };
    }
  );
}

// ---- Phase 6C: Bill History, Verification, Cancellation, Refund & Receipt Snapshot ----

export async function queryLocalBills(filters = {}) {
  const {
    search = '',
    dateIst = '',
    startDateIst = '',
    endDateIst = '',
    cashierId = '',
    paymentMethod = 'ALL',
    status = 'ALL',
    includeArchived = false,
    limit = 200,
  } = filters || {};

  const activeRows = (await db.localBills.toArray()).map((b) => ({ ...b, isArchived: false }));
  const archivedRows = includeArchived
    ? (await db.archivedBills.toArray()).map((b) => ({ ...b, isArchived: true }))
    : [];

  let combined = [...activeRows, ...archivedRows];
  const q = String(search || '').trim().toLowerCase();

  combined = combined.filter((bill) => {
    if (dateIst && bill.billDateIst !== dateIst) return false;
    if (startDateIst && bill.billDateIst < startDateIst) return false;
    if (endDateIst && bill.billDateIst > endDateIst) return false;
    if (cashierId !== '' && cashierId !== 'ALL' && Number(bill.cashierId) !== Number(cashierId)) return false;
    if (paymentMethod && paymentMethod !== 'ALL' && bill.paymentMethod !== paymentMethod) return false;
    if (status && status !== 'ALL' && (bill.status || bill.paymentStatus) !== status) return false;

    if (q) {
      const hay = `${bill.billNumber || ''} ${bill.localReference || ''} ${bill.customerName || ''} ${bill.customerPhone || ''} ${bill.cashierName || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  combined.sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));
  if (limit && limit > 0) {
    combined = combined.slice(0, limit);
  }

  // Attach items cleanly
  const allActiveItems = await db.localBillItems.toArray();
  const itemsByUuid = new Map();
  for (const it of allActiveItems) {
    if (!itemsByUuid.has(it.clientUuid)) itemsByUuid.set(it.clientUuid, []);
    itemsByUuid.get(it.clientUuid).push(it);
  }
  if (includeArchived && archivedRows.length > 0) {
    const allArchItems = await db.archivedBillItems.toArray();
    for (const ait of allArchItems) {
      if (!itemsByUuid.has(ait.clientUuid)) itemsByUuid.set(ait.clientUuid, []);
      itemsByUuid.get(ait.clientUuid).push(ait);
    }
  }

  return combined.map((bill) => ({
    ...bill,
    items: itemsByUuid.get(bill.clientUuid) || [],
  }));
}

export async function getLocalBillDetails(clientUuidOrNumber) {
  if (!clientUuidOrNumber) return null;
  let bill = await db.localBills.where('clientUuid').equals(clientUuidOrNumber).first();
  let isArchived = false;

  if (!bill) {
    bill = await db.localBills.where('billNumber').equals(clientUuidOrNumber).first();
  }
  if (!bill) {
    bill = await db.archivedBills.where('clientUuid').equals(clientUuidOrNumber).first();
    if (bill) isArchived = true;
  }
  if (!bill) {
    bill = await db.archivedBills.where('billNumber').equals(clientUuidOrNumber).first();
    if (bill) isArchived = true;
  }
  if (!bill) return null;

  const items = isArchived
    ? await db.archivedBillItems.where('clientUuid').equals(bill.clientUuid).toArray()
    : await db.localBillItems.where('clientUuid').equals(bill.clientUuid).toArray();

  const events = await db.billEvents.where('billClientUuid').equals(bill.clientUuid).toArray();
  events.sort((a, b) => Number(a.createdAt || 0) - Number(b.createdAt || 0));

  return {
    ...bill,
    isArchived,
    items,
    events,
  };
}

/**
 * Transitions a PENDING_VERIFICATION UPI/CARD bill to PAID once manually verified with a reference.
 */
export async function verifyPendingLocalBillPayment({
  clientUuid,
  paymentReference,
  actorId,
  actorName,
  actorRole,
} = {}) {
  const cleanRef = sanitizePaymentReference(paymentReference, 'CARD');
  if (!cleanRef) {
    throw new Error('A transaction reference / approval code is required to mark payment verified.');
  }

  if (actorRole !== 'MANAGER' && actorRole !== 'CASHIER') {
    throw new Error('Permission denied: Valid POS staff session is required.');
  }
  const actor = actorId ? await db.localStaff.get(Number(actorId)) : null;
  if (!actor || !actor.active) {
    throw new Error('Permission denied: Authenticated active staff account required.');
  }

  const now = Date.now();
  const { billDateIst } = getIstPeriodKeys(now);

  return await db.transaction('rw', [db.localBills, db.customers, db.billEvents], async () => {
    const bill = await db.localBills.where('clientUuid').equals(clientUuid).first();
    if (!bill) {
      throw new Error('Bill not found in active local store.');
    }
    if (bill.status !== 'PENDING_VERIFICATION' && bill.paymentStatus !== 'PENDING_VERIFICATION') {
      throw new Error(`Bill #${bill.billNumber} cannot be verified from status '${bill.status}'.`);
    }

    const updated = {
      ...bill,
      status: 'PAID',
      paymentStatus: 'PAID',
      paymentReference: cleanRef,
      verifiedAt: now,
      verifiedByStaffId: actor.id,
      verifiedByName: actorName || actor.fullName || actor.username,
    };

    await db.localBills.put(updated);

    if (bill.customerPhone && String(bill.customerPhone).length === 10) {
      const cust = await db.customers.where('phone').equals(bill.customerPhone).first();
      if (cust) {
        const nextSpentPaise = (Number.isInteger(cust.totalSpentPaise) ? cust.totalSpentPaise : toPaise(cust.totalSpent ?? 0)) + bill.grandTotalPaise;
        await db.customers.update(cust.id, {
          visitCount: (cust.visitCount || 0) + 1,
          totalSpentPaise: nextSpentPaise,
          totalSpent: paiseToRupees(nextSpentPaise),
          updatedAt: now,
        });
      }
    }

    await db.billEvents.add({
      billClientUuid: bill.clientUuid,
      billNumber: bill.billNumber,
      eventType: 'PAYMENT_VERIFIED',
      statusAfter: 'PAID',
      paymentMethod: bill.paymentMethod,
      paymentReference: cleanRef,
      amountPaise: bill.grandTotalPaise,
      actorStaffId: actor.id,
      actorName: actorName || actor.fullName || actor.username,
      reason: 'Manual counter verification confirmed with transaction reference',
      businessDateIst: billDateIst,
      createdAt: now,
    });

    return updated;
  });
}

/**
 * Cancels an unpaid / pending-verification bill before settlement (never deletes record).
 * Paid bills must use refundLocalBill() instead.
 */
export async function cancelLocalBill({ clientUuid, reason, actorId, actorRole } = {}) {
  const actor = await assertManagerPermission({ actorId, actorRole }, 'cancel a bill');
  const cleanReason = String(reason || '').trim();
  if (!cleanReason) {
    throw new Error('Cancellation reason is required.');
  }

  const now = Date.now();
  const { billDateIst } = getIstPeriodKeys(now);

  return await db.transaction('rw', [db.localBills, db.billEvents], async () => {
    const bill = await db.localBills.where('clientUuid').equals(clientUuid).first();
    if (!bill) {
      throw new Error('Bill not found.');
    }
    if (bill.status === 'CANCELLED') {
      throw new Error(`Bill #${bill.billNumber} is already cancelled.`);
    }
    if (bill.status === 'PAID' || bill.status === 'PARTIALLY_REFUNDED' || bill.status === 'REFUNDED') {
      throw new Error('Paid bills cannot be cancelled directly. Issue a refund instead so financial records remain accurate.');
    }

    const updated = {
      ...bill,
      status: 'CANCELLED',
      paymentStatus: 'CANCELLED',
      cancelledAt: now,
      cancelledDateIst: billDateIst,
      cancelReason: cleanReason,
      cancelledByStaffId: actor.id,
      cancelledByName: actor.fullName || actor.username,
    };

    await db.localBills.put(updated);

    await db.billEvents.add({
      billClientUuid: bill.clientUuid,
      billNumber: bill.billNumber,
      eventType: 'CANCELLED',
      statusAfter: 'CANCELLED',
      paymentMethod: bill.paymentMethod,
      amountPaise: bill.grandTotalPaise,
      actorStaffId: actor.id,
      actorName: actor.fullName || actor.username,
      reason: cleanReason,
      businessDateIst: billDateIst,
      createdAt: now,
    });

    return updated;
  });
}

/**
 * Issues a full or partial refund for a PAID / PARTIALLY_REFUNDED bill.
 * Preserves original totals and items; prevents duplicate/over-refunds atomically.
 */
export async function refundLocalBill({
  clientUuid,
  refundAmountPaise,
  refundMode = 'CASH_DRAWER',
  reason,
  actorId,
  actorRole,
} = {}) {
  const actor = await assertManagerPermission({ actorId, actorRole }, 'issue a bill refund');
  const cleanReason = String(reason || '').trim();
  if (!cleanReason) {
    throw new Error('Refund reason is required.');
  }

  const now = Date.now();
  const { billDateIst } = getIstPeriodKeys(now);

  return await db.transaction('rw', [db.localBills, db.billEvents], async () => {
    const bill = await db.localBills.where('clientUuid').equals(clientUuid).first();
    if (!bill) {
      throw new Error('Bill not found.');
    }
    if (bill.status !== 'PAID' && bill.status !== 'PARTIALLY_REFUNDED') {
      throw new Error(`Cannot refund bill with status '${bill.status}'. Only PAID or PARTIALLY_REFUNDED bills can be refunded.`);
    }

    const alreadyRefundedPaise = Number.isInteger(bill.refundedTotalPaise) ? bill.refundedTotalPaise : 0;
    const remainingPaise = Math.max(0, bill.grandTotalPaise - alreadyRefundedPaise);
    if (remainingPaise <= 0) {
      throw new Error(`Bill #${bill.billNumber} has already been fully refunded.`);
    }

    const targetRefundPaise = refundAmountPaise !== undefined && refundAmountPaise !== null
      ? Math.trunc(Number(refundAmountPaise))
      : remainingPaise;

    if (!Number.isFinite(targetRefundPaise) || targetRefundPaise <= 0) {
      throw new Error('Refund amount must be greater than ₹0.00.');
    }
    if (targetRefundPaise > remainingPaise) {
      throw new Error(
        `Refund amount (₹${paiseToRupees(targetRefundPaise).toFixed(2)}) exceeds remaining refundable balance (₹${paiseToRupees(remainingPaise).toFixed(2)}).`
      );
    }

    const nextRefundedTotalPaise = alreadyRefundedPaise + targetRefundPaise;
    const isFullRefund = nextRefundedTotalPaise >= bill.grandTotalPaise;
    const nextStatus = isFullRefund ? 'REFUNDED' : 'PARTIALLY_REFUNDED';

    const refundEntry = {
      id: generateUuid(),
      amountPaise: targetRefundPaise,
      amount: paiseToRupees(targetRefundPaise),
      mode: refundMode || 'CASH_DRAWER',
      reason: cleanReason,
      refundedAt: now,
      refundedDateIst: billDateIst,
      actorStaffId: actor.id,
      actorName: actor.fullName || actor.username,
      manualNote: 'Manual counter refund logged; cash/bank reversal is not automated.',
    };

    const updated = {
      ...bill,
      status: nextStatus,
      paymentStatus: nextStatus,
      refundedTotalPaise: nextRefundedTotalPaise,
      refundedTotal: paiseToRupees(nextRefundedTotalPaise),
      refundHistory: [...(Array.isArray(bill.refundHistory) ? bill.refundHistory : []), refundEntry],
      lastRefundAt: now,
      lastRefundDateIst: billDateIst,
    };

    await db.localBills.put(updated);

    await db.billEvents.add({
      billClientUuid: bill.clientUuid,
      billNumber: bill.billNumber,
      eventType: isFullRefund ? 'REFUNDED' : 'PARTIAL_REFUNDED',
      statusAfter: nextStatus,
      paymentMethod: refundMode || 'CASH_DRAWER',
      amountPaise: targetRefundPaise,
      actorStaffId: actor.id,
      actorName: actor.fullName || actor.username,
      reason: cleanReason,
      businessDateIst: billDateIst,
      createdAt: now,
    });

    return updated;
  });
}

/**
 * Rebuilds a clean receipt DTO strictly from the bill's saved snapshot and items.
 * Never invents fake address, phone, or GSTIN.
 */
export function buildReceiptPayloadFromBill(bill, fallbackSettings = DEFAULT_LOCAL_SETTINGS) {
  if (!bill) return null;
  const snap = bill.settingsSnapshot || fallbackSettings || DEFAULT_LOCAL_SETTINGS;
  const { dateIst, timeIst } = formatIstDateTime(bill.createdAt || Date.now());

  return {
    restaurantName: (snap.restaurantName || '').trim() || 'THE STATION STORIES',
    tagline: (snap.tagline || '').trim(),
    address: (snap.address || '').trim(),
    phone: (snap.phone || '').trim(),
    gstEnabled: Boolean(snap.gstEnabled || (bill.taxRate || 0) > 0 || (bill.taxPaise || 0) > 0),
    gstin: (snap.gstEnabled || (bill.taxRate || 0) > 0) ? ((snap.gstin || '').trim()) : '',
    billNumber: bill.billNumber || bill.localReference,
    localReference: bill.localReference,
    clientUuid: bill.clientUuid,
    date: bill.billDateIst || bill.billDate || dateIst,
    time: timeIst,
    orderType: bill.orderType || 'DINE_IN',
    cabinTableRef: bill.cabinTableRef || '',
    customerName: bill.customerName || '',
    customerPhone: bill.customerPhone || '',
    cashierName: bill.cashierName || 'Counter Staff',
    paymentMethod: bill.paymentMethod || 'CASH',
    paymentStatus: bill.paymentStatus || bill.status || 'PAID',
    paymentReference: bill.paymentReference || '',
    items: (bill.items || []).map((i) => ({
      name: i.name,
      quantity: i.quantity,
      unitPrice: Number.isInteger(i.unitPricePaise) ? paiseToRupees(i.unitPricePaise) : Number(i.unitPrice || 0),
      subtotal: Number.isInteger(i.subtotalPaise) ? paiseToRupees(i.subtotalPaise) : Number(i.subtotal || 0),
      notes: i.notes || '',
    })),
    subtotal: Number.isInteger(bill.subtotalPaise) ? paiseToRupees(bill.subtotalPaise) : Number(bill.subtotal || 0),
    discountAmount: Number.isInteger(bill.discountPaise) ? paiseToRupees(bill.discountPaise) : Number(bill.discountAmount || 0),
    cgstRate: bill.cgstRate ?? 0,
    sgstRate: bill.sgstRate ?? 0,
    cgstAmount: Number.isInteger(bill.cgstPaise) ? paiseToRupees(bill.cgstPaise) : Number(bill.cgstAmount || 0),
    sgstAmount: Number.isInteger(bill.sgstPaise) ? paiseToRupees(bill.sgstPaise) : Number(bill.sgstAmount || 0),
    taxRate: bill.taxRate ?? 0,
    totalTax: Number.isInteger(bill.taxPaise) ? paiseToRupees(bill.taxPaise) : Number(bill.totalTax ?? bill.taxAmount ?? 0),
    grandTotal: Number.isInteger(bill.grandTotalPaise) ? paiseToRupees(bill.grandTotalPaise) : Number(bill.grandTotal ?? bill.payableAmount ?? 0),
    refundedTotal: Number.isInteger(bill.refundedTotalPaise) ? paiseToRupees(bill.refundedTotalPaise) : Number(bill.refundedTotal || 0),
    footerText: (snap.footerText || '').trim(),
    printerWidth: '58mm',
  };
}

export async function getLocalBills(limit = 50) {
  const bills = await db.localBills.orderBy('createdAt').reverse().limit(limit).toArray();
  for (const bill of bills) {
    bill.items = await db.localBillItems.where('clientUuid').equals(bill.clientUuid).toArray();
  }
  return bills;
}

export async function getLocalBillByUuid(clientUuid) {
  const bill = await db.localBills.where('clientUuid').equals(clientUuid).first();
  if (bill) {
    bill.items = await db.localBillItems.where('clientUuid').equals(clientUuid).toArray();
  }
  return bill;
}

export async function updateLocalBillSyncSuccess(clientUuid, serverBillId, serverBillNumber, syncedAt = Date.now()) {
  return await db.transaction('rw', db.localBills, db.syncQueue, db.operationRecords, async () => {
    await db.localBills.where('clientUuid').equals(clientUuid).modify({
      syncStatus: 'SYNCED',
      serverBillId,
      serverBillNumber,
      syncedAt,
    });

    await db.syncQueue.where('clientUuid').equals(clientUuid).modify({
      status: 'SYNCED',
      updatedAt: Date.now(),
      error: null,
    });

    await db.operationRecords.where('operationKey').equals(clientUuid).modify({
      status: 'SUCCEEDED',
    });
  });
}

export async function updateLocalBillSyncFailure(clientUuid, errorMessage, isNeedsReview = false) {
  const status = isNeedsReview ? 'NEEDS_REVIEW' : 'FAILED';
  return await db.transaction('rw', db.localBills, db.syncQueue, db.operationRecords, async () => {
    await db.localBills.where('clientUuid').equals(clientUuid).modify({
      syncStatus: status,
    });

    await db.syncQueue.where('clientUuid').equals(clientUuid).modify((item) => {
      item.status = status;
      item.retryCount = (item.retryCount || 0) + 1;
      item.error = errorMessage;
      item.updatedAt = Date.now();
      const backoffSec = Math.min(60, Math.pow(2, item.retryCount) * 2) + Math.random();
      item.nextRetryAt = Date.now() + backoffSec * 1000;
    });

    await db.operationRecords.where('operationKey').equals(clientUuid).modify({
      status: isNeedsReview ? 'NEEDS_REVIEW' : 'DEFINITIVELY_FAILED',
    });
  });
}

// =============================================================================
// ONE-YEAR IST BILL ARCHIVAL (PHASE 6D — MANAGER ONLY, NEVER DELETES HISTORY)
// =============================================================================

const ARCHIVABLE_TERMINAL_STATUSES = new Set([
  'PAID',
  'CANCELLED',
  'REFUNDED',
  'PARTIALLY_REFUNDED',
]);

/**
 * Returns YYYY-MM-DD in Asia/Kolkata exactly 1 calendar year before referenceDateMs.
 * Uses IST calendar arithmetic (never UTC toISOString).
 */
export function computeIstOneYearCutoffDate(referenceDateMs = Date.now()) {
  const todayIst = formatIstDate(referenceDateMs);
  const [yStr, mStr, dStr] = todayIst.split('-');
  const prevYear = Number(yStr) - 1;
  // Handle leap-day Feb 29 safely -> Feb 28 on non-leap year
  if (mStr === '02' && dStr === '29') {
    const isLeap = (prevYear % 4 === 0 && prevYear % 100 !== 0) || prevYear % 400 === 0;
    if (!isLeap) {
      return `${String(prevYear).padStart(4, '0')}-02-28`;
    }
  }
  return `${String(prevYear).padStart(4, '0')}-${mStr}-${dStr}`;
}

export async function getArchiveEligibleStats(cutoffDateIst = computeIstOneYearCutoffDate()) {
  const [activeBills, archivedBills] = await Promise.all([
    db.localBills.toArray(),
    db.archivedBills.toArray(),
  ]);

  let eligibleCount = 0;
  let skippedPendingCount = 0;

  for (const bill of activeBills) {
    const billDateIst = bill.billDateIst || formatIstDate(bill.createdAt || Date.now());
    if (billDateIst < cutoffDateIst) {
      if (ARCHIVABLE_TERMINAL_STATUSES.has(bill.status || bill.paymentStatus || 'PAID')) {
        eligibleCount += 1;
      } else {
        skippedPendingCount += 1;
      }
    }
  }

  return {
    cutoffDateIst,
    activeTotalCount: activeBills.length,
    eligibleCount,
    skippedPendingCount,
    archivedTotalCount: archivedBills.length,
  };
}

/**
 * Moves terminal bills strictly older than cutoffDateIst (default 1 IST year ago)
 * into archivedBills + archivedBillItems atomically while preserving billSequences and audit logs.
 * Pending/unresolved transactions are NEVER archived. Safe to run repeatedly.
 */
export async function archiveOldLocalBills({
  actorId,
  actorRole,
  referenceDateMs = Date.now(),
  cutoffDateIst: explicitCutoff,
} = {}) {
  const actor = await assertManagerPermission({ actorId, actorRole }, 'archive historical bills');
  const cutoffDateIst = explicitCutoff || computeIstOneYearCutoffDate(referenceDateMs);
  const now = Date.now();
  const { billDateIst: actionDateIst } = getIstPeriodKeys(now);

  return await db.transaction(
    'rw',
    [db.localBills, db.localBillItems, db.archivedBills, db.archivedBillItems, db.billEvents],
    async () => {
      const [activeBills, existingArchived] = await Promise.all([
        db.localBills.toArray(),
        db.archivedBills.toArray(),
      ]);

      const archivedUuids = new Set(existingArchived.map((b) => b.clientUuid));
      let archivedCount = 0;
      let archivedItemsCount = 0;
      let skippedPendingCount = 0;

      for (const bill of activeBills) {
        const bDate = bill.billDateIst || formatIstDate(bill.createdAt || now);
        if (bDate >= cutoffDateIst) continue;

        const st = bill.status || bill.paymentStatus || 'PAID';
        if (!ARCHIVABLE_TERMINAL_STATUSES.has(st)) {
          skippedPendingCount += 1;
          continue;
        }

        const lineItems = await db.localBillItems.where('clientUuid').equals(bill.clientUuid).toArray();

        if (!archivedUuids.has(bill.clientUuid)) {
          const archivedRecord = {
            ...bill,
            isArchived: true,
            archivedAt: now,
            archivedByStaffId: actor.id,
            archivedByName: actor.fullName || actor.username,
          };
          delete archivedRecord.id;

          const newArchId = await db.archivedBills.add(archivedRecord);
          archivedUuids.add(bill.clientUuid);

          if (lineItems.length > 0) {
            const archItems = lineItems.map((it) => {
              const copy = {
                ...it,
                archivedBillId: newArchId,
              };
              delete copy.id;
              return copy;
            });
            await db.archivedBillItems.bulkAdd(archItems);
            archivedItemsCount += archItems.length;
          }

          await db.billEvents.add({
            billClientUuid: bill.clientUuid,
            billNumber: bill.billNumber,
            eventType: 'ARCHIVED',
            statusAfter: st,
            paymentMethod: bill.paymentMethod,
            amountPaise: bill.grandTotalPaise,
            actorStaffId: actor.id,
            actorName: actor.fullName || actor.username,
            reason: `Archived bills older than IST cutoff ${cutoffDateIst}`,
            businessDateIst: actionDateIst,
            createdAt: now,
          });
        }

        // Remove moved active row after confirmed archival copy in same atomic tx
        if (bill.id !== undefined) {
          await db.localBills.delete(bill.id);
        }
        if (lineItems.length > 0) {
          await db.localBillItems.where('clientUuid').equals(bill.clientUuid).delete();
        }
        archivedCount += 1;
      }

      return {
        cutoffDateIst,
        archivedCount,
        archivedItemsCount,
        skippedPendingCount,
      };
    }
  );
}

// =============================================================================
// SYNC QUEUE MANAGEMENT (Retained until Phase 6B)
// =============================================================================

export async function getPendingSyncQueue() {
  const now = Date.now();
  return await db.syncQueue
    .where('status')
    .equals('PENDING')
    .filter((item) => !item.nextRetryAt || item.nextRetryAt <= now)
    .toArray();
}

export async function getSyncStats() {
  const allQueue = await db.syncQueue.toArray();
  return {
    total: allQueue.length,
    pending: allQueue.filter((i) => i.status === 'PENDING').length,
    syncing: allQueue.filter((i) => i.status === 'SYNCING').length,
    synced: allQueue.filter((i) => i.status === 'SYNCED').length,
    failed: allQueue.filter((i) => i.status === 'FAILED').length,
    needsReview: allQueue.filter((i) => i.status === 'NEEDS_REVIEW').length,
  };
}

// =============================================================================
// DEVICE REGISTRATION & OFFLINE LEASE (Retained until Phase 6B)
// =============================================================================

export async function saveDeviceRegistration(deviceData) {
  await db.deviceRegistration.clear();
  return await db.deviceRegistration.put({
    deviceId: deviceData.deviceId,
    deviceName: deviceData.deviceName,
    registeredAt: deviceData.createdAt || Date.now(),
    isRevoked: Boolean(deviceData.isRevoked),
  });
}

export async function getRegisteredDevice() {
  return await db.deviceRegistration.toCollection().first();
}

export async function saveOfflineLease(leaseData) {
  const normalizedCashierId = !isNaN(Number(leaseData.cashierId)) ? Number(leaseData.cashierId) : leaseData.cashierId;
  return await db.offlineAuthorization.put({
    cashierId: normalizedCashierId,
    deviceId: leaseData.deviceId,
    cashierUsername: leaseData.cashierUsername,
    cashierFullName: leaseData.cashierFullName,
    leaseToken: leaseData.leaseToken || leaseData.token,
    publicKeySpkiBase64: leaseData.publicKeySpkiBase64 || leaseData.publicKey,
    issuedAt: leaseData.issuedAt,
    expiresAt: leaseData.expiresAt,
    pinHash: leaseData.pinHash || null,
    pinSalt: leaseData.pinSalt || null,
    cachedAt: Date.now(),
  });
}

export async function getOfflineLease(cashierId) {
  if (cashierId !== undefined && cashierId !== null) {
    const numId = Number(cashierId);
    let lease = !isNaN(numId) ? await db.offlineAuthorization.get(numId) : null;
    if (!lease) {
      lease = await db.offlineAuthorization.get(String(cashierId));
    }
    if (lease && lease.leaseToken) return lease;
  }
  return await db.offlineAuthorization.filter((item) => Boolean(item.leaseToken)).first();
}

export async function clearOfflineLeases() {
  return await db.offlineAuthorization.filter((item) => item.cashierId !== 'cashier_pin').delete();
}

// =============================================================================
// STANDALONE LOCAL CATALOG, CUSTOMER & STAFF CRUD (PHASE 6B)
// =============================================================================

async function assertManagerPermission(options = {}, actionLabel = 'perform this action') {
  if (options?.actorRole !== 'MANAGER') {
    throw new Error(`Permission denied: Only a POS Manager can ${actionLabel}.`);
  }
  const actorId = options?.actorId;
  if (actorId === undefined || actorId === null || !Number.isFinite(Number(actorId))) {
    throw new Error(`Permission denied: Verified active Manager identity is required to ${actionLabel}.`);
  }
  const actor = await db.localStaff.get(Number(actorId));
  if (!actor || !actor.active || actor.role !== 'MANAGER') {
    throw new Error(`Permission denied: Manager account is missing, inactive, or unauthorized to ${actionLabel}.`);
  }
  return actor;
}

export function normalizeIndianPhone(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) {
    return digits.slice(2);
  }
  return digits.slice(0, 10);
}

export function normalizeStaffUsername(raw) {
  return String(raw || '').trim().toLowerCase();
}

export function toSafeStaffSummary(record) {
  if (!record) return null;
  return {
    id: record.id,
    username: record.username,
    fullName: record.fullName,
    role: record.role,
    active: Boolean(record.active),
    createdAt: record.createdAt || null,
    updatedAt: record.updatedAt || null,
    lastLoginAt: record.lastLoginAt || null,
  };
}

// ---- Local Categories & Menu Items ----

export async function getLocalCategories({ activeOnly = false } = {}) {
  const [cats, items] = await Promise.all([
    db.categories.toArray(),
    db.menuItems.toArray(),
  ]);

  const countByCatId = new Map();
  for (const item of items) {
    if (item.active === false) continue;
    const key = Number(item.categoryId);
    countByCatId.set(key, (countByCatId.get(key) || 0) + 1);
  }

  return cats
    .filter((c) => (!activeOnly || c.active !== false))
    .map((c) => ({
      ...c,
      displayOrder: Number.isFinite(Number(c.displayOrder)) ? Number(c.displayOrder) : 0,
      active: c.active !== false,
      itemCount: countByCatId.get(Number(c.id)) || 0,
    }))
    .sort((a, b) => (a.displayOrder - b.displayOrder) || String(a.name || '').localeCompare(String(b.name || '')));
}

export async function getLocalMenuItems({ availableOnly = false, includeInactive = false } = {}) {
  const [cats, items] = await Promise.all([
    db.categories.toArray(),
    db.menuItems.toArray(),
  ]);
  const catNameById = new Map(cats.map((c) => [Number(c.id), c.name]));

  return items
    .filter((item) => {
      if (!includeInactive && item.active === false) return false;
      const isAvail = item.available !== false && item.isAvailable !== false;
      if (availableOnly && !isAvail) return false;
      return true;
    })
    .map((item) => {
      const pricePaise = Number.isInteger(item.pricePaise)
        ? Math.max(0, item.pricePaise)
        : Math.max(0, toPaise(item.price ?? 0));
      return {
        ...item,
        pricePaise,
        price: paiseToRupees(pricePaise),
        veg: item.veg !== undefined ? Boolean(item.veg) : (item.isVeg !== undefined ? Boolean(item.isVeg) : true),
        available: item.available !== false && item.isAvailable !== false,
        active: item.active !== false,
        categoryName: item.categoryName || catNameById.get(Number(item.categoryId)) || 'Uncategorized',
      };
    })
    .sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));
}

export async function getLocalCatalog() {
  const [categories, menuItems] = await Promise.all([
    getLocalCategories({ activeOnly: false }),
    getLocalMenuItems({ availableOnly: false, includeInactive: false }),
  ]);
  return {
    categories,
    menuItems,
    isEmpty: categories.length === 0 && menuItems.length === 0,
  };
}

export async function saveLocalCategory(payload = {}, options = {}) {
  await assertManagerPermission(options, 'manage categories');

  const name = String(payload.name || '').trim();
  if (!name) {
    throw new Error('Category name is required.');
  }

  return await db.transaction('rw', db.categories, async () => {
    const allCats = await db.categories.toArray();
    const isEdit = payload.id !== undefined && payload.id !== null;
    const existing = isEdit ? allCats.find((c) => Number(c.id) === Number(payload.id)) : null;

    if (isEdit && !existing) {
      throw new Error('Category not found.');
    }

    const duplicateName = allCats.find(
      (c) => String(c.name || '').trim().toLowerCase() === name.toLowerCase() && Number(c.id) !== Number(existing?.id)
    );
    if (duplicateName) {
      throw new Error(`Category '${name}' already exists.`);
    }

    const nextId = existing
      ? existing.id
      : allCats.reduce((max, c) => Math.max(max, Number(c.id) || 0), 0) + 1;

    const record = {
      ...(existing || {}),
      id: nextId,
      name,
      hindiName: payload.hindiName !== undefined ? String(payload.hindiName || '').trim() : (existing?.hindiName || ''),
      displayOrder: Number.isFinite(Number(payload.displayOrder))
        ? Number(payload.displayOrder)
        : (existing?.displayOrder ?? allCats.length + 1),
      active: payload.active !== undefined ? Boolean(payload.active) : (existing?.active ?? true),
      updatedAt: Date.now(),
    };

    await db.categories.put(record);
    return record;
  });
}

export async function deleteLocalCategory(categoryId, options = {}) {
  await assertManagerPermission(options, 'delete categories');

  return await db.transaction('rw', db.categories, db.menuItems, async () => {
    const numId = Number(categoryId);
    const itemsInCategory = await db.menuItems.where('categoryId').equals(numId).count();
    if (itemsInCategory > 0) {
      throw new Error('Cannot delete category while menu items belong to it. Reassign or delete items first.');
    }
    await db.categories.delete(numId);
    return { deletedId: numId };
  });
}

export async function saveLocalMenuItem(payload = {}, options = {}) {
  await assertManagerPermission(options, 'manage menu items');

  const name = String(payload.name || '').trim();
  if (!name) {
    throw new Error('Menu item name is required.');
  }

  const categoryId = Number(payload.categoryId);
  if (!Number.isFinite(categoryId) || categoryId <= 0) {
    throw new Error('Please select a valid category.');
  }

  const pricePaise = Number.isInteger(payload.pricePaise)
    ? payload.pricePaise
    : toPaise(payload.price);
  if (!Number.isInteger(pricePaise) || pricePaise < 0) {
    throw new Error('Price must be a valid non-negative amount.');
  }

  return await db.transaction('rw', db.categories, db.menuItems, async () => {
    const category = await db.categories.get(categoryId);
    if (!category) {
      throw new Error('Selected category does not exist.');
    }

    const allItems = await db.menuItems.toArray();
    const isEdit = payload.id !== undefined && payload.id !== null;
    const existing = isEdit ? allItems.find((i) => Number(i.id) === Number(payload.id)) : null;
    if (isEdit && !existing) {
      throw new Error('Menu item not found.');
    }

    const nextId = existing
      ? existing.id
      : allItems.reduce((max, i) => Math.max(max, Number(i.id) || 0), 0) + 1;

    const record = {
      ...(existing || {}),
      id: nextId,
      categoryId,
      categoryName: category.name,
      name,
      hindiName: payload.hindiName !== undefined ? String(payload.hindiName || '').trim() : (existing?.hindiName || ''),
      description: payload.description !== undefined ? String(payload.description || '').trim() : (existing?.description || ''),
      pricePaise,
      price: paiseToRupees(pricePaise),
      veg: payload.veg !== undefined ? Boolean(payload.veg) : (existing?.veg ?? true),
      available: payload.available !== undefined ? Boolean(payload.available) : (existing?.available ?? true),
      active: payload.active !== undefined ? Boolean(payload.active) : (existing?.active ?? true),
      updatedAt: Date.now(),
    };

    await db.menuItems.put(record);
    return record;
  });
}

export async function toggleLocalMenuItemAvailability(itemId, available, options = {}) {
  await assertManagerPermission(options, 'toggle item availability');

  return await db.transaction('rw', db.menuItems, async () => {
    const existing = await db.menuItems.get(Number(itemId));
    if (!existing) {
      throw new Error('Menu item not found.');
    }
    const updated = {
      ...existing,
      available: Boolean(available),
      updatedAt: Date.now(),
    };
    await db.menuItems.put(updated);
    return updated;
  });
}

export async function deleteLocalMenuItem(itemId, options = {}) {
  await assertManagerPermission(options, 'delete menu items');
  const numId = Number(itemId);
  await db.menuItems.delete(numId);
  return { deletedId: numId };
}

// ---- Local Customers ----

export async function getLocalCustomers(searchQuery = '') {
  const all = await db.customers.toArray();
  const q = String(searchQuery || '').trim().toLowerCase();

  return all
    .map((c) => {
      const totalSpentPaise = Number.isInteger(c.totalSpentPaise)
        ? Math.max(0, c.totalSpentPaise)
        : Math.max(0, toPaise(c.totalSpent ?? 0));
      return {
        ...c,
        totalSpentPaise,
        totalSpent: paiseToRupees(totalSpentPaise),
        visitCount: Number.isFinite(Number(c.visitCount ?? c.totalVisits))
          ? Number(c.visitCount ?? c.totalVisits)
          : 0,
        loyaltyPoints: Number.isFinite(Number(c.loyaltyPoints)) ? Number(c.loyaltyPoints) : 0,
      };
    })
    .filter((c) => {
      if (!q) return true;
      return (
        String(c.name || '').toLowerCase().includes(q) ||
        String(c.phone || '').includes(q)
      );
    })
    .sort((a, b) => (Number(b.updatedAt || 0) - Number(a.updatedAt || 0)) || String(a.name || '').localeCompare(String(b.name || '')));
}

export async function lookupLocalCustomerByPhone(phone) {
  const cleanPhone = normalizeIndianPhone(phone);
  if (cleanPhone.length !== 10) return null;

  const match = await db.customers.where('phone').equals(cleanPhone).first();
  if (!match) return null;

  const totalSpentPaise = Number.isInteger(match.totalSpentPaise)
    ? Math.max(0, match.totalSpentPaise)
    : Math.max(0, toPaise(match.totalSpent ?? 0));

  return {
    ...match,
    totalSpentPaise,
    totalSpent: paiseToRupees(totalSpentPaise),
    visitCount: Number.isFinite(Number(match.visitCount ?? match.totalVisits))
      ? Number(match.visitCount ?? match.totalVisits)
      : 0,
  };
}

export async function saveLocalCustomer(payload = {}) {
  const name = String(payload.name || '').trim();
  if (!name) {
    throw new Error('Customer name is required.');
  }

  const phone = normalizeIndianPhone(payload.phone);
  if (!/^\d{10}$/.test(phone)) {
    throw new Error('Customer phone number must be 10 digits.');
  }

  return await db.transaction('rw', db.customers, async () => {
    const allCustomers = await db.customers.toArray();
    const isEdit = payload.id !== undefined && payload.id !== null;
    const existing = isEdit ? allCustomers.find((c) => Number(c.id) === Number(payload.id)) : null;

    if (isEdit && !existing) {
      throw new Error('Customer not found.');
    }

    const duplicatePhone = allCustomers.find(
      (c) => String(c.phone) === phone && Number(c.id) !== Number(existing?.id)
    );
    if (duplicatePhone) {
      throw new Error(`A customer with phone '${phone}' already exists (${duplicatePhone.name}).`);
    }

    const totalSpentPaise = Number.isInteger(payload.totalSpentPaise)
      ? Math.max(0, payload.totalSpentPaise)
      : (existing && Number.isInteger(existing.totalSpentPaise)
        ? existing.totalSpentPaise
        : Math.max(0, toPaise(payload.totalSpent ?? existing?.totalSpent ?? 0)));

    const nextId = existing
      ? existing.id
      : allCustomers.reduce((max, c) => Math.max(max, Number(c.id) || 0), 0) + 1;

    const record = {
      ...(existing || {}),
      id: nextId,
      name,
      phone,
      notes: payload.notes !== undefined ? String(payload.notes || '').trim() : (existing?.notes || ''),
      visitCount: Number.isFinite(Number(payload.visitCount))
        ? Math.max(0, Math.trunc(Number(payload.visitCount)))
        : (existing?.visitCount ?? existing?.totalVisits ?? 0),
      loyaltyPoints: Number.isFinite(Number(payload.loyaltyPoints))
        ? Math.max(0, Math.trunc(Number(payload.loyaltyPoints)))
        : (existing?.loyaltyPoints ?? 0),
      totalSpentPaise,
      totalSpent: paiseToRupees(totalSpentPaise),
      createdAt: existing?.createdAt || Date.now(),
      updatedAt: Date.now(),
    };

    await db.customers.put(record);
    return record;
  });
}

export async function deleteLocalCustomer(customerId) {
  const numId = Number(customerId);
  await db.customers.delete(numId);
  return { deletedId: numId };
}

// ---- Local Staff Store (Low-level persistence; PIN hashing handled via offlineAuth.js) ----

export async function countLocalStaff() {
  const all = await db.localStaff.toArray();
  return {
    total: all.length,
    activeCount: all.filter((s) => s.active).length,
    activeManagers: all.filter((s) => s.active && s.role === 'MANAGER').length,
  };
}

export async function getLocalStaffList() {
  const all = await db.localStaff.toArray();
  return all
    .sort((a, b) => (a.role === b.role ? String(a.fullName || '').localeCompare(String(b.fullName || '')) : a.role === 'MANAGER' ? -1 : 1))
    .map(toSafeStaffSummary);
}

export async function getLocalStaffByIdForAuth(staffId) {
  if (staffId === undefined || staffId === null) return null;
  const numId = Number(staffId);
  if (!Number.isFinite(numId)) return null;
  return (await db.localStaff.get(numId)) || null;
}

export async function getLocalStaffByUsernameForAuth(username) {
  const normalized = normalizeStaffUsername(username);
  if (!normalized) return null;
  return (await db.localStaff.where('username').equals(normalized).first()) || null;
}

export async function saveLocalStaffRecord(staffPayload = {}, options = {}) {
  const isInitialSetup = options?.isInitialSetup === true;
  if (!isInitialSetup) {
    if (options?.actorRole !== 'MANAGER' || options?.actorId === undefined || options?.actorId === null) {
      throw new Error('Permission denied: Authenticated POS Manager identity is required to manage POS staff accounts.');
    }
  }

  const username = normalizeStaffUsername(staffPayload.username);
  if (!username || !/^[a-z0-9._-]{2,32}$/.test(username)) {
    throw new Error('Username must be 2 to 32 lowercase letters, numbers, dots, underscores, or hyphens.');
  }

  const fullName = String(staffPayload.fullName || '').trim();
  if (!fullName) {
    throw new Error('Staff full name is required.');
  }

  const role = staffPayload.role === 'MANAGER' ? 'MANAGER' : (staffPayload.role === 'CASHIER' ? 'CASHIER' : null);
  if (!role) {
    throw new Error('Role must be MANAGER or CASHIER.');
  }

  if (isInitialSetup && role !== 'MANAGER') {
    throw new Error('First-time local POS setup must create a MANAGER account.');
  }

  const now = Date.now();

  return await db.transaction('rw', db.localStaff, async () => {
    const allStaff = await db.localStaff.toArray();

    if (isInitialSetup) {
      if (allStaff.length > 0) {
        throw new Error('POS terminal is already initialized with local staff accounts. Please sign in.');
      }
    } else {
      const actor = allStaff.find((s) => Number(s.id) === Number(options.actorId));
      if (!actor || !actor.active || actor.role !== 'MANAGER') {
        throw new Error('Permission denied: Only an active POS Manager can manage POS staff accounts.');
      }
    }

    const isEdit = staffPayload.id !== undefined && staffPayload.id !== null;
    const existing = isEdit ? allStaff.find((s) => Number(s.id) === Number(staffPayload.id)) : null;

    if (isEdit && !existing) {
      throw new Error('Staff account not found.');
    }

    const duplicateUsername = allStaff.find(
      (s) => s.username === username && Number(s.id) !== Number(existing?.id)
    );
    if (duplicateUsername) {
      throw new Error(`Username '${username}' is already taken.`);
    }

    const nextActive = staffPayload.active !== undefined
      ? Boolean(staffPayload.active)
      : (existing ? Boolean(existing.active) : true);

    if (existing) {
      const otherActiveManagers = allStaff.filter(
        (s) => Number(s.id) !== Number(existing.id) && s.active && s.role === 'MANAGER'
      ).length;
      if (existing.role === 'MANAGER' && existing.active && (role !== 'MANAGER' || !nextActive) && otherActiveManagers === 0) {
        throw new Error('Cannot disable or demote the last active POS Manager.');
      }
      if (options?.actorId && Number(options.actorId) === Number(existing.id) && !nextActive) {
        throw new Error('You cannot disable your own currently signed-in account.');
      }
    }

    const pinSaltHex = staffPayload.pinSaltHex || existing?.pinSaltHex;
    const pinHashHex = staffPayload.pinHashHex || existing?.pinHashHex;
    if (!pinSaltHex || !pinHashHex) {
      throw new Error('Hashed PIN credentials are required.');
    }

    const record = {
      ...(existing || {}),
      username,
      fullName,
      role,
      active: nextActive,
      pinSaltHex,
      pinHashHex,
      createdAt: existing?.createdAt || now,
      updatedAt: now,
      lastLoginAt: existing?.lastLoginAt ?? null,
    };

    // Never allow plaintext pin keys on the persisted record
    delete record.pin;

    if (existing) {
      await db.localStaff.put(record);
      return toSafeStaffSummary(record);
    } else {
      const id = await db.localStaff.add(record);
      return toSafeStaffSummary({ ...record, id });
    }
  });
}

export async function recordLocalStaffLogin(staffId) {
  const numId = Number(staffId);
  if (!Number.isFinite(numId)) return;
  await db.localStaff.update(numId, { lastLoginAt: Date.now() });
}

export async function deleteLocalStaffRecord(staffId, options = {}) {
  if (options?.actorRole !== 'MANAGER' || options?.actorId === undefined || options?.actorId === null) {
    throw new Error('Permission denied: Authenticated POS Manager identity is required to delete POS staff accounts.');
  }
  const numId = Number(staffId);

  return await db.transaction('rw', db.localStaff, async () => {
    const allStaff = await db.localStaff.toArray();
    const actor = allStaff.find((s) => Number(s.id) === Number(options.actorId));
    if (!actor || !actor.active || actor.role !== 'MANAGER') {
      throw new Error('Permission denied: Only an active POS Manager can delete POS staff accounts.');
    }
    const target = allStaff.find((s) => Number(s.id) === numId);
    if (!target) {
      throw new Error('Staff account not found.');
    }
    if (options?.actorId && Number(options.actorId) === numId) {
      throw new Error('You cannot delete your own active account.');
    }
    if (target.role === 'MANAGER' && target.active) {
      const otherActiveManagers = allStaff.filter(
        (s) => Number(s.id) !== numId && s.active && s.role === 'MANAGER'
      ).length;
      if (otherActiveManagers === 0) {
        throw new Error('Cannot delete the last active POS Manager.');
      }
    }
    await db.localStaff.delete(numId);
    return { deletedId: numId };
  });
}

// =============================================================================
// FULL VERSIONED BACKUP & RESTORE (PHASE 6E — TRANSACTIONAL, ZERO OVERWRITE)
// =============================================================================

const SENSITIVE_SETTING_KEYS = new Set([
  'google_drive_oauth_token',
  'oauth_access_token',
  'oauth_secret',
]);

export async function exportBackupPayload() {
  const [
    localBills,
    localBillItems,
    billEvents,
    archivedBills,
    archivedBillItems,
    categories,
    menuItems,
    customers,
    localStaffRaw,
    appSettingsRaw,
    draftOrder,
    billSequences,
    syncQueue,
    syncMetadata,
  ] = await Promise.all([
    db.localBills.toArray(),
    db.localBillItems.toArray(),
    db.billEvents.toArray(),
    db.archivedBills.toArray(),
    db.archivedBillItems.toArray(),
    db.categories.toArray(),
    db.menuItems.toArray(),
    db.customers.toArray(),
    db.localStaff.toArray(),
    db.appSettings.toArray(),
    db.draftOrder.toArray(),
    db.billSequences.toArray(),
    db.syncQueue.toArray(),
    db.syncMetadata.toArray(),
  ]);

  // Never include plaintext PINs or temporary OAuth/session secrets in backups
  const localStaff = localStaffRaw.map((s) => {
    const clean = { ...s };
    delete clean.pin;
    return clean;
  });
  const appSettings = appSettingsRaw.filter((s) => !SENSITIVE_SETTING_KEYS.has(s.key));

  return {
    schemaVersion: CURRENT_SCHEMA_VERSION,
    localBills,
    localBillItems,
    billEvents,
    archivedBills,
    archivedBillItems,
    categories,
    menuItems,
    customers,
    localStaff,
    appSettings,
    draftOrder,
    billSequences,
    syncQueue,
    syncMetadata,
  };
}

export async function exportAllLocalData() {
  const payload = await exportBackupPayload();
  return {
    ...payload,
    version: '2.0.0',
    exportedAt: new Date().toISOString(),
    bills: payload.localBills,
    items: payload.localBillItems,
    queue: payload.syncQueue,
    settings: payload.appSettings,
    metadata: payload.syncMetadata,
    sequences: payload.billSequences,
  };
}

/**
 * Inspects a parsed backup data object against IndexedDB without mutating anything
 * to report incoming vs duplicate conflicts accurately.
 */
export async function previewBackupMerge(backupJson) {
  if (!backupJson || (!Array.isArray(backupJson.bills) && !Array.isArray(backupJson.localBills))) {
    throw new Error('Invalid backup data format: missing bills array');
  }

  const rawBills = backupJson.localBills || backupJson.bills || [];
  const rawArchived = Array.isArray(backupJson.archivedBills) ? backupJson.archivedBills : [];
  const rawStaff = Array.isArray(backupJson.localStaff) ? backupJson.localStaff : [];
  const rawCategories = Array.isArray(backupJson.categories) ? backupJson.categories : [];
  const rawMenuItems = Array.isArray(backupJson.menuItems) ? backupJson.menuItems : [];
  const rawCustomers = Array.isArray(backupJson.customers) ? backupJson.customers : [];
  const rawEvents = Array.isArray(backupJson.billEvents) ? backupJson.billEvents : [];

  const [existingActive, existingArchived, existingStaff, existingCust, existingCats, existingMenu] = await Promise.all([
    db.localBills.toArray(),
    db.archivedBills.toArray(),
    db.localStaff.toArray(),
    db.customers.toArray(),
    db.categories.toArray(),
    db.menuItems.toArray(),
  ]);

  const existingUuids = new Set([...existingActive, ...existingArchived].map((b) => b.clientUuid).filter(Boolean));
  const existingNums = new Set([...existingActive, ...existingArchived].map((b) => b.billNumber).filter(Boolean));
  const existingRefs = new Set([...existingActive, ...existingArchived].map((b) => b.localReference).filter(Boolean));
  const existingUsernames = new Set(existingStaff.map((s) => s.username));
  const existingPhones = new Set(existingCust.map((c) => c.phone));
  const existingCatIds = new Set(existingCats.map((c) => Number(c.id)));
  const existingMenuIds = new Set(existingMenu.map((m) => Number(m.id)));

  let billsNew = 0;
  let billsSkipped = 0;
  for (const rb of rawBills) {
    if (
      (rb.clientUuid && existingUuids.has(String(rb.clientUuid).trim())) ||
      (rb.billNumber && existingNums.has(String(rb.billNumber).trim())) ||
      (rb.localReference && existingRefs.has(String(rb.localReference).trim()))
    ) {
      billsSkipped += 1;
    } else {
      billsNew += 1;
    }
  }

  let archivedNew = 0;
  let archivedSkipped = 0;
  for (const ab of rawArchived) {
    if (
      (ab.clientUuid && existingUuids.has(String(ab.clientUuid).trim())) ||
      (ab.billNumber && existingNums.has(String(ab.billNumber).trim()))
    ) {
      archivedSkipped += 1;
    } else {
      archivedNew += 1;
    }
  }

  let staffNew = 0;
  let staffSkipped = 0;
  for (const st of rawStaff) {
    if (existingUsernames.has(normalizeStaffUsername(st.username))) staffSkipped += 1;
    else staffNew += 1;
  }

  let customersNew = 0;
  let customersSkipped = 0;
  for (const c of rawCustomers) {
    if (existingPhones.has(normalizeIndianPhone(c.phone))) customersSkipped += 1;
    else customersNew += 1;
  }

  return {
    toImport: {
      bills: billsNew,
      archivedBills: archivedNew,
      staff: staffNew,
      categories: rawCategories.filter((c) => !existingCatIds.has(Number(c.id))).length,
      menuItems: rawMenuItems.filter((m) => !existingMenuIds.has(Number(m.id))).length,
      customers: customersNew,
      billEvents: rawEvents.length,
    },
    conflictsSkipped: {
      bills: billsSkipped,
      archivedBills: archivedSkipped,
      staff: staffSkipped,
      customers: customersSkipped,
    },
  };
}

/**
 * Safely merges a validated backup payload (v1 through current v5) into IndexedDB
 * in a single atomic transaction without overwriting existing bills/users or dropping constraints.
 */
export async function importLocalData(backupJson, options = {}) {
  if (!backupJson || (!Array.isArray(backupJson.bills) && !Array.isArray(backupJson.localBills))) {
    throw new Error('Invalid backup data format: missing bills array');
  }

  const staffCounts = await countLocalStaff();
  if (staffCounts.total > 0 || options?.actorId !== undefined || options?.actorRole !== undefined) {
    await assertManagerPermission(options, 'restore POS backup data');
  }

  const incomingSchema = Number(backupJson.schemaVersion || 1);
  if (!Number.isFinite(incomingSchema) || incomingSchema < 1) {
    throw new Error(`Invalid backup schemaVersion: '${backupJson.schemaVersion}'.`);
  }
  if (incomingSchema > CURRENT_SCHEMA_VERSION) {
    throw new Error(
      `Unsupported backup schemaVersion ${incomingSchema} (this POS version supports up to schema v${CURRENT_SCHEMA_VERSION}).`
    );
  }

  const rawBills = backupJson.localBills || backupJson.bills || [];
  const rawItems = backupJson.localBillItems || backupJson.items || [];
  const rawEvents = Array.isArray(backupJson.billEvents) ? backupJson.billEvents : [];
  const rawArchivedBills = Array.isArray(backupJson.archivedBills) ? backupJson.archivedBills : [];
  const rawArchivedItems = Array.isArray(backupJson.archivedBillItems) ? backupJson.archivedBillItems : [];
  const rawCategories = Array.isArray(backupJson.categories) ? backupJson.categories : [];
  const rawMenuItems = Array.isArray(backupJson.menuItems) ? backupJson.menuItems : [];
  const rawCustomers = Array.isArray(backupJson.customers) ? backupJson.customers : [];
  const rawStaff = Array.isArray(backupJson.localStaff) ? backupJson.localStaff : [];
  const rawSettings = Array.isArray(backupJson.appSettings)
    ? backupJson.appSettings
    : (Array.isArray(backupJson.settings) ? backupJson.settings : []);
  const rawSequences = Array.isArray(backupJson.billSequences)
    ? backupJson.billSequences
    : (Array.isArray(backupJson.sequences) ? backupJson.sequences : []);
  const rawQueue = backupJson.syncQueue || backupJson.queue || [];

  return await db.transaction(
    'rw',
    [
      db.localBills,
      db.localBillItems,
      db.billEvents,
      db.archivedBills,
      db.archivedBillItems,
      db.categories,
      db.menuItems,
      db.customers,
      db.localStaff,
      db.appSettings,
      db.billSequences,
      db.syncQueue,
    ],
    async () => {
      const [
        existingActive,
        existingArchived,
        existingSeqs,
        existingStaff,
        existingCats,
        existingMenu,
        existingCust,
        existingSettings,
        existingEvents,
      ] = await Promise.all([
        db.localBills.toArray(),
        db.archivedBills.toArray(),
        db.billSequences.toArray(),
        db.localStaff.toArray(),
        db.categories.toArray(),
        db.menuItems.toArray(),
        db.customers.toArray(),
        db.appSettings.toArray(),
        db.billEvents.toArray(),
      ]);

      const existingUuids = new Set();
      const existingBillNums = new Set();
      const existingLocalRefs = new Set();
      const seqByDate = new Map();

      for (const s of existingSeqs) {
        seqByDate.set(s.dateIst, s.lastSeq || 0);
      }
      for (const s of rawSequences) {
        if (s?.dateIst) {
          seqByDate.set(s.dateIst, Math.max(seqByDate.get(s.dateIst) || 0, Number(s.lastSeq || 0)));
        }
      }

      for (const row of [...existingActive, ...existingArchived]) {
        if (row.clientUuid) existingUuids.add(row.clientUuid);
        if (row.billNumber) existingBillNums.add(row.billNumber);
        if (row.localReference) existingLocalRefs.add(row.localReference);
        if (row.billDateIst) {
          const compact = row.billDateIst.replace(/-/g, '');
          const maxS = Math.max(
            seqByDate.get(row.billDateIst) || 0,
            extractSequenceForDate(row.billNumber, compact),
            extractSequenceForDate(row.localReference, compact)
          );
          seqByDate.set(row.billDateIst, maxS);
        }
      }

      // 1. Merge Categories & Menu Items safely (skip existing IDs so live items aren't clobbered)
      let importedCategories = 0;
      const existingCatIds = new Set(existingCats.map((c) => Number(c.id)));
      const existingCatNames = new Set(existingCats.map((c) => String(c.name || '').trim().toLowerCase()));
      for (const c of rawCategories) {
        if (c?.id === undefined || existingCatIds.has(Number(c.id))) continue;
        const cName = String(c.name || '').trim().toLowerCase();
        if (cName && existingCatNames.has(cName)) continue;
        await db.categories.put({
          ...c,
          id: Number(c.id),
          displayOrder: Number.isFinite(Number(c.displayOrder)) ? Number(c.displayOrder) : 0,
          active: c.active !== false,
        });
        existingCatIds.add(Number(c.id));
        if (cName) existingCatNames.add(cName);
        importedCategories += 1;
      }

      let importedMenuItems = 0;
      const existingMenuIds = new Set(existingMenu.map((m) => Number(m.id)));
      for (const m of rawMenuItems) {
        if (m?.id === undefined || existingMenuIds.has(Number(m.id))) continue;
        const pricePaise = Number.isInteger(m.pricePaise) ? m.pricePaise : toPaise(m.price ?? 0);
        await db.menuItems.put({
          ...m,
          id: Number(m.id),
          pricePaise,
          price: paiseToRupees(pricePaise),
          veg: m.veg !== undefined ? Boolean(m.veg) : true,
          available: m.available !== false,
          active: m.active !== false,
        });
        existingMenuIds.add(Number(m.id));
        importedMenuItems += 1;
      }

      // 2. Merge Customers safely (skip duplicate phones)
      let importedCustomers = 0;
      const existingPhones = new Set(existingCust.map((c) => c.phone));
      let nextCustId = existingCust.reduce((max, c) => Math.max(max, Number(c.id) || 0), 0) + 1;
      for (const c of rawCustomers) {
        const phone = normalizeIndianPhone(c.phone);
        if (!phone || existingPhones.has(phone)) continue;
        const totalSpentPaise = Number.isInteger(c.totalSpentPaise) ? c.totalSpentPaise : toPaise(c.totalSpent ?? 0);
        const rec = {
          ...c,
          id: nextCustId++,
          phone,
          totalSpentPaise,
          totalSpent: paiseToRupees(totalSpentPaise),
        };
        await db.customers.add(rec);
        existingPhones.add(phone);
        importedCustomers += 1;
      }

      // 3. Merge Local Staff safely (preserve PBKDF2 hashes, NEVER store plaintext pin, skip colliding usernames)
      let importedStaff = 0;
      const existingUsernames = new Set(existingStaff.map((s) => s.username));
      for (const st of rawStaff) {
        const uname = normalizeStaffUsername(st.username);
        if (!uname || existingUsernames.has(uname) || !st.pinSaltHex || !st.pinHashHex) continue;
        const cleanStaff = {
          username: uname,
          fullName: String(st.fullName || uname).trim(),
          role: st.role === 'MANAGER' ? 'MANAGER' : 'CASHIER',
          active: st.active !== false,
          pinSaltHex: st.pinSaltHex,
          pinHashHex: st.pinHashHex,
          createdAt: st.createdAt || Date.now(),
          updatedAt: st.updatedAt || Date.now(),
          lastLoginAt: st.lastLoginAt ?? null,
        };
        await db.localStaff.add(cleanStaff);
        existingUsernames.add(uname);
        importedStaff += 1;
      }

      // 4. Restore Restaurant/Printer Settings if not yet configured or overwrite when missing
      const existingSettingKeys = new Set(existingSettings.map((s) => s.key));
      for (const s of rawSettings) {
        if (!s?.key || SENSITIVE_SETTING_KEYS.has(s.key)) continue;
        if (!existingSettingKeys.has(s.key)) {
          await db.appSettings.put(s);
          existingSettingKeys.add(s.key);
        }
      }

      // 5. Merge Active Local Bills & Items cleanly
      const rawItemsByUuid = new Map();
      const rawItemsByOldId = new Map();
      for (const it of rawItems) {
        if (it.clientUuid) {
          if (!rawItemsByUuid.has(it.clientUuid)) rawItemsByUuid.set(it.clientUuid, []);
          rawItemsByUuid.get(it.clientUuid).push(it);
        }
        if (it.localBillId !== undefined && it.localBillId !== null) {
          if (!rawItemsByOldId.has(it.localBillId)) rawItemsByOldId.set(it.localBillId, []);
          rawItemsByOldId.get(it.localBillId).push(it);
        }
      }

      let importedBillsCount = 0;
      let skippedBills = 0;
      let importedItemsCount = 0;
      let importedQueueCount = 0;
      const skippedReasons = [];

      const trackers = {
        seenUuids: new Set(existingUuids),
        seenBillNumbers: new Set(existingBillNums),
        seenLocalRefs: new Set(existingLocalRefs),
        seqByDate,
      };
      const uuidMap = new Map();

      for (const rawBill of rawBills) {
        const origUuid = typeof rawBill?.clientUuid === 'string' ? rawBill.clientUuid.trim() : '';
        const origBillNum = typeof rawBill?.billNumber === 'string' ? rawBill.billNumber.trim() : '';
        const origLocalRef = typeof rawBill?.localReference === 'string' ? rawBill.localReference.trim() : '';

        if (origUuid && existingUuids.has(origUuid)) {
          skippedBills += 1;
          skippedReasons.push({ identifier: origBillNum || origLocalRef || origUuid, reason: 'Already exists (duplicate clientUuid)' });
          continue;
        }
        if (origBillNum && existingBillNums.has(origBillNum)) {
          skippedBills += 1;
          skippedReasons.push({ identifier: origBillNum, reason: `Bill number '${origBillNum}' already exists in database` });
          continue;
        }
        if (origLocalRef && existingLocalRefs.has(origLocalRef)) {
          skippedBills += 1;
          skippedReasons.push({ identifier: origLocalRef, reason: `Local reference '${origLocalRef}' already exists in database` });
          continue;
        }

        const matchedItems = (origUuid ? rawItemsByUuid.get(origUuid) : null)
          || (rawBill?.id !== undefined ? rawItemsByOldId.get(rawBill.id) : null)
          || [];

        const normalized = normalizeBillRecord(rawBill, matchedItems, trackers);
        delete normalized.id;

        const newBillId = await db.localBills.add(normalized);
        importedBillsCount += 1;

        existingUuids.add(normalized.clientUuid);
        existingBillNums.add(normalized.billNumber);
        existingLocalRefs.add(normalized.localReference);
        if (origUuid) uuidMap.set(origUuid, normalized.clientUuid);

        for (const it of matchedItems) {
          const unitPricePaise = Number.isInteger(it?.unitPricePaise)
            ? Math.max(0, it.unitPricePaise)
            : Math.max(0, toPaise(it?.unitPrice ?? it?.price ?? 0));
          const quantity = Math.max(1, Math.trunc(Number(it?.quantity || 1)));
          const subtotalPaise = unitPricePaise * quantity;

          await db.localBillItems.add({
            localBillId: newBillId,
            clientUuid: normalized.clientUuid,
            menuItemId: it.menuItemId ?? it.id,
            categoryId: it.categoryId ?? null,
            categoryName: it.categoryName ?? null,
            name: it.name || 'Item',
            unitPricePaise,
            unitPrice: paiseToRupees(unitPricePaise),
            quantity,
            subtotalPaise,
            subtotal: paiseToRupees(subtotalPaise),
            notes: it.notes ?? null,
          });
          importedItemsCount += 1;
        }
      }

      // 6. Merge Archived Bills & Archived Bill Items safely
      let importedArchivedBills = 0;
      const archItemsByUuid = new Map();
      for (const ait of rawArchivedItems) {
        if (ait.clientUuid) {
          if (!archItemsByUuid.has(ait.clientUuid)) archItemsByUuid.set(ait.clientUuid, []);
          archItemsByUuid.get(ait.clientUuid).push(ait);
        }
      }

      for (const rawArch of rawArchivedBills) {
        const origUuid = typeof rawArch?.clientUuid === 'string' ? rawArch.clientUuid.trim() : '';
        const origBillNum = typeof rawArch?.billNumber === 'string' ? rawArch.billNumber.trim() : '';
        if ((origUuid && existingUuids.has(origUuid)) || (origBillNum && existingBillNums.has(origBillNum))) {
          skippedBills += 1;
          continue;
        }
        const matchedArchItems = (origUuid ? archItemsByUuid.get(origUuid) : null) || [];
        const normalizedArch = normalizeBillRecord(rawArch, matchedArchItems, trackers);
        normalizedArch.isArchived = true;
        normalizedArch.archivedAt = rawArch.archivedAt || Date.now();
        delete normalizedArch.id;

        const newArchId = await db.archivedBills.add(normalizedArch);
        existingUuids.add(normalizedArch.clientUuid);
        existingBillNums.add(normalizedArch.billNumber);
        existingLocalRefs.add(normalizedArch.localReference);
        importedArchivedBills += 1;

        for (const ait of matchedArchItems) {
          const unitPricePaise = Number.isInteger(ait?.unitPricePaise)
            ? Math.max(0, ait.unitPricePaise)
            : Math.max(0, toPaise(ait?.unitPrice ?? ait?.price ?? 0));
          const quantity = Math.max(1, Math.trunc(Number(ait?.quantity || 1)));
          const subtotalPaise = unitPricePaise * quantity;
          await db.archivedBillItems.add({
            archivedBillId: newArchId,
            clientUuid: normalizedArch.clientUuid,
            menuItemId: ait.menuItemId ?? ait.id,
            categoryId: ait.categoryId ?? null,
            categoryName: ait.categoryName ?? null,
            name: ait.name || 'Item',
            unitPricePaise,
            unitPrice: paiseToRupees(unitPricePaise),
            quantity,
            subtotalPaise,
            subtotal: paiseToRupees(subtotalPaise),
            notes: ait.notes ?? null,
          });
        }
      }

      // 7. Merge Bill Events Audit Trail (deduplicate by clientUuid+eventType+createdAt)
      let importedEvents = 0;
      const seenEventKeys = new Set(existingEvents.map((ev) => `${ev.billClientUuid}|${ev.eventType}|${ev.createdAt}`));
      for (const ev of rawEvents) {
        const mappedUuid = (ev.billClientUuid && uuidMap.get(ev.billClientUuid)) || ev.billClientUuid;
        if (!mappedUuid) continue;
        const key = `${mappedUuid}|${ev.eventType}|${ev.createdAt}`;
        if (seenEventKeys.has(key)) continue;
        const cleanEv = { ...ev, billClientUuid: mappedUuid };
        delete cleanEv.id;
        await db.billEvents.add(cleanEv);
        seenEventKeys.add(key);
        importedEvents += 1;
      }

      // 8. Sync queue legacy items
      for (const q of rawQueue) {
        const mappedUuid = (q.clientUuid && uuidMap.get(q.clientUuid)) || q.clientUuid;
        if (!mappedUuid) continue;
        const exists = await db.syncQueue.where('clientUuid').equals(mappedUuid).first();
        if (!exists) {
          const cleanQ = { ...q, clientUuid: mappedUuid };
          delete cleanQ.id;
          await db.syncQueue.add(cleanQ);
          importedQueueCount += 1;
        }
      }

      // 9. Update billSequences for all restored dates
      for (const [dateIst, seq] of trackers.seqByDate.entries()) {
        await db.billSequences.put({
          dateIst,
          lastSeq: seq,
          updatedAt: Date.now(),
        });
      }

      return {
        bills: importedBillsCount,
        archivedBills: importedArchivedBills,
        skippedBills,
        items: importedItemsCount,
        staff: importedStaff,
        categories: importedCategories,
        menuItems: importedMenuItems,
        customers: importedCustomers,
        events: importedEvents,
        queueItems: importedQueueCount,
        skippedReasons,
      };
    }
  );
}

// ---------------------------------------------------------------------------
// Local USB Thermal Printer Settings (Phase 6F — Manager-only write)
// ---------------------------------------------------------------------------

export const PRINTER_SETTINGS_KEY = 'printer_settings';

export const DEFAULT_PRINTER_SETTINGS = Object.freeze({
  connectionType: 'PDF_FALLBACK', // 'USB' | 'SERIAL' | 'PDF_FALLBACK'
  paperWidth: '58mm', // '58mm' | '80mm'
  columns: 32,
  autoCut: true,
  baudRate: 9600,
  vendorId: null,
  productId: null,
  printerLabel: '',
  openCashDrawer: false,
  updatedAt: null,
});

export function normalizePrinterSettings(raw = {}) {
  const connectionType = ['USB', 'SERIAL', 'PDF_FALLBACK'].includes(raw.connectionType)
    ? raw.connectionType
    : 'PDF_FALLBACK';
  const paperWidth = raw.paperWidth === '80mm' ? '80mm' : '58mm';
  const defaultCols = paperWidth === '80mm' ? 42 : 32;
  const parsedCols = Number(raw.columns);
  const columns = Number.isInteger(parsedCols) && parsedCols >= 24 && parsedCols <= 64
    ? parsedCols
    : defaultCols;
  const parsedBaud = Number(raw.baudRate);
  const baudRate = Number.isInteger(parsedBaud) && parsedBaud > 0 ? parsedBaud : 9600;

  return {
    connectionType,
    paperWidth,
    columns,
    autoCut: raw.autoCut !== false,
    baudRate,
    vendorId: Number.isInteger(Number(raw.vendorId)) && Number(raw.vendorId) > 0 ? Number(raw.vendorId) : null,
    productId: Number.isInteger(Number(raw.productId)) && Number(raw.productId) > 0 ? Number(raw.productId) : null,
    printerLabel: typeof raw.printerLabel === 'string' ? raw.printerLabel.trim().slice(0, 80) : '',
    openCashDrawer: Boolean(raw.openCashDrawer),
    updatedAt: raw.updatedAt || null,
  };
}

export async function getLocalPrinterSettings() {
  const row = await db.appSettings.get(PRINTER_SETTINGS_KEY);
  return normalizePrinterSettings(row?.value || DEFAULT_PRINTER_SETTINGS);
}

export async function saveLocalPrinterSettings(settings = {}, options = {}) {
  await assertManagerPermission(options, 'save printer settings');
  const existing = await getLocalPrinterSettings();
  const normalized = normalizePrinterSettings({
    ...existing,
    ...settings,
    updatedAt: Date.now(),
  });
  await db.appSettings.put({
    key: PRINTER_SETTINGS_KEY,
    value: normalized,
    updatedAt: normalized.updatedAt,
  });
  return normalized;
}

export const importBackupPayload = importLocalData;
export const posDb = db;
export default db;
