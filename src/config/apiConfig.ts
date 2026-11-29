/**
 * Centralized API & WhatsApp Backend URL Resolver
 */

export const PRODUCTION_WHATSAPP_BACKEND_URL = 'https://go-grand.onrender.com';
export const WHATSAPP_STATUS_TIMEOUT_MS = 25000;

export interface BackendHealthProbeResult {
  online: boolean;
  statusCode?: number;
  whatsappConnected?: boolean;
  user?: string | null;
  error?: string;
}

export async function probeWhatsAppBackendHealth(
  backendUrl: string,
  timeoutMs = WHATSAPP_STATUS_TIMEOUT_MS,
  fetchImpl: typeof fetch = fetch
): Promise<BackendHealthProbeResult> {
  const base = backendUrl.trim().replace(/\/+$/, '');
  const tryEndpoint = async (path: string): Promise<BackendHealthProbeResult | null> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl(`${base}${path}`, {
        method: 'GET',
        signal: controller.signal,
      });
      if (!res.ok) {
        return { online: false, statusCode: res.status, error: `HTTP ${res.status}` };
      }
      const data = await res.json().catch(() => null);
      const isHealthy = Boolean(data && (data.status === 'ok' || data.ok === true));
      if (!isHealthy) {
        return { online: false, statusCode: res.status, error: 'Invalid health payload' };
      }
      return {
        online: true,
        statusCode: res.status,
        whatsappConnected: Boolean(data.whatsappConnected ?? data.whatsapp?.connected),
        user: typeof data.user === 'string' ? data.user : data.whatsapp?.user || null,
      };
    } catch (err: any) {
      return { online: false, error: err?.message || 'Network request failed' };
    } finally {
      clearTimeout(timer);
    }
  };

  const primary = await tryEndpoint('/api/whatsapp/health');
  if (primary?.online) return primary;

  const fallback = await tryEndpoint('/health');
  if (fallback?.online) return fallback;

  return primary || fallback || { online: false, error: 'Health probe failed' };
}

export function getWhatsAppBackendUrl(): string {
  const isProduction =
    typeof window !== 'undefined' &&
    window.location.hostname !== 'localhost' &&
    window.location.hostname !== '127.0.0.1';

  // 1. Explicit environment variable
  const rawEnv = (import.meta as { env?: Record<string, string | undefined> })?.env?.VITE_WHATSAPP_SERVER_URL;
  let envUrl = typeof rawEnv === 'string' ? rawEnv.trim().replace(/\/+$/, '') : '';

  // In production, sanitize accidental localhost or obsolete domains in envUrl
  if (isProduction && (envUrl.includes('localhost') || envUrl.includes('127.0.0.1') || envUrl === 'https://go-grand-whatsapp.onrender.com')) {
    envUrl = PRODUCTION_WHATSAPP_BACKEND_URL;
  }

  // 2. Local storage override (allows owner to configure/change live cloud backend URL directly in the UI if needed)
  let storedUrl = '';
  try {
    const rawStored = localStorage.getItem('go-grand-whatsapp-server-url');
    if (rawStored && typeof rawStored === 'string') {
      const candidate = rawStored.trim().replace(/\/+$/, '');
      // If stored value is localhost or old wrong Render URL, clear it so it doesn't override production
      if (
        candidate === 'http://localhost:5000' ||
        candidate === 'http://127.0.0.1:5000' ||
        candidate === 'https://go-grand-whatsapp.onrender.com' ||
        (isProduction && (candidate.includes('localhost') || candidate.includes('127.0.0.1')))
      ) {
        localStorage.removeItem('go-grand-whatsapp-server-url');
      } else if (candidate.startsWith('http')) {
        storedUrl = candidate;
      }
    }
  } catch {
    // ignore
  }

  // Determine final URL based on resolution priority:
  let finalUrl = PRODUCTION_WHATSAPP_BACKEND_URL;
  if (storedUrl) {
    finalUrl = storedUrl;
  } else if (envUrl && envUrl.startsWith('http')) {
    finalUrl = envUrl;
  } else if (!isProduction) {
    finalUrl = 'http://localhost:5000';
  } else {
    finalUrl = PRODUCTION_WHATSAPP_BACKEND_URL;
  }

  // Debug logging
  console.log(`[WHATSAPP CONFIG] Backend URL: ${finalUrl}`);
  console.log(`[WHATSAPP CONFIG] Environment URL: ${envUrl || '(none)'}`);
  console.log(`[WHATSAPP CONFIG] Stored URL: ${storedUrl || '(none)'}`);
  console.log(`[WHATSAPP CONFIG] Final URL: ${finalUrl}`);

  return finalUrl;
}
