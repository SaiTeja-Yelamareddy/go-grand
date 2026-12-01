import NodeCache from '@cacheable/node-cache';

/**
 * Decision B: Retry Counter Cache instantiated OUTSIDE the Baileys socket so
 * reconnects never reset retry counters or trigger encryption/decryption loops,
 * and backed by Supabase so counters survive Render container restarts as well.
 */
export function createExternalRetryCache(store, sessionId, maxRetryCount = 5) {
  const memoryCache = new NodeCache({ stdTTL: 3600, useClones: false });

  return {
    maxRetryCount,
    get(key) {
      const inMem = memoryCache.get(key);
      if (inMem !== undefined) return inMem;
      const persisted = store.getRetryCount(sessionId, key);
      if (persisted !== undefined) {
        memoryCache.set(key, persisted);
        return persisted;
      }
      return undefined;
    },
    set(key, value) {
      memoryCache.set(key, value);
      store.setRetryCount(sessionId, key, value);
      return true;
    },
    del(key) {
      memoryCache.del(key);
      return store.deleteRetryCount(sessionId, key);
    },
    flushAll() {
      memoryCache.flushAll();
      store.flushRetryCounts(sessionId);
    },
  };
}

