import bcrypt from 'bcryptjs';
import type { StaffProfile } from '../utils/staffStorage';

// Secure Owner Authentication Config (Default bcrypt hash for 'admin123')
const DEFAULT_OWNER_ID = 'admin';
const DEFAULT_OWNER_HASH = '$2b$10$VcCiV3Gyl8s3MUWhjw.WD.TWJ9OTTDq.2VwczlFdDJstm4pgjeU.2';

const OWNER_LOGIN_ID = (typeof import.meta !== 'undefined' && import.meta.env?.VITE_OWNER_LOGIN_ID) || DEFAULT_OWNER_ID;
const OWNER_PASSWORD_HASH = (typeof import.meta !== 'undefined' && import.meta.env?.VITE_OWNER_PASSWORD_HASH) || DEFAULT_OWNER_HASH;

import { supabase, isSupabaseConfigured } from './supabaseClient';
import { getWhatsAppBackendUrl } from './apiConfig';
import { createSessionManager, DEFAULT_REAUTH_MESSAGE } from './supabaseSessionManager';

export const OWNER_AUTH_KEY = 'go-grand-owner-session';
export const STAFF_AUTH_KEY = 'go-grand-staff-session';
export const OWNER_CREDENTIALS_STORAGE_KEY = 'go-grand-owner-credentials';
export const REAUTH_NOTICE_KEY = 'go-grand-reauth-notice';

const sessionManager = createSessionManager({
  auth: supabase?.auth || null,
  isConfigured: isSupabaseConfigured,
  ownerAuthKey: OWNER_AUTH_KEY,
  staffAuthKey: STAFF_AUTH_KEY,
  reauthNoticeKey: REAUTH_NOTICE_KEY,
  onSessionInvalidated: () => {
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('go-grand-auth-invalidated'));
    }
  },
});

export const {
  getSupabaseAccessToken,
  getAuthenticatedHeaders,
  authenticatedFetch,
  consumeReauthNotice,
  reconcileActiveSession,
  waitForPendingSignOut,
  trackPendingSessionSet,
} = sessionManager;

// Session Lifetimes (in milliseconds)
export const OWNER_SESSION_TTL_MS = 4 * 60 * 60 * 1000; // 4 Hours
export const STAFF_SESSION_TTL_MS = 8 * 60 * 60 * 1000; // 8 Hours

export interface OwnerCredentials {
  loginId: string;
  passwordHash: string;
}

/**
 * Retrieves the current owner credentials from localStorage or defaults.
 */
export function getStoredOwnerCredentials(): OwnerCredentials {
  try {
    const raw = localStorage.getItem(OWNER_CREDENTIALS_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed.loginId === 'string' && typeof parsed.passwordHash === 'string') {
        return {
          loginId: parsed.loginId.trim(),
          passwordHash: parsed.passwordHash,
        };
      }
    }
  } catch (e) {
    console.error('Failed to get stored owner credentials:', e);
  }

  return {
    loginId: OWNER_LOGIN_ID,
    passwordHash: OWNER_PASSWORD_HASH,
  };
}

/**
 * Returns the currently active owner login ID.
 */
export function getOwnerLoginId(): string {
  try {
    const rawSession = sessionStorage.getItem(OWNER_AUTH_KEY);
    if (rawSession) {
      const parsed = JSON.parse(rawSession);
      if (parsed?.loginId) return parsed.loginId;
    }
  } catch {}
  return getStoredOwnerCredentials().loginId;
}

/**
 * Updates owner login credentials (ID & password), syncing with localStorage and Supabase.
 * Keeps current owner session active.
 */
export async function updateOwnerCredentials(newLoginId: string, newPassword: string): Promise<boolean> {
  const cleanId = newLoginId.trim();
  if (!cleanId || !newPassword) {
    throw new Error('Login ID and Password cannot be empty.');
  }

  // Hash new password using bcrypt
  const salt = await bcrypt.genSalt(10);
  const passwordHash = await bcrypt.hash(newPassword, salt);

  const creds: OwnerCredentials = {
    loginId: cleanId,
    passwordHash,
  };

  // 1. Save to localStorage
  try {
    localStorage.setItem(OWNER_CREDENTIALS_STORAGE_KEY, JSON.stringify(creds));
  } catch (e) {
    console.error('Failed to save owner credentials locally:', e);
  }

  // 2. Keep current session active with new login ID
  try {
    const raw = sessionStorage.getItem(OWNER_AUTH_KEY);
    if (raw) {
      const session = JSON.parse(raw);
      if (session && session.token) {
        session.loginId = cleanId;
        sessionStorage.setItem(OWNER_AUTH_KEY, JSON.stringify(session));
      }
    }
  } catch (e) {
    console.warn('Could not update active session:', e);
  }

  // 3. Sync to Supabase app_settings if configured
  if (isSupabaseConfigured() && supabase) {
    try {
      const { error } = await supabase
        .from('app_settings')
        .upsert({
          key: 'owner_credentials',
          value: { login_id: cleanId, password_hash: passwordHash },
          updated_at: new Date().toISOString(),
        });
      if (error) {
        console.warn('Could not sync owner credentials to Supabase:', error.message);
      }
    } catch (err) {
      console.warn('Supabase owner credentials sync failed:', err);
    }
  }

  return true;
}

const AUTH_QUERY_TIMEOUT_MS = 4000;
let pendingOwnerSync: Promise<void> | null = null;

function withTimeout<T>(promise: PromiseLike<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    Promise.resolve(promise).then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

/**
 * Sync owner credentials from Supabase app_settings on startup (deduplicated & bounded by timeout).
 */
export async function syncOwnerCredentialsFromSupabase(): Promise<void> {
  if (!isSupabaseConfigured() || !supabase) return;
  if (pendingOwnerSync) return pendingOwnerSync;

  pendingOwnerSync = (async () => {
    try {
      const { data, error } = await withTimeout(
        supabase
          .from('app_settings')
          .select('value')
          .eq('key', 'owner_credentials')
          .single(),
        AUTH_QUERY_TIMEOUT_MS,
        'syncOwnerCredentialsFromSupabase'
      );

      if (data && !error && data.value) {
        const { login_id, password_hash } = data.value;
        if (typeof login_id === 'string' && typeof password_hash === 'string') {
          localStorage.setItem(
            OWNER_CREDENTIALS_STORAGE_KEY,
            JSON.stringify({
              loginId: login_id.trim(),
              passwordHash: password_hash,
            })
          );
        }
      }
    } catch (err) {
      console.warn('Failed to sync owner credentials from Supabase:', err);
    } finally {
      pendingOwnerSync = null;
    }
  })();

  return pendingOwnerSync;
}

interface OwnerSession {
  token: string;
  loginId: string;
  createdAt: number;
  expiresAt: number;
  supabaseAuthLinked?: boolean;
}

interface StaffSession {
  token: string;
  staff: StaffProfile;
  createdAt: number;
  expiresAt: number;
  supabaseAuthLinked?: boolean;
}

function generateSecureToken(): string {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) {
    return crypto.randomUUID();
  }
  const array = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    crypto.getRandomValues(array);
  } else {
    for (let i = 0; i < 16; i++) array[i] = Math.floor(Math.random() * 256);
  }
  return Array.from(array, (b) => b.toString(16).padStart(2, '0')).join('');
}

// ==========================================
// OWNER AUTHENTICATION
// ==========================================
export function isOwnerAuthenticated(): boolean {
  try {
    const raw = sessionStorage.getItem(OWNER_AUTH_KEY);
    if (!raw) return false;

    // Legacy boolean or unlinked local session without verified Supabase Auth must re-authenticate
    if (raw === 'true') {
      sessionManager.clearLocalSessions(DEFAULT_REAUTH_MESSAGE);
      return false;
    }

    const session: OwnerSession = JSON.parse(raw);
    const now = Date.now();

    if (
      !session ||
      !session.token ||
      !session.expiresAt ||
      now >= session.expiresAt ||
      session.supabaseAuthLinked !== true
    ) {
      sessionManager.clearLocalSessions(DEFAULT_REAUTH_MESSAGE);
      return false;
    }

    // Sliding window renewal on active usage
    if (session.expiresAt - now < OWNER_SESSION_TTL_MS / 2) {
      session.expiresAt = now + OWNER_SESSION_TTL_MS;
      sessionStorage.setItem(OWNER_AUTH_KEY, JSON.stringify(session));
    }

    return true;
  } catch {
    sessionManager.clearLocalSessions(DEFAULT_REAUTH_MESSAGE);
    return false;
  }
}

async function requestBackendOwnerLogin(
  cleanId: string,
  pass: string
): Promise<{ status: number; data: any }> {
  const backendUrl = getWhatsAppBackendUrl();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 35000);
  try {
    const res = await fetch(`${backendUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        mode: 'owner',
        identifier: cleanId,
        password: pass,
      }),
    });
    const data = await res.json().catch(() => null);
    return { status: res.status, data };
  } catch {
    throw new Error(
      `Unable to reach authentication server at ${backendUrl}. Please verify backend status and CORS configuration.`
    );
  } finally {
    clearTimeout(timer);
  }
}

export async function loginOwner(loginId: string, pass: string): Promise<boolean> {
  const cleanId = loginId.trim();
  if (!cleanId || !pass) return false;

  if (!isSupabaseConfigured() || !supabase) {
    throw new Error('Supabase Auth client is not configured.');
  }

  // Fast path: verify cached/configured owner bcrypt hash locally (~80ms) while
  // acquiring and persisting the real Supabase Auth JWT in the background.
  const currentCreds = getStoredOwnerCredentials();
  if (cleanId === currentCreds.loginId) {
    let localMatch = false;
    try {
      localMatch = await bcrypt.compare(pass, currentCreds.passwordHash);
    } catch {
      localMatch = false;
    }

    if (localMatch) {
      const now = Date.now();
      const session: OwnerSession = {
        token: generateSecureToken(),
        loginId: cleanId,
        createdAt: now,
        expiresAt: now + OWNER_SESSION_TTL_MS,
        supabaseAuthLinked: true,
      };
      sessionStorage.setItem(OWNER_AUTH_KEY, JSON.stringify(session));

      const bgJwtTask = (async () => {
        await sessionManager.waitForPendingSignOut();
        const { status, data } = await requestBackendOwnerLogin(cleanId, pass);
        if (status === 401 || status === 403) {
          await sessionManager.signOutAll(DEFAULT_REAUTH_MESSAGE);
          return;
        }
        if (data?.success && data?.session?.access_token && data?.session?.refresh_token) {
          await supabase.auth.setSession({
            access_token: data.session.access_token,
            refresh_token: data.session.refresh_token,
          });
        }
      })().catch((err) => {
        console.warn('Background owner JWT acquisition warning:', err?.message || err);
      });
      sessionManager.trackPendingSessionSet(bgJwtTask);
      return true;
    }
  }

  // Fallback path (new device, updated remote password, or invalid credentials)
  const { status, data } = await requestBackendOwnerLogin(cleanId, pass);
  if (status === 401 || status === 403) {
    return false;
  }

  if (status < 200 || status >= 300 || !data?.success || !data?.session?.access_token || !data?.session?.refresh_token) {
    throw new Error(data?.error || 'Authentication service unavailable.');
  }

  await sessionManager.waitForPendingSignOut();

  const setSessionPromise = supabase.auth
    .setSession({
      access_token: data.session.access_token,
      refresh_token: data.session.refresh_token,
    })
    .then(({ error: sessionErr }) => {
      if (sessionErr) {
        console.warn('Background Supabase setSession warning:', sessionErr.message);
      }
    });
  sessionManager.trackPendingSessionSet(setSessionPromise);

  const now = Date.now();
  const session: OwnerSession = {
    token: generateSecureToken(),
    loginId: data.user?.loginId || cleanId,
    createdAt: now,
    expiresAt: now + OWNER_SESSION_TTL_MS,
    supabaseAuthLinked: true,
  };
  sessionStorage.setItem(OWNER_AUTH_KEY, JSON.stringify(session));
  return true;
}

export async function logoutOwner(): Promise<void> {
  await sessionManager.signOutAll();
}

// ==========================================
// STAFF AUTHENTICATION & SESSION
// ==========================================
export function getCurrentStaff(): StaffProfile | null {
  try {
    const raw = sessionStorage.getItem(STAFF_AUTH_KEY) || localStorage.getItem(STAFF_AUTH_KEY);
    if (!raw) return null;

    const parsed = JSON.parse(raw);
    const now = Date.now();

    if (
      parsed &&
      parsed.staff &&
      parsed.expiresAt &&
      parsed.supabaseAuthLinked === true
    ) {
      const session: StaffSession = parsed;
      if (now >= session.expiresAt || !session.staff?.active) {
        sessionManager.clearLocalSessions();
        return null;
      }

      // Sliding window renewal
      if (session.expiresAt - now < STAFF_SESSION_TTL_MS / 2) {
        session.expiresAt = now + STAFF_SESSION_TTL_MS;
        const serialized = JSON.stringify(session);
        sessionStorage.setItem(STAFF_AUTH_KEY, serialized);
        localStorage.setItem(STAFF_AUTH_KEY, serialized);
      }

      return session.staff;
    }

    // Legacy local staff sessions lacking Supabase Auth binding must re-authenticate
    sessionManager.clearLocalSessions(DEFAULT_REAUTH_MESSAGE);
    return null;
  } catch (e) {
    console.error('Failed to parse current staff session:', e);
    sessionManager.clearLocalSessions(DEFAULT_REAUTH_MESSAGE);
  }
  return null;
}

export function setCurrentStaff(
  staff: StaffProfile,
  options: { supabaseAuthLinked?: boolean } = {}
): void {
  const now = Date.now();
  const session: StaffSession = {
    token: generateSecureToken(),
    staff,
    createdAt: now,
    expiresAt: now + STAFF_SESSION_TTL_MS,
    supabaseAuthLinked: Boolean(options.supabaseAuthLinked),
  };
  const data = JSON.stringify(session);
  sessionStorage.setItem(STAFF_AUTH_KEY, data);
  localStorage.setItem(STAFF_AUTH_KEY, data);
}

export function isStaffAuthenticated(): boolean {
  const staff = getCurrentStaff();
  return Boolean(staff && staff.active);
}

export async function logoutStaff(): Promise<void> {
  await sessionManager.signOutAll();
}

export async function logoutAll(): Promise<void> {
  await sessionManager.signOutAll();
}
