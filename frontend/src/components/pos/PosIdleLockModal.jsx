import React, { useState, useEffect } from 'react';
import {
  Lock,
  Unlock,
  AlertTriangle,
  Loader2,
  LogOut,
} from 'lucide-react';
import { usePosAuth } from '../../contexts/PosAuthContext';

/**
 * POS Idle Lock & Local Staff PIN Unlock Screen (Phase 6B Standalone POS)
 *
 * Features:
 * - 5-minute inactivity auto-lock or manual lock
 * - Verifies PIN directly against the active IndexedDB localStaff record via PBKDF2-SHA256
 * - Supports "Switch Operator / Logout" cleanly without exposing another cashier's session
 */
export default function PosIdleLockModal({
  isLocked,
  onUnlock,
  onSwitchUser,
  cashierName = 'Counter Staff',
}) {
  const { staff, verifyCurrentStaffPin, logout } = usePosAuth();
  const [pin, setPin] = useState('');
  const [error, setError] = useState(null);
  const [verifying, setVerifying] = useState(false);
  const [attempts, setAttempts] = useState(0);

  useEffect(() => {
    if (isLocked) {
      setPin('');
      setError(null);
    }
  }, [isLocked]);

  if (!isLocked) return null;

  const displayName = staff?.fullName || staff?.username || cashierName;

  const handleDigit = (digit) => {
    if (pin.length < 8) {
      setPin((prev) => prev + digit);
      setError(null);
    }
  };

  const handleBackspace = () => {
    setPin((prev) => prev.slice(0, -1));
  };

  const handleClear = () => {
    setPin('');
    setError(null);
  };

  const handleVerifyPin = async () => {
    if (pin.length < 4) {
      setError('Please enter your 4 to 8 digit security PIN.');
      return;
    }

    setVerifying(true);
    setError(null);
    try {
      const res = await verifyCurrentStaffPin(pin);
      if (res.valid) {
        setAttempts(0);
        setPin('');
        onUnlock();
      } else {
        const nextAttempts = attempts + 1;
        setAttempts(nextAttempts);
        setPin('');
        setError(
          nextAttempts >= 5
            ? 'Too many incorrect attempts. Please verify your PIN or switch operator.'
            : res.reason || 'Incorrect security PIN. Please try again.'
        );
      }
    } catch (err) {
      setError('Error verifying PIN: ' + (err.message || 'Unknown error'));
    } finally {
      setVerifying(false);
    }
  };

  const handleSwitchOperator = () => {
    if (typeof onSwitchUser === 'function') {
      onSwitchUser();
    } else {
      logout();
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-plum-dark/95 backdrop-blur-md animate-fadeIn"
    >
      <div className="w-full max-w-sm bg-white rounded-3xl border border-lavender-200 shadow-2xl overflow-hidden p-6 text-center space-y-4 animate-scaleUp">
        {/* Lock Icon */}
        <div className="w-14 h-14 rounded-3xl bg-lavender-100 border border-lavender-200 text-plum-royal flex items-center justify-center mx-auto shadow-xs">
          <Lock className="w-7 h-7 text-plum-royal" />
        </div>

        <div>
          <h2 className="font-serif font-bold text-xl text-plum-royal">
            POS Terminal Locked
          </h2>
          <p className="text-xs text-body-muted mt-1">
            Security lock • Operator: <strong className="text-plum-royal">{displayName}</strong>
            {staff?.role && <span className="ml-1 text-[10px] uppercase font-mono">({staff.role})</span>}
          </p>
        </div>

        {/* PIN Dots Display */}
        <div className="py-2">
          <div className="flex justify-center gap-2 py-2">
            {[...Array(6)].map((_, i) => (
              <span
                key={i}
                className={`w-3.5 h-3.5 rounded-full border transition-all ${
                  i < pin.length ? 'bg-plum-royal border-plum-royal scale-110' : 'bg-lavender-100 border-lavender-300'
                }`}
              />
            ))}
            {pin.length > 6 && (
              <span className="text-xs font-mono font-bold text-plum-royal">+{pin.length - 6}</span>
            )}
          </div>
        </div>

        {error && (
          <div className="p-2.5 rounded-xl bg-red-50 border border-red-200 text-red-900 text-[11px] flex items-center justify-center gap-1.5">
            <AlertTriangle className="w-3.5 h-3.5 text-red-600 shrink-0" />
            <span>{error}</span>
          </div>
        )}

        {/* Numeric Keypad */}
        <div className="grid grid-cols-3 gap-2 py-1 max-w-[240px] mx-auto">
          {[1, 2, 3, 4, 5, 6, 7, 8, 9].map((num) => (
            <button
              key={num}
              type="button"
              onClick={() => handleDigit(String(num))}
              className="h-11 rounded-2xl bg-lavender-50 hover:bg-lavender-100 active:bg-lavender-200 text-plum-royal font-bold text-lg border border-lavender-200 shadow-xs transition-colors flex items-center justify-center"
            >
              {num}
            </button>
          ))}

          <button
            type="button"
            onClick={handleClear}
            className="h-11 rounded-2xl bg-zinc-50 hover:bg-zinc-100 text-zinc-600 font-semibold text-xs border border-zinc-200 transition-colors flex items-center justify-center"
          >
            Clear
          </button>

          <button
            type="button"
            onClick={() => handleDigit('0')}
            className="h-11 rounded-2xl bg-lavender-50 hover:bg-lavender-100 active:bg-lavender-200 text-plum-royal font-bold text-lg border border-lavender-200 shadow-xs transition-colors flex items-center justify-center"
          >
            0
          </button>

          <button
            type="button"
            onClick={handleBackspace}
            className="h-11 rounded-2xl bg-zinc-50 hover:bg-zinc-100 text-zinc-600 font-semibold text-xs border border-zinc-200 transition-colors flex items-center justify-center"
          >
            ⌫
          </button>
        </div>

        {/* Actions */}
        <div className="pt-2 space-y-2">
          <button
            type="button"
            disabled={verifying || pin.length < 4}
            onClick={handleVerifyPin}
            className="w-full inline-flex items-center justify-center gap-2 py-3 rounded-full bg-plum-royal hover:bg-plum-dark text-white font-semibold text-xs shadow-soft transition-all disabled:opacity-50 active:scale-95 cursor-pointer"
          >
            {verifying ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin text-gold" />
                <span>Verifying PIN...</span>
              </>
            ) : (
              <>
                <Unlock className="w-4 h-4 text-gold" />
                <span>Unlock Terminal</span>
              </>
            )}
          </button>

          <button
            type="button"
            onClick={handleSwitchOperator}
            className="w-full inline-flex items-center justify-center gap-1.5 py-2 rounded-full bg-lavender-50 hover:bg-lavender-100 text-plum-royal font-semibold text-xs border border-lavender-200 transition-colors cursor-pointer"
          >
            <LogOut className="w-3.5 h-3.5 text-plum-royal" />
            <span>Switch Operator / Logout</span>
          </button>
        </div>
      </div>
    </div>
  );
}
