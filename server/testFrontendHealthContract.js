import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PRODUCTION_WHATSAPP_BACKEND_URL,
  WHATSAPP_STATUS_TIMEOUT_MS,
  getWhatsAppBackendUrl,
  probeWhatsAppBackendHealth,
} from '../src/config/apiConfig.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

console.log('===============================================================');
console.log('🌐 FRONTEND HEALTH & BACKEND REACHABILITY CONTRACT SUITE');
console.log('===============================================================');

async function runTests() {
  // 1. Timeout must allow Render cold-starts (>= 20s)
  assert.ok(WHATSAPP_STATUS_TIMEOUT_MS >= 25000, 'Status probe timeout must be >= 25000ms');
  assert.equal(PRODUCTION_WHATSAPP_BACKEND_URL, 'https://go-grand.onrender.com');

  // 2. Primary /api/whatsapp/health returns online=true + connected phone even when /status requires auth
  const calledPaths = [];
  const resPrimary = await probeWhatsAppBackendHealth('https://go-grand.onrender.com/', 5000, async (url) => {
    calledPaths.push(url);
    return new Response(
      JSON.stringify({
        status: 'ok',
        service: 'go-grand-whatsapp-server',
        whatsappConnected: true,
        user: '917989866451',
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  });
  assert.deepEqual(calledPaths, ['https://go-grand.onrender.com/api/whatsapp/health']);
  assert.equal(resPrimary.online, true);
  assert.equal(resPrimary.whatsappConnected, true);
  assert.equal(resPrimary.user, '917989866451');
  console.log('  ✅ Test 1 Passed: Primary /api/whatsapp/health probe detects connected backend.');

  // 3. Fallback to /health when /api/whatsapp/health fails
  const fallbackPaths = [];
  const resFallback = await probeWhatsAppBackendHealth('https://go-grand.onrender.com', 5000, async (url) => {
    fallbackPaths.push(url);
    if (url.endsWith('/api/whatsapp/health')) {
      return new Response('Bad Gateway', { status: 502 });
    }
    return new Response(
      JSON.stringify({
        ok: true,
        whatsapp: { connected: true, user: '917989866451' },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  });
  assert.deepEqual(fallbackPaths, [
    'https://go-grand.onrender.com/api/whatsapp/health',
    'https://go-grand.onrender.com/health',
  ]);
  assert.equal(resFallback.online, true);
  assert.equal(resFallback.whatsappConnected, true);
  assert.equal(resFallback.user, '917989866451');
  console.log('  ✅ Test 2 Passed: Fallback to /health works cleanly.');

  // 4. Genuine network unreachable / 503 returns online=false
  const resOffline = await probeWhatsAppBackendHealth('https://go-grand.onrender.com', 5000, async () => {
    throw new TypeError('Failed to fetch');
  });
  assert.equal(resOffline.online, false);
  console.log('  ✅ Test 3 Passed: Genuine unreachable backend returns online=false.');

  // 5. getWhatsAppBackendUrl resolves production URL cleanly and purges obsolete localhost/old Render URLs
  const fakeStorage = new Map([['go-grand-whatsapp-server-url', 'https://go-grand-whatsapp.onrender.com']]);
  globalThis.window = { location: { hostname: 'go-grand-car-wash-and-detailing.vercel.app' } };
  globalThis.localStorage = {
    getItem: (k) => (fakeStorage.has(k) ? fakeStorage.get(k) : null),
    setItem: (k, v) => fakeStorage.set(k, v),
    removeItem: (k) => fakeStorage.delete(k),
  };
  const resolvedProdUrl = getWhatsAppBackendUrl();
  assert.equal(resolvedProdUrl, 'https://go-grand.onrender.com');
  assert.equal(fakeStorage.has('go-grand-whatsapp-server-url'), false);
  delete globalThis.window;
  delete globalThis.localStorage;
  console.log('  ✅ Test 4 Passed: URL resolver purges legacy URLs and resolves production Render URL.');

  // 6. Verify WhatsAppSettingsModal.tsx & WhatsAppContext.tsx separate 401/auth errors from Offline via probeWhatsAppBackendHealth
  const modalSrc = fs.readFileSync(path.join(__dirname, '../src/components/WhatsAppSettingsModal.tsx'), 'utf8');
  const ctxSrc = fs.readFileSync(path.join(__dirname, '../src/contexts/WhatsAppContext.tsx'), 'utf8');
  assert.ok(modalSrc.includes('probeWhatsAppBackendHealth(activeBackendUrl)'));
  assert.ok(modalSrc.includes('authRequiredNotice'));
  assert.ok(ctxSrc.includes('probeWhatsAppBackendHealth(activeBackendUrl)'));
  assert.ok(modalSrc.includes('WHATSAPP_STATUS_TIMEOUT_MS'));
  assert.ok(ctxSrc.includes('WHATSAPP_STATUS_TIMEOUT_MS'));
  console.log('  ✅ Test 5 Passed: Modal & Context source invariants verified (public /health fallback prevents false 401 Offline status).');
  console.log('\n🎉 ALL FRONTEND HEALTH CONTRACT TESTS PASSED! 🎉\n');
}

runTests().catch((err) => {
  console.error('❌ Frontend health contract test failed:', err);
  process.exit(1);
});

