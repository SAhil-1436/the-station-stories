import React from 'react';
import { Navigate, useLocation, Outlet } from 'react-router-dom';
import { ShieldAlert, LogOut } from 'lucide-react';
import { usePosAuth } from '../contexts/PosAuthContext';
import LoadingState from '../components/common/LoadingState';

/**
 * Standalone Route guard component for the POS billing terminal (/pos)
 * Uses local IndexedDB authentication (PosAuthContext) — never Admin AuthContext.
 * Redirects unauthenticated or uninitialized sessions directly to /pos/login.
 */
export default function PosProtectedRoute({ children }) {
  const { staff, loading, isAuthenticated, isManager, isCashier, logout } = usePosAuth();
  const location = useLocation();

  // 1. Local IndexedDB session verification in progress
  if (loading) {
    return (
      <div className="min-h-screen bg-ivory flex items-center justify-center p-6">
        <LoadingState message="Verifying local POS operator session..." />
      </div>
    );
  }

  // 2. Unauthenticated or disabled staff -> redirect to standalone POS login
  if (!isAuthenticated) {
    return <Navigate to="/pos/login" state={{ from: location }} replace />;
  }

  // 3. Authenticated but lacks local MANAGER or CASHIER role
  const hasPosAuthority = isManager || isCashier;
  if (!hasPosAuthority) {
    return (
      <div className="min-h-screen bg-ivory flex items-center justify-center p-4">
        <div className="w-full max-w-md bg-white border border-rose-muted/40 rounded-3xl p-8 shadow-luxury text-center space-y-5">
          <div className="w-16 h-16 rounded-2xl bg-rose-muted/15 border border-rose-muted/40 flex items-center justify-center text-plum-royal mx-auto">
            <ShieldAlert className="w-8 h-8 text-plum-royal" />
          </div>

          <div>
            <h1 className="font-serif font-bold text-2xl text-plum-royal">
              POS Counter Role Required
            </h1>
            <p className="text-xs text-body-muted mt-2 leading-relaxed">
              The account <strong className="text-plum-royal font-semibold">{staff?.username || 'Operator'}</strong> does not hold local{' '}
              <code className="bg-lavender-100 text-plum-royal px-1.5 py-0.5 rounded text-[11px]">MANAGER</code> or{' '}
              <code className="bg-lavender-100 text-plum-royal px-1.5 py-0.5 rounded text-[11px]">CASHIER</code> privileges.
            </p>
          </div>

          <div className="pt-2">
            <button
              type="button"
              onClick={() => logout()}
              className="w-full inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-full bg-plum-royal hover:bg-plum-dark text-ivory text-xs font-semibold transition-colors shadow-sm cursor-pointer"
            >
              <LogOut className="w-4 h-4 text-gold" />
              <span>Return to POS Login</span>
            </button>
          </div>
        </div>
      </div>
    );
  }

  // 4. Authorized local POS Manager or Cashier
  return children ? children : <Outlet />;
}
