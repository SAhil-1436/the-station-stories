import React, { useState, useEffect } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import {
  Monitor,
  ShieldCheck,
  KeyRound,
  UserCheck,
  AlertTriangle,
  Loader2,
  User as UserIcon,
  WifiOff,
  Wifi,
  Delete,
} from 'lucide-react';
import { usePosAuth } from '../../contexts/PosAuthContext';
import { getLocalStaffList, getLocalRestaurantSettings } from '../../db/posDatabase';
import LoadingState from '../../components/common/LoadingState';

/**
 * Standalone Local POS Login & First-Time Manager Setup (/pos/login)
 * Backed exclusively by IndexedDB localStaff and PBKDF2 PIN verification.
 * Completely independent of /admin/login and Spring Boot backend connectivity.
 */
export default function PosLoginPage() {
  const navigate = useNavigate();
  const location = useLocation();
  const {
    loading: authLoading,
    needsInitialSetup,
    isAuthenticated,
    setupInitialManager,
    login,
  } = usePosAuth();

  const intendedDestination = location.state?.from?.pathname || '/pos';

  // Browser connectivity indicator (informational only; does not block sign-in)
  const [isBrowserOnline, setIsBrowserOnline] = useState(
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );
  const [restaurantTitle, setRestaurantTitle] = useState('THE STATION STORIES');

  // Initial Manager Setup State
  const [setupFullName, setSetupFullName] = useState('');
  const [setupUsername, setSetupUsername] = useState('');
  const [setupPin, setSetupPin] = useState('');
  const [setupConfirmPin, setSetupConfirmPin] = useState('');

  // Standard Staff Sign-In State
  const [staffDirectory, setStaffDirectory] = useState([]);
  const [username, setUsername] = useState('');
  const [pin, setPin] = useState('');

  // Submission / Error State
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState(null);

  useEffect(() => {
    const handleOnline = () => setIsBrowserOnline(true);
    const handleOffline = () => setIsBrowserOnline(false);
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);

  // Load restaurant name & local staff list from IndexedDB
  useEffect(() => {
    let mounted = true;
    async function loadLocalContext() {
      try {
        const [settings, staffList] = await Promise.all([
          getLocalRestaurantSettings(),
          getLocalStaffList(),
        ]);
        if (!mounted) return;
        setRestaurantTitle(settings.restaurantName?.trim() || 'Not configured');
        setStaffDirectory(staffList);
        const firstActive = staffList.find((s) => s.active);
        if (firstActive && !username) {
          setUsername(firstActive.username);
        }
      } catch (err) {
        console.warn('[POS Login] Error loading local staff/settings:', err);
      }
    }
    if (!authLoading) {
      loadLocalContext();
    }
    return () => {
      mounted = false;
    };
  }, [authLoading, needsInitialSetup]);

  // Redirect authenticated operators directly into POS
  useEffect(() => {
    if (!authLoading && isAuthenticated) {
      navigate(intendedDestination, { replace: true });
    }
  }, [authLoading, isAuthenticated, intendedDestination, navigate]);

  const handleDigitPress = (digit) => {
    setError(null);
    setPin((prev) => (prev.length < 8 ? prev + digit : prev));
  };

  const handleBackspace = () => {
    setPin((prev) => prev.slice(0, -1));
  };

  const handleClearPin = () => {
    setPin('');
    setError(null);
  };

  const handleInitialSetupSubmit = async (e) => {
    e.preventDefault();
    setError(null);

    if (!setupFullName.trim()) {
      setError('Manager full name is required.');
      return;
    }
    if (!setupUsername.trim()) {
      setError('Manager username is required.');
      return;
    }
    if (!/^[0-9]{4,8}$/.test(setupPin)) {
      setError('PIN must be 4 to 8 numeric digits.');
      return;
    }
    if (setupPin !== setupConfirmPin) {
      setError('PIN and Confirmation PIN do not match.');
      return;
    }

    setSubmitting(true);
    try {
      await setupInitialManager({
        fullName: setupFullName.trim(),
        username: setupUsername.trim().toLowerCase(),
        pin: setupPin,
      });
      navigate(intendedDestination, { replace: true });
    } catch (err) {
      setError(err.message || 'Failed to initialize primary Manager account.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleLoginSubmit = async (e) => {
    e.preventDefault();
    setError(null);

    if (!username.trim()) {
      setError('Please select or enter a staff username.');
      return;
    }
    if (pin.length < 4) {
      setError('Please enter your 4 to 8 digit security PIN.');
      return;
    }

    setSubmitting(true);
    try {
      await login({ username: username.trim().toLowerCase(), pin });
      navigate(intendedDestination, { replace: true });
    } catch (err) {
      setPin('');
      setError(err.message || 'Authentication failed.');
    } finally {
      setSubmitting(false);
    }
  };

  if (authLoading) {
    return (
      <div className="min-h-screen bg-ivory flex items-center justify-center p-6">
        <LoadingState message="Loading local POS terminal..." />
      </div>
    );
  }

  const activeStaffOptions = staffDirectory.filter((s) => s.active);

  return (
    <div className="min-h-screen bg-ivory text-body flex flex-col justify-between p-4 sm:p-6 font-sans">
      {/* Top Status Bar */}
      <div className="max-w-3xl w-full mx-auto flex items-center justify-between text-xs">
        <div className="inline-flex items-center gap-2 px-3 py-1.5 rounded-full bg-white border border-lavender-200 shadow-xs text-plum-royal font-semibold">
          <Monitor className="w-3.5 h-3.5 text-gold" />
          <span>Standalone Counter POS</span>
        </div>

        <div
          className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full border text-[11px] font-semibold ${
            isBrowserOnline
              ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
              : 'bg-amber-50 text-amber-900 border-amber-300'
          }`}
        >
          {isBrowserOnline ? (
            <>
              <Wifi className="w-3.5 h-3.5 text-emerald-600" />
              <span>Local-First • Network Ready</span>
            </>
          ) : (
            <>
              <WifiOff className="w-3.5 h-3.5 text-amber-700" />
              <span>Offline Mode • Local DB Ready</span>
            </>
          )}
        </div>
      </div>

      {/* Main Card */}
      <main className="my-6 flex items-center justify-center">
        <div className="w-full max-w-md bg-white rounded-3xl border border-lavender-200 shadow-luxury p-6 sm:p-8 space-y-6">
          {/* Header */}
          <div className="text-center space-y-2">
            <div className="w-14 h-14 rounded-2xl bg-plum-900 border border-gold/40 flex items-center justify-center text-gold mx-auto shadow-soft">
              {needsInitialSetup ? (
                <ShieldCheck className="w-7 h-7 text-gold" />
              ) : (
                <KeyRound className="w-7 h-7 text-gold" />
              )}
            </div>

            <div className="font-serif font-bold text-2xl text-plum-royal tracking-wide">
              {restaurantTitle}
            </div>
            <div className="text-[11px] uppercase tracking-[0.2em] font-semibold text-gold-dark">
              {needsInitialSetup ? 'Initial Counter Setup' : 'Counter Operator Sign-In'}
            </div>
            <p className="text-xs text-body-muted leading-relaxed">
              {needsInitialSetup
                ? 'Create the first local POS Manager account stored securely on this computer. Works completely offline.'
                : 'Select your operator profile or enter your username and counter PIN.'}
            </p>
          </div>

          {/* Error Banner */}
          {error && (
            <div
              role="alert"
              className="p-3 rounded-2xl bg-red-50 border border-red-200 text-red-900 text-xs flex items-start gap-2.5"
            >
              <AlertTriangle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
              <span>{error}</span>
            </div>
          )}

          {needsInitialSetup ? (
            /* INITIAL MANAGER SETUP FORM */
            <form onSubmit={handleInitialSetupSubmit} className="space-y-4">
              <div>
                <label className="block text-[11px] font-bold uppercase tracking-wider text-plum-royal mb-1">
                  Manager Full Name
                </label>
                <input
                  type="text"
                  value={setupFullName}
                  onChange={(e) => setSetupFullName(e.target.value)}
                  placeholder="e.g. Counter Manager"
                  className="w-full px-3.5 py-2.5 rounded-xl bg-lavender-50/50 border border-lavender-200 focus:border-plum-royal focus:ring-1 focus:ring-plum-royal text-sm text-body"
                  autoFocus
                />
              </div>

              <div>
                <label className="block text-[11px] font-bold uppercase tracking-wider text-plum-royal mb-1">
                  Username
                </label>
                <input
                  type="text"
                  value={setupUsername}
                  onChange={(e) => setSetupUsername(e.target.value.toLowerCase().replace(/\s+/g, ''))}
                  placeholder="e.g. manager"
                  className="w-full px-3.5 py-2.5 rounded-xl bg-lavender-50/50 border border-lavender-200 focus:border-plum-royal focus:ring-1 focus:ring-plum-royal text-sm font-mono text-body"
                />
                <p className="text-[10px] text-body-muted mt-1">
                  Lowercase letters, numbers, dots, underscores, or hyphens (2-32 chars).
                </p>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-[11px] font-bold uppercase tracking-wider text-plum-royal mb-1">
                    Counter PIN (4-8 digits)
                  </label>
                  <input
                    type="password"
                    inputMode="numeric"
                    maxLength={8}
                    value={setupPin}
                    onChange={(e) => setSetupPin(e.target.value.replace(/\D/g, ''))}
                    placeholder="••••"
                    className="w-full px-3.5 py-2.5 rounded-xl bg-lavender-50/50 border border-lavender-200 focus:border-plum-royal focus:ring-1 focus:ring-plum-royal text-sm font-mono tracking-widest text-body"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-bold uppercase tracking-wider text-plum-royal mb-1">
                    Confirm PIN
                  </label>
                  <input
                    type="password"
                    inputMode="numeric"
                    maxLength={8}
                    value={setupConfirmPin}
                    onChange={(e) => setSetupConfirmPin(e.target.value.replace(/\D/g, ''))}
                    placeholder="••••"
                    className="w-full px-3.5 py-2.5 rounded-xl bg-lavender-50/50 border border-lavender-200 focus:border-plum-royal focus:ring-1 focus:ring-plum-royal text-sm font-mono tracking-widest text-body"
                  />
                </div>
              </div>

              <button
                type="submit"
                disabled={submitting}
                className="w-full py-3 px-4 rounded-full bg-plum-royal hover:bg-plum-dark text-ivory font-semibold text-sm shadow-soft transition-all flex items-center justify-center gap-2 disabled:opacity-50 cursor-pointer"
              >
                {submitting ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin text-gold" />
                    <span>Securing Manager Credentials...</span>
                  </>
                ) : (
                  <>
                    <ShieldCheck className="w-4 h-4 text-gold" />
                    <span>Create Manager & Open POS</span>
                  </>
                )}
              </button>
            </form>
          ) : (
            /* OPERATOR LOGIN FORM + TOUCH PIN KEYPAD */
            <form onSubmit={handleLoginSubmit} className="space-y-4">
              {/* Quick Active Operator Selector */}
              {activeStaffOptions.length > 0 && (
                <div>
                  <label className="block text-[11px] font-bold uppercase tracking-wider text-plum-royal mb-1.5">
                    Select Operator
                  </label>
                  <div className="flex flex-wrap gap-1.5">
                    {activeStaffOptions.map((member) => {
                      const isSelected = username.toLowerCase() === member.username.toLowerCase();
                      return (
                        <button
                          key={member.id}
                          type="button"
                          onClick={() => {
                            setUsername(member.username);
                            setError(null);
                          }}
                          className={`px-3 py-1.5 rounded-full text-xs font-semibold border transition-all inline-flex items-center gap-1.5 ${
                            isSelected
                              ? 'bg-plum-royal text-ivory border-plum-royal shadow-xs'
                              : 'bg-lavender-50 hover:bg-lavender-100 text-plum-royal border-lavender-200'
                          }`}
                        >
                          <UserCheck className="w-3 h-3 text-gold" />
                          <span>{member.fullName}</span>
                          <span className={`text-[9px] uppercase px-1 rounded ${isSelected ? 'bg-gold/25 text-gold-light' : 'bg-lavender-200 text-body-muted'}`}>
                            {member.role}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              <div>
                <label className="block text-[11px] font-bold uppercase tracking-wider text-plum-royal mb-1">
                  Username
                </label>
                <div className="relative">
                  <UserIcon className="w-4 h-4 text-body-muted absolute left-3 top-3" />
                  <input
                    type="text"
                    value={username}
                    onChange={(e) => setUsername(e.target.value.toLowerCase().replace(/\s+/g, ''))}
                    placeholder="Enter username"
                    className="w-full pl-9 pr-3.5 py-2.5 rounded-xl bg-lavender-50/50 border border-lavender-200 focus:border-plum-royal focus:ring-1 focus:ring-plum-royal text-sm font-mono text-body"
                  />
                </div>
              </div>

              <div>
                <label className="block text-[11px] font-bold uppercase tracking-wider text-plum-royal mb-1">
                  Security PIN
                </label>
                <input
                  type="password"
                  inputMode="numeric"
                  maxLength={8}
                  value={pin}
                  onChange={(e) => {
                    setError(null);
                    setPin(e.target.value.replace(/\D/g, ''));
                  }}
                  placeholder="Enter 4-8 digit PIN"
                  className="w-full px-3.5 py-2.5 rounded-xl bg-lavender-50/50 border border-lavender-200 focus:border-plum-royal focus:ring-1 focus:ring-plum-royal text-center text-lg font-mono tracking-[0.4em] text-plum-royal"
                />
              </div>

              {/* Counter Numeric PIN Keypad */}
              <div className="grid grid-cols-3 gap-2 max-w-[240px] mx-auto pt-1">
                {[1, 2, 3, 4, 5, 6, 7, 8, 9].map((num) => (
                  <button
                    key={num}
                    type="button"
                    onClick={() => handleDigitPress(String(num))}
                    className="h-10 rounded-xl bg-lavender-50 hover:bg-lavender-100 active:bg-lavender-200 text-plum-royal font-bold text-base border border-lavender-200 transition-colors"
                  >
                    {num}
                  </button>
                ))}
                <button
                  type="button"
                  onClick={handleClearPin}
                  className="h-10 rounded-xl bg-zinc-50 hover:bg-zinc-100 text-zinc-600 font-semibold text-xs border border-zinc-200 transition-colors"
                >
                  Clear
                </button>
                <button
                  type="button"
                  onClick={() => handleDigitPress('0')}
                  className="h-10 rounded-xl bg-lavender-50 hover:bg-lavender-100 active:bg-lavender-200 text-plum-royal font-bold text-base border border-lavender-200 transition-colors"
                >
                  0
                </button>
                <button
                  type="button"
                  onClick={handleBackspace}
                  className="h-10 rounded-xl bg-zinc-50 hover:bg-zinc-100 text-zinc-600 font-semibold text-xs border border-zinc-200 flex items-center justify-center transition-colors"
                  aria-label="Backspace PIN digit"
                >
                  <Delete className="w-4 h-4" />
                </button>
              </div>

              <button
                type="submit"
                disabled={submitting}
                className="w-full py-3 px-4 rounded-full bg-plum-royal hover:bg-plum-dark text-ivory font-semibold text-sm shadow-soft transition-all flex items-center justify-center gap-2 disabled:opacity-50 cursor-pointer"
              >
                {submitting ? (
                  <>
                    <Loader2 className="w-4 h-4 animate-spin text-gold" />
                    <span>Verifying Counter PIN...</span>
                  </>
                ) : (
                  <>
                    <KeyRound className="w-4 h-4 text-gold" />
                    <span>Sign In to Counter POS</span>
                  </>
                )}
              </button>
            </form>
          )}
        </div>
      </main>

      {/* Footer Note */}
      <footer className="text-center text-[11px] text-body-muted">
        IndexedDB Local Counter Authentication • PBKDF2-SHA256 Protected
      </footer>
    </div>
  );
}
