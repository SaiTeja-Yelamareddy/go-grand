import { strict as assert } from 'assert';
import fs from 'fs';
import path from 'path';
import http from 'http';
import { PassThrough } from 'stream';
import { fileURLToPath } from 'url';
import express from 'express';
import cors from 'cors';
import bcrypt from 'bcryptjs';
import {
  createCorsOptions,
  parseAllowedOrigins,
  createAuthMiddleware,
  registerAuthRoutes,
  validateServerAuthConfiguration,
  resolveWhatsAppSessionId,
  buildStaffAuthEmail,
  selectMatchedStaff,
  findAuthUserByEmail,
} from './authMiddleware.js';
import { createSessionManager, DEFAULT_REAUTH_MESSAGE } from '../src/config/supabaseSessionManager.ts';
import { createAuthenticatedWhatsAppSocket } from '../src/config/whatsappSocketClient.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');

function createMockSupabase({
  staffRows = [],
  ownerCreds = null,
  ownerAuthMeta = null,
  failNextStaffUpdate = false,
  initialAuthUsers = [],
} = {}) {
  const authUsers = new Map();
  for (const u of initialAuthUsers) {
    authUsers.set(u.id, { ...u });
  }
  const activeMagicTokensByEmail = new Map();
  let seq = initialAuthUsers.length + 1;
  let tokenSeq = 1;
  let storedOwnerAuthMeta = ownerAuthMeta ? { ...ownerAuthMeta } : null;
  let nextStaffUpdateShouldFail = failNextStaffUpdate;
  let passwordUpdateDetected = false;

  const findStaff = (filters) => {
    return (
      staffRows.find((row) =>
        Object.entries(filters).every(([col, val]) => row[col] === val)
      ) || null
    );
  };

  const mockSupabase = {
    _authUsers: authUsers,
    _getOwnerAuthMeta: () => storedOwnerAuthMeta,
    _setFailNextStaffUpdate: (val) => {
      nextStaffUpdateShouldFail = val;
    },
    _wasPasswordOverwritten: () => passwordUpdateDetected,
    from(table) {
      const filters = {};
      const builder = {
        select() {
          return builder;
        },
        eq(col, val) {
          filters[col] = val;
          return builder;
        },
        order() {
          return builder;
        },
        maybeSingle: async () => {
          if (table === 'staff_profiles') {
            return { data: findStaff(filters), error: null };
          }
          if (table === 'app_settings') {
            if (filters.key === 'owner_credentials') {
              return { data: ownerCreds ? { value: ownerCreds } : null, error: null };
            }
            if (filters.key === 'owner_auth_meta') {
              return { data: storedOwnerAuthMeta ? { value: storedOwnerAuthMeta } : null, error: null };
            }
          }
          return { data: null, error: null };
        },
        upsert: async (row) => {
          if (table === 'app_settings' && row?.key === 'owner_auth_meta') {
            storedOwnerAuthMeta = { ...row.value };
          }
          return { error: null };
        },
        update(fields) {
          return {
            async eq(col, val) {
              if (table === 'staff_profiles') {
                if (nextStaffUpdateShouldFail) {
                  nextStaffUpdateShouldFail = false;
                  return { error: { message: 'Injected staff_profiles.update failure' } };
                }
                const row = staffRows.find((r) => r[col] === val);
                if (row) Object.assign(row, fields);
              }
              return { error: null };
            },
          };
        },
        then(resolve, reject) {
          if (table === 'staff_profiles') {
            return Promise.resolve({ data: staffRows, error: null }).then(resolve, reject);
          }
          return Promise.resolve({ data: [], error: null }).then(resolve, reject);
        },
      };
      return builder;
    },
    auth: {
      async getUser(token) {
        if (token === 'valid-staff-token') {
          return {
            data: {
              user: {
                id: 'auth-staff-1',
                email: 'staff-1@auth.gogrand.local',
                app_metadata: { role: 'STAFF', staff_id: 'staff_1' },
                user_metadata: { role: 'OWNER' },
              },
            },
            error: null,
          };
        }
        if (token === 'valid-disabled-staff-token') {
          return {
            data: {
              user: {
                id: 'auth-staff-disabled',
                email: 'staff-disabled@auth.gogrand.local',
                app_metadata: { role: 'STAFF', staff_id: 'staff_disabled' },
              },
            },
            error: null,
          };
        }
        if (token === 'valid-deleted-staff-token') {
          return {
            data: {
              user: {
                id: 'auth-deleted-staff-999',
                email: 'deleted-staff@auth.gogrand.local',
                app_metadata: { role: 'STAFF', staff_id: 'staff_deleted' },
              },
            },
            error: null,
          };
        }
        if (token === 'valid-owner-token') {
          return {
            data: {
              user: {
                id: 'auth-owner-1',
                email: 'owner@auth.gogrand.local',
                app_metadata: { role: 'OWNER' },
              },
            },
            error: null,
          };
        }
        if (token === 'valid-staff-demoted-token') {
          return {
            data: {
              user: {
                id: 'auth-demoted-user',
                email: 'demoted@auth.gogrand.local',
                // Deliberately stale OWNER app_metadata while DB staff_profiles row is STAFF
                app_metadata: { role: 'OWNER', staff_id: 'staff_demoted' },
              },
            },
            error: null,
          };
        }
        if (token === 'valid-owner-via-staff-table-token') {
          return {
            data: {
              user: {
                id: 'auth-owner-staff-row',
                email: 'owner2@auth.gogrand.local',
                app_metadata: { role: 'STAFF', staff_id: 'staff_owner_promoted' },
              },
            },
            error: null,
          };
        }
        return { data: { user: null }, error: { message: 'invalid JWT' } };
      },
      admin: {
        async createUser(attrs) {
          if ('password' in attrs) {
            passwordUpdateDetected = true;
          }
          const dup = Array.from(authUsers.values()).find(
            (u) => u.email.toLowerCase() === String(attrs.email || '').toLowerCase()
          );
          if (dup) {
            return { data: { user: null }, error: { message: 'User already registered' } };
          }
          const id = `auth-user-${seq++}`;
          const user = {
            id,
            email: attrs.email,
            password: attrs.password ?? 'UNTOUCHED',
            app_metadata: attrs.app_metadata,
          };
          authUsers.set(id, user);
          return { data: { user }, error: null };
        },
        async updateUserById(id, attrs) {
          if ('password' in attrs) {
            passwordUpdateDetected = true;
          }
          const existing = authUsers.get(id);
          if (!existing) return { data: { user: null }, error: { message: 'User not found' } };
          existing.app_metadata = attrs.app_metadata;
          return { data: { user: existing }, error: null };
        },
        async listUsers({ page = 1, perPage = 1000 } = {}) {
          const all = Array.from(authUsers.values());
          const start = (page - 1) * perPage;
          const slice = all.slice(start, start + perPage);
          const hasMore = start + perPage < all.length;
          return {
            data: {
              users: slice,
              nextPage: hasMore ? page + 1 : null,
            },
            error: null,
          };
        },
        async generateLink({ type, email }) {
          const targetLower = String(email || '').toLowerCase();
          const user = Array.from(authUsers.values()).find(
            (u) => u.email.toLowerCase() === targetLower
          );
          if (!user) {
            return { data: { properties: null, user: null }, error: { message: 'User not found' } };
          }
          // Yield to event loop so unserialized concurrent calls would collide on single token!
          await new Promise((r) => setTimeout(r, 15));
          const hashedToken = `hashed-tok-${tokenSeq++}`;
          activeMagicTokensByEmail.set(targetLower, { hashedToken, user, type });
          return {
            data: {
              properties: {
                hashed_token: hashedToken,
                verification_type: type || 'magiclink',
              },
              user,
            },
            error: null,
          };
        },
      },
    },
    _consumeMagicToken: async ({ token_hash, type }) => {
      await new Promise((r) => setTimeout(r, 10));
      for (const [email, rec] of activeMagicTokensByEmail.entries()) {
        if (rec.hashedToken === token_hash && rec.type === type) {
          activeMagicTokensByEmail.delete(email);
          const tok = rec.user.app_metadata?.role === 'OWNER' ? 'valid-owner-token' : 'valid-staff-token';
          return {
            data: {
              user: rec.user,
              session: {
                access_token: tok,
                refresh_token: `refresh-${tok}-${tokenSeq}`,
                expires_at: Math.floor(Date.now() / 1000) + 3600,
              },
            },
            error: null,
          };
        }
      }
      return { data: { user: null, session: null }, error: { message: 'Token invalid or overwritten' } };
    },
  };

  return mockSupabase;
}

function createFakeJwtClaimingOwner() {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({
      sub: 'attacker',
      role: 'OWNER',
      app_metadata: { role: 'OWNER' },
      exp: Math.floor(Date.now() / 1000) + 3600,
    })
  ).toString('base64url');
  return `${header}.${payload}.forged-signature`;
}

function invokeApp(app, { method = 'GET', path: reqPath = '/', headers = {}, body = undefined } = {}) {
  return new Promise((resolve, reject) => {
    const rawBody = body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : null;
    const normalizedHeaders = {};
    for (const [k, v] of Object.entries(headers)) {
      normalizedHeaders[k.toLowerCase()] = v;
    }
    if (rawBody !== null && !normalizedHeaders['content-length']) {
      normalizedHeaders['content-length'] = String(Buffer.byteLength(rawBody));
    }

    const fakeSocket = new PassThrough();
    fakeSocket.remoteAddress = '127.0.0.1';
    const req = new http.IncomingMessage(fakeSocket);
    req.method = method.toUpperCase();
    req.url = reqPath;
    req.originalUrl = reqPath;
    req.headers = normalizedHeaders;
    if (rawBody !== null) {
      req.push(rawBody);
    }
    req.push(null);

    const resHeaders = {};
    const chunks = [];
    const res = {
      statusCode: 200,
      locals: {},
      setHeader(name, value) {
        resHeaders[name.toLowerCase()] = Array.isArray(value) ? value.join(', ') : String(value);
      },
      getHeader(name) {
        return resHeaders[name.toLowerCase()];
      },
      removeHeader(name) {
        delete resHeaders[name.toLowerCase()];
      },
      writeHead(code, hdrs = {}) {
        this.statusCode = code;
        for (const [k, v] of Object.entries(hdrs)) {
          this.setHeader(k, v);
        }
        return this;
      },
      status(code) {
        this.statusCode = code;
        return this;
      },
      write(chunk) {
        if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
        return true;
      },
      end(chunk) {
        if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed = null;
        try {
          parsed = text ? JSON.parse(text) : null;
        } catch {
          parsed = null;
        }
        resolve({
          status: this.statusCode,
          headers: {
            get(name) {
              return resHeaders[name.toLowerCase()] ?? null;
            },
          },
          text,
          async json() {
            return parsed;
          },
        });
      },
      json(obj) {
        this.setHeader('content-type', 'application/json');
        this.end(JSON.stringify(obj));
      },
      send(val) {
        this.end(typeof val === 'object' ? JSON.stringify(val) : String(val));
      },
    };

    try {
      app(req, res, (err) => {
        if (err) return reject(err);
        res.end();
      });
    } catch (err) {
      reject(err);
    }
  });
}

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

async function runTests() {
  console.log('===============================================================');
  console.log('🔐 API AUTHENTICATION, RBAC, SESSION & CORS TEST SUITE');
  console.log('===============================================================');

  const staffPasswordHash = await bcrypt.hash('staffpass123', 6);
  const ownerPasswordHash = await bcrypt.hash('ownerpass123', 6);

  const staffRows = [
    {
      id: 'staff_1',
      user_id: 'auth-staff-1',
      staff_name: 'Ravi',
      phone_number: '9876543211',
      password_hash: staffPasswordHash,
      role: 'STAFF',
      active: true,
      created_at: '2026-01-01T00:00:00Z',
    },
    {
      id: 'staff_disabled',
      user_id: 'auth-staff-disabled',
      staff_name: 'Inactive',
      phone_number: '9876543299',
      password_hash: staffPasswordHash,
      role: 'STAFF',
      active: false,
      created_at: '2026-01-02T00:00:00Z',
    },
    {
      id: 'staff_owner_promoted',
      user_id: 'auth-owner-staff-row',
      staff_name: 'Manager',
      phone_number: '9876543288',
      password_hash: staffPasswordHash,
      role: 'OWNER',
      active: true,
      created_at: '2026-01-03T00:00:00Z',
    },
    {
      id: 'staff_demoted',
      user_id: 'auth-demoted-user',
      staff_name: 'Demoted',
      phone_number: '9876543277',
      password_hash: staffPasswordHash,
      role: 'STAFF',
      active: true,
      created_at: '2026-01-04T00:00:00Z',
    },
    {
      id: 'staff_unlinked_first',
      user_id: null,
      staff_name: 'NewStaff',
      phone_number: '9876543266',
      password_hash: staffPasswordHash,
      role: 'STAFF',
      active: true,
      created_at: '2026-01-05T00:00:00Z',
    },
  ];

  // Pre-seed an existing Supabase Auth user with an existing password to verify password is NEVER overwritten
  const preExistingStaffAuthUser = {
    id: 'auth-staff-1',
    email: buildStaffAuthEmail('staff_1'),
    password: 'KEEP_EXISTING_USER_PASSWORD_HASH',
    app_metadata: { role: 'STAFF', staff_id: 'staff_1' },
  };

  const mockSupabase = createMockSupabase({
    staffRows,
    ownerCreds: { login_id: 'admin', password_hash: ownerPasswordHash },
    initialAuthUsers: [preExistingStaffAuthUser],
  });

  const createAuthClient = () => ({
    auth: {
      verifyOtp: mockSupabase._consumeMagicToken,
    },
  });

  const app = express();
  const prodOrigins = parseAllowedOrigins('https://gogrand.vercel.app', 'production');
  const corsOptions = createCorsOptions({ allowedOrigins: prodOrigins, nodeEnv: 'production' });
  app.use(cors(corsOptions));
  app.options('*', cors(corsOptions));
  app.use(express.json());

  const { requireApiAuth, requireOwnerAuth, authenticateSocket } = createAuthMiddleware({
    supabase: mockSupabase,
    apiSecret: undefined,
  });

  registerAuthRoutes(app, { supabase: mockSupabase, createAuthClient });

  app.get('/health', (_req, res) => res.json({ ok: true }));
  app.get('/api/whatsapp/health', (_req, res) => res.json({ status: 'ok' }));
  app.get('/api/whatsapp/status', requireApiAuth, (req, res) =>
    res.json({ ok: true, role: req.auth.role })
  );
  app.post('/api/whatsapp/send-invoice', requireApiAuth, (req, res) =>
    res.json({ success: true, role: req.auth.role })
  );
  app.get('/api/whatsapp/diagnostic', requireOwnerAuth, (req, res) =>
    res.json({ success: true, role: req.auth.role })
  );
  app.get('/api/database/usage', requireOwnerAuth, (req, res) =>
    res.json({ success: true, role: req.auth.role })
  );
  app.post('/api/database/backup', requireOwnerAuth, (req, res) =>
    res.json({ success: true, role: req.auth.role })
  );

  // 1. Public health endpoints
  assert.equal((await invokeApp(app, { method: 'GET', path: '/health' })).status, 200);
  assert.equal((await invokeApp(app, { method: 'GET', path: '/api/whatsapp/health' })).status, 200);
  console.log('  ✅ Test 1 Passed: Public /health and /api/whatsapp/health remain accessible.');

  // 2. Missing token returns 401
  assert.equal((await invokeApp(app, { method: 'GET', path: '/api/whatsapp/status' })).status, 401);
  assert.equal((await invokeApp(app, { method: 'POST', path: '/api/whatsapp/send-invoice' })).status, 401);
  assert.equal((await invokeApp(app, { method: 'GET', path: '/api/database/usage' })).status, 401);
  console.log('  ✅ Test 2 Passed: Missing token returns 401 (fail-closed without WHATSAPP_API_SECRET).');

  // 3. Invalid / forged JWT rejected with 401 via getUser()
  const forgedToken = createFakeJwtClaimingOwner();
  assert.equal(
    (
      await invokeApp(app, {
        method: 'GET',
        path: '/api/whatsapp/status',
        headers: { Authorization: `Bearer ${forgedToken}` },
      })
    ).status,
    401
  );
  console.log('  ✅ Test 3 Passed: Invalid/forged JWT tokens rejected with 401 via getUser().');

  // 4. Spoofed x-user-role & deleted/unlinked/demoted staff enforcement
  assert.equal(
    (
      await invokeApp(app, {
        method: 'GET',
        path: '/api/whatsapp/diagnostic',
        headers: { 'x-user-role': 'OWNER' },
      })
    ).status,
    401
  );
  assert.equal(
    (
      await invokeApp(app, {
        method: 'GET',
        path: '/api/whatsapp/diagnostic',
        headers: { Authorization: 'Bearer valid-staff-token', 'x-user-role': 'OWNER' },
      })
    ).status,
    403
  );
  // Deleted or unlinked staff (app_metadata.staff_id set, no matching staff_profiles row) rejected
  assert.equal(
    (
      await invokeApp(app, {
        method: 'GET',
        path: '/api/whatsapp/status',
        headers: { Authorization: 'Bearer valid-deleted-staff-token' },
      })
    ).status,
    403
  );
  // Demoted staff (app_metadata.role still OWNER, DB staff_profiles.role changed to STAFF) blocked from Owner routes immediately
  assert.equal(
    (
      await invokeApp(app, {
        method: 'GET',
        path: '/api/whatsapp/diagnostic',
        headers: { Authorization: 'Bearer valid-staff-demoted-token' },
      })
    ).status,
    403
  );
  assert.equal(
    (
      await invokeApp(app, {
        method: 'GET',
        path: '/api/whatsapp/status',
        headers: { Authorization: 'Bearer valid-staff-demoted-token' },
      })
    ).status,
    200
  );
  console.log('  ✅ Test 4 Passed: Spoofed x-user-role, deleted/unlinked staff, and demoted staff immediately blocked.');

  // 5. Valid STAFF & OWNER RBAC routes
  assert.equal(
    (
      await invokeApp(app, {
        method: 'GET',
        path: '/api/whatsapp/status',
        headers: { Authorization: 'Bearer valid-staff-token' },
      })
    ).status,
    200
  );
  assert.equal(
    (
      await invokeApp(app, {
        method: 'GET',
        path: '/api/database/usage',
        headers: { Authorization: 'Bearer valid-staff-token' },
      })
    ).status,
    403
  );
  assert.equal(
    (
      await invokeApp(app, {
        method: 'GET',
        path: '/api/whatsapp/status',
        headers: { Authorization: 'Bearer valid-disabled-staff-token' },
      })
    ).status,
    403
  );
  for (const ownerTok of ['valid-owner-token', 'valid-owner-via-staff-table-token']) {
    assert.equal(
      (
        await invokeApp(app, {
          method: 'GET',
          path: '/api/whatsapp/diagnostic',
          headers: { Authorization: `Bearer ${ownerTok}` },
        })
      ).status,
      200
    );
  }
  console.log('  ✅ Test 5 Passed: Valid STAFF and OWNER permissions enforced accurately.');

  // 6. Two simultaneous logins for the same Owner & same Staff succeed cleanly without password mutation
  const [ownerLogin1, ownerLogin2] = await Promise.all([
    invokeApp(app, {
      method: 'POST',
      path: '/api/auth/login',
      headers: { 'Content-Type': 'application/json' },
      body: { mode: 'owner', identifier: 'admin', password: 'ownerpass123' },
    }),
    invokeApp(app, {
      method: 'POST',
      path: '/api/auth/login',
      headers: { 'Content-Type': 'application/json' },
      body: { mode: 'owner', identifier: 'admin', password: 'ownerpass123' },
    }),
  ]);
  assert.equal(ownerLogin1.status, 200);
  assert.equal(ownerLogin2.status, 200);
  const ownerJson1 = await ownerLogin1.json();
  const ownerJson2 = await ownerLogin2.json();
  assert.ok(ownerJson1.session?.access_token);
  assert.ok(ownerJson2.session?.access_token);
  assert.equal(ownerJson1.user.id, ownerJson2.user.id);
  // Verify Owner auth_user_id stored in owner_auth_meta, separate from owner_credentials
  assert.equal(mockSupabase._getOwnerAuthMeta()?.auth_user_id, ownerJson1.user.id);

  const [staffLogin1, staffLogin2] = await Promise.all([
    invokeApp(app, {
      method: 'POST',
      path: '/api/auth/login',
      headers: { 'Content-Type': 'application/json' },
      body: { mode: 'staff', identifier: '9876543211', password: 'staffpass123' },
    }),
    invokeApp(app, {
      method: 'POST',
      path: '/api/auth/login',
      headers: { 'Content-Type': 'application/json' },
      body: { mode: 'staff', identifier: '9876543211', password: 'staffpass123' },
    }),
  ]);
  assert.equal(staffLogin1.status, 200);
  assert.equal(staffLogin2.status, 200);
  const staffJson1 = await staffLogin1.json();
  assert.equal(staffJson1.staff?.password_hash, undefined);

  // Confirm existing Supabase Auth user passwords were NEVER overwritten
  assert.equal(mockSupabase._wasPasswordOverwritten(), false);
  assert.equal(preExistingStaffAuthUser.password, 'KEEP_EXISTING_USER_PASSWORD_HASH');
  console.log('  ✅ Test 6 Passed: Simultaneous Owner & Staff logins succeed via non-mutating flow; passwords preserved.');

  // 7. Staff linking failure fails login safely (HTTP 500) instead of returning unlinked session
  mockSupabase._setFailNextStaffUpdate(true);
  const linkFailLogin = await invokeApp(app, {
    method: 'POST',
    path: '/api/auth/login',
    headers: { 'Content-Type': 'application/json' },
    body: { mode: 'staff', identifier: '9876543266', password: 'staffpass123' },
  });
  assert.equal(linkFailLogin.status, 500);
  console.log('  ✅ Test 7 Passed: Staff account link persistence failure aborts login safely (500).');

  // 8. Collision-resistant emails & deterministic staff matching
  assert.notEqual(buildStaffAuthEmail('staff_Ab'), buildStaffAuthEmail('staff_ab'));
  assert.notEqual(buildStaffAuthEmail('staff:1'), buildStaffAuthEmail('staff_1'));
  const dupRows = [
    { id: 'old_disabled', staff_name: 'Sam', phone_number: '9999900000', active: false, created_at: '2026-01-01T00:00:00Z' },
    { id: 'new_active', staff_name: 'Sam', phone_number: '9999900001', active: true, created_at: '2026-02-01T00:00:00Z' },
  ];
  assert.equal(selectMatchedStaff(dupRows, 'Sam')?.id, 'new_active');
  assert.equal(selectMatchedStaff(dupRows, '9999900000')?.id, 'old_disabled');
  console.log('  ✅ Test 8 Passed: Duplicate staff identifiers do not collide and lookup is deterministic.');

  // 9. Paginated admin.listUsers finds target user beyond 1,000 users
  const bigUsers = [];
  for (let i = 1; i <= 1500; i += 1) {
    bigUsers.push({ id: `u-${i}`, email: `user${i}@auth.gogrand.local` });
  }
  const pagedMock = createMockSupabase({ initialAuthUsers: bigUsers });
  const foundBeyond1000 = await findAuthUserByEmail(pagedMock, 'user1450@auth.gogrand.local', 1000);
  assert.equal(foundBeyond1000?.id, 'u-1450');
  console.log('  ✅ Test 9 Passed: Paginated admin.listUsers locates user #1450 (> 1,000 users).');

  // 10. Client token refresh, 30s near-expiry buffer, shared concurrent refresh, 401 retry & legacy session clearing
  let currentNowMs = 1_000_000_000_000;
  let refreshCount = 0;
  let currentSession = {
    access_token: 'initial-near-expiry-token',
    refresh_token: 'ref-1',
    expires_at: Math.floor((currentNowMs + 20_000) / 1000), // within 30s buffer!
  };
  let fetchAttemptCount = 0;
  const sessStorage = createMemoryStorage();
  const locStorage = createMemoryStorage();

  const sessionMgr = createSessionManager({
    isConfigured: () => true,
    nowMs: () => currentNowMs,
    sessionStorage: sessStorage,
    localStorage: locStorage,
    auth: {
      async getSession() {
        return { data: { session: currentSession } };
      },
      async refreshSession() {
        refreshCount += 1;
        await new Promise((r) => setTimeout(r, 15));
        currentSession = {
          access_token: `refreshed-token-${refreshCount}`,
          refresh_token: `ref-${refreshCount + 1}`,
          expires_at: Math.floor((currentNowMs + 3_600_000) / 1000),
        };
        return { data: { session: currentSession }, error: null };
      },
      async setSession() {
        return { error: null };
      },
      async signOut() {
        currentSession = null;
        return { error: null };
      },
    },
    fetchFn: async (_url, init) => {
      fetchAttemptCount += 1;
      const authHdr = init?.headers?.Authorization;
      if (authHdr === 'Bearer force-401-token') {
        return { status: 401, ok: false };
      }
      return { status: 200, ok: true, authHdr };
    },
  });

  // Near-expiry (<30s) triggers shared single refresh for concurrent requests
  const [tokA, tokB, tokC] = await Promise.all([
    sessionMgr.getSupabaseAccessToken(),
    sessionMgr.getSupabaseAccessToken(),
    sessionMgr.getSupabaseAccessToken(),
  ]);
  assert.equal(refreshCount, 1);
  assert.equal(tokA, 'refreshed-token-1');
  assert.equal(tokB, 'refreshed-token-1');
  assert.equal(tokC, 'refreshed-token-1');

  // authenticatedFetch retries once after 401 using single refresh
  currentSession = {
    access_token: 'force-401-token',
    refresh_token: 'ref-2',
    expires_at: Math.floor((currentNowMs + 3_600_000) / 1000),
  };
  const retryRes = await sessionMgr.authenticatedFetch('https://api.test/send');
  assert.equal(retryRes.status, 200);
  assert.equal(fetchAttemptCount, 2);
  assert.equal(refreshCount, 2);

  // Legacy browser sessions without supabaseAuthLinked are detected and cleared with reauth notice
  sessStorage.setItem('go-grand-owner-session', JSON.stringify({ token: 'old-uuid', expiresAt: currentNowMs + 99999 }));
  assert.equal(sessionMgr.hasLegacyLocalSession(), true);
  const reconcileResult = await sessionMgr.reconcileActiveSession();
  assert.equal(reconcileResult.valid, false);
  assert.equal(reconcileResult.clearedLegacy, true);
  assert.equal(sessStorage.getItem('go-grand-owner-session'), null);
  assert.equal(sessionMgr.consumeReauthNotice(), DEFAULT_REAUTH_MESSAGE);
  console.log('  ✅ Test 10 Passed: Token refresh (<=30s), concurrent dedupe, 401 retry, and legacy session cleanup verified.');

  // 11. Configuration safety: invalid/anon keys & missing production CORS fail fast
  assert.throws(() =>
    validateServerAuthConfiguration({
      supabaseUrl: 'https://example.supabase.co',
      supabaseKey: createFakeAnonJwt(),
      supabase: mockSupabase,
      nodeEnv: 'production',
      allowedOrigins: ['https://gogrand.vercel.app'],
    })
  );
  assert.throws(() =>
    validateServerAuthConfiguration({
      supabaseUrl: 'https://example.supabase.co',
      supabaseKey: 'sb_publishable_test_key',
      supabase: mockSupabase,
      nodeEnv: 'production',
      allowedOrigins: ['https://gogrand.vercel.app'],
    })
  );
  assert.throws(() =>
    validateServerAuthConfiguration({
      supabaseUrl: 'https://example.supabase.co',
      supabaseKey: 'service-role-secret',
      supabase: mockSupabase,
      nodeEnv: 'production',
      allowedOrigins: [],
    })
  );
  const serverIndexSrc = fs.readFileSync(path.join(__dirname, 'index.js'), 'utf8');
  assert.ok(!serverIndexSrc.includes('VITE_SUPABASE_ANON_KEY'), 'server/index.js must never fall back to VITE_SUPABASE_ANON_KEY');
  console.log('  ✅ Test 11 Passed: Server configuration rejects anon/publishable keys and empty production CORS.');

  // 12. Production CORS + Socket.IO + frontend source verification
  const allowedOriginRes = await invokeApp(app, {
    method: 'OPTIONS',
    path: '/api/whatsapp/status',
    headers: {
      Origin: 'https://gogrand.vercel.app',
      'Access-Control-Request-Method': 'GET',
      'Access-Control-Request-Headers': 'Authorization,Content-Type',
    },
  });
  assert.equal(allowedOriginRes.headers.get('access-control-allow-origin'), 'https://gogrand.vercel.app');
  const previewOriginRes = await invokeApp(app, {
    method: 'OPTIONS',
    path: '/api/auth/login',
    headers: {
      Origin: 'https://gogrand-git-staging-wa-e2ee-test.vercel.app',
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'Content-Type',
    },
  });
  assert.equal(previewOriginRes.headers.get('access-control-allow-origin'), 'https://gogrand-git-staging-wa-e2ee-test.vercel.app');
  const spoofedVercelOriginRes = await invokeApp(app, {
    method: 'OPTIONS',
    path: '/api/auth/login',
    headers: {
      Origin: 'https://attacker-gogrand.vercel.app',
      'Access-Control-Request-Method': 'POST',
    },
  });
  assert.equal(spoofedVercelOriginRes.headers.get('access-control-allow-origin'), null);
  const rejectedOriginRes = await invokeApp(app, {
    method: 'OPTIONS',
    path: '/api/whatsapp/status',
    headers: {
      Origin: 'https://evil-attacker.example.com',
      'Access-Control-Request-Method': 'GET',
    },
  });
  assert.equal(rejectedOriginRes.headers.get('access-control-allow-origin'), null);

  await new Promise((resolve, reject) => {
    authenticateSocket({ handshake: { auth: {}, headers: {} } }, (err) => {
      try {
        assert.ok(err instanceof Error);
        resolve();
      } catch (e) {
        reject(e);
      }
    });
  });

  for (const rel of [
    'src/config/authConfig.ts',
    'src/config/supabaseSessionManager.ts',
    'src/config/whatsappSocketClient.ts',
    'src/utils/staffStorage.ts',
    'src/utils/invoiceUtils.ts',
    'src/components/DatabaseStorageModal.tsx',
    'src/components/WhatsAppSettingsModal.tsx',
    'src/contexts/WhatsAppContext.tsx',
  ]) {
    const srcContent = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
    assert.ok(!srcContent.includes('x-user-role'), `${rel} must not send spoofable x-user-role`);
    assert.ok(!srcContent.includes('WHATSAPP_API_SECRET'), `${rel} must not reference WHATSAPP_API_SECRET`);
    assert.ok(!srcContent.includes('SERVICE_ROLE'), `${rel} must not reference service-role keys`);
  }
  console.log('  ✅ Test 12 Passed: Production CORS, Socket.IO auth, and frontend source invariants verified.');

  // 13. Socket.IO dynamic auth callback, expiry refresh, connect_error retry, failure stop & client parity
  const makeMockIoFactory = () => {
    const instances = [];
    const factory = (url, opts) => {
      const listeners = new Map();
      const sock = {
        url,
        opts,
        connected: false,
        active: true,
        connectCalls: 0,
        disconnectCalls: 0,
        on(ev, fn) {
          if (!listeners.has(ev)) listeners.set(ev, []);
          listeners.get(ev).push(fn);
          return sock;
        },
        off(ev, fn) {
          if (!listeners.has(ev)) return sock;
          if (!fn) {
            listeners.delete(ev);
          } else {
            listeners.set(ev, listeners.get(ev).filter((f) => f !== fn));
          }
          return sock;
        },
        emitEvent(ev, payload) {
          return Promise.all((listeners.get(ev) || []).map((fn) => fn(payload)));
        },
        invokeAuth() {
          return new Promise((resolve) => {
            opts.auth((data) => resolve(data));
          });
        },
        connect() {
          sock.connectCalls += 1;
          sock.active = true;
        },
        disconnect() {
          sock.disconnectCalls += 1;
          sock.connected = false;
          sock.active = false;
        },
      };
      instances.push(sock);
      return sock;
    };
    return { factory, instances };
  };

  // 13a. Initial connect uses latest token; reconnection after token expiry gets refreshed token (never expired)
  let sockNowMs = 2_000_000_000_000;
  let sockRefreshCalls = 0;
  let sockSession = {
    access_token: 'sock-token-1',
    refresh_token: 'sock-ref-1',
    expires_at: Math.floor((sockNowMs + 3_600_000) / 1000),
  };
  let shouldFailRefresh = false;

  const sockSessionMgr = createSessionManager({
    isConfigured: () => true,
    nowMs: () => sockNowMs,
    sessionStorage: createMemoryStorage(),
    localStorage: createMemoryStorage(),
    auth: {
      async getSession() {
        return { data: { session: sockSession } };
      },
      async refreshSession() {
        sockRefreshCalls += 1;
        await new Promise((r) => setTimeout(r, 10));
        if (shouldFailRefresh) {
          sockSession = null;
          return { data: { session: null }, error: { message: 'refresh failed' } };
        }
        sockSession = {
          access_token: `sock-token-${sockRefreshCalls + 1}`,
          refresh_token: `sock-ref-${sockRefreshCalls + 1}`,
          expires_at: Math.floor((sockNowMs + 3_600_000) / 1000),
        };
        return { data: { session: sockSession }, error: null };
      },
      async setSession() {
        return { error: null };
      },
      async signOut() {
        sockSession = null;
        return { error: null };
      },
    },
    fetchFn: async () => ({ status: 200, ok: true }),
  });

  const mockIo1 = makeMockIoFactory();
  let authFailureCount = 0;
  const sockClient1 = createAuthenticatedWhatsAppSocket({
    backendUrl: 'https://go-grand.onrender.com',
    getToken: sockSessionMgr.getSupabaseAccessToken,
    onAuthFailure: () => {
      authFailureCount += 1;
    },
    ioFactory: mockIo1.factory,
  });
  assert.equal(mockIo1.instances.length, 1);
  const sockInst1 = mockIo1.instances[0];
  assert.equal(typeof sockInst1.opts.auth, 'function', 'Socket.IO must use dynamic auth callback');
  assert.deepEqual(await sockInst1.invokeAuth(), { token: 'sock-token-1' });
  sockInst1.connected = true;
  sockInst1.emitEvent('connect');
  assert.equal(sockRefreshCalls, 0);

  // Simulate elapsed time past expiry -> reconnect obtains fresh token automatically
  sockNowMs += 3_590_000;
  sockInst1.connected = false;
  const reconnectAuth = await sockInst1.invokeAuth();
  assert.equal(reconnectAuth.token, 'sock-token-2');
  assert.equal(sockRefreshCalls, 1);
  assert.equal(authFailureCount, 0);

  // 13b. Unauthorized connect_error triggers deduplicated forced refresh & single retry without duplicate socket
  sockInst1.active = false;
  await Promise.all([
    sockInst1.emitEvent('connect_error', new Error('Unauthorized: Invalid or expired authentication token.')),
    sockSessionMgr.getSupabaseAccessToken(true),
  ]);
  // Simultaneous refresh shared ONE refreshSession() call (sockRefreshCalls incremented by 1 -> 2)
  assert.equal(sockRefreshCalls, 2);
  assert.equal(mockIo1.instances.length, 1, 'No duplicate Socket.IO instances created');
  assert.equal(sockInst1.connectCalls, 1);
  assert.deepEqual(await sockInst1.invokeAuth(), { token: 'sock-token-3' });

  // 13c. If Unauthorized repeats immediately after refresh (without connect succeeding), halt cleanly without infinite loop
  await sockInst1.emitEvent('connect_error', new Error('Unauthorized: Invalid or expired authentication token.'));
  assert.equal(sockRefreshCalls, 2, 'Must NOT trigger a second refresh loop when retry immediately fails Unauthorized');
  assert.equal(sockInst1.disconnectCalls >= 1, true);
  assert.equal(authFailureCount, 1);
  sockClient1.dispose();

  // 13d. Refresh failure disconnects cleanly and notifies onAuthFailure without looping
  const mockIo2 = makeMockIoFactory();
  let authFailureCount2 = 0;
  shouldFailRefresh = true;
  const sockClient2 = createAuthenticatedWhatsAppSocket({
    backendUrl: 'https://go-grand.onrender.com',
    getToken: sockSessionMgr.getSupabaseAccessToken,
    onAuthFailure: () => {
      authFailureCount2 += 1;
    },
    ioFactory: mockIo2.factory,
  });
  const sockInst2 = mockIo2.instances[0];
  await sockInst2.emitEvent('connect_error', new Error('Unauthorized: Invalid or expired authentication token.'));
  assert.equal(sockInst2.disconnectCalls >= 1, true);
  assert.equal(authFailureCount2 >= 1, true);
  assert.equal(sockInst2.active, false);
  sockClient2.dispose();

  // 13e. Verify both Socket.IO frontend callers use shared createAuthenticatedWhatsAppSocket (zero static auth tokens)
  for (const sockCaller of ['src/components/WhatsAppSettingsModal.tsx', 'src/contexts/WhatsAppContext.tsx']) {
    const content = fs.readFileSync(path.join(repoRoot, sockCaller), 'utf8');
    assert.ok(content.includes('createAuthenticatedWhatsAppSocket'), `${sockCaller} must use createAuthenticatedWhatsAppSocket`);
    assert.ok(!content.includes('auth: { token'), `${sockCaller} must not pass static auth: { token }`);
  }
  console.log('  ✅ Test 13 Passed: Dynamic Socket.IO auth, expiry refresh, 401 retry, failure halt, dedupe & client parity verified.');

  // 14. Production WHATSAPP_SESSION_ID guard: refuse implicit fallback to go-grand-session in production
  assert.throws(() => resolveWhatsAppSessionId(undefined, 'production'), /WHATSAPP_SESSION_ID must be explicitly configured/);
  assert.throws(() => resolveWhatsAppSessionId('', 'production'), /WHATSAPP_SESSION_ID must be explicitly configured/);
  assert.throws(() => resolveWhatsAppSessionId('   ', 'production'), /WHATSAPP_SESSION_ID must be explicitly configured/);
  assert.equal(resolveWhatsAppSessionId('go-grand-staging-test', 'production'), 'go-grand-staging-test');
  assert.equal(resolveWhatsAppSessionId(undefined, 'development'), 'go-grand-session');
  assert.equal(resolveWhatsAppSessionId('', 'test'), 'go-grand-session');

  const startupStart = serverIndexSrc.indexOf('const SUPABASE_URL =');
  const startupEnd = serverIndexSrc.indexOf('const supabase = createClient(');
  assert.ok(startupStart !== -1 && startupEnd > startupStart, 'server/index.js must wire WHATSAPP_SESSION_ID through resolveWhatsAppSessionId before createClient');
  const startupSlice = serverIndexSrc.slice(startupStart, startupEnd);
  assert.ok(startupSlice.includes('resolveWhatsAppSessionId(process.env.WHATSAPP_SESSION_ID, process.env.NODE_ENV)'));
  assert.ok(!serverIndexSrc.includes("|| 'go-grand-session'"), 'server/index.js must not silently fall back to go-grand-session');

  const runStartupSlice = (envOverrides) => {
    const exitCodes = [];
    const errorLogs = [];
    const fn = new Function(
      'process',
      'resolveWhatsAppSessionId',
      'console',
      'exitCodes',
      'errorLogs',
      `
      const __stopErr = Symbol('stop');
      const exitTrap = (code) => { exitCodes.push(code); throw __stopErr; };
      process = { ...process, exit: exitTrap };
      try {
        ${startupSlice}
        return { exited: false, exitCodes, errorLogs, sessionId: WHATSAPP_SESSION_ID };
      } catch (e) {
        if (e === __stopErr) return { exited: true, exitCodes, errorLogs, sessionId: null };
        throw e;
      }
      `
    );
    return fn(
      { env: { SUPABASE_URL: 'https://staging-example.supabase.co', SUPABASE_KEY: 'service-role', ...envOverrides } },
      resolveWhatsAppSessionId,
      { log() {}, error: (...args) => errorLogs.push(args.join(' ')) },
      exitCodes,
      errorLogs
    );
  };

  for (const blankSession of [undefined, '', '   ']) {
    const env = { NODE_ENV: 'production' };
    if (blankSession !== undefined) env.WHATSAPP_SESSION_ID = blankSession;
    const outcome = runStartupSlice(env);
    assert.equal(outcome.exited, true, `Production startup must exit when WHATSAPP_SESSION_ID=${JSON.stringify(blankSession)}`);
    assert.deepEqual(outcome.exitCodes, [1]);
    assert.ok(outcome.errorLogs.join('\n').includes('WHATSAPP_SESSION_ID must be explicitly configured'));
  }

  const devOutcome = runStartupSlice({ NODE_ENV: 'development' });
  assert.equal(devOutcome.exited, false);
  assert.equal(devOutcome.sessionId, 'go-grand-session');

  const stagingOutcome = runStartupSlice({ NODE_ENV: 'production', WHATSAPP_SESSION_ID: 'go-grand-staging-test' });
  assert.equal(stagingOutcome.exited, false);
  assert.equal(stagingOutcome.sessionId, 'go-grand-staging-test');
  console.log('  ✅ Test 14 Passed: Production startup fails closed when WHATSAPP_SESSION_ID is missing or blank.');

  console.log('\n🎉 ALL 14 API AUTHENTICATION, RBAC, SESSION, SOCKET, STARTUP & CORS TESTS PASSED! 🎉');
}

function createFakeAnonJwt() {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ role: 'anon', iss: 'supabase' })).toString('base64url');
  return `${header}.${payload}.sig`;
}

runTests().catch((err) => {
  console.error('❌ API Auth test failed:', err);
  process.exit(1);
});
