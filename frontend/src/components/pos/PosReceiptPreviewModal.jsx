import React, { useEffect, useState, useCallback } from 'react';
import {
  X,
  FileText,
  CheckCircle2,
  AlertTriangle,
  RefreshCw,
  Download,
  Loader2,
  Printer,
} from 'lucide-react';
import {
  DEFAULT_LOCAL_SETTINGS,
  getLocalRestaurantSettings,
  getLocalBillDetails,
  buildReceiptPayloadFromBill,
} from '../../db/posDatabase';
import { downloadReceiptPdf } from '../../utils/receiptPdfGenerator';

/**
 * 58mm Local-Authoritative Thermal Receipt Modal (Phase 6C)
 * Reproduces historical receipts strictly from the saved IndexedDB bill & settingsSnapshot.
 * Zero fake store contact fallbacks or backend server dependencies.
 */
export default function PosReceiptPreviewModal({
  isOpen,
  onClose,
  billId = null, // clientUuid or billNumber
  localBill = null,
  onThermalPrint,
  // Draft fallback props (used only when neither billId nor localBill is provided)
  cart = [],
  orderType = 'DINE_IN',
  tableRef = '',
  customerName = '',
  customerPhone = '',
  cashierName = 'Counter Cashier',
  subtotal = 0,
  tax = 0,
  discount = 0,
  payableTotal = 0,
}) {
  // Receipt State
  const [receiptData, setReceiptData] = useState(null);
  const [draftSettings, setDraftSettings] = useState(DEFAULT_LOCAL_SETTINGS);
  const [loading, setLoading] = useState(false);
  const [fetchError, setFetchError] = useState(null);

  // 58mm PDF Download State
  const [downloadingPdf, setDownloadingPdf] = useState(false);
  const [pdfSuccess, setPdfSuccess] = useState(false);
  const [pdfError, setPdfError] = useState(null);

  // Fetch or construct receipt strictly from local IndexedDB snapshots
  const loadReceipt = useCallback(async () => {
    setLoading(true);
    setFetchError(null);

    try {
      const settings = await getLocalRestaurantSettings();
      setDraftSettings(settings);

      if (localBill) {
        setReceiptData(buildReceiptPayloadFromBill(localBill, settings));
        return;
      }

      if (billId) {
        const found = await getLocalBillDetails(String(billId));
        if (found) {
          setReceiptData(buildReceiptPayloadFromBill(found, settings));
          return;
        }
        throw new Error('Receipt not found in local IndexedDB storage or archive.');
      }
    } catch (err) {
      setFetchError(err.message || 'Failed to load local receipt.');
    } finally {
      setLoading(false);
    }
  }, [billId, localBill]);

  const handleDownloadPdf = async () => {
    if (!receiptData) return;
    setDownloadingPdf(true);
    setPdfError(null);
    try {
      await downloadReceiptPdf(receiptData);
      setPdfSuccess(true);
      setTimeout(() => setPdfSuccess(false), 3500);
    } catch (err) {
      setPdfError(err.message || 'Failed to generate 58mm PDF receipt.');
    } finally {
      setDownloadingPdf(false);
    }
  };

  useEffect(() => {
    if (!isOpen) return;
    if (billId || localBill) {
      loadReceipt();
    } else {
      getLocalRestaurantSettings().then(setDraftSettings).catch(() => {});
      setReceiptData(null);
      setFetchError(null);
      setLoading(false);
    }
    setPdfError(null);
    setPdfSuccess(false);
  }, [isOpen, billId, localBill, loadReceipt]);

  useEffect(() => {
    const handleKeyDown = (e) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    if (isOpen) {
      window.addEventListener('keydown', handleKeyDown);
    }
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const isFinalized = Boolean((billId || localBill) && receiptData);
  const isDraft = !billId && !localBill;
  const paymentStatus = receiptData?.paymentStatus || 'PAID';

  const formatCurrency = (val) => {
    return new Intl.NumberFormat('en-IN', {
      style: 'currency',
      currency: 'INR',
      minimumFractionDigits: 2,
    }).format(val || 0);
  };

  const now = new Date();
  const draftDate = now.toLocaleDateString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
  const draftTime = now.toLocaleTimeString('en-IN', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: true,
  });

  const activeHeader = isFinalized ? receiptData : draftSettings;

  return (
    <div
      role="dialog"
      aria-modal="true"
      className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-plum-dark/75 backdrop-blur-sm animate-fadeIn"
      onClick={onClose}
    >
      <div
        className="w-full max-w-md bg-white rounded-3xl border border-lavender-200 shadow-luxury overflow-hidden flex flex-col max-h-[94vh] animate-scaleUp"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header Controls */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-lavender-200 bg-lavender-50/70 shrink-0">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-2xl bg-lavender-100 border border-gold/30 flex items-center justify-center text-plum-royal shadow-xs">
              <FileText className="w-5 h-5 text-plum-royal" />
            </div>
            <div>
              <h3 className="font-serif font-bold text-lg text-plum-royal flex items-center gap-2">
                {isDraft ? 'Draft Order Preview' : '58mm Thermal Receipt'}
              </h3>
              <p className="text-[11px] text-body-muted font-mono">
                {isDraft
                  ? 'Unfinalized cart preview (Not an invoice)'
                  : `Ref: ${receiptData?.billNumber || receiptData?.localReference || billId}`}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <span className="text-[11px] font-bold text-plum-royal bg-lavender-100 px-2.5 py-1 rounded-full border border-lavender-200">
              58mm Roll
            </span>
            <button
              type="button"
              onClick={onClose}
              className="w-8 h-8 rounded-full flex items-center justify-center text-body-muted hover:text-plum-royal hover:bg-lavender-100 transition-colors cursor-pointer"
              aria-label="Close receipt"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Scrollable Receipt Container */}
        <div className="flex-1 overflow-y-auto p-4 sm:p-6 bg-lavender-50/30 flex flex-col items-center justify-start">
          {loading && (
            <div className="py-16 text-center space-y-3">
              <RefreshCw className="w-8 h-8 text-gold animate-spin mx-auto" />
              <div className="font-serif font-bold text-base text-plum-royal">
                Loading Receipt Snapshot...
              </div>
            </div>
          )}

          {!loading && fetchError && (
            <div className="p-5 rounded-2xl bg-red-50 border border-red-200 text-center max-w-sm space-y-3 my-8">
              <AlertTriangle className="w-8 h-8 text-red-600 mx-auto" />
              <h4 className="font-bold text-red-900 text-sm">Receipt Retrieval Error</h4>
              <p className="text-xs text-red-800 leading-relaxed">{fetchError}</p>
              <button
                type="button"
                onClick={loadReceipt}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-full bg-plum-royal hover:bg-plum-dark text-white text-xs font-semibold shadow-xs cursor-pointer"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span>Retry</span>
              </button>
            </div>
          )}

          {!loading && !fetchError && (
            <>
              {isDraft && (
                <div className="w-full max-w-[270px] mb-3 p-2 rounded-xl bg-amber-50 border border-amber-300 text-amber-900 text-center text-[10px] font-bold uppercase tracking-wider">
                  Draft Order Preview • Not a Tax Invoice
                </div>
              )}

              <div
                id="printable-receipt"
                className="w-full max-w-[270px] bg-white text-zinc-950 font-mono text-[10px] leading-tight p-4 border border-zinc-300 shadow-sm"
                style={{ fontFamily: 'Courier, "Courier New", monospace' }}
              >
                {/* Store Header (strictly from snapshot/settings, never hardcoded fake values) */}
                <div className="text-center space-y-0.5 pb-2 border-b border-dashed border-zinc-400">
                  <div className="font-bold text-xs tracking-wider uppercase">
                    {activeHeader.restaurantName || 'THE STATION STORIES'}
                  </div>
                  {activeHeader.tagline && (
                    <div className="text-[9px] text-zinc-600">{activeHeader.tagline}</div>
                  )}
                  {activeHeader.address && (
                    <div className="text-[8px] text-zinc-500 leading-tight">{activeHeader.address}</div>
                  )}
                  {activeHeader.phone && (
                    <div className="text-[9px] text-zinc-500">Tel: {activeHeader.phone}</div>
                  )}
                  {activeHeader.gstin && (
                    <div className="text-[9px] font-semibold text-zinc-700 pt-0.5">
                      GSTIN: {activeHeader.gstin}
                    </div>
                  )}
                </div>

                {/* Status Notice when Pending/Cancelled/Refunded */}
                {isFinalized && paymentStatus !== 'PAID' && (
                  <div className="my-1.5 py-1 px-1 bg-amber-50 border border-dashed border-amber-500 text-center font-bold text-[8.5px] text-amber-900">
                    {paymentStatus.replace('_', ' ')}
                  </div>
                )}

                {/* Bill Meta */}
                <div className="py-2 border-b border-dashed border-zinc-400 space-y-0.5 text-[9px]">
                  <div className="flex justify-between">
                    <span>BILL:</span>
                    <span className="font-bold">
                      {isFinalized
                        ? receiptData.billNumber || receiptData.localReference
                        : 'DRAFT-PREVIEW'}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span>DATE: {isFinalized ? receiptData.date : draftDate}</span>
                    <span>TIME: {isFinalized ? receiptData.time : draftTime}</span>
                  </div>
                  <div className="flex justify-between">
                    <span>TYPE:</span>
                    <span className="font-bold">
                      {isFinalized ? receiptData.orderType : orderType}{' '}
                      {(isFinalized ? receiptData.cabinTableRef : tableRef) &&
                        `(${isFinalized ? receiptData.cabinTableRef : tableRef})`}
                    </span>
                  </div>
                  <div className="flex justify-between">
                    <span>CASHIER:</span>
                    <span>{isFinalized ? receiptData.cashierName : cashierName}</span>
                  </div>
                  {(isFinalized ? receiptData.customerName : customerName) && (
                    <div className="flex justify-between">
                      <span>CUSTOMER:</span>
                      <span>
                        {isFinalized ? receiptData.customerName : customerName}
                        {(isFinalized ? receiptData.customerPhone : customerPhone)
                          ? ` (${isFinalized ? receiptData.customerPhone : customerPhone})`
                          : ''}
                      </span>
                    </div>
                  )}
                  <div className="flex justify-between">
                    <span>PAYMENT:</span>
                    <span className="font-bold">
                      {isFinalized ? `${receiptData.paymentMethod} • ${paymentStatus}` : 'PENDING'}
                    </span>
                  </div>
                  {isFinalized && receiptData.paymentReference && (
                    <div className="flex justify-between text-[8px] text-zinc-600">
                      <span>REF:</span>
                      <span>{receiptData.paymentReference}</span>
                    </div>
                  )}
                </div>

                {/* Items Header */}
                <div className="py-1.5 border-b border-dashed border-zinc-400 flex justify-between font-bold text-[9px]">
                  <span>ITEM (QTY × RATE)</span>
                  <span>AMOUNT</span>
                </div>

                {/* Items List */}
                <div className="py-2 border-b border-dashed border-zinc-400 space-y-1.5">
                  {isFinalized ? (
                    receiptData.items && receiptData.items.length > 0 ? (
                      receiptData.items.map((item, idx) => (
                        <div key={idx} className="space-y-0.5">
                          <div className="font-bold">{item.name}</div>
                          <div className="flex justify-between text-zinc-600">
                            <span>
                              {item.quantity} × {formatCurrency(item.unitPrice)}
                            </span>
                            <span className="font-bold text-zinc-950 font-mono">
                              {formatCurrency(item.subtotal)}
                            </span>
                          </div>
                          {item.notes && (
                            <div className="text-[8px] text-zinc-500 italic">Note: {item.notes}</div>
                          )}
                        </div>
                      ))
                    ) : (
                      <div className="text-center text-zinc-400 italic">No items</div>
                    )
                  ) : (
                    cart.map((item) => (
                      <div key={item.id} className="space-y-0.5">
                        <div className="font-bold">{item.name}</div>
                        <div className="flex justify-between text-zinc-600">
                          <span>
                            {item.quantity} × {formatCurrency(item.price)}
                          </span>
                          <span className="font-bold text-zinc-950 font-mono">
                            {formatCurrency(item.price * item.quantity)}
                          </span>
                        </div>
                      </div>
                    ))
                  )}
                </div>

                {/* Totals */}
                <div className="py-2 border-b border-dashed border-zinc-400 space-y-1 text-[9px]">
                  <div className="flex justify-between text-zinc-600">
                    <span>SUBTOTAL:</span>
                    <span>{formatCurrency(isFinalized ? receiptData.subtotal : subtotal)}</span>
                  </div>
                  {((isFinalized && receiptData.discountAmount > 0) || (!isFinalized && discount > 0)) && (
                    <div className="flex justify-between text-emerald-700 font-semibold">
                      <span>DISCOUNT:</span>
                      <span>
                        -{formatCurrency(isFinalized ? receiptData.discountAmount : discount)}
                      </span>
                    </div>
                  )}
                  {isFinalized && receiptData.gstEnabled && (
                    <>
                      {(receiptData.cgstRate > 0 || receiptData.sgstRate > 0) ? (
                        <>
                          <div className="flex justify-between text-zinc-600">
                            <span>CGST ({receiptData.cgstRate}%):</span>
                            <span>{formatCurrency(receiptData.cgstAmount)}</span>
                          </div>
                          <div className="flex justify-between text-zinc-600">
                            <span>SGST ({receiptData.sgstRate}%):</span>
                            <span>{formatCurrency(receiptData.sgstAmount)}</span>
                          </div>
                        </>
                      ) : (
                        <div className="flex justify-between text-zinc-600">
                          <span>GST ({receiptData.taxRate}%):</span>
                          <span>{formatCurrency(receiptData.totalTax)}</span>
                        </div>
                      )}
                    </>
                  )}
                  {!isFinalized && tax > 0 && (
                    <div className="flex justify-between text-zinc-600">
                      <span>GST:</span>
                      <span>{formatCurrency(tax)}</span>
                    </div>
                  )}
                  <div className="flex justify-between font-bold text-xs pt-1 border-t border-zinc-300">
                    <span>GRAND TOTAL:</span>
                    <span className="font-mono">
                      {formatCurrency(isFinalized ? receiptData.grandTotal : payableTotal)}
                    </span>
                  </div>
                  {isFinalized && receiptData.refundedTotal > 0 && (
                    <div className="flex justify-between font-bold text-[9px] text-red-700">
                      <span>REFUNDED:</span>
                      <span className="font-mono">-{formatCurrency(receiptData.refundedTotal)}</span>
                    </div>
                  )}
                </div>

                {/* Footer Notice */}
                <div className="pt-2 text-center space-y-0.5 text-[9px] text-zinc-700">
                  {activeHeader.footerText && (
                    <div className="font-bold">{activeHeader.footerText}</div>
                  )}
                  <div className="text-[7.5px] text-zinc-500 pt-0.5">
                    58mm Local Counter Receipt
                  </div>
                </div>
              </div>
            </>
          )}
        </div>

        {/* Modal Footer Actions */}
        <div className="flex flex-wrap items-center justify-between gap-2 px-6 py-4 bg-lavender-50/70 border-t border-lavender-200 shrink-0">
          <div className="text-xs text-body-muted flex items-center gap-2">
            {pdfSuccess && (
              <span className="inline-flex items-center gap-1 text-emerald-600 font-medium">
                <CheckCircle2 className="w-3.5 h-3.5" />
                Downloaded 58mm PDF
              </span>
            )}
            {pdfError && (
              <span className="inline-flex items-center gap-1 text-red-600 font-medium">
                <AlertTriangle className="w-3.5 h-3.5" />
                {pdfError}
              </span>
            )}
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 rounded-full border border-lavender-200 text-xs font-semibold text-body hover:bg-lavender-100 transition-colors cursor-pointer"
            >
              Close
            </button>

            {isFinalized && onThermalPrint && (
              <button
                type="button"
                onClick={() => onThermalPrint(receiptData)}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-full bg-lavender-100 hover:bg-lavender-200 text-plum-royal text-xs font-semibold border border-lavender-200 transition-colors cursor-pointer"
              >
                <Printer className="w-3.5 h-3.5 text-plum-royal" />
                <span>ESC/POS Print</span>
              </button>
            )}

            {isFinalized ? (
              <button
                type="button"
                onClick={handleDownloadPdf}
                disabled={downloadingPdf || loading || Boolean(fetchError)}
                className="inline-flex items-center gap-1.5 px-5 py-2.5 rounded-full bg-plum-royal hover:bg-plum-dark text-white text-xs font-semibold shadow-soft transition-all disabled:opacity-50 cursor-pointer"
                title="Download 58mm Thermal Receipt as PDF"
              >
                {downloadingPdf ? (
                  <Loader2 className="w-4 h-4 animate-spin text-gold" />
                ) : (
                  <Download className="w-4 h-4 text-gold" />
                )}
                <span>{downloadingPdf ? 'Generating PDF...' : 'Download 58mm PDF'}</span>
              </button>
            ) : (
              <div
                className="px-3 py-1.5 rounded-full bg-zinc-100 border border-zinc-200 text-zinc-400 text-[11px] font-medium cursor-not-allowed select-none"
                title="PDF download is only available for finalized bills"
              >
                Draft Preview (No PDF)
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
