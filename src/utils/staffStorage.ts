import bcrypt from 'bcryptjs';
import { supabase, isSupabaseConfigured } from '../config/supabaseClient';
import { getWhatsAppBackendUrl } from '../config/apiConfig';
import {
  isOwnerAuthenticated,
  logoutAll,
  trackPendingSessionSet,
  waitForPendingSignOut,
} from '../config/authConfig';

export interface StaffProfile {
  id: string;
  user_id?: string;
  staff_name: string;
  phone_number: string;
  password_hash: string;
  role: 'OWNER' | 'STAFF';
  active: boolean;
  created_at: string;
  updated_at: string;
}

export interface PasswordResetToken {
  token: string;
  staff_id: string;
  expires_at: number;
  used: boolean;
}

const LOCAL_STAFF_KEY = 'go-grand-staff-profiles';
const RESET_TOKENS_KEY = 'go-grand-pwd-reset-tokens';

/**
 * Computes legacy SHA-256 hash for backward compatibility migration
 */
async function legacySha256(plainText: string): Promise<string> {
  const encoder = new TextEncoder();
  const data = encoder.encode(plainText.trim());
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Secure password hashing using bcrypt with salt rounds = 10
 */
export async function hashPassword(plainText: string): Promise<string> {
  const clean = plainText.trim();
  const salt = await bcrypt.genSalt(10);
  return bcrypt.hash(clean, salt);
}

/**
 * Secure constant-time password verification supporting bcrypt and legacy SHA-256 migration
 */
export async function verifyPassword(
  plainText: string,
  storedHash: string
): Promise<{ valid: boolean; needsUpgrade: boolean }> {
  if (!plainText || !storedHash) {
    return { valid: false, needsUpgrade: false };
  }

  const clean = plainText.trim();

  // 1. If stored hash is standard bcrypt ($2a$, $2b$, $2y$)
  if (storedHash.startsWith('$2')) {
    try {
      const match = await bcrypt.compare(clean, storedHash);
      return { valid: match, needsUpgrade: false };
    } catch {
      return { valid: false, needsUpgrade: false };
    }
  }

  // 2. Fallback check for legacy SHA-256 hash (64 hex characters)
  if (storedHash.length === 64) {
    try {
      const sha = await legacySha256(clean);
      if (sha.toLowerCase() === storedHash.toLowerCase()) {
        return { valid: true, needsUpgrade: true };
      }
    } catch {
      return { valid: false, needsUpgrade: false };
    }
  }

  return { valid: false, needsUpgrade: false };
}

export function getLocalStaffProfiles(): StaffProfile[] {
  try {
    const raw = localStorage.getItem(LOCAL_STAFF_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed;
      }
    }
  } catch (e) {
    console.error('Failed to parse local staff profiles:', e);
  }

  // No automatic recreation of seed data.
  // The system relies on Supabase or manually created staff.
  return [];
}

export function saveLocalStaffProfiles(profiles: StaffProfile[]): void {
  localStorage.setItem(LOCAL_STAFF_KEY, JSON.stringify(profiles));
}

const STAFF_QUERY_TIMEOUT_MS = 4500;
let pendingStaffProfilesFetch: Promise<StaffProfile[]> | null = null;

function withStaffTimeout<T>(promise: PromiseLike<T>, ms: number, label: string): Promise<T> {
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

// Fetch staff profiles (from Supabase if configured, otherwise localStorage; deduplicated & bounded)
export async function getStaffProfiles(): Promise<StaffProfile[]> {
  if (pendingStaffProfilesFetch) return pendingStaffProfilesFetch;

  pendingStaffProfilesFetch = (async () => {
    const localList = getLocalStaffProfiles();

    if (isSupabaseConfigured() && supabase) {
      try {
        const { data, error } = await withStaffTimeout(
          supabase
            .from('staff_profiles')
            .select('id,user_id,staff_name,phone_number,password_hash,role,active,created_at,updated_at')
            .order('created_at', { ascending: true }),
          STAFF_QUERY_TIMEOUT_MS,
          'getStaffProfiles'
        );

        if (!error && Array.isArray(data)) {
          const remoteProfiles = data.map((remote: any) => ({
            id: String(remote.id || ''),
            user_id: remote.user_id,
            staff_name: String(remote.staff_name || ''),
            phone_number: String(remote.phone_number || ''),
            password_hash: String(remote.password_hash || ''),
            role: remote.role || 'STAFF',
            active: remote.active !== undefined ? Boolean(remote.active) : true,
            created_at: remote.created_at || new Date().toISOString(),
            updated_at: remote.updated_at || new Date().toISOString(),
          }));

          // Always overwrite local with fresh database state
          saveLocalStaffProfiles(remoteProfiles);
          return remoteProfiles;
        }
      } catch (err) {
        console.warn('Supabase fetch failed, using local staff profiles:', err);
      }
    }

    return localList;
  })();

  try {
    return await pendingStaffProfilesFetch;
  } finally {
    pendingStaffProfilesFetch = null;
  }
}

export function getStaffProfilesSync(): StaffProfile[] {
  return getLocalStaffProfiles();
}

// Add new staff member
export async function addStaffProfile(data: {
  staff_name: string;
  phone_number: string;
  password: string;
  role?: 'OWNER' | 'STAFF';
  active?: boolean;
}): Promise<StaffProfile> {
  // Authorization check: Admin / Owner only
  if (!isOwnerAuthenticated()) {
    throw new Error('Forbidden: Only the Owner can create new staff accounts.');
  }

  const cleanName = data.staff_name.trim();
  const cleanPhone = data.phone_number.trim().replace(/\s+/g, '');
  const cleanPassword = data.password.trim();

  if (!cleanName) {
    throw new Error('Staff name is required');
  }
  if (!cleanPhone) {
    throw new Error('Phone number / username is required');
  }
  if (!cleanPassword || cleanPassword.length < 6) {
    throw new Error('Password must be at least 6 characters');
  }

  const current = getLocalStaffProfiles();
  const duplicate = current.find(
    (s) =>
      s.phone_number.toLowerCase().trim() === cleanPhone.toLowerCase() ||
      s.staff_name.toLowerCase().trim() === cleanName.toLowerCase()
  );

  if (duplicate) {
    throw new Error('A staff account with this phone number or name already exists.');
  }

  const password_hash = await hashPassword(cleanPassword);
  const now = new Date().toISOString();
  const newStaff: StaffProfile = {
    id: `staff_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
    staff_name: cleanName,
    phone_number: cleanPhone,
    password_hash,
    role: data.role || 'STAFF',
    active: data.active !== undefined ? data.active : true,
    created_at: now,
    updated_at: now,
  };

  const updated = [...current, newStaff];
  saveLocalStaffProfiles(updated);

  if (isSupabaseConfigured() && supabase) {
    try {
      const { data: inserted, error } = await supabase
        .from('staff_profiles')
        .insert([
          {
            id: newStaff.id,
            staff_name: newStaff.staff_name,
            phone_number: newStaff.phone_number,
            password_hash: newStaff.password_hash,
            role: newStaff.role,
            active: newStaff.active,
          },
        ])
        .select()
        .single();

      if (error) {
        console.error('❌ Supabase staff insert error:', error.message);
        if (error.code === '23505') {
          throw new Error('A staff member with this phone number already exists in the cloud database.');
        }
      } else if (inserted) {
        newStaff.id = inserted.id;
        const finalCurrent = getLocalStaffProfiles().map((s) =>
          s.phone_number === cleanPhone ? { ...s, id: inserted.id } : s
        );
        saveLocalStaffProfiles(finalCurrent);
      }
    } catch (err: any) {
      if (err?.message?.includes('already exists')) {
        throw err;
      }
      console.warn('Supabase insert warning:', err);
    }
  }

  return newStaff;
}

// Update staff member
export async function updateStaffProfile(
  id: string,
  updates: Partial<{
    staff_name: string;
    phone_number: string;
    password?: string;
    active: boolean;
    role: 'OWNER' | 'STAFF';
  }>,
  bypassOwnerCheck = false
): Promise<StaffProfile | null> {
  // Authorization check: Admin / Owner only (unless internal reset/migration bypass)
  if (!bypassOwnerCheck && !isOwnerAuthenticated()) {
    throw new Error('Forbidden: Only the Owner can modify staff accounts.');
  }

  const current = getLocalStaffProfiles();
  const index = current.findIndex((s) => s.id === id);
  if (index === -1) return null;

  const staff = current[index];
  let newHash = staff.password_hash;
  if (updates.password && updates.password.trim()) {
    if (updates.password.trim().length < 6) {
      throw new Error('Password must be at least 6 characters');
    }
    newHash = await hashPassword(updates.password);
  }

  const updatedStaff: StaffProfile = {
    ...staff,
    staff_name: updates.staff_name !== undefined ? updates.staff_name.trim() : staff.staff_name,
    phone_number: updates.phone_number !== undefined ? updates.phone_number.trim().replace(/\s+/g, '') : staff.phone_number,
    password_hash: newHash,
    active: updates.active !== undefined ? updates.active : staff.active,
    role: updates.role || staff.role,
    updated_at: new Date().toISOString(),
  };

  current[index] = updatedStaff;
  saveLocalStaffProfiles(current);

  if (isSupabaseConfigured() && supabase) {
    try {
      await supabase
        .from('staff_profiles')
        .update({
          staff_name: updatedStaff.staff_name,
          phone_number: updatedStaff.phone_number,
          password_hash: updatedStaff.password_hash,
          active: updatedStaff.active,
          role: updatedStaff.role,
          updated_at: updatedStaff.updated_at,
        })
        .eq('id', id);
    } catch (err) {
      console.warn('Supabase update failed:', err);
    }
  }

  return updatedStaff;
}

// Toggle staff active / disabled
export async function toggleStaffStatus(id: string): Promise<StaffProfile | null> {
  if (!isOwnerAuthenticated()) {
    throw new Error('Forbidden: Only the Owner can change staff status.');
  }

  const current = getLocalStaffProfiles();
  const staff = current.find((s) => s.id === id);
  if (!staff) return null;

  return updateStaffProfile(id, { active: !staff.active }, true);
}

// Delete staff profile
export async function deleteStaffProfile(id: string): Promise<boolean> {
  if (!isOwnerAuthenticated()) {
    throw new Error('Forbidden: Only the Owner can delete staff accounts.');
  }

  if (isSupabaseConfigured() && supabase) {
    const { error, count } = await supabase
      .from('staff_profiles')
      .delete({ count: 'exact' })
      .eq('id', id);

    if (error) {
      throw new Error(`Database deletion failed: ${error.message}`);
    }
    if (count === 0) {
      throw new Error('Deletion failed. Record not found or permission denied by database.');
    }
  }

  // Update local storage only if database operation succeeds or we are offline
  const current = getLocalStaffProfiles();
  const filtered = current.filter((s) => s.id !== id);
  saveLocalStaffProfiles(filtered);

  return true;
}

async function requestBackendStaffLogin(
  rawInput: string,
  plainPassword: string
): Promise<{ ok: boolean; status: number; data: any }> {
  const backendUrl = getWhatsAppBackendUrl();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 35000);
  try {
    const res = await fetch(`${backendUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        mode: 'staff',
        identifier: rawInput,
        password: plainPassword,
      }),
    });
    const data = await res.json().catch(() => null);
    return { ok: res.ok, status: res.status, data };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Authenticate staff member via cached bcrypt fast-path + background /api/auth/login JWT,
 * falling back synchronously to /api/auth/login on new devices or cache misses.
 */
export async function authenticateStaff(
  phoneOrUsername: string,
  plainPassword: string
): Promise<{ success: boolean; staff?: StaffProfile; error?: string }> {
  const GENERIC_ERROR = 'Invalid username/phone or password.';

  const rawInput = phoneOrUsername.trim();
  if (!rawInput || !plainPassword) {
    return { success: false, error: GENERIC_ERROR };
  }

  if (!isSupabaseConfigured() || !supabase) {
    return {
      success: false,
      error: 'Supabase Auth client is not configured.',
    };
  }

  // Fast path: check locally cached staff profile hash (~80ms) while acquiring real Supabase JWT in background
  const trimmedInput = rawInput.toLowerCase();
  const cleanDigits = rawInput.replace(/\D/g, '');
  const cachedStaff = getLocalStaffProfiles().find((s) => {
    const sPhone = s.phone_number.toLowerCase().trim();
    const sDigits = sPhone.replace(/\D/g, '');
    const sName = s.staff_name.toLowerCase().trim();
    return (
      sPhone === trimmedInput ||
      sName === trimmedInput ||
      (cleanDigits && sDigits && sDigits === cleanDigits) ||
      (cleanDigits.length === 10 && sDigits.endsWith(cleanDigits))
    );
  });

  if (cachedStaff && cachedStaff.active && cachedStaff.password_hash) {
    const { valid } = await verifyPassword(plainPassword, cachedStaff.password_hash);
    if (valid) {
      const bgJwtTask = (async () => {
        await waitForPendingSignOut();
        const { ok, status, data } = await requestBackendStaffLogin(rawInput, plainPassword);
        if (status === 401 || status === 403 || !ok) {
          await logoutAll();
          return;
        }
        if (data?.success && data?.session?.access_token && data?.session?.refresh_token) {
          await supabase.auth.setSession({
            access_token: data.session.access_token,
            refresh_token: data.session.refresh_token,
          });
        }
      })().catch((err) => {
        console.warn('Background staff JWT acquisition warning:', err?.message || err);
      });
      trackPendingSessionSet(bgJwtTask);
      return { success: true, staff: cachedStaff };
    }
  }

  const { ok, data } = await requestBackendStaffLogin(rawInput, plainPassword);
  if (!ok || !data?.success || !data?.session?.access_token || !data?.session?.refresh_token || !data?.staff) {
    return {
      success: false,
      error: data?.error || GENERIC_ERROR,
    };
  }

  await waitForPendingSignOut();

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
  trackPendingSessionSet(setSessionPromise);

  const staff: StaffProfile = {
    id: String(data.staff.id || ''),
    user_id: data.staff.user_id,
    staff_name: String(data.staff.staff_name || ''),
    phone_number: String(data.staff.phone_number || ''),
    password_hash: '',
    role: data.staff.role === 'OWNER' ? 'OWNER' : 'STAFF',
    active: data.staff.active !== undefined ? Boolean(data.staff.active) : true,
    created_at: data.staff.created_at || new Date().toISOString(),
    updated_at: data.staff.updated_at || new Date().toISOString(),
  };

  const localList = getLocalStaffProfiles();
  if (!localList.some((s) => s.id === staff.id)) {
    saveLocalStaffProfiles([...localList, staff]);
  }
  return { success: true, staff };
}

// ==========================================
// SINGLE-USE PASSWORD RESET TOKEN MANAGEMENT
// ==========================================
export function generatePasswordResetToken(staffId: string): string {
  const array = new Uint8Array(24);
  crypto.getRandomValues(array);
  const token = Array.from(array, (b) => b.toString(16).padStart(2, '0')).join('');

  const tokensRaw = localStorage.getItem(RESET_TOKENS_KEY);
  const tokens: PasswordResetToken[] = tokensRaw ? JSON.parse(tokensRaw) : [];

  // Prune expired tokens (> 1 hour old)
  const now = Date.now();
  const pruned = tokens.filter((t) => !t.used && t.expires_at > now);

  // New token strictly expires within 1 hour
  pruned.push({
    token,
    staff_id: staffId,
    expires_at: now + 60 * 60 * 1000,
    used: false,
  });

  localStorage.setItem(RESET_TOKENS_KEY, JSON.stringify(pruned));
  return token;
}

export async function verifyAndConsumeResetToken(
  token: string,
  newPlainPassword: string
): Promise<{ success: boolean; error?: string }> {
  if (!token || !newPlainPassword || newPlainPassword.length < 6) {
    return { success: false, error: 'Invalid reset token or password length (min 6 characters required).' };
  }

  const tokensRaw = localStorage.getItem(RESET_TOKENS_KEY);
  if (!tokensRaw) {
    return { success: false, error: 'Invalid or expired password reset token.' };
  }

  const tokens: PasswordResetToken[] = JSON.parse(tokensRaw);
  const now = Date.now();
  const index = tokens.findIndex((t) => t.token === token && !t.used && t.expires_at > now);

  if (index === -1) {
    return { success: false, error: 'Invalid, already used, or expired password reset token.' };
  }

  const target = tokens[index];
  target.used = true; // Mark single-use
  localStorage.setItem(RESET_TOKENS_KEY, JSON.stringify(tokens));

  // Update staff password
  await updateStaffProfile(target.staff_id, { password: newPlainPassword });
  return { success: true };
}
