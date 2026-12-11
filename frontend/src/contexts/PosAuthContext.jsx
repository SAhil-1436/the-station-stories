import React, { createContext, useContext, useState, useEffect, useCallback } from 'react';
import { countLocalStaff } from '../db/posDatabase';
import {
  POS_LOCAL_SESSION_KEY,
  setupFirstLocalManager,
  authenticateLocalStaff,
  verifyStoredPosSession,
  verifyLocalStaffPinById,
} from '../utils/offlineAuth';

const PosAuthContext = createContext(null);

function readStoredSession() {
  try {
    const raw = localStorage.getItem(POS_LOCAL_SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || !parsed.staffId || !parsed.username) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function writeStoredSession(staff) {
  if (!staff || !staff.id || !staff.username) {
    localStorage.removeItem(POS_LOCAL_SESSION_KEY);
    return;
  }
  const safeSession = {
    staffId: staff.id,
    username: staff.username,
    role: staff.role,
    authenticatedAt: Date.now(),
  };
  localStorage.setItem(POS_LOCAL_SESSION_KEY, JSON.stringify(safeSession));
}

function clearStoredSession() {
  try {
    localStorage.removeItem(POS_LOCAL_SESSION_KEY);
  } catch {
    // Ignore storage access errors
  }
}

/**
 * Standalone Local POS Authentication Provider (Phase 6B)
 * Backed solely by IndexedDB localStaff and PBKDF2 PIN verification.
 * Completely independent from Admin AuthContext and Spring Boot backend.
 */
export function PosAuthProvider({ children }) {
  const [staff, setStaff] = useState(null);
  const [loading, setLoading] = useState(true);
  const [needsInitialSetup, setNeedsInitialSetup] = useState(false);

  const restoreLocalSession = useCallback(async () => {
    setLoading(true);
    try {
      const counts = await countLocalStaff();
      setNeedsInitialSetup(counts.total === 0);

      const savedSession = readStoredSession();
      if (!savedSession) {
        setStaff(null);
        return;
      }

      const check = await verifyStoredPosSession(savedSession);
      if (check.valid && check.staff) {
        setStaff(check.staff);
      } else {
        clearStoredSession();
        setStaff(null);
      }
    } catch (err) {
      console.warn('[POS Auth] Failed to restore local session:', err);
      clearStoredSession();
      setStaff(null);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    restoreLocalSession();
  }, [restoreLocalSession]);

  const setupInitialManager = useCallback(async ({ username, fullName, pin }) => {
    const created = await setupFirstLocalManager({ username, fullName, pin });
    writeStoredSession(created);
    setNeedsInitialSetup(false);
    setStaff(created);
    return created;
  }, []);

  const login = useCallback(async ({ username, pin }) => {
    const result = await authenticateLocalStaff({ username, pin });
    if (!result.authenticated || !result.staff) {
      throw new Error(result.reason || 'Invalid credentials.');
    }
    writeStoredSession(result.staff);
    setNeedsInitialSetup(false);
    setStaff(result.staff);
    return result.staff;
  }, []);

  const logout = useCallback(() => {
    clearStoredSession();
    setStaff(null);
  }, []);

  const verifyCurrentStaffPin = useCallback(async (pin) => {
    if (!staff?.id) {
      return { valid: false, reason: 'No active POS staff session.' };
    }
    return await verifyLocalStaffPinById(staff.id, pin);
  }, [staff?.id]);

  const isAuthenticated = Boolean(staff && staff.active);
  const isManager = isAuthenticated && staff.role === 'MANAGER';
  const isCashier = isAuthenticated && staff.role === 'CASHIER';

  const value = {
    staff,
    loading,
    needsInitialSetup,
    isAuthenticated,
    isManager,
    isCashier,
    setupInitialManager,
    login,
    logout,
    verifyCurrentStaffPin,
    refreshStaffSession: restoreLocalSession,
  };

  return (
    <PosAuthContext.Provider value={value}>
      {children}
    </PosAuthContext.Provider>
  );
}

export function usePosAuth() {
  const ctx = useContext(PosAuthContext);
  if (!ctx) {
    throw new Error('usePosAuth must be used inside a PosAuthProvider');
  }
  return ctx;
}

export default PosAuthContext;
