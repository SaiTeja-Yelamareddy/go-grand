import assert from 'node:assert/strict';
import { createSupabaseWhatsAppStore } from './whatsapp/supabase-storage.js';
import { usePersistentAuthState } from './whatsapp/auth-store.js';

function createMockSupabase({ fallbackToAppSettings = false } = {}) {
  const authRows = new Map();
  const appSettings = new Map();

  return {
    _authRows: authRows,
    _appSettings: appSettings,
    from(table) {
      let op = 'select';
      const eqFilters = [];
      let inFilter = null;
      let likeFilter = null;
      let gteVal = null;
      let ltVal = null;

      const builder = {
        select() {
          op = 'select';
          return builder;
        },
        limit() {
          if (table === 'whatsapp_auth_state' && fallbackToAppSettings) {
            return Promise.resolve({
              data: null,
              error: { code: 'PGRST205', message: "Could not find the table 'public.whatsapp_auth_state'" },
            });
          }
          return Promise.resolve({ data: [], error: null });
        },
        eq(col, val) {
          eqFilters.push([col, val]);
          return builder;
        },
        in(col, vals) {
          inFilter = [col, vals];
          return builder;
        },
        like(col, pat) {
          likeFilter = [col, pat];
          return builder;
        },
        gte(_col, val) {
          gteVal = val;
          return builder;
        },
        lt(_col, val) {
          ltVal = val;
          return builder;
        },
        maybeSingle() {
          if (table === 'app_settings') {
            const key = eqFilters.find(([c]) => c === 'key')?.[1];
            const val = key && appSettings.has(key) ? { value: JSON.parse(JSON.stringify(appSettings.get(key))) } : null;
            return Promise.resolve({ data: val, error: null });
          }
          const sid = eqFilters.find(([c]) => c === 'session_id')?.[1];
          const kid = eqFilters.find(([c]) => c === 'key_id')?.[1];
          const row = authRows.get(`${sid}::${kid}`) || null;
          return Promise.resolve({ data: row ? JSON.parse(JSON.stringify(row)) : null, error: null });
        },
        upsert(payload) {
          const rows = Array.isArray(payload) ? payload : [payload];
          if (table === 'app_settings') {
            for (const r of rows) appSettings.set(r.key, JSON.parse(JSON.stringify(r.value)));
          } else {
            for (const r of rows) authRows.set(`${r.session_id}::${r.key_id}`, JSON.parse(JSON.stringify(r)));
          }
          return Promise.resolve({ data: rows, error: null });
        },
        delete() {
          op = 'delete';
          return builder;
        },
        then(resolve, reject) {
          if (op === 'delete') {
            if (table === 'app_settings') {
              if (inFilter) {
                for (const k of inFilter[1]) appSettings.delete(k);
              } else if (gteVal !== null && ltVal !== null) {
                for (const k of Array.from(appSettings.keys())) {
                  if (k >= gteVal && k < ltVal) appSettings.delete(k);
                }
              }
            } else {
              const sid = eqFilters.find(([c]) => c === 'session_id')?.[1];
              if (inFilter) {
                for (const k of inFilter[1]) authRows.delete(`${sid}::${k}`);
              } else if (sid) {
                for (const key of Array.from(authRows.keys())) {
                  if (key.startsWith(`${sid}::`)) authRows.delete(key);
                }
              }
            }
            return Promise.resolve({ data: null, error: null }).then(resolve, reject);
          }

          if (table === 'app_settings') {
            let matched = [];
            if (likeFilter) {
              const prefix = likeFilter[1].replace(/%$/, '');
              matched = Array.from(appSettings.entries())
                .filter(([k]) => k.startsWith(prefix))
                .map(([k, v]) => ({ key: k, value: JSON.parse(JSON.stringify(v)) }));
            }
            return Promise.resolve({ data: matched, error: null, count: matched.length }).then(resolve, reject);
          }

          const sid = eqFilters.find(([c]) => c === 'session_id')?.[1];
          const matched = Array.from(authRows.values())
            .filter((r) => !sid || r.session_id === sid)
            .map((r) => JSON.parse(JSON.stringify(r)));
          return Promise.resolve({ data: matched, error: null, count: matched.length }).then(resolve, reject);
        },
      };
      return builder;
    },
  };
}

for (const mode of [{ fallbackToAppSettings: false }, { fallbackToAppSettings: true }]) {
  const db = createMockSupabase(mode);
  const store = createSupabaseWhatsAppStore(db);
  const sessionId = 'go-grand-session';

  const first = await usePersistentAuthState(store, sessionId);
  first.state.creds.me = { id: '919876543210:1@s.whatsapp.net', name: 'Go Grand' };
  first.state.creds.registered = true;
  await first.saveCreds();

  await first.state.keys.set({
    session: { '919111222333.0': { sessionData: 'test-session-data' } },
    'pre-key': {
      '1': { keyPair: { public: Buffer.from('public-key'), private: Buffer.from('private-key') } },
    },
  });

  // Simulate process restart with a fresh store instance
  const storeAfterRestart = createSupabaseWhatsAppStore(db);
  const restarted = await usePersistentAuthState(storeAfterRestart, sessionId);
  assert.equal(restarted.hasValidCreds, true);
  assert.equal(restarted.state.creds.me.id, '919876543210:1@s.whatsapp.net');
  const restoredKeys = await restarted.state.keys.get('pre-key', ['1']);
  assert.equal(Buffer.isBuffer(restoredKeys['1'].keyPair.public), true);
  assert.equal(restoredKeys['1'].keyPair.public.toString(), 'public-key');
  const restoredSession = await restarted.state.keys.get('session', ['919111222333.0']);
  assert.equal(restoredSession['919111222333.0']?.sessionData, 'test-session-data');

  await restarted.removeAll();
  const afterLogout = await usePersistentAuthState(createSupabaseWhatsAppStore(db), sessionId);
  assert.equal(afterLogout.hasValidCreds, false);
}

console.log('MOCK SESSION PERSISTENCE TEST PASSED (primary + app_settings fallback)');
