import React, { useState, useEffect, useCallback } from 'react';
import {
  X,
  BarChart3,
  TrendingUp,
  Archive,
  Download,
  Printer,
  FileSpreadsheet,
  AlertTriangle,
  CheckCircle2,
  Shield,
  Calendar,
  Search,
} from 'lucide-react';
import { usePosAuth } from '../../contexts/PosAuthContext';
import {
  formatIstDate,
  getLocalRestaurantSettings,
  getArchiveEligibleStats,
  archiveOldLocalBills,
  queryLocalBills,
  paiseToRupees,
} from '../../db/posDatabase';
import {
  buildLocalSalesReport,
  downloadSalesReportCsv,
  downloadSalesReportPdf,
} from '../../utils/posReports';

/**
 * Manager-Only Local Sales Reports, Cashier Analytics & 1-Year Bill Archive Modal (Phase 6D)
 */
export default function PosReportsModal({ isOpen, onClose, onOpenBillHistory }) {
  const { staff, isManager } = usePosAuth();
  const [activeTab, setActiveTab] = useState('DASHBOARD'); // 'DASHBOARD' | 'REPORTS' | 'ARCHIVE'
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [feedback, setFeedback] = useState(null);

  // Dashboard Report (Today IST)
  const [todayReport, setTodayReport] = useState(null);

  // Period Reports State
  const todayIst = formatIstDate();
  const [reportMode, setReportMode] = useState('DAILY'); // DAILY | MONTHLY | YEARLY | CUSTOM
  const [dateIst, setDateIst] = useState(todayIst);
  const [monthIst, setMonthIst] = useState(todayIst.slice(0, 7));
  const [yearIst, setYearIst] = useState(todayIst.slice(0, 4));
  const [startDateIst, setStartDateIst] = useState(todayIst);
  const [endDateIst, setEndDateIst] = useState(todayIst);
  const [includeArchived, setIncludeArchived] = useState(true);
  const [periodReport, setPeriodReport] = useState(null);

  // Archive State
  const [archiveStats, setArchiveStats] = useState(null);
  const [archiveConfirm, setArchiveConfirm] = useState(false);
  const [archivedSearch, setArchivedSearch] = useState('');
  const [archivedBills, setArchivedBills] = useState([]);

  const formatINR = (val) =>
    new Intl.NumberFormat('en-IN', {
      style: 'currency',
      currency: 'INR',
      minimumFractionDigits: 2,
    }).format(val || 0);

  const loadDashboard = useCallback(async () => {
    if (!isManager) return;
    setLoading(true);
    setError(null);
    try {
      const rep = await buildLocalSalesReport({ mode: 'TODAY', includeArchived: true });
      setTodayReport(rep);
    } catch (err) {
      setError(err.message || 'Failed to compute dashboard metrics.');
    } finally {
      setLoading(false);
    }
  }, [isManager]);

  const loadPeriodReport = useCallback(async () => {
    if (!isManager) return;
    setLoading(true);
    setError(null);
    try {
      const rep = await buildLocalSalesReport({
        mode: reportMode,
        dateIst,
        monthIst,
        yearIst,
        startDateIst,
        endDateIst,
        includeArchived,
      });
      setPeriodReport(rep);
    } catch (err) {
      setError(err.message || 'Failed to build sales report.');
    } finally {
      setLoading(false);
    }
  }, [isManager, reportMode, dateIst, monthIst, yearIst, startDateIst, endDateIst, includeArchived]);

  const loadArchiveView = useCallback(async () => {
    if (!isManager) return;
    setLoading(true);
    setError(null);
    try {
      const [stats, rows] = await Promise.all([
        getArchiveEligibleStats(),
        queryLocalBills({
          search: archivedSearch,
          includeArchived: true,
          limit: 300,
        }),
      ]);
      setArchiveStats(stats);
      setArchivedBills(rows.filter((b) => b.isArchived));
    } catch (err) {
      setError(err.message || 'Failed to inspect archive store.');
    } finally {
      setLoading(false);
    }
  }, [isManager, archivedSearch]);

  useEffect(() => {
    if (!isOpen) return;
    setError(null);
    setFeedback(null);
    if (activeTab === 'DASHBOARD') loadDashboard();
    else if (activeTab === 'REPORTS') loadPeriodReport();
    else if (activeTab === 'ARCHIVE') loadArchiveView();
  }, [isOpen, activeTab, loadDashboard, loadPeriodReport, loadArchiveView]);

  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  if (!isManager) {
    return (
      <div
        role="dialog"
        aria-modal="true"
        className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-plum-dark/75 backdrop-blur-sm"
        onClick={onClose}
      >
        <div
          className="w-full max-w-md bg-white rounded-3xl p-6 text-center space-y-4 border border-lavender-200 shadow-2xl"
          onClick={(e) => e.stopPropagation()}
        >
          <Shield className="w-10 h-10 text-plum-royal mx-auto" />
          <h3 className="font-serif font-bold text-lg text-plum-royal">Manager Privileges Required</h3>
          <p className="text-xs text-body-muted">
            Sales analytics, cashier breakdowns, and bill archiving are restricted to POS Manager accounts.
          </p>
          <button
            type="button"
            onClick={onClose}
            className="px-5 py-2 rounded-full bg-plum-royal text-ivory text-xs font-semibold cursor-pointer"
          >
            Close
          </button>
        </div>
      </div>
    );
  }

  const handleExportCsv = () => {
    const rep = activeTab === 'DASHBOARD' ? todayReport : periodReport;
    if (!rep) return;
    const res = downloadSalesReportCsv(rep);
    setFeedback(`CSV exported: ${res.filename}`);
  };

  const handleExportPdf = async () => {
    const rep = activeTab === 'DASHBOARD' ? todayReport : periodReport;
    if (!rep) return;
    const settings = await getLocalRestaurantSettings();
    const res = downloadSalesReportPdf(rep, settings);
    setFeedback(`PDF report downloaded: ${res.filename}`);
  };

  const handleRunArchive = async () => {
    if (!archiveConfirm) return;
    setError(null);
    setFeedback(null);
    try {
      const res = await archiveOldLocalBills({
        actorId: staff.id,
        actorRole: staff.role,
      });
      setArchiveConfirm(false);
      setFeedback(
        `Archived ${res.archivedCount} bill(s) (${res.archivedItemsCount} line items) strictly older than ${res.cutoffDateIst} IST. Skipped ${res.skippedPendingCount} unresolved/pending bill(s).`
      );
      await loadArchiveView();
    } catch (err) {
      setError(err.message);
    }
  };

  const activeReport = activeTab === 'DASHBOARD' ? todayReport : periodReport;

  return (
    <div
      role="dialog"
      aria-modal="true"
      className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-5 bg-plum-dark/75 backdrop-blur-sm animate-fadeIn print:bg-white print:p-0"
      onClick={onClose}
    >
      <div
        className="w-full max-w-6xl h-[92vh] bg-ivory rounded-3xl border border-lavender-200 shadow-2xl flex flex-col overflow-hidden print:h-auto print:border-0 print:shadow-none"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header (hidden on print via print:hidden utilities or concise print header) */}
        <div className="bg-plum-900 text-ivory px-5 py-4 flex items-center justify-between shrink-0 border-b border-plum-800 print:hidden">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-plum-800 border border-gold/40 flex items-center justify-center text-gold">
              <BarChart3 className="w-5 h-5" />
            </div>
            <div>
              <h2 className="font-serif font-bold text-lg text-ivory">
                Local Sales Reports & 1-Year Bill Archive
              </h2>
              <p className="text-[11px] text-ivory-200/75">
                Asia/Kolkata (IST) Business Dates • Integer-Paise IndexedDB Aggregation
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            className="p-2 rounded-full hover:bg-plum-800 text-ivory-200 hover:text-white cursor-pointer"
            aria-label="Close reports modal"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Navigation Tabs + Export Actions */}
        <div className="px-5 py-2.5 bg-white border-b border-lavender-200 flex flex-wrap items-center justify-between gap-2 shrink-0 print:hidden">
          <div className="flex items-center gap-2">
            {[
              { id: 'DASHBOARD', label: "Today's Dashboard", icon: TrendingUp },
              { id: 'REPORTS', label: 'Daily / Monthly / Yearly Reports', icon: Calendar },
              { id: 'ARCHIVE', label: '1-Year Bill Archive', icon: Archive },
            ].map((t) => {
              const Icon = t.icon;
              const isAct = activeTab === t.id;
              return (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => {
                    setError(null);
                    setFeedback(null);
                    setActiveTab(t.id);
                  }}
                  className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-semibold border cursor-pointer transition-all ${
                    isAct
                      ? 'bg-plum-royal text-ivory border-plum-royal shadow-xs'
                      : 'bg-lavender-50 hover:bg-lavender-100 text-plum-royal border-lavender-200'
                  }`}
                >
                  <Icon className="w-3.5 h-3.5 text-gold" />
                  <span>{t.label}</span>
                </button>
              );
            })}
          </div>

          {activeTab !== 'ARCHIVE' && activeReport && (
            <div className="flex items-center gap-2 text-xs">
              <button
                type="button"
                onClick={handleExportCsv}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-lavender-100 hover:bg-lavender-200 text-plum-royal font-semibold border border-lavender-200 cursor-pointer"
              >
                <FileSpreadsheet className="w-3.5 h-3.5 text-emerald-700" />
                <span>Export CSV</span>
              </button>
              <button
                type="button"
                onClick={handleExportPdf}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-lavender-100 hover:bg-lavender-200 text-plum-royal font-semibold border border-lavender-200 cursor-pointer"
              >
                <Download className="w-3.5 h-3.5 text-gold" />
                <span>PDF Report</span>
              </button>
              <button
                type="button"
                onClick={() => window.print()}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-plum-royal hover:bg-plum-dark text-ivory font-semibold cursor-pointer"
              >
                <Printer className="w-3.5 h-3.5 text-gold" />
                <span>Print</span>
              </button>
            </div>
          )}
        </div>

        {/* Content Body */}
        <div className="flex-1 overflow-y-auto p-5 space-y-5 text-xs">
          {(error || feedback) && (
            <div className="space-y-2 print:hidden">
              {error && (
                <div className="p-3 rounded-xl bg-red-50 border border-red-200 text-red-900 flex items-center gap-2">
                  <AlertTriangle className="w-4 h-4 text-red-600 shrink-0" />
                  <span>{error}</span>
                </div>
              )}
              {feedback && (
                <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-900 flex items-center gap-2">
                  <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                  <span>{feedback}</span>
                </div>
              )}
            </div>
          )}

          {/* REPORTS PERIOD CONTROLS */}
          {activeTab === 'REPORTS' && (
            <div className="p-4 rounded-2xl bg-white border border-lavender-200 shadow-xs flex flex-wrap items-end gap-3 print:hidden">
              <div>
                <label className="block font-bold text-plum-royal mb-1">Report Granularity</label>
                <div className="flex gap-1 bg-lavender-100 p-1 rounded-xl">
                  {['DAILY', 'MONTHLY', 'YEARLY', 'CUSTOM'].map((m) => (
                    <button
                      key={m}
                      type="button"
                      onClick={() => setReportMode(m)}
                      className={`px-3 py-1 rounded-lg font-semibold cursor-pointer ${
                        reportMode === m ? 'bg-plum-royal text-ivory shadow-xs' : 'text-plum-royal'
                      }`}
                    >
                      {m}
                    </button>
                  ))}
                </div>
              </div>

              {reportMode === 'DAILY' && (
                <div>
                  <label className="block font-bold text-plum-royal mb-1">IST Date</label>
                  <input
                    type="date"
                    value={dateIst}
                    onChange={(e) => setDateIst(e.target.value)}
                    className="px-3 py-1.5 rounded-xl border border-lavender-200 font-mono"
                  />
                </div>
              )}

              {reportMode === 'MONTHLY' && (
                <div>
                  <label className="block font-bold text-plum-royal mb-1">IST Month</label>
                  <input
                    type="month"
                    value={monthIst}
                    onChange={(e) => setMonthIst(e.target.value)}
                    className="px-3 py-1.5 rounded-xl border border-lavender-200 font-mono"
                  />
                </div>
              )}

              {reportMode === 'YEARLY' && (
                <div>
                  <label className="block font-bold text-plum-royal mb-1">IST Year</label>
                  <input
                    type="number"
                    min="2020"
                    max="2099"
                    value={yearIst}
                    onChange={(e) => setYearIst(e.target.value)}
                    className="w-24 px-3 py-1.5 rounded-xl border border-lavender-200 font-mono"
                  />
                </div>
              )}

              {reportMode === 'CUSTOM' && (
                <>
                  <div>
                    <label className="block font-bold text-plum-royal mb-1">From (IST)</label>
                    <input
                      type="date"
                      value={startDateIst}
                      onChange={(e) => setStartDateIst(e.target.value)}
                      className="px-3 py-1.5 rounded-xl border border-lavender-200 font-mono"
                    />
                  </div>
                  <div>
                    <label className="block font-bold text-plum-royal mb-1">To (IST)</label>
                    <input
                      type="date"
                      value={endDateIst}
                      onChange={(e) => setEndDateIst(e.target.value)}
                      className="px-3 py-1.5 rounded-xl border border-lavender-200 font-mono"
                    />
                  </div>
                </>
              )}

              <label className="inline-flex items-center gap-2 px-3 py-1.5 rounded-xl bg-lavender-50 border border-lavender-200 cursor-pointer">
                <input
                  type="checkbox"
                  checked={includeArchived}
                  onChange={(e) => setIncludeArchived(e.target.checked)}
                />
                <span className="font-semibold text-plum-royal">Include Archived Bills</span>
              </label>
            </div>
          )}

          {/* DASHBOARD & REPORTS BODY */}
          {activeTab !== 'ARCHIVE' && activeReport && (
            <div className="space-y-5">
              <div className="hidden print:block border-b pb-2 mb-3">
                <h1 className="text-lg font-bold">The Station Stories — {activeReport.range.label}</h1>
                <p className="text-xs">
                  IST Period: {activeReport.range.startDateIst} to {activeReport.range.endDateIst}
                </p>
              </div>

              {/* Primary KPIs */}
              <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-6 gap-3">
                {[
                  { label: 'Net Sales (Gross - Refunds)', value: formatINR(activeReport.netSales), accent: 'text-emerald-700' },
                  { label: 'Gross Settled Sales', value: formatINR(activeReport.grossSales), accent: 'text-plum-royal' },
                  { label: 'Settled Bills', value: String(activeReport.billCount), accent: 'text-plum-royal' },
                  { label: 'Average Bill Value', value: formatINR(activeReport.averageBillValue), accent: 'text-plum-royal' },
                  { label: 'Discounts Given', value: formatINR(activeReport.discounts), accent: 'text-amber-700' },
                  { label: 'Taxes Collected', value: formatINR(activeReport.taxes), accent: 'text-plum-royal' },
                  { label: 'Cash Sales (Gross)', value: formatINR(activeReport.cashSales), accent: 'text-emerald-700' },
                  { label: 'UPI Sales (Gross)', value: formatINR(activeReport.upiSales), accent: 'text-plum-royal' },
                  { label: 'Card Sales (Gross)', value: formatINR(activeReport.cardSales), accent: 'text-plum-royal' },
                  { label: 'Refunds Total', value: formatINR(activeReport.refunds), accent: 'text-red-700' },
                  { label: `Pending Electronic (${activeReport.pendingVerificationCount})`, value: formatINR(activeReport.pendingVerificationAmount), accent: 'text-amber-700' },
                  { label: `Cancelled Bills (${activeReport.cancelledCount})`, value: formatINR(activeReport.cancelledTotal), accent: 'text-zinc-600' },
                ].map((kpi) => (
                  <div key={kpi.label} className="p-3.5 rounded-2xl bg-white border border-lavender-200 shadow-xs">
                    <div className="text-[10px] font-semibold text-body-muted uppercase tracking-wide leading-tight">
                      {kpi.label}
                    </div>
                    <div className={`font-mono font-bold text-base mt-1.5 ${kpi.accent}`}>
                      {kpi.value}
                    </div>
                  </div>
                ))}
              </div>

              <div className="text-[11px] text-body-muted bg-white border border-lavender-200 rounded-xl px-3.5 py-2">
                <strong>Accounting Note:</strong> Cancelled and Pending Verification bills are strictly excluded from Gross Sales, Net Sales, Settled Bills, and Item/Category totals. Net Sales = Gross Settled Sales minus Recorded Refunds.
              </div>

              {/* Cashier Breakdown */}
              <div className="bg-white rounded-2xl border border-lavender-200 p-4 space-y-2.5 shadow-xs">
                <h3 className="font-serif font-bold text-sm text-plum-royal">
                  Cashier-Wise Performance Breakdown
                </h3>
                {activeReport.cashierBreakdown.length === 0 ? (
                  <p className="text-body-muted italic py-2">No bills recorded in selected IST range.</p>
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-left border-collapse">
                      <thead>
                        <tr className="border-b border-lavender-200 text-[10px] uppercase text-body-muted">
                          <th className="py-2 pr-3">Operator</th>
                          <th className="py-2 px-2 text-right">Bills</th>
                          <th className="py-2 px-2 text-right">Gross</th>
                          <th className="py-2 px-2 text-right">Discounts</th>
                          <th className="py-2 px-2 text-right">Refunds</th>
                          <th className="py-2 px-2 text-right">Net Sales</th>
                          <th className="py-2 px-2 text-right">Avg Bill</th>
                          <th className="py-2 pl-2 text-right">Cancelled / Pending</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-lavender-100">
                        {activeReport.cashierBreakdown.map((c, idx) => (
                          <tr key={idx}>
                            <td className="py-2 pr-3 font-semibold text-plum-royal">{c.cashierName}</td>
                            <td className="py-2 px-2 text-right font-mono">{c.billCount}</td>
                            <td className="py-2 px-2 text-right font-mono">{formatINR(c.grossSales)}</td>
                            <td className="py-2 px-2 text-right font-mono">{formatINR(c.discounts)}</td>
                            <td className="py-2 px-2 text-right font-mono text-red-700">{formatINR(c.refunds)}</td>
                            <td className="py-2 px-2 text-right font-mono font-bold text-emerald-700">{formatINR(c.netSales)}</td>
                            <td className="py-2 px-2 text-right font-mono">{formatINR(c.averageBill)}</td>
                            <td className="py-2 pl-2 text-right font-mono text-body-muted">{c.cancelledCount} / {c.pendingCount}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>

              {/* Historical Items & Category Breakdown */}
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                <div className="bg-white rounded-2xl border border-lavender-200 p-4 space-y-2.5 shadow-xs">
                  <h3 className="font-serif font-bold text-sm text-plum-royal">
                    Top Selling Items (Historical Snapshots)
                  </h3>
                  {activeReport.topSellingItems.length === 0 ? (
                    <p className="text-body-muted italic py-2">No sold item snapshots in period.</p>
                  ) : (
                    <div className="max-h-60 overflow-y-auto divide-y divide-lavender-100">
                      {activeReport.topSellingItems.map((it, idx) => (
                        <div key={idx} className="py-2 flex items-center justify-between gap-2">
                          <div>
                            <div className="font-semibold text-plum-royal">{it.itemName}</div>
                            <div className="text-[10px] text-body-muted">{it.categoryName}</div>
                          </div>
                          <div className="text-right font-mono">
                            <span className="text-body-muted mr-3">{it.quantitySold} qty</span>
                            <span className="font-bold text-plum-royal">{formatINR(it.revenue)}</span>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <div className="bg-white rounded-2xl border border-lavender-200 p-4 space-y-2.5 shadow-xs">
                  <h3 className="font-serif font-bold text-sm text-plum-royal">
                    Category-Wise Sales (Historical Snapshots)
                  </h3>
                  {activeReport.categoryBreakdown.length === 0 ? (
                    <p className="text-body-muted italic py-2">No category revenue in period.</p>
                  ) : (
                    <div className="max-h-60 overflow-y-auto divide-y divide-lavender-100">
                      {activeReport.categoryBreakdown.map((cat, idx) => (
                        <div key={idx} className="py-2 flex items-center justify-between gap-2">
                          <span className="font-semibold text-plum-royal">{cat.categoryName}</span>
                          <div className="text-right font-mono">
                            <span className="text-body-muted mr-3">{cat.quantitySold} units</span>
                            <span className="font-bold text-plum-royal">{formatINR(cat.revenue)}</span>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}

          {/* ARCHIVE TAB */}
          {activeTab === 'ARCHIVE' && (
            <div className="space-y-4">
              {archiveStats && (
                <div className="bg-white rounded-2xl border border-lavender-200 p-5 space-y-4 shadow-xs">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <h3 className="font-serif font-bold text-base text-plum-royal">
                        One-Year IST Bill Archival Tool
                      </h3>
                      <p className="text-body-muted mt-0.5">
                        IST Cutoff Date: <strong className="font-mono text-plum-royal">{archiveStats.cutoffDateIst}</strong> (bills strictly older than this IST date are eligible).
                      </p>
                    </div>
                    <div className="flex gap-3 text-center">
                      <div className="px-3.5 py-2 rounded-xl bg-lavender-50 border border-lavender-200">
                        <div className="text-[10px] text-body-muted uppercase">Eligible to Archive</div>
                        <div className="font-mono font-bold text-lg text-plum-royal">{archiveStats.eligibleCount}</div>
                      </div>
                      <div className="px-3.5 py-2 rounded-xl bg-lavender-50 border border-lavender-200">
                        <div className="text-[10px] text-body-muted uppercase">Archived Total</div>
                        <div className="font-mono font-bold text-lg text-emerald-700">{archiveStats.archivedTotalCount}</div>
                      </div>
                    </div>
                  </div>

                  <div className="p-3 rounded-xl bg-blue-50 border border-blue-200 text-blue-950 text-[11px] leading-relaxed">
                    <strong>Archive Guarantee:</strong> Archiving moves old completed/cancelled/refunded bills into permanent archive storage without deleting them or resetting invoice numbering (`billSequences`). Pending verification transactions (`{archiveStats.skippedPendingCount}`) are never archived automatically. Archiving is separate from external USB/Drive backups.
                  </div>

                  {archiveStats.eligibleCount > 0 ? (
                    <div className="space-y-2.5 pt-2 border-t border-lavender-100">
                      <label className="flex items-center gap-2 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={archiveConfirm}
                          onChange={(e) => setArchiveConfirm(e.target.checked)}
                        />
                        <span>Confirm archival of <strong>{archiveStats.eligibleCount}</strong> terminal bills older than {archiveStats.cutoffDateIst} (IST).</span>
                      </label>
                      <button
                        type="button"
                        disabled={!archiveConfirm || loading}
                        onClick={handleRunArchive}
                        className="inline-flex items-center gap-2 px-5 py-2.5 rounded-full bg-plum-royal hover:bg-plum-dark text-ivory font-semibold disabled:opacity-40 cursor-pointer"
                      >
                        <Archive className="w-4 h-4 text-gold" />
                        <span>Run 1-Year Archive Now</span>
                      </button>
                    </div>
                  ) : (
                    <p className="text-emerald-800 font-semibold">
                      No active bills older than {archiveStats.cutoffDateIst} require archiving right now.
                    </p>
                  )}
                </div>
              )}

              <div className="bg-white rounded-2xl border border-lavender-200 p-4 space-y-3 shadow-xs">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                  <h4 className="font-serif font-bold text-sm text-plum-royal">
                    Search Archived Bills ({archivedBills.length})
                  </h4>
                  <div className="relative w-full sm:w-64">
                    <Search className="w-3.5 h-3.5 text-body-muted absolute left-3 top-2.5" />
                    <input
                      type="text"
                      value={archivedSearch}
                      onChange={(e) => setArchivedSearch(e.target.value)}
                      placeholder="Search archived bill #, phone..."
                      className="w-full pl-8 pr-3 py-1.5 rounded-xl border border-lavender-200"
                    />
                  </div>
                </div>

                {archivedBills.length === 0 ? (
                  <p className="text-body-muted italic py-4 text-center">No archived bills found.</p>
                ) : (
                  <div className="max-h-64 overflow-y-auto divide-y divide-lavender-100">
                    {archivedBills.map((ab) => (
                      <div key={ab.clientUuid} className="py-2 flex items-center justify-between gap-2">
                        <div>
                          <div className="font-mono font-bold text-plum-royal">{ab.billNumber}</div>
                          <div className="text-[10px] text-body-muted">
                            {ab.billDateIst} • {ab.paymentMethod} • {ab.status} • {ab.cashierName}
                          </div>
                        </div>
                        <div className="flex items-center gap-2">
                          <span className="font-mono font-bold text-plum-royal">{formatINR(ab.grandTotal)}</span>
                          {onOpenBillHistory && (
                            <button
                              type="button"
                              onClick={() => {
                                onClose();
                                onOpenBillHistory();
                              }}
                              className="px-2.5 py-1 rounded-full bg-lavender-100 hover:bg-lavender-200 text-plum-royal font-semibold cursor-pointer"
                            >
                              Inspect in History
                            </button>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
