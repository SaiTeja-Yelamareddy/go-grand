/**
 * Centralized API & WhatsApp Backend URL Resolver
 */
import { supabase } from './supabaseClient';

export const PRODUCTION_WHATSAPP_BACKEND_URL = 'https://go-grand.onrender.com';

export interface WhatsAppHealthProbeResult {
  online: boolean;
  status?: number;
  whatsappConnected?: boolean;
  user?: string | null;
  error?: string;
}

export async function getSupabaseAccessToken(): Promise<string | null> {
  try {
    const { data } = await supabase.auth.getSession();
    return data?.session?.access_token ?? null;
  } catch {
    return null;
  }
}

export async function probeWhatsAppBackendHealth(
  baseUrl: string = getWhatsAppBackendUrl(),
  timeoutMs = 12000
): Promise<WhatsAppHealthProbeResult> {
  const probeEndpoint = async (path: string): Promise<WhatsAppHealthProbeResult> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(`${baseUrl}${path}`, {
        method: 'GET',
        signal: controller.signal,
      });
      if (!res.ok) {
        return { online: false, status: res.status, error: `HTTP ${res.status}` };
      }
      const data = await res.json().catch(() => null);
      if (data && data.status === 'ok') {
        return {
          online: true,
          status: res.status,
          whatsappConnected: Boolean(data.whatsappConnected ?? data.whatsapp?.connected),
          user: data.user ?? data.whatsapp?.user ?? null,
        };
      }
      return { online: true, status: res.status };
    } catch (err) {
      return {
        online: false,
        error: err instanceof Error ? err.message : 'Health probe failed',
      };
    } finally {
      clearTimeout(timer);
    }
  };

  const primary = await probeEndpoint('/api/whatsapp/health');
  if (primary.online) return primary;

  const fallback = await probeEndpoint('/health');
  if (fallback.online) return fallback;

  return primary.error ? primary : fallback;
}

export function getWhatsAppBackendUrl(): string {
  const isProduction =
    typeof window !== 'undefined' &&
    window.location.hostname !== 'localhost' &&
    window.location.hostname !== '127.0.0.1';

  // 1. Explicit environment variable
  const rawEnv = import.meta.env.VITE_WHATSAPP_SERVER_URL;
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
  const isDevServer = Boolean(import.meta.env?.DEV) && !isProduction;
  let finalUrl = PRODUCTION_WHATSAPP_BACKEND_URL;
  if (isDevServer && !storedUrl) {
    // Route local Vite dev server requests through relative /api and /health proxy paths
    finalUrl = '';
  } else if (storedUrl) {
    finalUrl = storedUrl;
  } else if (envUrl && envUrl.startsWith('http')) {
    finalUrl = envUrl;
  } else if (!isProduction) {
    finalUrl = 'http://localhost:5000';
  } else {
    finalUrl = PRODUCTION_WHATSAPP_BACKEND_URL;
  }

  // Debug logging
  console.log(`[WHATSAPP CONFIG] Backend URL: ${finalUrl || '(vite-dev-proxy)'}`);
  console.log(`[WHATSAPP CONFIG] Environment URL: ${envUrl || '(none)'}`);
  console.log(`[WHATSAPP CONFIG] Stored URL: ${storedUrl || '(none)'}`);
  console.log(`[WHATSAPP CONFIG] Final URL: ${finalUrl}`);

  return finalUrl;
}

let lastPrewarmAt = 0;
const PREWARM_COOLDOWN_MS = 30_000;

/**
 * Fires a lightweight, unauthenticated GET /health ping when a login screen mounts
 * so Render starts waking up while the user enters credentials.
 */
export function prewarmRenderServer(): void {
  if (typeof fetch === 'undefined') return;
  const now = Date.now();
  if (now - lastPrewarmAt < PREWARM_COOLDOWN_MS) return;
  lastPrewarmAt = now;

  const baseUrl = getWhatsAppBackendUrl();
  fetch(`${baseUrl}/health`, { method: 'GET' }).catch(() => {});
}
