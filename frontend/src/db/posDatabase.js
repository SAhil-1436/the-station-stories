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
 */
export const CURRENT_SCHEMA_VERSION = 4;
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

/**
 * Computes item line totals and order totals strictly in integer paise,
 * deriving all rupee values through paiseToRupees().
 */
export function calculateOrderTotals(items = [], options = {}) {
  const {
    discountPaise = 0,
    gstEnabled = false,
    taxRatePercent = 0,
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

  const effectiveTaxRate = gstEnabled && Number(taxRatePercent) > 0
    ? Math.max(0, Number(taxRatePercent))
    : 0;
  const taxRateBps = Math.round(effectiveTaxRate * 100);
  const taxPaise = effectiveTaxRate > 0
    ? Math.round((taxablePaise * taxRateBps) / 10000)
    : 0;

  const grandTotalPaise = taxablePaise + taxPaise;
  const totalItemUnits = normalizedItems.reduce((sum, it) => sum + it.quantity, 0);

  return {
    normalizedItems,
    totalItemUnits,
    subtotalPaise,
    discountPaise: safeDiscountPaise,
    taxPaise,
    grandTotalPaise,
    taxRate: effectiveTaxRate,
    subtotal: paiseToRupees(subtotalPaise),
    discountAmount: paiseToRupees(safeDiscountPaise),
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
  if (options?.actorRole && options.actorRole !== 'MANAGER') {
    throw new Error('Permission denied: Only a POS Manager can modify restaurant settings.');
  }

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

/**
 * Persists a locally created bill atomically in IndexedDB with:
 * - Integer paise as single source of truth (no undefined/NaN totals)
 * - Crypto UUID idempotency + DB-level uniqueness
 * - Atomic monotonic IST TSS-YYYYMMDD-XXXX bill number
 * - Local GST rate read from appSettings (disabled by default)
 * - Automatic active_draft cleanup
 *
 * NOTE / KNOWN ISSUE (Phase 6A -> Phase 6C):
 * Uses TSS-YYYYMMDD-XXXX format which matches backend online bill numbers.
 * Phase 6C will resolve overlap by retiring the online bill path.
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

  return await db.transaction(
    'rw',
    [
      db.localBills,
      db.localBillItems,
      db.billSequences,
      db.archivedBills,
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

      // 2. Load authoritative local settings for GST (default disabled = 0%)
      const settingsRec = await db.appSettings.get('restaurant_settings');
      const localSettings = settingsRec?.value
        ? { ...DEFAULT_LOCAL_SETTINGS, ...settingsRec.value }
        : { ...DEFAULT_LOCAL_SETTINGS };

      const gstEnabled = billPayload.gstEnabled !== undefined
        ? Boolean(billPayload.gstEnabled)
        : Boolean(localSettings.gstEnabled);

      const configuredTaxRate = Number(localSettings.cgstRate || 0) + Number(localSettings.sgstRate || 0);
      const taxRatePercent = billPayload.taxRate !== undefined && billPayload.taxRate !== null
        ? Number(billPayload.taxRate)
        : configuredTaxRate;

      const discountPaise = Number.isInteger(billPayload.discountPaise)
        ? billPayload.discountPaise
        : toPaise(billPayload.discountAmount || 0);

      // 3. Calculate order financials strictly in integer paise
      const totals = calculateOrderTotals(billPayload.items, {
        discountPaise,
        gstEnabled,
        taxRatePercent,
      });

      // 4. Cash tender & change in integer paise
      const hasExplicitTendered =
        billPayload.cashTenderedPaise !== undefined ||
        (billPayload.cashTendered !== undefined && billPayload.cashTendered !== null && billPayload.cashTendered !== '');

      const rawTenderedPaise = Number.isInteger(billPayload.cashTenderedPaise)
        ? billPayload.cashTenderedPaise
        : (hasExplicitTendered ? toPaise(billPayload.cashTendered) : totals.grandTotalPaise);

      if (!Number.isFinite(rawTenderedPaise) || rawTenderedPaise < 0) {
        throw new Error('Invalid cash tendered amount.');
      }

      const paymentMethod = billPayload.paymentMethod || 'CASH';
      if (paymentMethod === 'CASH' && rawTenderedPaise < totals.grandTotalPaise) {
        throw new Error('Cash tendered cannot be less than grand total.');
      }

      const changePaise = paymentMethod === 'CASH'
        ? Math.max(0, rawTenderedPaise - totals.grandTotalPaise)
        : 0;

      // 5. Allocate atomic monotonic IST bill number
      const { billNumber, billDateIst, billMonthIst, billYearIst } =
        await allocateNextBillNumberInCurrentTx(now);

      const localReference = (typeof billPayload.localReference === 'string' && billPayload.localReference.trim())
        ? billPayload.localReference.trim()
        : billNumber;

      const billRecord = {
        clientUuid,
        localReference,
        billNumber,
        serverBillId: null,
        serverBillNumber: null,
        status: 'PAID',
        syncStatus: 'PENDING',
        cashierId: billPayload.cashierId ?? null,
        cashierName: billPayload.cashierName || 'Counter Staff',
        deviceId: billPayload.deviceId ?? null,
        orderType: billPayload.orderType === 'TAKEAWAY' ? 'TAKEAWAY' : 'DINE_IN',
        cabinTableRef: billPayload.cabinTableRef || null,
        customerName: billPayload.customerName || 'Walk-in Customer',
        customerPhone: billPayload.customerPhone || null,
        paymentMethod,
        subtotalPaise: totals.subtotalPaise,
        discountPaise: totals.discountPaise,
        taxPaise: totals.taxPaise,
        grandTotalPaise: totals.grandTotalPaise,
        cashTenderedPaise: rawTenderedPaise,
        changePaise,
        taxRate: totals.taxRate,
        subtotal: totals.subtotal,
        discountAmount: totals.discountAmount,
        totalTax: totals.totalTax,
        grandTotal: totals.grandTotal,
        cashTendered: paiseToRupees(rawTenderedPaise),
        changeAmount: paiseToRupees(changePaise),
        notes: billPayload.notes || null,
        isOfflineCreated: true,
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
        name: item.name,
        unitPricePaise: item.unitPricePaise,
        unitPrice: item.unitPrice,
        quantity: item.quantity,
        subtotalPaise: item.subtotalPaise,
        subtotal: item.subtotal,
        notes: item.notes,
      }));

      await db.localBillItems.bulkAdd(itemsToSave);

      // Retain syncQueue & operationRecords entries for legacy compatibility until Phase 6B cleanup
      await db.syncQueue.add({
        clientUuid,
        localBillReference: localReference,
        deviceId: billPayload.deviceId ?? null,
        entityType: 'BILL',
        action: 'CREATE',
        status: 'PENDING',
        retryCount: 0,
        nextRetryAt: now,
        error: null,
        createdAt: now,
        updatedAt: now,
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

function assertManagerPermission(options = {}, actionLabel = 'perform this action') {
  if (options?.actorRole && options.actorRole !== 'MANAGER') {
    throw new Error(`Permission denied: Only a POS Manager can ${actionLabel}.`);
  }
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
  assertManagerPermission(options, 'manage categories');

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
  assertManagerPermission(options, 'delete categories');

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
  assertManagerPermission(options, 'manage menu items');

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
  assertManagerPermission(options, 'toggle item availability');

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
  assertManagerPermission(options, 'delete menu items');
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
  if (options?.requireManagerPermission !== false && !options?.isInitialSetup) {
    assertManagerPermission(options, 'manage POS staff accounts');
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

  const now = Date.now();

  return await db.transaction('rw', db.localStaff, async () => {
    const allStaff = await db.localStaff.toArray();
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
  assertManagerPermission(options, 'delete POS staff accounts');
  const numId = Number(staffId);

  return await db.transaction('rw', db.localStaff, async () => {
    const allStaff = await db.localStaff.toArray();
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
// BACKUP & RESTORE DATA EXTRACTION (Safe for v3 Unique Indexes)
// =============================================================================

export async function exportAllLocalData() {
  const [bills, items, queue, devices, settings, meta, sequences] = await Promise.all([
    db.localBills.toArray(),
    db.localBillItems.toArray(),
    db.syncQueue.toArray(),
    db.deviceRegistration.toArray(),
    db.appSettings.toArray(),
    db.syncMetadata.toArray(),
    db.billSequences.toArray(),
  ]);

  return {
    schemaVersion: CURRENT_SCHEMA_VERSION,
    version: '1.0.0',
    exportedAt: new Date().toISOString(),
    bills,
    items,
    queue,
    devices,
    settings,
    metadata: meta,
    sequences,
  };
}

/**
 * Safely imports backup JSON (including older v1 backups) into the v3 database:
 * - Runs normalizeBillRecord() to repair missing UUIDs, billNumbers, billDateIst, and totals.
 * - Pre-checks unique constraints (clientUuid, localReference, billNumber) and skips/reports
 *   conflicting rows instead of crashing with ConstraintError.
 * - Remaps localBillId on restored localBillItems to the newly created localBills.id.
 * - Updates billSequences so subsequent bills remain monotonic.
 */
export async function importLocalData(backupJson) {
  if (!backupJson || (!backupJson.bills && !backupJson.localBills)) {
    throw new Error('Invalid backup data format: missing bills array');
  }

  const rawBills = backupJson.localBills || backupJson.bills || [];
  const rawItems = backupJson.localBillItems || backupJson.items || [];
  const rawQueue = backupJson.syncQueue || backupJson.queue || [];

  return await db.transaction(
    'rw',
    [db.localBills, db.localBillItems, db.syncQueue, db.billSequences, db.archivedBills],
    async () => {
      const [existingActive, existingArchived, existingSeqs] = await Promise.all([
        db.localBills.toArray(),
        db.archivedBills.toArray(),
        db.billSequences.toArray(),
      ]);

      const existingUuids = new Set();
      const existingBillNums = new Set();
      const existingLocalRefs = new Set();
      const seqByDate = new Map();

      for (const s of existingSeqs) {
        seqByDate.set(s.dateIst, s.lastSeq || 0);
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

      // Group raw items by original bill id / clientUuid so subtotal repair & remapping work cleanly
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

      const uuidMap = new Map(); // originalUuid -> finalUuid
      const insertedBillIdByUuid = new Map();

      for (const rawBill of rawBills) {
        const origUuid = typeof rawBill?.clientUuid === 'string' ? rawBill.clientUuid.trim() : '';
        const origBillNum = typeof rawBill?.billNumber === 'string' ? rawBill.billNumber.trim() : '';
        const origLocalRef = typeof rawBill?.localReference === 'string' ? rawBill.localReference.trim() : '';

        // Skip rows whose explicit unique identifiers already exist in database
        if (origUuid && existingUuids.has(origUuid)) {
          skippedBills += 1;
          skippedReasons.push({
            identifier: origBillNum || origLocalRef || origUuid,
            reason: 'Already exists (duplicate clientUuid)',
          });
          continue;
        }
        if (origBillNum && existingBillNums.has(origBillNum)) {
          skippedBills += 1;
          skippedReasons.push({
            identifier: origBillNum,
            reason: `Bill number '${origBillNum}' already exists in database`,
          });
          continue;
        }
        if (origLocalRef && existingLocalRefs.has(origLocalRef)) {
          skippedBills += 1;
          skippedReasons.push({
            identifier: origLocalRef,
            reason: `Local reference '${origLocalRef}' already exists in database`,
          });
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
        insertedBillIdByUuid.set(normalized.clientUuid, newBillId);

        // Import associated line items with remapped localBillId & integer paise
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

      // Sync queue items (only for newly imported bills or non-existing uuids)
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

      // Update billSequences for all restored dates
      for (const [dateIst, seq] of trackers.seqByDate.entries()) {
        await db.billSequences.put({
          dateIst,
          lastSeq: seq,
          updatedAt: Date.now(),
        });
      }

      return {
        bills: importedBillsCount,
        skippedBills,
        items: importedItemsCount,
        queueItems: importedQueueCount,
        skippedReasons,
      };
    }
  );
}

// Aliases for backupRestore.js
export const exportBackupPayload = async () => {
  const [localBills, localBillItems, syncQueue, operationRecords, deviceRegistration, appSettings, syncMetadata, billSequences] = await Promise.all([
    db.localBills.toArray(),
    db.localBillItems.toArray(),
    db.syncQueue.toArray(),
    db.operationRecords.toArray(),
    db.deviceRegistration.toArray(),
    db.appSettings.toArray(),
    db.syncMetadata.toArray(),
    db.billSequences.toArray(),
  ]);
  return {
    schemaVersion: CURRENT_SCHEMA_VERSION,
    localBills,
    localBillItems,
    syncQueue,
    operationRecords,
    deviceRegistration,
    appSettings,
    syncMetadata,
    billSequences,
  };
};

export const importBackupPayload = importLocalData;
export const posDb = db;
export default db;
