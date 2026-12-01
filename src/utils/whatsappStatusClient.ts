import type { WhatsAppHealthProbeResult } from '../config/apiConfig';

export type WhatsAppErrorKind = 'offline' | 'auth_required' | 'forbidden' | 'server_error';

export type WhatsAppConnectionStatus =
  | 'connecting'
  | 'qr_ready'
  | 'connected'
  | 'logged_out'
  | 'reconnecting'
  | 'error';

export interface WhatsAppResolvedState {
  status: WhatsAppConnectionStatus;
  connectedUser: string | null;
  qrCode: string | null;
}

/**
 * Extracts a clean numeric WhatsApp phone/account identifier from backend
 * `/api/whatsapp/status`, `/health`, or socket payloads (stripping JID/device suffixes).
 */
export function extractConnectedUserPhone(payload: any): string | null {
  const raw =
    payload?.user ??
    payload?.whatsapp?.user ??
    payload?.account?.phone ??
    payload?.account?.id ??
    null;

  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const base = trimmed.split('@')[0].split(':')[0];
  const digits = base.replace(/\D/g, '');
  return digits.length > 0 ? digits : null;
}

/**
 * Formats a WhatsApp phone/JID into a user-friendly display string without
 * producing bare '+' for non-numeric labels.
 */
export function formatWhatsAppPhoneDisplay(rawNumber?: string | null): string {
  const clean = extractConnectedUserPhone({ user: rawNumber });
  if (!clean) return 'WhatsApp Owner';
  if (clean.length === 12 && clean.startsWith('91')) {
    return `+91 ${clean.slice(2, 7)} ${clean.slice(7)}`;
  }
  if (clean.length === 10) {
    return `+91 ${clean.slice(0, 5)} ${clean.slice(5)}`;
  }
  return `+${clean}`;
}

/**
 * Derives consistent connection status, connected user, and QR code from
 * backend payloads, preserving the known phone during connected polling and
 * clearing stale device info on confirmed disconnection.
 */
export function resolveWhatsAppConnectionState(
  payload: any,
  previousUser: string | null = null
): WhatsAppResolvedState {
  if (payload?.connected) {
    return {
      status: 'connected',
      connectedUser: extractConnectedUserPhone(payload) || previousUser,
      qrCode: null,
    };
  }

  if (payload?.qrCode) {
    return {
      status: 'qr_ready',
      connectedUser: null,
      qrCode: String(payload.qrCode),
    };
  }

  if (
    payload?.diagnostics?.last_disconnect_code === 401 ||
    payload?.diagnostics?.last_disconnect_reason === 'Logged out' ||
    payload?.status === 'logged_out'
  ) {
    return {
      status: 'logged_out',
      connectedUser: null,
      qrCode: null,
    };
  }

  if (
    (typeof payload?.diagnostics?.reconnect_attempts === 'number' &&
      payload.diagnostics.reconnect_attempts > 0) ||
    payload?.status === 'reconnecting'
  ) {
    return {
      status: 'reconnecting',
      connectedUser: null,
      qrCode: null,
    };
  }

  return {
    status: 'connecting',
    connectedUser: null,
    qrCode: null,
  };
}

export interface WhatsAppApiStatusResult {
  serverOnline: boolean;
  errorKind: WhatsAppErrorKind | null;
  errorMessage: string | null;
  httpStatus?: number;
  data?: any;
  health?: WhatsAppHealthProbeResult;
}

export interface WhatsAppStatusClientDeps {
  baseUrl: string;
  getAccessToken: () => Promise<string | null>;
  authFetch: (url: string, options?: RequestInit) => Promise<Response>;
  probeHealth: (baseUrl: string) => Promise<WhatsAppHealthProbeResult>;
}

function classifyHttpStatusError(
  status: number,
  health: WhatsAppHealthProbeResult
): WhatsAppApiStatusResult {
  if (!health.online) {
    return {
      serverOnline: false,
      errorKind: 'offline',
      errorMessage: health.error || 'WhatsApp Cloud Backend is unreachable.',
      httpStatus: status,
      health,
    };
  }

  if (status === 401) {
    return {
      serverOnline: true,
      errorKind: 'auth_required',
      errorMessage: 'Authentication required or session expired. Please log in again.',
      httpStatus: 401,
      health,
    };
  }

  if (status === 403) {
    return {
      serverOnline: true,
      errorKind: 'forbidden',
      errorMessage: 'Permission denied. Your account is not authorized for WhatsApp controls.',
      httpStatus: 403,
      health,
    };
  }

  return {
    serverOnline: true,
    errorKind: 'server_error',
    errorMessage:
      status >= 500
        ? `Backend server error (HTTP ${status}).`
        : `Unexpected backend response (HTTP ${status}).`,
    httpStatus: status,
    health,
  };
}

/**
 * Fetches `/api/whatsapp/status` with a Supabase Bearer token and falls back
 * to `/health` to determine server reachability independently of auth state.
 */
export async function fetchWhatsAppStatusWithHealth(
  deps: WhatsAppStatusClientDeps,
  signal?: AbortSignal
): Promise<WhatsAppApiStatusResult> {
  const { baseUrl, getAccessToken, authFetch, probeHealth } = deps;

  try {
    const token = await getAccessToken();
    if (!token) {
      const health = await probeHealth(baseUrl);
      return classifyHttpStatusError(401, health);
    }

    const res = await authFetch(`${baseUrl}/api/whatsapp/status`, {
      method: 'GET',
      signal,
    });

    if (res.ok) {
      const data = await res.json().catch(() => ({}));
      return {
        serverOnline: true,
        errorKind: null,
        errorMessage: null,
        httpStatus: res.status,
        data,
      };
    }

    const health = await probeHealth(baseUrl);
    return classifyHttpStatusError(res.status, health);
  } catch (err) {
    const health = await probeHealth(baseUrl);
    if (err instanceof Error && err.message.startsWith('Unauthorized:')) {
      return classifyHttpStatusError(401, health);
    }
    if (health.online) {
      return {
        serverOnline: true,
        errorKind: 'server_error',
        errorMessage: 'WhatsApp status request timed out or failed, but the backend server is online.',
        health,
      };
    }
    return {
      serverOnline: false,
      errorKind: 'offline',
      errorMessage: err instanceof Error ? err.message : 'WhatsApp Cloud Backend is unreachable.',
      health,
    };
  }
}

/**
 * Triggers `/api/whatsapp/connect` with a Supabase Bearer token and distinguishes
 * auth/permission/server errors from an offline backend via `/health`.
 */
export async function connectWhatsAppWithAuth(
  deps: WhatsAppStatusClientDeps,
  body?: Record<string, unknown>
): Promise<WhatsAppApiStatusResult> {
  const { baseUrl, getAccessToken, authFetch, probeHealth } = deps;

  try {
    const token = await getAccessToken();
    if (!token) {
      const health = await probeHealth(baseUrl);
      return classifyHttpStatusError(401, health);
    }

    const res = await authFetch(`${baseUrl}/api/whatsapp/connect`, {
      method: 'POST',
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });

    if (res.ok) {
      const data = await res.json().catch(() => ({}));
      return {
        serverOnline: true,
        errorKind: null,
        errorMessage: null,
        httpStatus: res.status,
        data,
      };
    }

    const health = await probeHealth(baseUrl);
    return classifyHttpStatusError(res.status, health);
  } catch (err) {
    const health = await probeHealth(baseUrl);
    if (err instanceof Error && err.message.startsWith('Unauthorized:')) {
      return classifyHttpStatusError(401, health);
    }
    if (health.online) {
      return {
        serverOnline: true,
        errorKind: 'server_error',
        errorMessage: 'Backend server error while connecting WhatsApp.',
        health,
      };
    }
    return {
      serverOnline: false,
      errorKind: 'offline',
      errorMessage: err instanceof Error ? err.message : 'WhatsApp Cloud Backend is unreachable.',
      health,
    };
  }
}
