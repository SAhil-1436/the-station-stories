import React, { useState, useEffect, useCallback } from 'react';
import {
  X,
  Search,
  Receipt,
  Calendar,
  Download,
  Printer,
  CheckCircle2,
  XCircle,
  RotateCcw,
  AlertTriangle,
  Archive,
  Clock,
  Shield,
  FileText,
} from 'lucide-react';
import { usePosAuth } from '../../contexts/PosAuthContext';
import {
  queryLocalBills,
  getLocalBillDetails,
  verifyPendingLocalBillPayment,
  cancelLocalBill,
  refundLocalBill,
  getLocalStaffList,
  getLocalRestaurantSettings,
  buildReceiptPayloadFromBill,
  paiseToRupees,
  toPaise,
} from '../../db/posDatabase';
import { downloadReceiptPdf } from '../../utils/receiptPdfGenerator';

const STATUS_BADGE = {
  PAID: 'bg-emerald-100 text-emerald-800 border-emerald-200',
  PENDING_VERIFICATION: 'bg-amber-100 text-amber-900 border-amber-300',
  CANCELLED: 'bg-zinc-200 text-zinc-700 border-zinc-300',
  REFUNDED: 'bg-red-100 text-red-800 border-red-200',
  PARTIALLY_REFUNDED: 'bg-orange-100 text-orange-900 border-orange-300',
};

/**
 * Local Bill History, Detail Inspection, Payment Verification, Cancel & Refund Modal (Phase 6C / 6D)
 */
export default function PosBillHistoryModal({
  isOpen,
  onClose,
  onOpenReceiptPreview,
  onThermalPrint,
}) {
  const { staff, isManager } = usePosAuth();

  // Filters
  const [search, setSearch] = useState('');
  const [dateIst, setDateIst] = useState('');
  const [cashierId, setCashierId] = useState('ALL');
  const [paymentMethod, setPaymentMethod] = useState('ALL');
  const [statusFilter, setStatusFilter] = useState('ALL');
  const [includeArchived, setIncludeArchived] = useState(false);

  // List & Detail State
  const [bills, setBills] = useState([]);
  const [staffList, setStaffList] = useState([]);
  const [selectedBill, setSelectedBill] = useState(null);
  const [loading, setLoading] = useState(false);
  const [feedback, setFeedback] = useState(null);
  const [error, setError] = useState(null);

  // Action Dialog Sub-States
  const [verifyRef, setVerifyRef] = useState('');
  const [cancelReason, setCancelReason] = useState('');
  const [cancelConfirm, setCancelConfirm] = useState(false);
  const [refundAmountStr, setRefundAmountStr] = useState('');
  const [refundMode, setRefundMode] = useState('CASH_DRAWER');
  const [refundReason, setRefundReason] = useState('');
  const [refundConfirm, setRefundConfirm] = useState(false);
  const [activePanel, setActivePanel] = useState(null); // null | 'VERIFY' | 'CANCEL' | 'REFUND'

  const formatINR = (val) =>
    new Intl.NumberFormat('en-IN', {
      style: 'currency',
      currency: 'INR',
      minimumFractionDigits: 2,
    }).format(val || 0);

  const loadBills = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [rows, sList] = await Promise.all([
        queryLocalBills({
          search,
          dateIst,
          cashierId,
          paymentMethod,
          status: statusFilter,
          includeArchived,
          limit: 250,
        }),
        getLocalStaffList(),
      ]);
      setBills(rows);
      setStaffList(sList);
      if (selectedBill) {
        const refreshed = await getLocalBillDetails(selectedBill.clientUuid);
        setSelectedBill(refreshed);
      }
    } catch (err) {
      setError(err.message || 'Failed to query local bills.');
    } finally {
      setLoading(false);
    }
  }, [search, dateIst, cashierId, paymentMethod, statusFilter, includeArchived, selectedBill?.clientUuid]);

  useEffect(() => {
    if (isOpen) {
      loadBills();
    } else {
      setActivePanel(null);
      setError(null);
      setFeedback(null);
    }
  }, [isOpen, loadBills]);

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

  const handleSelectBill = async (bill) => {
    setActivePanel(null);
    setError(null);
    setFeedback(null);
    const full = await getLocalBillDetails(bill.clientUuid);
    setSelectedBill(full || bill);
    setVerifyRef(bill.paymentReference || '');
    const remainingPaise = Math.max(0, (bill.grandTotalPaise || 0) - (bill.refundedTotalPaise || 0));
    setRefundAmountStr(paiseToRupees(remainingPaise).toFixed(2));
  };

  const handleDownloadPdf = async (bill) => {
    setError(null);
    setFeedback(null);
    try {
      const settings = await getLocalRestaurantSettings();
      const payload = buildReceiptPayloadFromBill(bill, settings);
      const res = await downloadReceiptPdf(payload);
      setFeedback(`Downloaded 58mm PDF: ${res.filename}`);
    } catch (err) {
      setError(err.message || 'PDF download failed.');
    }
  };

  const handleVerifyPayment = async (e) => {
    e.preventDefault();
    if (!selectedBill) return;
    setError(null);
    setFeedback(null);
    try {
      await verifyPendingLocalBillPayment({
        clientUuid: selectedBill.clientUuid,
        paymentReference: verifyRef,
        actorId: staff.id,
        actorName: staff.fullName || staff.username,
        actorRole: staff.role,
      });
      setActivePanel(null);
      setFeedback(`Bill #${selectedBill.billNumber} marked as PAID with reference '${verifyRef.trim()}'.`);
      await loadBills();
    } catch (err) {
      setError(err.message);
    }
  };

  const handleCancelBill = async (e) => {
    e.preventDefault();
    if (!selectedBill || !cancelConfirm) return;
    setError(null);
    setFeedback(null);
    try {
      await cancelLocalBill({
        clientUuid: selectedBill.clientUuid,
        reason: cancelReason,
        actorId: staff.id,
        actorRole: staff.role,
      });
      setActivePanel(null);
      setCancelReason('');
      setCancelConfirm(false);
      setFeedback(`Bill #${selectedBill.billNumber} cancelled safely (original record preserved).`);
      await loadBills();
    } catch (err) {
      setError(err.message);
    }
  };

  const handleRefundBill = async (e) => {
    e.preventDefault();
    if (!selectedBill || !refundConfirm) return;
    setError(null);
    setFeedback(null);
    try {
      const refundPaise = toPaise(refundAmountStr);
      await refundLocalBill({
        clientUuid: selectedBill.clientUuid,
        refundAmountPaise: refundPaise,
        refundMode,
        reason: refundReason,
        actorId: staff.id,
        actorRole: staff.role,
      });
      setActivePanel(null);
      setRefundReason('');
      setRefundConfirm(false);
      setFeedback(`Refund of ${formatINR(paiseToRupees(refundPaise))} recorded on Bill #${selectedBill.billNumber}.`);
      await loadBills();
    } catch (err) {
      setError(err.message);
    }
  };

  if (!isOpen) return null;

  const selectedStatus = selectedBill?.status || selectedBill?.paymentStatus || 'PAID';
  const remainingRefundablePaise = selectedBill
    ? Math.max(0, (selectedBill.grandTotalPaise || 0) - (selectedBill.refundedTotalPaise || 0))
    : 0;

  return (
    <div
      role="dialog"
      aria-modal="true"
      className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-5 bg-plum-dark/75 backdrop-blur-sm animate-fadeIn"
      onClick={onClose}
    >
      <div
        className="w-full max-w-6xl h-[90vh] bg-ivory rounded-3xl border border-lavender-200 shadow-2xl flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="bg-plum-900 text-ivory px-5 py-4 flex items-center justify-between shrink-0 border-b border-plum-800">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-plum-800 border border-gold/40 flex items-center justify-center text-gold">
              <Receipt className="w-5 h-5" />
            </div>
            <div>
              <h2 className="font-serif font-bold text-lg text-ivory">
                Local Bill History & Adjustments
              </h2>
              <p className="text-[11px] text-ivory-200/75">
                IndexedDB Authoritative Ledger • Zero automatic bill deletion
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            className="p-2 rounded-full hover:bg-plum-800 text-ivory-200 hover:text-white cursor-pointer"
            aria-label="Close bill history"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Search & Filter Bar */}
        <div className="p-3.5 bg-white border-b border-lavender-200 grid grid-cols-2 sm:grid-cols-6 gap-2 text-xs shrink-0">
          <div className="col-span-2 relative">
            <Search className="w-3.5 h-3.5 text-body-muted absolute left-3 top-2.5" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search bill #, customer, phone..."
              className="w-full pl-8 pr-3 py-1.5 rounded-xl border border-lavender-200 bg-lavender-50/40"
            />
          </div>

          <div className="relative">
            <Calendar className="w-3.5 h-3.5 text-body-muted absolute left-2.5 top-2.5 pointer-events-none" />
            <input
              type="date"
              value={dateIst}
              onChange={(e) => setDateIst(e.target.value)}
              className="w-full pl-8 pr-2 py-1.5 rounded-xl border border-lavender-200 bg-lavender-50/40 font-mono text-[11px]"
              title="Filter by IST Business Date"
            />
          </div>

          <select
            value={cashierId}
            onChange={(e) => setCashierId(e.target.value)}
            className="px-2.5 py-1.5 rounded-xl border border-lavender-200 bg-lavender-50/40"
          >
            <option value="ALL">All Cashiers</option>
            {staffList.map((s) => (
              <option key={s.id} value={s.id}>
                {s.fullName}
              </option>
            ))}
          </select>

          <select
            value={paymentMethod}
            onChange={(e) => setPaymentMethod(e.target.value)}
            className="px-2.5 py-1.5 rounded-xl border border-lavender-200 bg-lavender-50/40"
          >
            <option value="ALL">All Methods</option>
            <option value="CASH">CASH</option>
            <option value="UPI">UPI</option>
            <option value="CARD">CARD</option>
          </select>

          <div className="flex items-center gap-1.5">
            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
              className="flex-1 px-2.5 py-1.5 rounded-xl border border-lavender-200 bg-lavender-50/40"
            >
              <option value="ALL">All Statuses</option>
              <option value="PAID">PAID</option>
              <option value="PENDING_VERIFICATION">PENDING VERIFICATION</option>
              <option value="PARTIALLY_REFUNDED">PARTIAL REFUND</option>
              <option value="REFUNDED">REFUNDED</option>
              <option value="CANCELLED">CANCELLED</option>
            </select>
            <button
              type="button"
              onClick={() => setIncludeArchived((p) => !p)}
              className={`p-1.5 rounded-xl border cursor-pointer ${
                includeArchived
                  ? 'bg-plum-royal text-gold border-plum-royal'
                  : 'bg-lavender-50 text-body-muted border-lavender-200'
              }`}
              title="Toggle Archived Bills (>1 Year)"
            >
              <Archive className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Content Split: Left List + Right Detail */}
        <div className="flex-1 grid grid-cols-1 lg:grid-cols-12 min-h-0 overflow-hidden">
          {/* Left Bill List */}
          <div className="lg:col-span-5 border-r border-lavender-200 bg-white overflow-y-auto divide-y divide-lavender-100">
            {loading && bills.length === 0 ? (
              <div className="p-8 text-center text-xs text-body-muted">Loading local bills...</div>
            ) : bills.length === 0 ? (
              <div className="p-10 text-center space-y-2 text-xs text-body-muted">
                <FileText className="w-10 h-10 text-gold/60 mx-auto" />
                <div className="font-serif font-bold text-sm text-plum-royal">No Bills Found</div>
                <p>No local bills match the selected filters.</p>
              </div>
            ) : (
              bills.map((b) => {
                const st = b.status || b.paymentStatus || 'PAID';
                const isSelected = selectedBill?.clientUuid === b.clientUuid;
                return (
                  <button
                    key={b.clientUuid}
                    type="button"
                    onClick={() => handleSelectBill(b)}
                    className={`w-full text-left p-3.5 transition-colors cursor-pointer ${
                      isSelected ? 'bg-lavender-100/80 border-l-4 border-l-plum-royal' : 'hover:bg-lavender-50/50'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono font-bold text-xs text-plum-royal flex items-center gap-1.5">
                        <span>{b.billNumber || b.localReference}</span>
                        {b.isArchived && (
                          <span className="text-[9px] px-1.5 py-0.5 rounded bg-zinc-100 text-zinc-700 border border-zinc-300">
                            ARCHIVED
                          </span>
                        )}
                      </span>
                      <span className="font-mono font-bold text-sm text-plum-royal">
                        {formatINR(b.grandTotal)}
                      </span>
                    </div>
                    <div className="flex items-center justify-between mt-1 text-[11px] text-body-muted">
                      <span>
                        {b.billDateIst} • {b.paymentMethod} • {b.cashierName || 'Staff'}
                      </span>
                      <span className={`text-[9px] px-1.5 py-0.5 rounded-full border font-bold ${STATUS_BADGE[st] || STATUS_BADGE.PAID}`}>
                        {st.replace('_', ' ')}
                      </span>
                    </div>
                    {(b.customerName || b.customerPhone) && (
                      <div className="text-[10px] text-body-muted mt-0.5 truncate">
                        Customer: {b.customerName || 'Guest'} {b.customerPhone ? `(${b.customerPhone})` : ''}
                      </div>
                    )}
                  </button>
                );
              })
            )}
          </div>

          {/* Right Bill Detail */}
          <div className="lg:col-span-7 overflow-y-auto p-5 space-y-4 bg-ivory-50/40 text-xs">
            {(error || feedback) && (
              <div className="space-y-2">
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

            {!selectedBill ? (
              <div className="h-full flex flex-col items-center justify-center text-center text-body-muted p-8">
                <Receipt className="w-12 h-12 text-gold/50 mb-2" />
                <div className="font-serif font-bold text-base text-plum-royal">Select a Bill</div>
                <p className="mt-1 max-w-xs">Choose any local or archived bill from the left list to view full items, audit events, verify electronic payment, issue refunds, or reprint receipts.</p>
              </div>
            ) : (
              <>
                {/* Top Summary Card */}
                <div className="p-4 rounded-2xl bg-white border border-lavender-200 shadow-xs space-y-3">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="font-mono font-bold text-base text-plum-royal">
                          {selectedBill.billNumber}
                        </span>
                        <span className={`text-[10px] px-2 py-0.5 rounded-full border font-bold ${STATUS_BADGE[selectedStatus] || STATUS_BADGE.PAID}`}>
                          {selectedStatus.replace('_', ' ')}
                        </span>
                        {selectedBill.isArchived && (
                          <span className="text-[10px] px-2 py-0.5 rounded-full bg-zinc-200 text-zinc-800 font-bold">
                            ARCHIVED
                          </span>
                        )}
                      </div>
                      <div className="text-[10px] font-mono text-body-muted mt-0.5">
                        UUID: {selectedBill.clientUuid}
                      </div>
                    </div>

                    <div className="text-right">
                      <div className="font-mono font-bold text-xl text-plum-royal">
                        {formatINR(selectedBill.grandTotal)}
                      </div>
                      {selectedBill.refundedTotalPaise > 0 && (
                        <div className="text-[11px] font-mono font-bold text-red-700">
                          Refunded: -{formatINR(selectedBill.refundedTotal)}
                        </div>
                      )}
                    </div>
                  </div>

                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 pt-2 border-t border-lavender-100 text-[11px]">
                    <div>
                      <span className="text-body-muted block">Business Date (IST)</span>
                      <span className="font-mono font-semibold text-plum-royal">{selectedBill.billDateIst}</span>
                    </div>
                    <div>
                      <span className="text-body-muted block">Cashier</span>
                      <span className="font-semibold text-body">{selectedBill.cashierName || 'Staff'}</span>
                    </div>
                    <div>
                      <span className="text-body-muted block">Order Type</span>
                      <span className="font-semibold text-body">
                        {selectedBill.orderType} {selectedBill.cabinTableRef ? `(${selectedBill.cabinTableRef})` : ''}
                      </span>
                    </div>
                    <div>
                      <span className="text-body-muted block">Payment Method</span>
                      <span className="font-mono font-semibold text-plum-royal">{selectedBill.paymentMethod}</span>
                    </div>
                    <div>
                      <span className="text-body-muted block">Customer</span>
                      <span className="font-semibold text-body">
                        {selectedBill.customerName || 'Walk-in'} {selectedBill.customerPhone ? `(${selectedBill.customerPhone})` : ''}
                      </span>
                    </div>
                    {selectedBill.paymentReference && (
                      <div>
                        <span className="text-body-muted block">Payment Ref</span>
                        <span className="font-mono font-semibold text-plum-royal">{selectedBill.paymentReference}</span>
                      </div>
                    )}
                  </div>

                  {/* Action Buttons */}
                  <div className="flex flex-wrap gap-2 pt-2 border-t border-lavender-100">
                    <button
                      type="button"
                      onClick={() => handleDownloadPdf(selectedBill)}
                      className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full bg-plum-royal hover:bg-plum-dark text-ivory font-semibold cursor-pointer"
                    >
                      <Download className="w-3.5 h-3.5 text-gold" />
                      <span>Download 58mm PDF</span>
                    </button>

                    {onOpenReceiptPreview && (
                      <button
                        type="button"
                        onClick={() => onOpenReceiptPreview(selectedBill.clientUuid, selectedBill)}
                        className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full bg-lavender-100 hover:bg-lavender-200 text-plum-royal font-semibold border border-lavender-200 cursor-pointer"
                      >
                        <FileText className="w-3.5 h-3.5 text-gold" />
                        <span>Receipt Preview</span>
                      </button>
                    )}

                    {onThermalPrint && (
                      <button
                        type="button"
                        onClick={async () => {
                          const settings = await getLocalRestaurantSettings();
                          onThermalPrint(buildReceiptPayloadFromBill(selectedBill, settings));
                        }}
                        className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full bg-lavender-100 hover:bg-lavender-200 text-plum-royal font-semibold border border-lavender-200 cursor-pointer"
                      >
                        <Printer className="w-3.5 h-3.5 text-plum-royal" />
                        <span>ESC/POS Print</span>
                      </button>
                    )}

                    {!selectedBill.isArchived && selectedStatus === 'PENDING_VERIFICATION' && (
                      <>
                        <button
                          type="button"
                          onClick={() => setActivePanel(activePanel === 'VERIFY' ? null : 'VERIFY')}
                          className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full bg-emerald-600 hover:bg-emerald-700 text-white font-semibold cursor-pointer"
                        >
                          <CheckCircle2 className="w-3.5 h-3.5" />
                          <span>Verify Payment</span>
                        </button>
                        {isManager && (
                          <button
                            type="button"
                            onClick={() => setActivePanel(activePanel === 'CANCEL' ? null : 'CANCEL')}
                            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full bg-red-600 hover:bg-red-700 text-white font-semibold cursor-pointer"
                          >
                            <XCircle className="w-3.5 h-3.5" />
                            <span>Cancel Bill</span>
                          </button>
                        )}
                      </>
                    )}

                    {!selectedBill.isArchived && isManager && (selectedStatus === 'PAID' || selectedStatus === 'PARTIALLY_REFUNDED') && (
                      <button
                        type="button"
                        onClick={() => setActivePanel(activePanel === 'REFUND' ? null : 'REFUND')}
                        className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full bg-amber-600 hover:bg-amber-700 text-white font-semibold cursor-pointer"
                      >
                        <RotateCcw className="w-3.5 h-3.5" />
                        <span>Issue Refund</span>
                      </button>
                    )}
                  </div>
                </div>

                {/* VERIFY PENDING PAYMENT FORM */}
                {activePanel === 'VERIFY' && (
                  <form onSubmit={handleVerifyPayment} className="p-4 rounded-2xl bg-emerald-50 border border-emerald-300 space-y-2.5">
                    <div className="font-bold text-emerald-950 flex items-center gap-1.5">
                      <Clock className="w-4 h-4 text-emerald-700" />
                      <span>Confirm Electronic Payment Settlement</span>
                    </div>
                    <input
                      type="text"
                      value={verifyRef}
                      onChange={(e) => setVerifyRef(e.target.value)}
                      placeholder="Enter UPI UTR / EDC Approval Ref *"
                      className="w-full px-3 py-1.5 rounded-xl border border-emerald-300 bg-white font-mono"
                    />
                    <button
                      type="submit"
                      className="px-4 py-1.5 rounded-full bg-emerald-700 text-white font-semibold cursor-pointer"
                    >
                      Mark Bill PAID
                    </button>
                  </form>
                )}

                {/* CANCEL PENDING BILL FORM (MANAGER ONLY) */}
                {activePanel === 'CANCEL' && isManager && (
                  <form onSubmit={handleCancelBill} className="p-4 rounded-2xl bg-red-50 border border-red-300 space-y-2.5">
                    <div className="font-bold text-red-950 flex items-center gap-1.5">
                      <Shield className="w-4 h-4 text-red-700" />
                      <span>Cancel Pending Bill #{selectedBill.billNumber}</span>
                    </div>
                    <input
                      type="text"
                      value={cancelReason}
                      onChange={(e) => setCancelReason(e.target.value)}
                      placeholder="Reason for cancellation (required) *"
                      className="w-full px-3 py-1.5 rounded-xl border border-red-300 bg-white"
                    />
                    <label className="flex items-center gap-2 text-red-900 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={cancelConfirm}
                        onChange={(e) => setCancelConfirm(e.target.checked)}
                      />
                      <span>Confirm cancellation (record stays preserved permanently in audit log)</span>
                    </label>
                    <button
                      type="submit"
                      disabled={!cancelConfirm || !cancelReason.trim()}
                      className="px-4 py-1.5 rounded-full bg-red-700 text-white font-semibold disabled:opacity-40 cursor-pointer"
                    >
                      Confirm Cancel Bill
                    </button>
                  </form>
                )}

                {/* REFUND PAID BILL FORM (MANAGER ONLY) */}
                {activePanel === 'REFUND' && isManager && (
                  <form onSubmit={handleRefundBill} className="p-4 rounded-2xl bg-amber-50 border border-amber-300 space-y-2.5">
                    <div className="font-bold text-amber-950 flex items-center gap-1.5">
                      <RotateCcw className="w-4 h-4 text-amber-700" />
                      <span>Issue Refund (Remaining: {formatINR(paiseToRupees(remainingRefundablePaise))})</span>
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <div>
                        <label className="block font-semibold text-amber-950 mb-0.5">Refund Amount (INR)</label>
                        <input
                          type="number"
                          step="0.01"
                          min="0.01"
                          max={paiseToRupees(remainingRefundablePaise)}
                          value={refundAmountStr}
                          onChange={(e) => setRefundAmountStr(e.target.value)}
                          className="w-full px-3 py-1.5 rounded-xl border border-amber-300 bg-white font-mono"
                        />
                      </div>
                      <div>
                        <label className="block font-semibold text-amber-950 mb-0.5">Refund Mode</label>
                        <select
                          value={refundMode}
                          onChange={(e) => setRefundMode(e.target.value)}
                          className="w-full px-3 py-1.5 rounded-xl border border-amber-300 bg-white"
                        >
                          <option value="CASH_DRAWER">Cash Drawer</option>
                          <option value="UPI_MANUAL">Manual UPI Transfer</option>
                          <option value="CARD_TERMINAL_VOID">EDC Terminal Refund</option>
                        </select>
                      </div>
                    </div>
                    <input
                      type="text"
                      value={refundReason}
                      onChange={(e) => setRefundReason(e.target.value)}
                      placeholder="Refund reason (required) *"
                      className="w-full px-3 py-1.5 rounded-xl border border-amber-300 bg-white"
                    />
                    <label className="flex items-start gap-2 text-amber-900 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={refundConfirm}
                        onChange={(e) => setRefundConfirm(e.target.checked)}
                        className="mt-0.5"
                      />
                      <span>I understand POS does not automatically reverse bank/UPI transfers and this records manual counter settlement.</span>
                    </label>
                    <button
                      type="submit"
                      disabled={!refundConfirm || !refundReason.trim()}
                      className="px-4 py-1.5 rounded-full bg-amber-700 text-white font-semibold disabled:opacity-40 cursor-pointer"
                    >
                      Record Refund
                    </button>
                  </form>
                )}

                {/* Historical Line Items Snapshot */}
                <div className="p-4 rounded-2xl bg-white border border-lavender-200 shadow-xs space-y-2">
                  <div className="font-serif font-bold text-sm text-plum-royal">
                    Line Item Snapshots ({selectedBill.items?.length || 0})
                  </div>
                  <div className="divide-y divide-lavender-100">
                    {(selectedBill.items || []).map((it, idx) => (
                      <div key={idx} className="py-2 flex justify-between items-center gap-2">
                        <div>
                          <div className="font-semibold text-plum-royal">{it.name}</div>
                          <div className="text-[10px] text-body-muted font-mono">
                            {it.quantity} × {formatINR(it.unitPrice)} {it.categoryName ? `• ${it.categoryName}` : ''}
                          </div>
                          {it.notes && <div className="text-[10px] italic text-body-muted">Note: {it.notes}</div>}
                        </div>
                        <div className="font-mono font-bold text-plum-royal">
                          {formatINR(it.subtotal)}
                        </div>
                      </div>
                    ))}
                  </div>

                  <div className="pt-2 border-t border-lavender-200 space-y-1">
                    <div className="flex justify-between text-body-muted">
                      <span>Subtotal</span>
                      <span className="font-mono">{formatINR(selectedBill.subtotal)}</span>
                    </div>
                    {selectedBill.discountAmount > 0 && (
                      <div className="flex justify-between text-emerald-700">
                        <span>Discount</span>
                        <span className="font-mono">-{formatINR(selectedBill.discountAmount)}</span>
                      </div>
                    )}
                    {selectedBill.taxRate > 0 && (
                      <div className="flex justify-between text-body-muted">
                        <span>GST ({selectedBill.taxRate}% — CGST {selectedBill.cgstRate || 0}% + SGST {selectedBill.sgstRate || 0}%)</span>
                        <span className="font-mono">{formatINR(selectedBill.totalTax)}</span>
                      </div>
                    )}
                    <div className="flex justify-between font-bold text-sm text-plum-royal pt-1 border-t border-lavender-100">
                      <span>Original Grand Total</span>
                      <span className="font-mono">{formatINR(selectedBill.grandTotal)}</span>
                    </div>
                  </div>
                </div>

                {/* Immutable Audit Events */}
                <div className="p-4 rounded-2xl bg-white border border-lavender-200 shadow-xs space-y-2">
                  <div className="font-serif font-bold text-sm text-plum-royal">
                    Audit History ({selectedBill.events?.length || 0})
                  </div>
                  {(!selectedBill.events || selectedBill.events.length === 0) ? (
                    <p className="text-body-muted italic">No audit events recorded for legacy bill.</p>
                  ) : (
                    <div className="space-y-1.5">
                      {selectedBill.events.map((ev) => (
                        <div key={ev.id} className="p-2 rounded-xl bg-lavender-50/50 border border-lavender-200 flex justify-between items-start gap-2">
                          <div>
                            <div className="font-bold text-plum-royal">
                              {ev.eventType} → {ev.statusAfter}
                            </div>
                            <div className="text-[10px] text-body-muted">
                              By {ev.actorName || 'Staff'} • {ev.businessDateIst} {ev.reason ? `• "${ev.reason}"` : ''}
                            </div>
                          </div>
                          {ev.amountPaise !== undefined && (
                            <span className="font-mono font-semibold text-plum-royal shrink-0">
                              {formatINR(paiseToRupees(ev.amountPaise))}
                            </span>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
