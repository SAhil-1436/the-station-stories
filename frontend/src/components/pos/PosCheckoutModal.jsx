import React, { useState, useEffect, useRef, useMemo } from 'react';
import {
  CreditCard,
  Banknote,
  QrCode,
  AlertTriangle,
  CheckCircle2,
  X,
  Loader2,
  Utensils,
  ShoppingBag,
  User,
  Phone,
  ShieldCheck,
  Info,
  Clock,
} from 'lucide-react';
import { usePosAuth } from '../../contexts/PosAuthContext';
import {
  SUBMISSION_LIFECYCLE,
  validateCashTender,
  generateIdempotencyKey,
} from '../../utils/submissionLifecycle';
import {
  createLocalBill,
  getRegisteredDevice,
  getLocalRestaurantSettings,
  sanitizePaymentReference,
  toPaise,
} from '../../db/posDatabase';

/**
 * Local-Authoritative POS Checkout & Payment Settlement Modal (Phase 6C)
 *
 * Implements:
 * - 100% IndexedDB local-authoritative bill creation (zero backend dependency)
 * - CASH, UPI, CARD support with strict payment verification differentiation
 *   (UPI/CARD require explicit transaction ref + verification to mark PAID, or record PENDING_VERIFICATION)
 * - Never stores sensitive card numbers, CVVs, or PINs
 * - Integer paise tender & change validation + role-validated discounts + GST snapshot
 * - Synchronous double-click / Enter-key guard + per-order cryptographic idempotency UUID
 * - Preserves draft cart if checkout validation/persistence fails
 */
export default function PosCheckoutModal({
  isOpen,
  onClose,
  cart = [],
  orderType = 'DINE_IN',
  cabinTableRef = '',
  customerName = '',
  customerPhone = '',
  subtotal = 0,
  discountType = 'NONE',
  discountValue = 0,
  discount = 0,
  tax = 0,
  taxRate = 0,
  gstEnabled = false,
  payableTotal = 0,
  onBillSuccess,
}) {
  const { staff } = usePosAuth();

  // Payment Method: 'CASH' | 'UPI' | 'CARD'
  const [paymentMethod, setPaymentMethod] = useState('CASH');

  // Cash Verification
  const [cashConfirmed, setCashConfirmed] = useState(false);
  const [cashTendered, setCashTendered] = useState('');

  // Electronic Payment (UPI / CARD) Verification Mode: 'VERIFIED' | 'PENDING'
  const [electronicMode, setElectronicMode] = useState('VERIFIED');
  const [paymentReference, setPaymentReference] = useState('');
  const [electronicConfirmed, setElectronicConfirmed] = useState(false);

  // Order Notes
  const [orderNotes, setOrderNotes] = useState('');

  // Lifecycle & Error State
  const [submissionState, setSubmissionState] = useState(SUBMISSION_LIFECYCLE.IDLE);
  const [errorMessage, setErrorMessage] = useState(null);
  const [activeIdempotencyKey, setActiveIdempotencyKey] = useState('');

  // Synchronous ref-based submit lock
  const isSubmittingRef = useRef(false);

  useEffect(() => {
    if (isOpen) {
      setPaymentMethod('CASH');
      setCashConfirmed(false);
      setCashTendered('');
      setElectronicMode('VERIFIED');
      setPaymentReference('');
      setElectronicConfirmed(false);
      setOrderNotes('');
      setSubmissionState(SUBMISSION_LIFECYCLE.IDLE);
      setErrorMessage(null);
      setActiveIdempotencyKey(generateIdempotencyKey());
      isSubmittingRef.current = false;
    }
  }, [isOpen]);

  // Escape handler (disabled only while commit transaction is actively in flight)
  useEffect(() => {
    const handleKeyDown = (e) => {
      if (e.key === 'Escape') {
        if (submissionState === SUBMISSION_LIFECYCLE.SUBMITTING) {
          e.preventDefault();
          e.stopPropagation();
          return;
        }
        onClose();
      }
    };
    if (isOpen) {
      window.addEventListener('keydown', handleKeyDown);
    }
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, submissionState, onClose]);

  const formatINR = (val) => {
    return new Intl.NumberFormat('en-IN', {
      style: 'currency',
      currency: 'INR',
      minimumFractionDigits: 2,
    }).format(val || 0);
  };

  const cashValidation = useMemo(() => {
    return validateCashTender(cashTendered, payableTotal);
  }, [cashTendered, payableTotal]);

  const isDineInMissingTable = orderType === 'DINE_IN' && !cabinTableRef.trim();
  const isCartEmpty = !cart || cart.length === 0;

  // Validate reference on electronic payment without allowing full card PANs
  const electronicRefValidation = useMemo(() => {
    if (paymentMethod === 'CASH') return { valid: true, error: null };
    try {
      const cleaned = sanitizePaymentReference(paymentReference, paymentMethod);
      if (electronicMode === 'VERIFIED' && !cleaned) {
        return { valid: false, error: 'Transaction reference / approval code is required to mark as PAID.' };
      }
      return { valid: true, error: null, cleaned };
    } catch (err) {
      return { valid: false, error: err.message };
    }
  }, [paymentMethod, paymentReference, electronicMode]);

  const isConfirmationSatisfied = () => {
    if (paymentMethod === 'CASH') {
      return cashValidation.isValid && cashConfirmed;
    }
    if (paymentMethod === 'UPI' || paymentMethod === 'CARD') {
      if (!electronicRefValidation.valid) return false;
      return electronicConfirmed;
    }
    return false;
  };

  const canFinalize =
    !isCartEmpty &&
    !isDineInMissingTable &&
    isConfirmationSatisfied() &&
    submissionState !== SUBMISSION_LIFECYCLE.SUBMITTING &&
    !isSubmittingRef.current;

  const handleFinalizeBill = async (e) => {
    if (e) {
      e.preventDefault();
      e.stopPropagation();
    }

    if (
      isSubmittingRef.current ||
      submissionState === SUBMISSION_LIFECYCLE.SUBMITTING ||
      !canFinalize
    ) {
      return;
    }

    isSubmittingRef.current = true;
    setSubmissionState(SUBMISSION_LIFECYCLE.SUBMITTING);
    setErrorMessage(null);

    const keyToUse = activeIdempotencyKey || generateIdempotencyKey();
    if (!activeIdempotencyKey) {
      setActiveIdempotencyKey(keyToUse);
    }

    try {
      const device = await getRegisteredDevice();
      const localSettings = await getLocalRestaurantSettings();
      const configuredTaxRate = Number(localSettings.cgstRate || 0) + Number(localSettings.sgstRate || 0);

      const localBill = await createLocalBill({
        clientUuid: keyToUse,
        deviceId: device?.deviceId || 'LOCAL-COUNTER-1',
        cashierId: staff?.id ?? null,
        cashierName: staff?.fullName || staff?.username || 'Cashier',
        actorRole: staff?.role,
        orderType,
        cabinTableRef: orderType === 'DINE_IN' ? cabinTableRef.trim() : null,
        customerPhone: customerPhone.trim() ? customerPhone.trim() : null,
        customerName: customerName.trim() ? customerName.trim() : null,
        paymentMethod,
        paymentVerified: paymentMethod === 'CASH' ? true : electronicMode === 'VERIFIED',
        paymentReference: paymentMethod === 'CASH' ? null : electronicRefValidation.cleaned,
        discountType,
        discountValue,
        gstEnabled: Boolean(localSettings.gstEnabled),
        taxRate: Boolean(localSettings.gstEnabled) ? configuredTaxRate : 0,
        cashTenderedPaise: paymentMethod === 'CASH' ? cashValidation.tenderedPaise : undefined,
        notes: orderNotes.trim() ? orderNotes.trim() : null,
        items: cart.map((item) => ({
          menuItemId: item.id,
          categoryId: item.categoryId ?? null,
          categoryName: item.categoryName ?? null,
          name: item.name,
          unitPricePaise: Number.isInteger(item.unitPricePaise) ? item.unitPricePaise : toPaise(item.price),
          quantity: item.quantity,
          notes: item.notes && item.notes.trim() ? item.notes.trim() : null,
        })),
      });

      isSubmittingRef.current = false;
      setSubmissionState(SUBMISSION_LIFECYCLE.SUCCEEDED);
      onBillSuccess(localBill);
    } catch (err) {
      isSubmittingRef.current = false;
      setSubmissionState(SUBMISSION_LIFECYCLE.DEFINITIVELY_FAILED);
      setErrorMessage(err.message || 'Failed to save bill in local database. Cart has been preserved.');
    }
  };

  if (!isOpen) return null;

  const isDismissible = submissionState !== SUBMISSION_LIFECYCLE.SUBMITTING;

  return (
    <div
      role="dialog"
      aria-modal="true"
      className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-plum-dark/75 backdrop-blur-sm animate-fadeIn"
      onClick={() => {
        if (isDismissible) onClose();
      }}
    >
      <div
        className="w-full max-w-xl bg-white rounded-3xl border border-lavender-200 shadow-luxury overflow-hidden flex flex-col max-h-[94vh] animate-scaleUp"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-lavender-200 bg-lavender-50/70 shrink-0">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-2xl flex items-center justify-center shadow-xs bg-plum-royal text-gold">
              <ShieldCheck className="w-5 h-5" />
            </div>
            <div>
              <h2 className="font-serif font-bold text-lg text-plum-royal">
                Local Counter Checkout & Settlement
              </h2>
              <p className="text-[11px] text-body-muted">
                Saved atomically in IndexedDB • Operator: {staff?.fullName || staff?.username || 'Cashier'}
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            disabled={!isDismissible}
            className="w-8 h-8 rounded-full flex items-center justify-center text-body-muted hover:text-plum-royal hover:bg-lavender-100 transition-colors cursor-pointer disabled:opacity-30"
            aria-label="Close checkout"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-5 sm:p-6 space-y-4 bg-ivory-50/30">
          {/* Order Header */}
          <div className="p-3.5 rounded-2xl bg-white border border-lavender-200 shadow-xs flex flex-wrap items-center justify-between gap-2 text-xs">
            <div className="flex items-center gap-2">
              <span
                className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full font-semibold ${
                  orderType === 'DINE_IN'
                    ? 'bg-plum-royal text-ivory'
                    : 'bg-gold-500/20 text-gold-700 border border-gold/40'
                }`}
              >
                {orderType === 'DINE_IN' ? (
                  <>
                    <Utensils className="w-3.5 h-3.5 text-gold" />
                    <span>Dine-In</span>
                  </>
                ) : (
                  <>
                    <ShoppingBag className="w-3.5 h-3.5 text-gold" />
                    <span>Takeaway (Parcel)</span>
                  </>
                )}
              </span>
              {orderType === 'DINE_IN' && (
                <span className="font-semibold text-plum-royal font-mono bg-lavender-100 px-2.5 py-1 rounded-full border border-lavender-200">
                  {cabinTableRef ? `Table: ${cabinTableRef}` : 'No Table Assigned'}
                </span>
              )}
            </div>

            {(customerName || customerPhone) && (
              <div className="flex items-center gap-2 text-body-muted text-[11px]">
                {customerName && (
                  <span className="flex items-center gap-1">
                    <User className="w-3 h-3 text-gold" />
                    <strong className="text-plum-royal">{customerName}</strong>
                  </span>
                )}
                {customerPhone && (
                  <span className="flex items-center gap-1 font-mono">
                    <Phone className="w-3 h-3 text-gold" />
                    <span>{customerPhone}</span>
                  </span>
                )}
              </div>
            )}
          </div>

          {isDineInMissingTable && (
            <div className="p-3 rounded-2xl bg-amber-50 border border-amber-200 text-amber-900 text-xs flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
              <span>Table / Cabin reference is required for Dine-In orders before billing.</span>
            </div>
          )}

          {/* Items Summary */}
          <div className="rounded-2xl bg-white border border-lavender-200 overflow-hidden shadow-xs">
            <div className="px-4 py-2 bg-lavender-50/70 border-b border-lavender-200 flex justify-between items-center text-xs font-semibold text-plum-royal">
              <span>Order Line Items ({cart.length})</span>
              <span className="text-[11px] text-body-muted font-normal">
                {cart.reduce((s, i) => s + i.quantity, 0)} units total
              </span>
            </div>
            <div className="p-3 max-h-36 overflow-y-auto divide-y divide-lavender-100 text-xs">
              {cart.map((item) => {
                const unitP = Number.isInteger(item.unitPricePaise) ? item.unitPricePaise : toPaise(item.price);
                return (
                  <div key={item.id} className="py-1.5 flex justify-between items-center gap-2">
                    <div className="flex-1 min-w-0">
                      <span className="font-semibold text-body truncate block">{item.name}</span>
                      {item.notes && (
                        <span className="text-[10px] text-body-muted italic block truncate">
                          Note: {item.notes}
                        </span>
                      )}
                    </div>
                    <div className="text-right shrink-0 font-mono">
                      <span className="text-body-muted mr-3">×{item.quantity}</span>
                      <span className="font-bold text-plum-royal">
                        {formatINR((unitP * item.quantity) / 100)}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          {/* Payment Method Selector */}
          <div className="space-y-2">
            <label className="block font-serif font-bold text-sm text-plum-royal">
              Select Settlement Method:
            </label>
            <div className="grid grid-cols-3 gap-2.5">
              {[
                { id: 'CASH', label: 'CASH', sub: 'Instant Paid', icon: Banknote },
                { id: 'UPI', label: 'UPI QR', sub: 'Ref Required', icon: QrCode },
                { id: 'CARD', label: 'CARD', sub: 'EDC Terminal', icon: CreditCard },
              ].map((m) => {
                const Icon = m.icon;
                const active = paymentMethod === m.id;
                return (
                  <button
                    key={m.id}
                    type="button"
                    disabled={submissionState === SUBMISSION_LIFECYCLE.SUBMITTING}
                    onClick={() => {
                      setPaymentMethod(m.id);
                      setCashConfirmed(false);
                      setElectronicConfirmed(false);
                      setErrorMessage(null);
                    }}
                    className={`py-3 px-3 rounded-2xl border flex flex-col items-center justify-center gap-1.5 transition-all cursor-pointer ${
                      active
                        ? 'bg-plum-royal text-ivory border-plum-royal shadow-soft'
                        : 'bg-white hover:bg-lavender-50 text-body border-lavender-200'
                    }`}
                  >
                    <Icon className={`w-5 h-5 ${active ? 'text-gold' : 'text-plum-royal'}`} />
                    <span className="text-xs font-bold">{m.label}</span>
                    <span className="text-[10px] opacity-75">{m.sub}</span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Payment Confirmation Panel */}
          <div className="p-4 rounded-2xl border bg-white shadow-xs space-y-3">
            {paymentMethod === 'CASH' ? (
              <div className="space-y-3">
                <div className="flex items-center justify-between text-xs font-semibold text-plum-royal">
                  <span className="flex items-center gap-1.5">
                    <Banknote className="w-4 h-4 text-emerald-600" />
                    <span>Cash Payment Collection</span>
                  </span>
                  <span className="text-[11px] text-body-muted">Bill Total: {formatINR(payableTotal)}</span>
                </div>

                <div className="space-y-1.5">
                  <div className="flex items-center gap-2">
                    <span className="text-xs text-body-muted whitespace-nowrap">Cash Tendered:</span>
                    <div className="relative flex-1">
                      <span className="absolute left-2.5 top-1.5 text-xs text-body-muted">₹</span>
                      <input
                        type="number"
                        min={0}
                        step="any"
                        value={cashTendered}
                        onChange={(e) => {
                          setCashTendered(e.target.value);
                          setCashConfirmed(false);
                        }}
                        placeholder="Leave empty for exact cash"
                        className={`w-full bg-ivory-50 border rounded-xl pl-6 pr-3 py-1 text-xs font-mono font-bold text-plum-royal transition-colors ${
                          !cashValidation.isValid
                            ? 'border-red-400 focus:border-red-500'
                            : 'border-lavender-200 focus:border-plum-royal'
                        }`}
                      />
                    </div>
                  </div>

                  <div className="flex gap-1.5">
                    {[
                      { label: 'Exact', val: '' },
                      { label: '₹500', val: '500' },
                      { label: '₹1000', val: '1000' },
                      { label: '₹2000', val: '2000' },
                    ].map((btn) => (
                      <button
                        key={btn.label}
                        type="button"
                        onClick={() => {
                          setCashTendered(btn.val);
                          setCashConfirmed(false);
                        }}
                        className="px-2.5 py-1 rounded-lg bg-lavender-100 hover:bg-lavender-200 text-plum-royal text-[11px] font-mono font-semibold transition-colors cursor-pointer"
                      >
                        {btn.label}
                      </button>
                    ))}
                  </div>

                  {!cashValidation.isValid ? (
                    <div className="p-2.5 rounded-xl bg-red-50 border border-red-200 text-red-700 text-xs flex items-center gap-2 font-medium">
                      <AlertTriangle className="w-4 h-4 text-red-600 shrink-0" />
                      <span>{cashValidation.errorMessage}</span>
                    </div>
                  ) : cashTendered.trim() !== '' ? (
                    <div className="p-2.5 rounded-xl bg-emerald-50 border border-emerald-200 flex justify-between items-center text-xs">
                      <span className="text-emerald-900 font-medium">Change to return:</span>
                      <span className="font-mono font-bold text-emerald-700 text-sm">
                        {formatINR(cashValidation.changeAmount)}
                      </span>
                    </div>
                  ) : (
                    <div className="text-[11px] text-body-muted italic pl-1">
                      Treated as exact cash received ({formatINR(payableTotal)}).
                    </div>
                  )}
                </div>

                <label
                  className={`flex items-start gap-2.5 pt-2 border-t border-lavender-100 select-none ${
                    !cashValidation.isValid ? 'opacity-40 cursor-not-allowed' : 'cursor-pointer'
                  }`}
                >
                  <input
                    type="checkbox"
                    disabled={!cashValidation.isValid}
                    checked={cashConfirmed}
                    onChange={(e) => setCashConfirmed(e.target.checked)}
                    className="mt-0.5 w-4 h-4 rounded text-plum-royal focus:ring-plum-royal accent-plum-royal"
                  />
                  <span className="text-xs text-body leading-snug">
                    {cashValidation.isExactCash ? (
                      <>I confirm that exact cash amount of <strong>{formatINR(payableTotal)}</strong> has been collected.</>
                    ) : (
                      <>I confirm cash tendered of <strong>{formatINR(cashValidation.tenderedAmount)}</strong> collected (Change: <strong>{formatINR(cashValidation.changeAmount)}</strong>).</>
                    )}
                  </span>
                </label>
              </div>
            ) : (
              /* UPI or CARD FLOW */
              <div className="space-y-3 text-xs">
                <div className="flex items-center gap-1.5 font-semibold text-plum-royal">
                  {paymentMethod === 'UPI' ? (
                    <QrCode className="w-4 h-4 text-gold" />
                  ) : (
                    <CreditCard className="w-4 h-4 text-plum-royal" />
                  )}
                  <span>
                    {paymentMethod === 'UPI' ? 'UPI Payment Verification' : 'External Card Terminal Verification'}
                  </span>
                </div>

                <div className="p-2.5 rounded-xl bg-amber-50 border border-amber-200 text-amber-900 text-[11px] leading-relaxed flex items-start gap-2">
                  <Info className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
                  <span>
                    Offline POS cannot verify bank/card settlement automatically. Only mark as <strong>Paid</strong> after confirming on your merchant soundbox/EDC slip; otherwise save as <strong>Pending Verification</strong>. Never enter full card numbers or PINs.
                  </span>
                </div>

                {/* Settlement Verification Mode Toggle */}
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setElectronicMode('VERIFIED');
                      setElectronicConfirmed(false);
                    }}
                    className={`p-2.5 rounded-xl border text-left transition-all cursor-pointer ${
                      electronicMode === 'VERIFIED'
                        ? 'bg-emerald-50 border-emerald-400 text-emerald-950 font-semibold'
                        : 'bg-lavender-50/40 border-lavender-200 text-body-muted'
                    }`}
                  >
                    <div className="flex items-center gap-1.5">
                      <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600" />
                      <span>Verified & Paid</span>
                    </div>
                    <div className="text-[10px] font-normal mt-0.5">Requires Ref / RRN</div>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setElectronicMode('PENDING');
                      setElectronicConfirmed(false);
                    }}
                    className={`p-2.5 rounded-xl border text-left transition-all cursor-pointer ${
                      electronicMode === 'PENDING'
                        ? 'bg-amber-50 border-amber-400 text-amber-950 font-semibold'
                        : 'bg-lavender-50/40 border-lavender-200 text-body-muted'
                    }`}
                  >
                    <div className="flex items-center gap-1.5">
                      <Clock className="w-3.5 h-3.5 text-amber-700" />
                      <span>Pending Verification</span>
                    </div>
                    <div className="text-[10px] font-normal mt-0.5">Verify later in History</div>
                  </button>
                </div>

                <div>
                  <label className="block font-semibold text-plum-royal mb-1">
                    {paymentMethod === 'UPI' ? 'UPI Transaction / UTR Reference' : 'EDC Approval Code / Last 4 Digits'}
                    {electronicMode === 'VERIFIED' && <span className="text-red-600 ml-1">*</span>}
                  </label>
                  <input
                    type="text"
                    maxLength={64}
                    value={paymentReference}
                    onChange={(e) => {
                      setPaymentReference(e.target.value);
                      setElectronicConfirmed(false);
                    }}
                    placeholder={
                      paymentMethod === 'UPI'
                        ? 'e.g. UTR419283746512'
                        : 'e.g. APPR-482910 (never full card number)'
                    }
                    className="w-full px-3 py-1.5 rounded-xl border border-lavender-200 bg-ivory-50 font-mono text-xs"
                  />
                  {!electronicRefValidation.valid && electronicRefValidation.error && (
                    <div className="text-[11px] text-red-700 mt-1 font-medium">
                      {electronicRefValidation.error}
                    </div>
                  )}
                </div>

                <label className="flex items-start gap-2.5 pt-1 border-t border-lavender-100 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={electronicConfirmed}
                    onChange={(e) => setElectronicConfirmed(e.target.checked)}
                    className="mt-0.5 w-4 h-4 rounded text-plum-royal focus:ring-plum-royal accent-plum-royal"
                  />
                  <span className="text-xs text-body leading-snug">
                    {electronicMode === 'VERIFIED' ? (
                      <>
                        I confirm {paymentMethod} credit of <strong>{formatINR(payableTotal)}</strong> was received and verified on external merchant device (Ref: <strong>{paymentReference.trim() || 'required'}</strong>).
                      </>
                    ) : (
                      <>
                        Record this bill as <strong>PENDING VERIFICATION</strong> so payment credit can be verified later before counting as paid sales.
                      </>
                    )}
                  </span>
                </label>
              </div>
            )}
          </div>

          {/* Optional Remark */}
          <div className="space-y-1">
            <label className="block text-xs font-semibold text-body-muted">
              Bill Remark / Kitchen Note (Optional):
            </label>
            <input
              type="text"
              value={orderNotes}
              onChange={(e) => setOrderNotes(e.target.value)}
              placeholder="e.g. Guest requested fast parcel, Birthday greeting"
              className="w-full bg-white border border-lavender-200 focus:border-plum-royal rounded-xl px-3 py-1.5 text-xs text-body placeholder-body-muted/60"
            />
          </div>

          {/* Financials */}
          <div className="p-4 rounded-2xl bg-lavender-50/70 border border-lavender-200 space-y-1.5 text-xs">
            <div className="flex justify-between text-body-muted">
              <span>Subtotal:</span>
              <span className="font-mono text-body">{formatINR(subtotal)}</span>
            </div>
            <div className="flex justify-between text-body-muted">
              <span>
                Discount {discountType !== 'NONE' && discount > 0 ? `(${discountType === 'PERCENT' ? `${discountValue}%` : 'Fixed'})` : '(NONE)'}:
              </span>
              <span className="font-mono text-emerald-700 font-semibold">
                {discount > 0 ? `-${formatINR(discount)}` : '₹0.00'}
              </span>
            </div>
            <div className="flex justify-between text-body-muted">
              <span>Tax ({gstEnabled && taxRate > 0 ? `GST ${taxRate}%` : 'GST Disabled'}):</span>
              <span className="font-mono text-emerald-600 font-semibold">{formatINR(tax)}</span>
            </div>
            <div className="flex justify-between items-baseline pt-2 border-t border-lavender-200 font-bold text-plum-royal">
              <span className="font-serif text-base">Payable Total:</span>
              <span className="font-mono text-2xl text-plum-royal">{formatINR(payableTotal)}</span>
            </div>
          </div>

          {submissionState === SUBMISSION_LIFECYCLE.DEFINITIVELY_FAILED && errorMessage && (
            <div className="p-3.5 rounded-2xl bg-red-50 border border-red-200 text-red-800 text-xs flex items-start gap-2.5">
              <AlertTriangle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
              <div className="flex-1">
                <div className="font-bold">Bill Save Error</div>
                <div className="mt-0.5">{errorMessage}</div>
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between px-6 py-4 bg-lavender-50/70 border-t border-lavender-200 shrink-0">
          <button
            type="button"
            onClick={onClose}
            disabled={!isDismissible}
            className="px-4 py-2.5 rounded-full border border-lavender-200 text-xs font-semibold text-body hover:bg-lavender-100 transition-colors cursor-pointer disabled:opacity-40"
          >
            Cancel & Return
          </button>

          <button
            type="button"
            onClick={handleFinalizeBill}
            disabled={!canFinalize}
            className={`inline-flex items-center gap-2 px-6 py-2.5 rounded-full text-xs font-semibold shadow-soft transition-all ${
              canFinalize
                ? 'bg-plum-royal hover:bg-plum-dark text-white cursor-pointer active:scale-95'
                : 'bg-plum-royal/40 text-ivory/60 cursor-not-allowed'
            }`}
          >
            {submissionState === SUBMISSION_LIFECYCLE.SUBMITTING ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin text-gold" />
                <span>Saving Bill in IndexedDB...</span>
              </>
            ) : (
              <>
                <CheckCircle2 className="w-4 h-4 text-gold" />
                <span>
                  {paymentMethod !== 'CASH' && electronicMode === 'PENDING'
                    ? `Save Pending Bill (${formatINR(payableTotal)})`
                    : `Finalize Paid Bill (${formatINR(payableTotal)})`}
                </span>
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
}
