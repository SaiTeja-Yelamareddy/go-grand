export interface AuthSessionLike {
  access_token: string;
  refresh_token?: string;
  expires_at?: number;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface SupabaseAuthLike {
  getSession(): Promise<{ data: { session: AuthSessionLike | null }; error?: unknown }>;
  refreshSession(): Promise<{ data: { session: AuthSessionLike | null }; error?: { message?: string } | null }>;
  setSession(tokens: { access_token: string; refresh_token: string }): Promise<{ error?: { message?: string } | null }>;
  signOut(): Promise<{ error?: { message?: string } | null }>;
}

export interface SessionManagerDeps {
  auth: SupabaseAuthLike | null;
  isConfigured: () => boolean;
  fetchFn?: typeof fetch;
  sessionStorage?: StorageLike | null;
  localStorage?: StorageLike | null;
  nowMs?: () => number;
  refreshBufferMs?: number;
  ownerAuthKey?: string;
  staffAuthKey?: string;
  reauthNoticeKey?: string;
  onSessionInvalidated?: (message: string) => void;
}

export const DEFAULT_REAUTH_MESSAGE =
  'Your session has expired or needs verification after a security update. Please log in again.';

export function createSessionManager(deps: SessionManagerDeps) {
  const {
    auth,
    isConfigured,
    fetchFn = typeof fetch !== 'undefined' ? fetch : undefined,
    sessionStorage = typeof globalThis !== 'undefined' && 'sessionStorage' in globalThis
      ? globalThis.sessionStorage
      : null,
    localStorage = typeof globalThis !== 'undefined' && 'localStorage' in globalThis
      ? globalThis.localStorage
      : null,
    nowMs = () => Date.now(),
    refreshBufferMs = 30_000,
    ownerAuthKey = 'go-grand-owner-session',
    staffAuthKey = 'go-grand-staff-session',
    reauthNoticeKey = 'go-grand-reauth-notice',
    onSessionInvalidated,
  } = deps;

  let inFlightRefreshPromise: Promise<string | null> | null = null;
  let inFlightSignOutPromise: Promise<void> | null = null;
  let inFlightSetSessionPromise: Promise<void> | null = null;

  function setReauthNotice(message = DEFAULT_REAUTH_MESSAGE): void {
    try {
      sessionStorage?.setItem(reauthNoticeKey, message);
    } catch {
      // ignore storage errors
    }
    if (onSessionInvalidated) {
      onSessionInvalidated(message);
    }
  }

  function consumeReauthNotice(): string | null {
    try {
      const msg = sessionStorage?.getItem(reauthNoticeKey) || null;
      if (msg) {
        sessionStorage?.removeItem(reauthNoticeKey);
      }
      return msg;
    } catch {
      return null;
    }
  }

  function clearLocalSessions(reasonMessage?: string): void {
    try {
      sessionStorage?.removeItem(ownerAuthKey);
    } catch {
      // ignore
    }
    try {
      sessionStorage?.removeItem(staffAuthKey);
    } catch {
      // ignore
    }
    try {
      localStorage?.removeItem(staffAuthKey);
    } catch {
      // ignore
    }
    if (reasonMessage) {
      setReauthNotice(reasonMessage);
    }
  }

  function trackPendingSessionSet(promise: Promise<unknown>): void {
    const tracked = Promise.resolve(promise)
      .then(() => {})
      .catch(() => {})
      .finally(() => {
        if (inFlightSetSessionPromise === tracked) {
          inFlightSetSessionPromise = null;
        }
      });
    inFlightSetSessionPromise = tracked;
  }

  async function waitForPendingSignOut(): Promise<void> {
    if (inFlightSignOutPromise) {
      await inFlightSignOutPromise.catch(() => {});
    }
  }

  async function signOutAll(reasonMessage?: string): Promise<void> {
    clearLocalSessions(reasonMessage);
    if (!isConfigured() || !auth) return;

    if (!inFlightSignOutPromise) {
      inFlightSignOutPromise = (async () => {
        try {
          await auth.signOut();
        } catch {
          // ignore signOut network errors after clearing local state
        } finally {
          inFlightSignOutPromise = null;
        }
      })();
    }

    await inFlightSignOutPromise;
  }

  function isSessionExpiringSoon(session: AuthSessionLike | null): boolean {
    if (!session?.access_token) return true;
    if (typeof session.expires_at !== 'number' || !Number.isFinite(session.expires_at)) {
      return false;
    }
    return session.expires_at * 1000 <= nowMs() + refreshBufferMs;
  }

  async function refreshAccessToken(): Promise<string | null> {
    if (!isConfigured() || !auth) return null;

    if (!inFlightRefreshPromise) {
      inFlightRefreshPromise = (async () => {
        try {
          const { data, error } = await auth.refreshSession();
          if (error || !data?.session?.access_token) {
            return null;
          }
          return data.session.access_token;
        } catch {
          return null;
        } finally {
          inFlightRefreshPromise = null;
        }
      })();
    }

    return inFlightRefreshPromise;
  }

  async function getSupabaseAccessToken(forceRefresh = false): Promise<string | null> {
    if (!isConfigured() || !auth) return null;
    await waitForPendingSignOut();
    if (inFlightSetSessionPromise) {
      await inFlightSetSessionPromise.catch(() => {});
    }

    try {
      if (forceRefresh) {
        return await refreshAccessToken();
      }
      const {
        data: { session },
      } = await auth.getSession();

      if (session?.access_token && !isSessionExpiringSoon(session)) {
        return session.access_token;
      }

      return await refreshAccessToken();
    } catch {
      return null;
    }
  }

  function normalizeHeaders(headersInit?: HeadersInit): Record<string, string> {
    if (!headersInit) return {};
    if (typeof Headers !== 'undefined' && headersInit instanceof Headers) {
      return Object.fromEntries(headersInit.entries());
    }
    if (Array.isArray(headersInit)) {
      return Object.fromEntries(headersInit);
    }
    return { ...(headersInit as Record<string, string>) };
  }

  async function getAuthenticatedHeaders(
    extraHeaders: Record<string, string> = {},
    forceRefresh = false
  ): Promise<Record<string, string>> {
    const token = await getSupabaseAccessToken(forceRefresh);
    if (!token) {
      clearLocalSessions(DEFAULT_REAUTH_MESSAGE);
      throw new Error('Unauthorized: Your session has expired. Please log in again.');
    }
    return {
      ...extraHeaders,
      Authorization: `Bearer ${token}`,
    };
  }

  async function authenticatedFetch(url: string, options: RequestInit = {}): Promise<Response> {
    if (!fetchFn) {
      throw new Error('Fetch implementation is unavailable.');
    }

    const baseHeaders = normalizeHeaders(options.headers);
    const authHeaders = await getAuthenticatedHeaders(baseHeaders, false);
    const firstResponse = await fetchFn(url, {
      ...options,
      headers: authHeaders,
    });

    if (firstResponse.status !== 401) {
      return firstResponse;
    }

    // Single refresh-and-retry path on 401; deduplicated across concurrent callers.
    const refreshedToken = await getSupabaseAccessToken(true);
    if (!refreshedToken) {
      clearLocalSessions(DEFAULT_REAUTH_MESSAGE);
      return firstResponse;
    }

    const retryResponse = await fetchFn(url, {
      ...options,
      headers: {
        ...baseHeaders,
        Authorization: `Bearer ${refreshedToken}`,
      },
    });

    if (retryResponse.status === 401) {
      clearLocalSessions(DEFAULT_REAUTH_MESSAGE);
    }
    return retryResponse;
  }

  function hasLegacyLocalSession(): boolean {
    try {
      const rawOwner = sessionStorage?.getItem(ownerAuthKey);
      if (rawOwner) {
        if (rawOwner === 'true') return true;
        const parsedOwner = JSON.parse(rawOwner);
        if (!parsedOwner || parsedOwner.supabaseAuthLinked !== true) {
          return true;
        }
      }
    } catch {
      return true;
    }

    try {
      const rawStaff = sessionStorage?.getItem(staffAuthKey) || localStorage?.getItem(staffAuthKey);
      if (rawStaff) {
        const parsedStaff = JSON.parse(rawStaff);
        if (!parsedStaff || parsedStaff.supabaseAuthLinked !== true) {
          return true;
        }
      }
    } catch {
      return true;
    }

    return false;
  }

  async function reconcileActiveSession(): Promise<{ valid: boolean; clearedLegacy: boolean }> {
    const hasOwner = Boolean(sessionStorage?.getItem(ownerAuthKey));
    const hasStaff = Boolean(sessionStorage?.getItem(staffAuthKey) || localStorage?.getItem(staffAuthKey));
    if (!hasOwner && !hasStaff) {
      return { valid: false, clearedLegacy: false };
    }

    if (hasLegacyLocalSession()) {
      await signOutAll(DEFAULT_REAUTH_MESSAGE);
      return { valid: false, clearedLegacy: true };
    }

    const token = await getSupabaseAccessToken(false);
    if (!token) {
      await signOutAll(DEFAULT_REAUTH_MESSAGE);
      return { valid: false, clearedLegacy: true };
    }

    return { valid: true, clearedLegacy: false };
  }

  return {
    getSupabaseAccessToken,
    getAuthenticatedHeaders,
    authenticatedFetch,
    signOutAll,
    waitForPendingSignOut,
    trackPendingSessionSet,
    clearLocalSessions,
    setReauthNotice,
    consumeReauthNotice,
    hasLegacyLocalSession,
    reconcileActiveSession,
  };
}

