import { BufferJSON, initAuthCreds, proto } from 'baileys';

/**
 * Baileys v7 persistent AuthenticationState powered by Supabase PostgreSQL
 * (via createSupabaseWhatsAppStore). Mirrors expressjs-baileys/src/auth-store.ts
 * while hydrating auth/Signal keys from Supabase BEFORE the socket starts and
 * serializing every write atomically so valid creds can never be overwritten with empty state.
 */
export async function usePersistentAuthState(store, sessionId) {
  if (!store) {
    throw new Error('[AUTH STORE] A Supabase storage instance is required.');
  }

  await store.hydrateSession(sessionId);

  const readData = (key) => {
    const raw = store.getAuth(sessionId, key);
    if (!raw) return null;
    try {
      return JSON.parse(raw, BufferJSON.reviver);
    } catch (err) {
      console.error(`[AUTH STORE] Failed parsing stored auth key '${key}':`, err?.message || err);
      return null;
    }
  };

  const serializeData = (data) => JSON.stringify(data, BufferJSON.replacer);

  const existingCreds = readData('creds');
  const creds = existingCreds || initAuthCreds();
  const hasValidCreds = Boolean(existingCreds?.me?.id);

  console.log(
    hasValidCreds
      ? `[AUTH STORE] ✅ Restored authenticated credentials for '${sessionId}' (table=${store.getDiagnosticsSummary().auth_table}, regId=${Boolean(creds.registrationId)})`
      : existingCreds
      ? `[AUTH STORE] ℹ️ Restored pairing credentials for '${sessionId}' (table=${store.getDiagnosticsSummary().auth_table})`
      : `[AUTH STORE] ℹ️ Initialized fresh credentials for '${sessionId}' (table=${store.getDiagnosticsSummary().auth_table})`
  );

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const data = {};
          for (const id of ids) {
            const key = `${type}-${id}`;
            let value = readData(key);
            const hydrated = typeof store.isSessionHydrated === 'function' ? store.isSessionHydrated(sessionId) : false;
            if (value === null && !hydrated && !store.getAuth(sessionId, key) && typeof store.fetchAuthFromDb === 'function') {
              const raw = await store.fetchAuthFromDb(sessionId, key);
              if (raw) {
                value = JSON.parse(raw, BufferJSON.reviver);
              }
            }
            if (type === 'app-state-sync-key' && value) {
              value = proto.Message.AppStateSyncKeyData.fromObject(value);
            }
            data[id] = value;
          }
          return data;
        },
        set: async (data) => {
          const entries = [];
          for (const category in data) {
            const group = data[category];
            if (!group) continue;
            for (const id in group) {
              const value = group[id];
              const key = `${category}-${id}`;
              if (value !== null && value !== undefined) {
                entries.push([key, serializeData(value)]);
              } else {
                entries.push([key, null]);
              }
            }
          }
          if (entries.length > 0) {
            await store.writeAuthBatch(sessionId, entries);
          }
        },
      },
    },
    hasValidCreds,
    saveCreds: async () => {
      if (!creds || !creds.noiseKey || !creds.signedIdentityKey) {
        console.warn(`[AUTH STORE] Refusing to overwrite '${sessionId}' creds with incomplete state.`);
        return;
      }
      await store.writeAuthBatch(sessionId, [['creds', serializeData(creds)]]);
    },
    flushPendingWrites: async () => {
      await store.flushAll(sessionId);
    },
    removeAll: async () => {
      await store.deleteAuthSession(sessionId);
    },
    getDiagnostics: async () => {
      const persistedCount = await store.countPersistedAuthRows(sessionId).catch(() => store.countAuthRows(sessionId));
      const latestCreds = readData('creds');
      return {
        ...store.getDiagnosticsSummary(),
        session_exists: Boolean(latestCreds),
        required_credentials_exist: Boolean(
          latestCreds?.noiseKey &&
            latestCreds?.signedIdentityKey &&
            latestCreds?.signedPreKey &&
            latestCreds?.registrationId
        ),
        stored_key_count: persistedCount,
        uses_local_auth_files: false,
      };
    },
  };
}

