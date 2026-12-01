import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createSessionManager } from '../src/config/supabaseSessionManager.ts';
import {
  fetchWhatsAppStatusWithHealth,
  connectWhatsAppWithAuth,
  extractConnectedUserPhone,
  formatWhatsAppPhoneDisplay,
  resolveWhatsAppConnectionState,
} from '../src/utils/whatsappStatusClient.ts';

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

function makeJsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

async function runTests() {
  const baseUrl = 'https://go-grand.onrender.com';

  // 1. Missing Bearer token (unauthenticated user) + /health 200 -> serverOnline MUST be true, errorKind = 'auth_required'
  {
    let statusCalled = false;
    const result = await fetchWhatsAppStatusWithHealth({
      baseUrl,
      getAccessToken: async () => null,
      authFetch: async () => {
        statusCalled = true;
        throw new Error('Should not be called without token');
      },
      probeHealth: async () => ({
        online: true,
        status: 200,
        whatsappConnected: true,
        user: '918008195435',
      }),
    });

    assert.equal(statusCalled, false, 'Should not call /api/whatsapp/status when unauthenticated');
    assert.equal(result.serverOnline, true, '401/missing token must NOT mark server offline when /health is 200');
    assert.equal(result.errorKind, 'auth_required');
    assert.match(result.errorMessage || '', /Authentication required/i);
    assert.equal(result.health?.whatsappConnected, true);
    assert.equal(result.health?.user, '918008195435');
  }

  // 2. Valid Supabase access token -> sends Authorization: Bearer <token> and returns 200 connected
  {
    const capturedAuthHeaders = [];
    const sessionMgr = createSessionManager({
      auth: {
        getSession: async () => ({
          data: {
            session: {
              access_token: 'valid-supabase-jwt-123',
              refresh_token: 'refresh-123',
              expires_at: Math.floor(Date.now() / 1000) + 3600,
            },
          },
        }),
        refreshSession: async () => ({ data: { session: null }, error: null }),
        setSession: async () => ({ error: null }),
        signOut: async () => ({ error: null }),
      },
      isConfigured: () => true,
      sessionStorage: createMemoryStorage(),
      localStorage: createMemoryStorage(),
      fetchFn: async (_url, options = {}) => {
        capturedAuthHeaders.push(options.headers?.Authorization || options.headers?.authorization);
        return makeJsonResponse(200, {
          connected: true,
          status: 'connected',
          user: '918008195435',
        });
      },
    });

    const result = await fetchWhatsAppStatusWithHealth({
      baseUrl,
      getAccessToken: () => sessionMgr.getSupabaseAccessToken(),
      authFetch: sessionMgr.authenticatedFetch,
      probeHealth: async () => {
        throw new Error('Health probe should not run when status returns 200');
      },
    });

    assert.deepEqual(capturedAuthHeaders, ['Bearer valid-supabase-jwt-123']);
    assert.equal(result.serverOnline, true);
    assert.equal(result.errorKind, null);
    assert.equal(result.data?.connected, true);
    assert.equal(result.data?.user, '918008195435');
  }

  // 3. Expired token -> single refresh and retry succeeds with 200
  {
    const seenTokens = [];
    let refreshCount = 0;
    const sessionMgr = createSessionManager({
      auth: {
        getSession: async () => ({
          data: {
            session: {
              access_token: 'stale-jwt',
              refresh_token: 'refresh-123',
              expires_at: Math.floor(Date.now() / 1000) + 3600,
            },
          },
        }),
        refreshSession: async () => {
          refreshCount += 1;
          return {
            data: {
              session: {
                access_token: 'fresh-refreshed-jwt',
                refresh_token: 'refresh-456',
                expires_at: Math.floor(Date.now() / 1000) + 3600,
              },
            },
            error: null,
          };
        },
        setSession: async () => ({ error: null }),
        signOut: async () => ({ error: null }),
      },
      isConfigured: () => true,
      sessionStorage: createMemoryStorage(),
      localStorage: createMemoryStorage(),
      fetchFn: async (_url, options = {}) => {
        const authHeader = options.headers?.Authorization;
        seenTokens.push(authHeader);
        if (authHeader === 'Bearer stale-jwt') {
          return makeJsonResponse(401, { error: 'Token expired' });
        }
        return makeJsonResponse(200, { connected: true, user: '918008195435' });
      },
    });

    const result = await fetchWhatsAppStatusWithHealth({
      baseUrl,
      getAccessToken: () => sessionMgr.getSupabaseAccessToken(),
      authFetch: sessionMgr.authenticatedFetch,
      probeHealth: async () => ({ online: true, status: 200 }),
    });

    assert.equal(refreshCount, 1);
    assert.deepEqual(seenTokens, ['Bearer stale-jwt', 'Bearer fresh-refreshed-jwt']);
    assert.equal(result.serverOnline, true);
    assert.equal(result.errorKind, null);
    assert.equal(result.data?.connected, true);
  }

  // 4. Persistent 401 even after refresh + /health 200 -> serverOnline true, errorKind 'auth_required'
  {
    const result = await fetchWhatsAppStatusWithHealth({
      baseUrl,
      getAccessToken: async () => 'expired-token',
      authFetch: async () => makeJsonResponse(401, { error: 'Unauthorized' }),
      probeHealth: async () => ({ online: true, status: 200, whatsappConnected: true, user: '918008195435' }),
    });

    assert.equal(result.serverOnline, true);
    assert.equal(result.errorKind, 'auth_required');
  }

  // 5. HTTP 403 Permission Denied + /health 200 -> serverOnline true, errorKind 'forbidden'
  {
    const result = await fetchWhatsAppStatusWithHealth({
      baseUrl,
      getAccessToken: async () => 'valid-token',
      authFetch: async () => makeJsonResponse(403, { error: 'Forbidden' }),
      probeHealth: async () => ({ online: true, status: 200 }),
    });

    assert.equal(result.serverOnline, true);
    assert.equal(result.errorKind, 'forbidden');
  }

  // 6. HTTP 500 Server Error + /health 200 -> serverOnline true, errorKind 'server_error'
  {
    const result = await fetchWhatsAppStatusWithHealth({
      baseUrl,
      getAccessToken: async () => 'valid-token',
      authFetch: async () => makeJsonResponse(500, { error: 'Internal Server Error' }),
      probeHealth: async () => ({ online: true, status: 200 }),
    });

    assert.equal(result.serverOnline, true);
    assert.equal(result.errorKind, 'server_error');
    assert.match(result.errorMessage || '', /HTTP 500/);
  }

  // 7. Actual network failure (/api/whatsapp/status rejects AND /health offline) -> serverOnline false, errorKind 'offline'
  {
    const result = await fetchWhatsAppStatusWithHealth({
      baseUrl,
      getAccessToken: async () => 'valid-token',
      authFetch: async () => {
        throw new TypeError('Failed to fetch');
      },
      probeHealth: async () => ({ online: false, error: 'Failed to fetch' }),
    });

    assert.equal(result.serverOnline, false);
    assert.equal(result.errorKind, 'offline');
  }

  // 8. Manual Connect sends Bearer token and handles 200 & 401 properly
  {
    let sentHeader = null;
    let sentContentType = null;
    const connectSessionMgr = createSessionManager({
      auth: {
        getSession: async () => ({
          data: {
            session: {
              access_token: 'connect-jwt',
              refresh_token: 'refresh-connect',
              expires_at: Math.floor(Date.now() / 1000) + 3600,
            },
          },
        }),
        refreshSession: async () => ({ data: { session: null }, error: null }),
        setSession: async () => ({ error: null }),
        signOut: async () => ({ error: null }),
      },
      isConfigured: () => true,
      sessionStorage: createMemoryStorage(),
      localStorage: createMemoryStorage(),
      fetchFn: async (_url, options = {}) => {
        sentHeader = options.headers?.Authorization || null;
        sentContentType = options.headers?.['Content-Type'] || null;
        return makeJsonResponse(200, { connected: true, user: '918008195435' });
      },
    });
    const okConnect = await connectWhatsAppWithAuth(
      {
        baseUrl,
        getAccessToken: () => connectSessionMgr.getSupabaseAccessToken(),
        authFetch: connectSessionMgr.authenticatedFetch,
        probeHealth: async () => ({ online: true, status: 200 }),
      },
      { force: true }
    );
    assert.equal(sentHeader, 'Bearer connect-jwt');
    assert.equal(sentContentType, 'application/json');
    assert.equal(okConnect.serverOnline, true);
    assert.equal(okConnect.errorKind, null);
    assert.equal(okConnect.data?.connected, true);

    const unauthConnect = await connectWhatsAppWithAuth(
      {
        baseUrl,
        getAccessToken: async () => null,
        authFetch: async () => makeJsonResponse(401, {}),
        probeHealth: async () => ({ online: true, status: 200 }),
      },
      { force: true }
    );
    assert.equal(unauthConnect.serverOnline, true);
    assert.equal(unauthConnect.errorKind, 'auth_required');
  }

  // 9. Source regression check: no raw fetch() calls to protected /api/whatsapp/* endpoints
  const filesToCheck = [
    'src/components/WhatsAppSettingsModal.tsx',
    'src/contexts/WhatsAppContext.tsx',
    'src/utils/invoiceUtils.ts',
  ];
  for (const relPath of filesToCheck) {
    const fullPath = path.resolve(process.cwd(), relPath);
    const content = fs.readFileSync(fullPath, 'utf8');
    const rawFetchMatches = content.match(/\bfetch\s*\([^)]*\/api\/whatsapp\/(status|connect|logout|send-)/g);
    assert.equal(
      rawFetchMatches,
      null,
      `Found raw unauthenticated fetch() to protected WhatsApp endpoint in ${relPath}: ${JSON.stringify(rawFetchMatches)}`
    );
  }

  // 10. Connected device number extraction, formatting, preservation, and disconnect clearing
  {
    assert.equal(extractConnectedUserPhone({ user: '918008195435' }), '918008195435');
    assert.equal(
      extractConnectedUserPhone({ user: '918008195435:15@s.whatsapp.net' }),
      '918008195435'
    );
    assert.equal(
      extractConnectedUserPhone({ whatsapp: { user: '918008195435' } }),
      '918008195435'
    );
    assert.equal(extractConnectedUserPhone({ user: 'Linked Owner Account' }), null);

    assert.equal(
      formatWhatsAppPhoneDisplay('918008195435:15@s.whatsapp.net'),
      '+91 80081 95435'
    );
    assert.equal(formatWhatsAppPhoneDisplay('Linked Owner Account'), 'WhatsApp Owner');

    const connected = resolveWhatsAppConnectionState(
      { connected: true, user: '918008195435', qrCode: 'old-qr' },
      null
    );
    assert.deepEqual(connected, {
      status: 'connected',
      connectedUser: '918008195435',
      qrCode: null,
    });

    const preserved = resolveWhatsAppConnectionState({ connected: true }, '918008195435');
    assert.deepEqual(preserved, {
      status: 'connected',
      connectedUser: '918008195435',
      qrCode: null,
    });

    const disconnected = resolveWhatsAppConnectionState(
      { connected: false, qrCode: 'fresh-qr' },
      '918008195435'
    );
    assert.deepEqual(disconnected, {
      status: 'qr_ready',
      connectedUser: null,
      qrCode: 'fresh-qr',
    });

    const loggedOut = resolveWhatsAppConnectionState(
      { connected: false, diagnostics: { last_disconnect_code: 401 } },
      '918008195435'
    );
    assert.deepEqual(loggedOut, {
      status: 'logged_out',
      connectedUser: null,
      qrCode: null,
    });
  }

  console.log('✅ All 10 WhatsApp auth, status & device display regression checks passed!');
}

runTests().catch((err) => {
  console.error('❌ Test failed:', err);
  process.exit(1);
});
