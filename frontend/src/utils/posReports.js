import { jsPDF } from 'jspdf';
import {
  db,
  formatIstDate,
  paiseToRupees,
  toPaise,
} from '../db/posDatabase.js';

const SETTLED_STATUSES = new Set(['PAID', 'PARTIALLY_REFUNDED', 'REFUNDED']);

/**
 * Resolves inclusive IST [startDateIst, endDateIst] bounds for Daily, Monthly, Yearly, Today, or Custom range.
 * Never uses UTC toISOString().
 */
export function resolveIstReportRange({
  mode = 'DAILY',
  dateIst,
  monthIst,
  yearIst,
  startDateIst,
  endDateIst,
  nowMs = Date.now(),
} = {}) {
  const todayIst = formatIstDate(nowMs);

  if (mode === 'TODAY') {
    return { mode: 'TODAY', startDateIst: todayIst, endDateIst: todayIst, label: `Today (${todayIst} IST)` };
  }
  if (mode === 'DAILY') {
    const d = dateIst || todayIst;
    return { mode: 'DAILY', startDateIst: d, endDateIst: d, label: `Daily Report (${d} IST)` };
  }
  if (mode === 'MONTHLY') {
    const m = monthIst || todayIst.slice(0, 7);
    if (!/^\d{4}-\d{2}$/.test(m)) {
      throw new Error('Month must be in YYYY-MM format.');
    }
    const [y, mon] = m.split('-').map(Number);
    const lastDay = new Date(Date.UTC(y, mon, 0)).getUTCDate();
    const start = `${m}-01`;
    const end = `${m}-${String(lastDay).padStart(2, '0')}`;
    return { mode: 'MONTHLY', startDateIst: start, endDateIst: end, label: `Monthly Report (${m} IST)` };
  }
  if (mode === 'YEARLY') {
    const y = yearIst || todayIst.slice(0, 4);
    if (!/^\d{4}$/.test(String(y))) {
      throw new Error('Year must be in YYYY format.');
    }
    return {
      mode: 'YEARLY',
      startDateIst: `${y}-01-01`,
      endDateIst: `${y}-12-31`,
      label: `Yearly Report (${y} IST)`,
    };
  }
  if (mode === 'CUSTOM') {
    if (!startDateIst || !endDateIst) {
      throw new Error('Both start date and end date are required for custom range.');
    }
    if (startDateIst > endDateIst) {
      throw new Error('Start date cannot be after end date.');
    }
    return {
      mode: 'CUSTOM',
      startDateIst,
      endDateIst,
      label: `Custom Range (${startDateIst} to ${endDateIst} IST)`,
    };
  }

  throw new Error(`Unsupported report mode: ${mode}`);
}

/**
 * Pure aggregation engine reading active + archived IndexedDB snapshots in integer paise.
 * - Cancelled & PENDING_VERIFICATION bills are excluded from paid/gross sales and item sales.
 * - Refund totals deduct accurately from gross sales to compute net sales.
 * - Historical item & category metrics strictly use item snapshots saved at bill time.
 */
export async function buildLocalSalesReport(options = {}) {
  const { includeArchived = true } = options;
  const range = resolveIstReportRange(options);

  const [activeBills, activeItems, archivedBills, archivedItems] = await Promise.all([
    db.localBills.toArray(),
    db.localBillItems.toArray(),
    includeArchived ? db.archivedBills.toArray() : Promise.resolve([]),
    includeArchived ? db.archivedBillItems.toArray() : Promise.resolve([]),
  ]);

  const allBills = [
    ...activeBills.map((b) => ({ ...b, isArchived: false })),
    ...archivedBills.map((b) => ({ ...b, isArchived: true })),
  ];

  const itemsByUuid = new Map();
  for (const it of [...activeItems, ...archivedItems]) {
    if (!it.clientUuid) continue;
    if (!itemsByUuid.has(it.clientUuid)) itemsByUuid.set(it.clientUuid, []);
    itemsByUuid.get(it.clientUuid).push(it);
  }

  const periodBills = allBills.filter((bill) => {
    const bDate = bill.billDateIst || formatIstDate(bill.createdAt || Date.now());
    return bDate >= range.startDateIst && bDate <= range.endDateIst;
  });

  let billCount = 0;
  let grossSalesPaise = 0;
  let discountsPaise = 0;
  let taxesPaise = 0;
  let refundsPaise = 0;

  let cashSalesPaise = 0;
  let upiSalesPaise = 0;
  let cardSalesPaise = 0;
  let cashRefundsPaise = 0;
  let upiRefundsPaise = 0;
  let cardRefundsPaise = 0;

  let pendingVerificationCount = 0;
  let pendingVerificationPaise = 0;
  let cancelledCount = 0;
  let cancelledTotalPaise = 0;
  let archivedIncludedCount = 0;

  const cashierMap = new Map();
  const itemStatsMap = new Map();
  const categoryStatsMap = new Map();

  const ensureCashier = (bill) => {
    const key = bill.cashierId !== undefined && bill.cashierId !== null
      ? `id:${bill.cashierId}`
      : `name:${bill.cashierName || 'Counter Staff'}`;
    if (!cashierMap.has(key)) {
      cashierMap.set(key, {
        cashierId: bill.cashierId ?? null,
        cashierName: bill.cashierName || 'Counter Staff',
        billCount: 0,
        grossSalesPaise: 0,
        discountsPaise: 0,
        refundsPaise: 0,
        netSalesPaise: 0,
        averageBillPaise: 0,
        cancelledCount: 0,
        pendingCount: 0,
        cashSalesPaise: 0,
        upiSalesPaise: 0,
        cardSalesPaise: 0,
      });
    }
    return cashierMap.get(key);
  };

  for (const bill of periodBills) {
    if (bill.isArchived) archivedIncludedCount += 1;

    const status = bill.status || bill.paymentStatus || 'PAID';
    const grandPaise = Number.isInteger(bill.grandTotalPaise)
      ? bill.grandTotalPaise
      : toPaise(bill.grandTotal ?? bill.payableAmount ?? 0);
    const discPaise = Number.isInteger(bill.discountPaise)
      ? bill.discountPaise
      : toPaise(bill.discountAmount ?? 0);
    const taxPaise = Number.isInteger(bill.taxPaise)
      ? bill.taxPaise
      : toPaise(bill.totalTax ?? bill.taxAmount ?? 0);
    const refundPaise = Number.isInteger(bill.refundedTotalPaise)
      ? bill.refundedTotalPaise
      : toPaise(bill.refundedTotal ?? 0);
    const method = bill.paymentMethod || 'CASH';
    const cEntry = ensureCashier(bill);

    if (status === 'PENDING_VERIFICATION') {
      pendingVerificationCount += 1;
      pendingVerificationPaise += grandPaise;
      cEntry.pendingCount += 1;
      continue;
    }

    if (status === 'CANCELLED') {
      cancelledCount += 1;
      cancelledTotalPaise += grandPaise;
      cEntry.cancelledCount += 1;
      continue;
    }

    if (!SETTLED_STATUSES.has(status)) {
      continue;
    }

    // Settled bill accounting
    billCount += 1;
    grossSalesPaise += grandPaise;
    discountsPaise += discPaise;
    taxesPaise += taxPaise;
    refundsPaise += refundPaise;

    const netForBillPaise = grandPaise - refundPaise;

    if (method === 'CASH') {
      cashSalesPaise += grandPaise;
      cashRefundsPaise += refundPaise;
      cEntry.cashSalesPaise += netForBillPaise;
    } else if (method === 'UPI') {
      upiSalesPaise += grandPaise;
      upiRefundsPaise += refundPaise;
      cEntry.upiSalesPaise += netForBillPaise;
    } else if (method === 'CARD') {
      cardSalesPaise += grandPaise;
      cardRefundsPaise += refundPaise;
      cEntry.cardSalesPaise += netForBillPaise;
    }

    cEntry.billCount += 1;
    cEntry.grossSalesPaise += grandPaise;
    cEntry.discountsPaise += discPaise;
    cEntry.refundsPaise += refundPaise;

    // Historical item & category snapshot aggregation
    const lineItems = itemsByUuid.get(bill.clientUuid) || [];
    for (const it of lineItems) {
      const qty = Math.max(1, Math.trunc(Number(it.quantity || 1)));
      const linePaise = Number.isInteger(it.subtotalPaise)
        ? it.subtotalPaise
        : (Number.isInteger(it.unitPricePaise) ? it.unitPricePaise * qty : toPaise(it.subtotal ?? (Number(it.unitPrice || 0) * qty)));
      const itemName = it.name || 'Item';
      const catName = it.categoryName || 'Uncategorized';

      if (!itemStatsMap.has(itemName)) {
        itemStatsMap.set(itemName, {
          itemName,
          categoryName: catName,
          quantitySold: 0,
          revenuePaise: 0,
        });
      }
      const iRec = itemStatsMap.get(itemName);
      iRec.quantitySold += qty;
      iRec.revenuePaise += linePaise;

      if (!categoryStatsMap.has(catName)) {
        categoryStatsMap.set(catName, {
          categoryName: catName,
          quantitySold: 0,
          revenuePaise: 0,
        });
      }
      const catRec = categoryStatsMap.get(catName);
      catRec.quantitySold += qty;
      catRec.revenuePaise += linePaise;
    }
  }

  const netSalesPaise = grossSalesPaise - refundsPaise;
  const averageBillPaise = billCount > 0 ? Math.round(grossSalesPaise / billCount) : 0;

  const cashierBreakdown = Array.from(cashierMap.values())
    .map((c) => {
      const net = c.grossSalesPaise - c.refundsPaise;
      return {
        ...c,
        netSalesPaise: net,
        averageBillPaise: c.billCount > 0 ? Math.round(c.grossSalesPaise / c.billCount) : 0,
        grossSales: paiseToRupees(c.grossSalesPaise),
        discounts: paiseToRupees(c.discountsPaise),
        refunds: paiseToRupees(c.refundsPaise),
        netSales: paiseToRupees(net),
        averageBill: paiseToRupees(c.billCount > 0 ? Math.round(c.grossSalesPaise / c.billCount) : 0),
      };
    })
    .sort((a, b) => b.netSalesPaise - a.netSalesPaise);

  const topSellingItems = Array.from(itemStatsMap.values())
    .map((it) => ({ ...it, revenue: paiseToRupees(it.revenuePaise) }))
    .sort((a, b) => (b.quantitySold - a.quantitySold) || (b.revenuePaise - a.revenuePaise));

  const categoryBreakdown = Array.from(categoryStatsMap.values())
    .map((c) => ({ ...c, revenue: paiseToRupees(c.revenuePaise) }))
    .sort((a, b) => b.revenuePaise - a.revenuePaise);

  return {
    range,
    includeArchived,
    archivedIncludedCount,
    totalMatchedRecords: periodBills.length,
    billCount,
    grossSalesPaise,
    discountsPaise,
    taxesPaise,
    refundsPaise,
    netSalesPaise,
    averageBillPaise,
    cashSalesPaise,
    upiSalesPaise,
    cardSalesPaise,
    netCashSalesPaise: cashSalesPaise - cashRefundsPaise,
    netUpiSalesPaise: upiSalesPaise - upiRefundsPaise,
    netCardSalesPaise: cardSalesPaise - cardRefundsPaise,
    pendingVerificationCount,
    pendingVerificationPaise,
    cancelledCount,
    cancelledTotalPaise,
    // Derived rupee values
    grossSales: paiseToRupees(grossSalesPaise),
    discounts: paiseToRupees(discountsPaise),
    taxes: paiseToRupees(taxesPaise),
    refunds: paiseToRupees(refundsPaise),
    netSales: paiseToRupees(netSalesPaise),
    averageBillValue: paiseToRupees(averageBillPaise),
    cashSales: paiseToRupees(cashSalesPaise),
    upiSales: paiseToRupees(upiSalesPaise),
    cardSales: paiseToRupees(cardSalesPaise),
    pendingVerificationAmount: paiseToRupees(pendingVerificationPaise),
    cancelledTotal: paiseToRupees(cancelledTotalPaise),
    cashierBreakdown,
    topSellingItems,
    categoryBreakdown,
  };
}

function escapeCsvCell(val) {
  let str = val === null || val === undefined ? '' : String(val);
  // Prevent CSV spreadsheet formula injection
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

/**
 * Generates an IST-accurate, formula-safe CSV string from a local report object.
 */
export function generateSalesReportCsv(report) {
  const lines = [];
  const addRow = (...cols) => lines.push(cols.map(escapeCsvCell).join(','));

  addRow('Report', report.range.label);
  addRow('IST Start Date', report.range.startDateIst);
  addRow('IST End Date', report.range.endDateIst);
  addRow('Includes Archived Bills', report.includeArchived ? 'YES' : 'NO');
  addRow('');

  addRow('SUMMARY METRICS', 'VALUE (INR)');
  addRow('Settled Bills (Paid / Refunded / Partial Refund)', report.billCount);
  addRow('Gross Sales', paiseToRupees(report.grossSalesPaise).toFixed(2));
  addRow('Discounts Given', paiseToRupees(report.discountsPaise).toFixed(2));
  addRow('Tax Collected', paiseToRupees(report.taxesPaise).toFixed(2));
  addRow('Refunds Issued', paiseToRupees(report.refundsPaise).toFixed(2));
  addRow('Net Sales (Gross - Refunds)', paiseToRupees(report.netSalesPaise).toFixed(2));
  addRow('Average Bill Value', paiseToRupees(report.averageBillPaise).toFixed(2));
  addRow('Cash Sales (Gross)', paiseToRupees(report.cashSalesPaise).toFixed(2));
  addRow('UPI Sales (Gross)', paiseToRupees(report.upiSalesPaise).toFixed(2));
  addRow('Card Sales (Gross)', paiseToRupees(report.cardSalesPaise).toFixed(2));
  addRow('Pending Electronic Verification Count', report.pendingVerificationCount);
  addRow('Pending Electronic Verification Amount', paiseToRupees(report.pendingVerificationPaise).toFixed(2));
  addRow('Cancelled Bills Count (Excluded from Sales)', report.cancelledCount);
  addRow('Cancelled Bills Original Total', paiseToRupees(report.cancelledTotalPaise).toFixed(2));
  addRow('');

  addRow('CASHIER BREAKDOWN', 'BILLS', 'GROSS', 'DISCOUNTS', 'REFUNDS', 'NET SALES', 'AVG BILL', 'CANCELLED', 'PENDING');
  for (const c of report.cashierBreakdown) {
    addRow(
      c.cashierName,
      c.billCount,
      paiseToRupees(c.grossSalesPaise).toFixed(2),
      paiseToRupees(c.discountsPaise).toFixed(2),
      paiseToRupees(c.refundsPaise).toFixed(2),
      paiseToRupees(c.netSalesPaise).toFixed(2),
      paiseToRupees(c.averageBillPaise).toFixed(2),
      c.cancelledCount,
      c.pendingCount
    );
  }
  addRow('');

  addRow('TOP SELLING ITEMS (HISTORICAL SNAPSHOTS)', 'CATEGORY', 'QTY SOLD', 'REVENUE');
  for (const it of report.topSellingItems) {
    addRow(it.itemName, it.categoryName, it.quantitySold, paiseToRupees(it.revenuePaise).toFixed(2));
  }
  addRow('');

  addRow('CATEGORY SALES', 'QTY SOLD', 'REVENUE');
  for (const cat of report.categoryBreakdown) {
    addRow(cat.categoryName, cat.quantitySold, paiseToRupees(cat.revenuePaise).toFixed(2));
  }

  return lines.join('\n');
}

export function downloadSalesReportCsv(report) {
  const csv = generateSalesReportCsv(report);
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  const filename = `TSS-REPORT-${report.range.mode}-${report.range.startDateIst}-to-${report.range.endDateIst}.csv`;
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
  return { success: true, filename };
}

/**
 * Generates an A4 English PDF sales report using existing jsPDF dependency.
 */
export function downloadSalesReportPdf(report, restaurantSettings = {}) {
  const pdf = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
  const name = (restaurantSettings.restaurantName || '').trim() || 'THE STATION STORIES';
  let y = 16;

  const line = (text, size = 10, bold = false) => {
    if (y > 278) {
      pdf.addPage();
      y = 16;
    }
    pdf.setFont('helvetica', bold ? 'bold' : 'normal');
    pdf.setFontSize(size);
    pdf.text(String(text), 14, y);
    y += size * 0.55 + 1.5;
  };

  line(name, 15, true);
  line(`${report.range.label}`, 12, true);
  line(`IST Period: ${report.range.startDateIst} to ${report.range.endDateIst} | Archived Included: ${report.includeArchived ? 'Yes' : 'No'}`, 9, false);
  y += 3;

  line('Summary Metrics (INR)', 11, true);
  line(`Settled Bills: ${report.billCount}   |   Gross Sales: Rs. ${paiseToRupees(report.grossSalesPaise).toFixed(2)}`, 10);
  line(`Discounts: Rs. ${paiseToRupees(report.discountsPaise).toFixed(2)}   |   Taxes: Rs. ${paiseToRupees(report.taxesPaise).toFixed(2)}   |   Refunds: Rs. ${paiseToRupees(report.refundsPaise).toFixed(2)}`, 10);
  line(`Net Sales: Rs. ${paiseToRupees(report.netSalesPaise).toFixed(2)}   |   Avg Bill: Rs. ${paiseToRupees(report.averageBillPaise).toFixed(2)}`, 10, true);
  line(`Payment Gross -> Cash: Rs. ${paiseToRupees(report.cashSalesPaise).toFixed(2)} | UPI: Rs. ${paiseToRupees(report.upiSalesPaise).toFixed(2)} | Card: Rs. ${paiseToRupees(report.cardSalesPaise).toFixed(2)}`, 9);
  line(`Excluded -> Cancelled: ${report.cancelledCount} (Rs. ${paiseToRupees(report.cancelledTotalPaise).toFixed(2)}) | Pending Verification: ${report.pendingVerificationCount} (Rs. ${paiseToRupees(report.pendingVerificationPaise).toFixed(2)})`, 9);
  y += 4;

  line('Cashier Breakdown', 11, true);
  if (report.cashierBreakdown.length === 0) {
    line('No settled bills in selected period.', 9);
  } else {
    for (const c of report.cashierBreakdown) {
      line(
        `${c.cashierName}: ${c.billCount} bills | Gross Rs. ${paiseToRupees(c.grossSalesPaise).toFixed(2)} | Refunds Rs. ${paiseToRupees(c.refundsPaise).toFixed(2)} | Net Rs. ${paiseToRupees(c.netSalesPaise).toFixed(2)}`,
        9
      );
    }
  }
  y += 4;

  line('Top Selling Items (Historical Snapshots)', 11, true);
  if (report.topSellingItems.length === 0) {
    line('No sold items recorded in period.', 9);
  } else {
    for (const it of report.topSellingItems.slice(0, 30)) {
      line(`${it.itemName} (${it.categoryName}) — Qty: ${it.quantitySold} — Rs. ${paiseToRupees(it.revenuePaise).toFixed(2)}`, 9);
    }
  }

  const filename = `TSS-REPORT-${report.range.mode}-${report.range.startDateIst}.pdf`;
  pdf.save(filename);
  return { success: true, filename };
}
