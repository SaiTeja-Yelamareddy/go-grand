import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { Mutex } from 'async-mutex';

const DEFAULT_DEV_ORIGINS = [
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://localhost:4173',
  'http://127.0.0.1:4173',
  'http://localhost:3000',
  'http://127.0.0.1:3000',
];

const DEFAULT_OWNER_ID = 'admin';
const DEFAULT_OWNER_HASH = '$2b$10$VcCiV3Gyl8s3MUWhjw.WD.TWJ9OTTDq.2VwczlFdDJstm4pgjeU.2';
const OWNER_AUTH_META_KEY = 'owner_auth_meta';

export function normalizeOrigin(origin) {
  if (typeof origin !== 'string') return '';
  const trimmed = origin.trim().replace(/\/+$/, '');
  if (!/^https?:\/\/[^/\s]+$/i.test(trimmed)) {
    return '';
  }
  return trimmed;
}

export function parseAllowedOrigins(rawOrigins, nodeEnv = process.env.NODE_ENV) {
  const allowed = new Set();
  if (typeof rawOrigins === 'string' && rawOrigins.trim()) {
    for (const part of rawOrigins.split(',')) {
      const normalized = normalizeOrigin(part);
      if (normalized) {
        allowed.add(normalized);
      }
    }
  }

  if (nodeEnv !== 'production') {
    for (const devOrigin of DEFAULT_DEV_ORIGINS) {
      allowed.add(devOrigin);
    }
  }

  return Array.from(allowed);
}

export function createCorsOptions({ allowedOrigins = [], nodeEnv = process.env.NODE_ENV } = {}) {
  const normalizedSet = new Set(
    (allowedOrigins || []).map((o) => normalizeOrigin(o)).filter(Boolean)
  );
  const vercelPreviewMatchers = [];

  for (const origin of normalizedSet) {
    try {
      const parsed = new URL(origin);
      if (parsed.protocol === 'https:' && parsed.hostname.endsWith('.vercel.app')) {
        const projectPrefix = parsed.hostname.slice(0, -'.vercel.app'.length);
        if (projectPrefix) {
          const escaped = projectPrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          vercelPreviewMatchers.push(new RegExp(`^https://${escaped}-[a-z0-9-]+\\.vercel\\.app$`, 'i'));
        }
      }
    } catch {
      // ignore invalid URL
    }
  }

  if (nodeEnv !== 'production') {
    for (const devOrigin of DEFAULT_DEV_ORIGINS) {
      normalizedSet.add(devOrigin);
    }
  }

  return {
    origin(origin, callback) {
      // Allow requests without an Origin header (e.g., server health probes, curl, Node tests);
      // protected routes still require valid authentication credentials.
      if (!origin) {
        return callback(null, true);
      }
      const normalized = normalizeOrigin(origin);
      if (
        normalized &&
        (normalizedSet.has(normalized) || vercelPreviewMatchers.some((re) => re.test(normalized)))
      ) {
        return callback(null, true);
      }
      return callback(null, false);
    },
    methods: ['GET', 'POST', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
  };
}

export function isNonSecretSupabaseKey(supabaseKey) {
  if (typeof supabaseKey !== 'string' || !supabaseKey.trim()) return true;
  const trimmed = supabaseKey.trim();
  if (trimmed.startsWith('sb_publishable_')) {
    return true;
  }
  const parts = trimmed.split('.');
  if (parts.length === 3) {
    try {
      const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
      if (payload && payload.role === 'anon') {
        return true;
      }
    } catch {
      // Non-JWT custom or opaque test secret; do not reject solely for non-JSON payload
    }
  }
  return false;
}

export function resolveWhatsAppSessionId(
  rawSessionId = process.env.WHATSAPP_SESSION_ID,
  nodeEnv = process.env.NODE_ENV
) {
  const trimmed = typeof rawSessionId === 'string' ? rawSessionId.trim() : '';
  if (trimmed) {
    return trimmed;
  }
  if (nodeEnv === 'production') {
    throw new Error(
      'WHATSAPP_SESSION_ID must be explicitly configured when NODE_ENV=production (cannot fall back to go-grand-session).'
    );
  }
  return 'go-grand-session';
}

export function validateServerAuthConfiguration({
  supabaseUrl,
  supabaseKey,
  supabase,
  nodeEnv = process.env.NODE_ENV,
  allowedOrigins = [],
} = {}) {
  if (!supabaseUrl || !supabaseKey) {
    throw new Error(
      'Missing SUPABASE_URL or server-side SUPABASE_KEY (SUPABASE_SERVICE_ROLE_KEY) environment variable.'
    );
  }
  if (isNonSecretSupabaseKey(supabaseKey)) {
    throw new Error(
      'SUPABASE_KEY must be a server-side Supabase service_role or secret key, not a public anon/publishable key.'
    );
  }
  if (
    !supabase?.auth?.admin ||
    typeof supabase.auth.admin.createUser !== 'function' ||
    typeof supabase.auth.admin.generateLink !== 'function'
  ) {
    throw new Error(
      'Supabase Auth admin client is unavailable. Verify server service-role configuration.'
    );
  }
  if (nodeEnv === 'production' && (!Array.isArray(allowedOrigins) || allowedOrigins.length === 0)) {
    throw new Error(
      'CORS_ALLOWED_ORIGINS must be explicitly configured in production (cannot fail open).'
    );
  }
}

export function extractBearerToken(headers = {}) {
  const raw = headers.authorization ?? headers.Authorization;
  if (typeof raw !== 'string') return null;
  const match = raw.match(/^\s*Bearer\s+(.+?)\s*$/i);
  if (!match || !match[1]) return null;
  return match[1];
}

export function safeSecretMatch(candidate, secret) {
  if (typeof candidate !== 'string' || typeof secret !== 'string' || !candidate || !secret) {
    return false;
  }
  const digestA = crypto.createHash('sha256').update(candidate).digest();
  const digestB = crypto.createHash('sha256').update(secret).digest();
  return crypto.timingSafeEqual(digestA, digestB);
}

export async function resolveVerifiedUserRole(supabase, user) {
  if (!supabase || !user || !user.id) {
    return { role: null, disabled: false, staffProfile: null };
  }

  const { data: staffRow, error: staffError } = await supabase
    .from('staff_profiles')
    .select('id, user_id, staff_name, phone_number, role, active, created_at, updated_at')
    .eq('user_id', user.id)
    .maybeSingle();

  if (staffError) {
    throw new Error(`Failed verifying user role: ${staffError.message || staffError}`);
  }

  // Never read user_metadata (editable by end users); only server-managed staff_profiles or app_metadata.
  if (staffRow) {
    if (staffRow.active === false) {
      return { role: null, disabled: true, staffProfile: staffRow };
    }
    // staff_profiles.role is always authoritative when a profile row exists (immediately reflects demotions).
    const role = staffRow.role === 'OWNER' ? 'OWNER' : 'STAFF';
    return { role, disabled: false, staffProfile: staffRow };
  }

  // If app_metadata binds this account to a staff_id whose row no longer exists or was unlinked, reject.
  if (user.app_metadata?.staff_id) {
    return { role: null, disabled: false, unlinkedStaff: true, staffProfile: null };
  }

  if (user.app_metadata?.role === 'OWNER') {
    return { role: 'OWNER', disabled: false, staffProfile: null };
  }

  return { role: null, disabled: false, staffProfile: null };
}

export async function authenticateToken({ supabase, apiSecret, token }) {
  if (!token) {
    return {
      ok: false,
      status: 401,
      error: 'Unauthorized: Missing Authorization Bearer token.',
    };
  }

  if (apiSecret && safeSecretMatch(token, apiSecret)) {
    return {
      ok: true,
      auth: {
        type: 'api_secret',
        role: 'OWNER',
        user: null,
        staffProfile: null,
      },
    };
  }

  if (!supabase?.auth || typeof supabase.auth.getUser !== 'function') {
    return {
      ok: false,
      status: 500,
      error: 'Authentication service unavailable.',
    };
  }

  let authResult;
  try {
    authResult = await supabase.auth.getUser(token);
  } catch {
    return {
      ok: false,
      status: 401,
      error: 'Unauthorized: Failed validating authentication token.',
    };
  }

  const { data, error } = authResult || {};
  if (error || !data?.user) {
    return {
      ok: false,
      status: 401,
      error: 'Unauthorized: Invalid or expired authentication token.',
    };
  }

  try {
    const roleInfo = await resolveVerifiedUserRole(supabase, data.user);
    if (roleInfo.disabled) {
      return {
        ok: false,
        status: 403,
        error: 'Forbidden: Account has been disabled.',
      };
    }
    if (roleInfo.unlinkedStaff || !roleInfo.role) {
      return {
        ok: false,
        status: 403,
        error: 'Forbidden: Account is not linked to an active authorized role.',
      };
    }

    return {
      ok: true,
      auth: {
        type: 'supabase',
        role: roleInfo.role,
        user: data.user,
        staffProfile: roleInfo.staffProfile,
      },
    };
  } catch {
    return {
      ok: false,
      status: 500,
      error: 'Authorization verification unavailable.',
    };
  }
}

export function createAuthMiddleware({ supabase, apiSecret = process.env.WHATSAPP_API_SECRET } = {}) {
  const verifyRequest = async (req, res) => {
    const token = extractBearerToken(req.headers);
    const result = await authenticateToken({ supabase, apiSecret, token });
    if (!result.ok) {
      res.status(result.status).json({ success: false, error: result.error });
      return null;
    }
    req.auth = result.auth;
    return result.auth;
  };

  const requireApiAuth = async (req, res, next) => {
    const auth = req.auth || (await verifyRequest(req, res));
    if (!auth) return;
    next();
  };

  // Never trust browser-supplied x-user-role headers; check verified server-side role only.
  const requireOwnerAuth = async (req, res, next) => {
    const auth = req.auth || (await verifyRequest(req, res));
    if (!auth) return;
    if (auth.role !== 'OWNER') {
      return res.status(403).json({
        success: false,
        error: 'Forbidden: Owner authorization required.',
      });
    }
    next();
  };

  const authenticateSocket = async (socket, next) => {
    const authToken =
      typeof socket?.handshake?.auth?.token === 'string' && socket.handshake.auth.token.trim()
        ? socket.handshake.auth.token.trim()
        : extractBearerToken(socket?.handshake?.headers);

    const result = await authenticateToken({ supabase, apiSecret, token: authToken });
    if (!result.ok) {
      return next(new Error(result.error));
    }
    socket.data = socket.data || {};
    socket.data.auth = result.auth;
    return next();
  };

  return {
    requireApiAuth,
    requireOwnerAuth,
    authenticateSocket,
  };
}

function legacySha256(plainText) {
  return crypto.createHash('sha256').update(String(plainText).trim()).digest('hex');
}

async function verifyPasswordHash(plainPassword, storedHash) {
  if (!plainPassword || !storedHash) {
    return { valid: false, needsUpgrade: false };
  }
  const clean = String(plainPassword).trim();
  if (storedHash.startsWith('$2')) {
    try {
      const valid = await bcrypt.compare(clean, storedHash);
      return { valid, needsUpgrade: false };
    } catch {
      return { valid: false, needsUpgrade: false };
    }
  }
  if (storedHash.length === 64) {
    const sha = legacySha256(clean);
    if (sha.toLowerCase() === storedHash.toLowerCase()) {
      return { valid: true, needsUpgrade: true };
    }
  }
  return { valid: false, needsUpgrade: false };
}

export function buildStaffAuthEmail(staffId) {
  const raw = String(staffId || 'staff');
  const slug = raw.toLowerCase().replace(/[^a-z0-9._-]/g, '_').slice(0, 32) || 'staff';
  const digest = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 12);
  return `staff-${slug}-${digest}@auth.gogrand.local`;
}

export function selectMatchedStaff(staffRows, cleanIdentifier) {
  const cleanDigits = cleanIdentifier.replace(/\D/g, '');
  const trimmedLower = cleanIdentifier.toLowerCase();
  const candidates = [];

  for (let index = 0; index < (staffRows || []).length; index += 1) {
    const row = staffRows[index];
    const rPhone = String(row.phone_number || '').toLowerCase().trim();
    const rDigits = rPhone.replace(/\D/g, '');
    const rName = String(row.staff_name || '').toLowerCase().trim();

    let priority = null;
    if (rPhone === trimmedLower) {
      priority = 1;
    } else if (cleanDigits && rDigits && rDigits === cleanDigits) {
      priority = 2;
    } else if (cleanDigits.length === 10 && rDigits.endsWith(cleanDigits)) {
      priority = 3;
    } else if (rName === trimmedLower) {
      priority = 4;
    }

    if (priority !== null) {
      candidates.push({ row, priority, index });
    }
  }

  if (candidates.length === 0) return null;

  candidates.sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority;
    const aActive = a.row.active !== false ? 0 : 1;
    const bActive = b.row.active !== false ? 0 : 1;
    if (aActive !== bActive) return aActive - bActive;
    const aCreated = String(a.row.created_at || '');
    const bCreated = String(b.row.created_at || '');
    if (aCreated !== bCreated) return aCreated.localeCompare(bCreated);
    return String(a.row.id || '').localeCompare(String(b.row.id || '')) || (a.index - b.index);
  });

  return candidates[0].row;
}

export async function findAuthUserByEmail(supabase, email, perPage = 1000) {
  const admin = supabase?.auth?.admin;
  if (!admin || typeof admin.listUsers !== 'function') {
    throw new Error('Supabase Auth admin listUsers is not configured');
  }

  const targetLower = String(email || '').toLowerCase();
  let page = 1;

  while (page <= 1000) {
    const { data: listData, error: listErr } = await admin.listUsers({ page, perPage });
    if (listErr) {
      throw new Error(listErr.message || 'Unable to list Supabase Auth users');
    }

    const users = listData?.users || [];
    const found = users.find(
      (u) => typeof u?.email === 'string' && u.email.toLowerCase() === targetLower
    );
    if (found) {
      return found;
    }

    if (typeof listData?.nextPage === 'number' && listData.nextPage > page) {
      page = listData.nextPage;
      continue;
    }
    if (listData?.nextPage === null || users.length < perPage || users.length === 0) {
      break;
    }
    page += 1;
  }

  return null;
}

async function ensureSupabaseAuthUser(supabase, { existingUserId, email, appMetadata }) {
  const admin = supabase?.auth?.admin;
  if (!admin || typeof admin.createUser !== 'function' || typeof admin.updateUserById !== 'function') {
    throw new Error('Supabase Auth admin client is not configured');
  }

  // Never pass `password` into updateUserById/createUser so existing user passwords are never modified.
  if (existingUserId) {
    const { data: updated, error: updateErr } = await admin.updateUserById(existingUserId, {
      email_confirm: true,
      app_metadata: appMetadata,
    });
    if (!updateErr && updated?.user) {
      return updated.user;
    }
  }

  const { data: created, error: createErr } = await admin.createUser({
    email,
    email_confirm: true,
    app_metadata: appMetadata,
  });
  if (!createErr && created?.user) {
    return created.user;
  }

  const existing = await findAuthUserByEmail(supabase, email);
  if (!existing) {
    throw new Error(createErr?.message || 'Unable to provision Supabase Auth user');
  }

  const { data: updatedExisting, error: updateExistingErr } = await admin.updateUserById(existing.id, {
    email_confirm: true,
    app_metadata: appMetadata,
  });
  if (updateExistingErr || !updatedExisting?.user) {
    throw new Error(updateExistingErr?.message || 'Unable to update existing Supabase Auth user');
  }
  return updatedExisting.user;
}

async function issueNonMutatingSession({ supabase, createAuthClient, authUser, fallbackEmail }) {
  const admin = supabase?.auth?.admin;
  if (!admin || typeof admin.generateLink !== 'function') {
    throw new Error('Supabase Auth admin generateLink is not configured');
  }

  const targetEmail = authUser?.email || fallbackEmail;
  if (!targetEmail) {
    throw new Error('Cannot issue auth session without user email');
  }

  const { data: linkData, error: linkErr } = await admin.generateLink({
    type: 'magiclink',
    email: targetEmail,
  });
  const hashedToken = linkData?.properties?.hashed_token;
  if (linkErr || !hashedToken) {
    throw new Error(linkErr?.message || 'Failed generating verification token for session');
  }

  const verifyType = linkData.properties?.verification_type || 'magiclink';
  const authClient = createAuthClient();
  if (!authClient?.auth || typeof authClient.auth.verifyOtp !== 'function') {
    throw new Error('Supabase Auth verifyOtp client is unavailable');
  }

  const { data: otpData, error: otpErr } = await authClient.auth.verifyOtp({
    token_hash: hashedToken,
    type: verifyType,
  });

  if (otpErr || !otpData?.session?.access_token || !otpData?.session?.refresh_token) {
    throw new Error(otpErr?.message || 'Session verification did not return a valid Supabase Auth session');
  }

  return {
    session: otpData.session,
    user: otpData.user || authUser,
  };
}

export function registerAuthRoutes(app, { supabase, createAuthClient, ownerFallbackConfig = {} }) {
  const failedAttempts = new Map();
  const identityMutexes = new Map();
  const MAX_FAILED_ATTEMPTS = 15;
  const WINDOW_MS = 60 * 1000;

  const getIdentityMutex = (key) => {
    let mtx = identityMutexes.get(key);
    if (!mtx) {
      mtx = new Mutex();
      identityMutexes.set(key, mtx);
    }
    return mtx;
  };

  const isRateLimited = (bucketKey) => {
    const rec = failedAttempts.get(bucketKey);
    if (!rec) return false;
    if (Date.now() > rec.resetAt) {
      failedAttempts.delete(bucketKey);
      return false;
    }
    return rec.count >= MAX_FAILED_ATTEMPTS;
  };

  const recordFailure = (bucketKey) => {
    const now = Date.now();
    const rec = failedAttempts.get(bucketKey);
    if (!rec || now > rec.resetAt) {
      failedAttempts.set(bucketKey, { count: 1, resetAt: now + WINDOW_MS });
    } else {
      rec.count += 1;
    }
  };

  app.post('/api/auth/login', async (req, res) => {
    try {
      const { mode, identifier, password } = req.body || {};
      const cleanIdentifier = typeof identifier === 'string' ? identifier.trim() : '';
      const rawPassword = typeof password === 'string' ? password : '';

      if ((mode !== 'owner' && mode !== 'staff') || !cleanIdentifier || !rawPassword) {
        return res.status(400).json({
          success: false,
          error: 'Valid mode, identifier, and password are required.',
        });
      }

      if (!supabase?.auth?.admin) {
        return res.status(500).json({
          success: false,
          error: 'Authentication service is misconfigured on server.',
        });
      }

      const clientIp = req.ip || req.socket?.remoteAddress || 'unknown';
      const bucketKey = `${mode}:${clientIp}:${cleanIdentifier.toLowerCase()}`;
      if (isRateLimited(bucketKey)) {
        return res.status(429).json({
          success: false,
          error: 'Too many failed login attempts. Please wait a minute and try again.',
        });
      }

      if (mode === 'owner') {
        let storedLoginId = ownerFallbackConfig.loginId || process.env.OWNER_LOGIN_ID || DEFAULT_OWNER_ID;
        let storedPasswordHash =
          ownerFallbackConfig.passwordHash || process.env.OWNER_PASSWORD_HASH || DEFAULT_OWNER_HASH;

        const [credsResult, metaResult] = await Promise.all([
          supabase.from('app_settings').select('value').eq('key', 'owner_credentials').maybeSingle(),
          supabase.from('app_settings').select('value').eq('key', OWNER_AUTH_META_KEY).maybeSingle(),
        ]);

        if (credsResult.error) {
          throw new Error(`Owner credential lookup failed: ${credsResult.error.message}`);
        }
        if (metaResult.error) {
          throw new Error(`Owner auth metadata lookup failed: ${metaResult.error.message}`);
        }

        const settingsRow = credsResult.data;
        if (settingsRow?.value?.login_id && settingsRow?.value?.password_hash) {
          storedLoginId = String(settingsRow.value.login_id).trim();
          storedPasswordHash = String(settingsRow.value.password_hash);
        }

        const idMatches = cleanIdentifier === storedLoginId;
        const pwdCheck = idMatches
          ? await verifyPasswordHash(rawPassword, storedPasswordHash)
          : { valid: false };

        if (!idMatches || !pwdCheck.valid) {
          recordFailure(bucketKey);
          return res.status(401).json({
            success: false,
            error: 'Invalid Login ID or Password',
          });
        }

        const existingOwnerUserId =
          metaResult.data?.value?.auth_user_id || settingsRow?.value?.auth_user_id || null;
        const ownerEmail = 'owner@auth.gogrand.local';

        const loginOutcome = await getIdentityMutex('owner').runExclusive(async () => {
          const authUser = await ensureSupabaseAuthUser(supabase, {
            existingUserId: existingOwnerUserId,
            email: ownerEmail,
            appMetadata: {
              role: 'OWNER',
              login_id: storedLoginId,
            },
          });

          if (metaResult.data?.value?.auth_user_id !== authUser.id) {
            const { error: metaPersistErr } = await supabase.from('app_settings').upsert(
              {
                key: OWNER_AUTH_META_KEY,
                value: { auth_user_id: authUser.id },
                updated_at: new Date().toISOString(),
              },
              { onConflict: 'key' }
            );
            if (metaPersistErr) {
              throw new Error(`Failed persisting owner auth metadata: ${metaPersistErr.message}`);
            }
          }

          return await issueNonMutatingSession({
            supabase,
            createAuthClient,
            authUser,
            fallbackEmail: ownerEmail,
          });
        });

        failedAttempts.delete(bucketKey);
        return res.json({
          success: true,
          role: 'OWNER',
          session: loginOutcome.session,
          user: {
            id: loginOutcome.user?.id,
            loginId: storedLoginId,
            role: 'OWNER',
          },
        });
      }

      // Staff authentication
      const { data: staffRows, error: staffErr } = await supabase
        .from('staff_profiles')
        .select('*')
        .order('created_at', { ascending: true })
        .order('id', { ascending: true });

      if (staffErr) {
        throw new Error(`Staff profile lookup failed: ${staffErr.message}`);
      }

      const matched = selectMatchedStaff(staffRows || [], cleanIdentifier);
      if (!matched) {
        recordFailure(bucketKey);
        return res.status(401).json({
          success: false,
          error: 'Invalid username/phone or password.',
        });
      }

      if (matched.active === false) {
        return res.status(403).json({
          success: false,
          error: 'Your staff account has been disabled. Please contact the Owner.',
        });
      }

      const pwdCheck = await verifyPasswordHash(rawPassword, matched.password_hash);
      if (!pwdCheck.valid) {
        recordFailure(bucketKey);
        return res.status(401).json({
          success: false,
          error: 'Invalid username/phone or password.',
        });
      }

      const staffRole = matched.role === 'OWNER' ? 'OWNER' : 'STAFF';
      const staffEmail = buildStaffAuthEmail(matched.id);

      const loginOutcome = await getIdentityMutex(`staff:${matched.id}`).runExclusive(async () => {
        const authUser = await ensureSupabaseAuthUser(supabase, {
          existingUserId: matched.user_id || null,
          email: staffEmail,
          appMetadata: {
            role: staffRole,
            staff_id: matched.id,
          },
        });

        const updateFields = {};
        if (matched.user_id !== authUser.id) {
          updateFields.user_id = authUser.id;
        }
        if (pwdCheck.needsUpgrade) {
          const salt = await bcrypt.genSalt(10);
          updateFields.password_hash = await bcrypt.hash(rawPassword.trim(), salt);
        }
        if (Object.keys(updateFields).length > 0) {
          updateFields.updated_at = new Date().toISOString();
          const { error: linkUpdateErr } = await supabase
            .from('staff_profiles')
            .update(updateFields)
            .eq('id', matched.id);
          if (linkUpdateErr) {
            throw new Error(`Failed persisting staff account link: ${linkUpdateErr.message}`);
          }
        }

        const issued = await issueNonMutatingSession({
          supabase,
          createAuthClient,
          authUser,
          fallbackEmail: staffEmail,
        });

        return {
          ...issued,
          linkedUserId: authUser.id,
        };
      });

      failedAttempts.delete(bucketKey);
      const { password_hash: _omittedHash, ...safeStaff } = {
        ...matched,
        user_id: loginOutcome.linkedUserId,
      };
      return res.json({
        success: true,
        role: staffRole,
        session: loginOutcome.session,
        staff: safeStaff,
      });
    } catch (err) {
      console.error('[AUTH] Login error:', err?.message || err);
      return res.status(500).json({
        success: false,
        error: 'Authentication service unavailable. Please verify server configuration.',
      });
    }
  });
}
