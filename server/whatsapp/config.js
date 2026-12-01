import { SESSION_NAME_RE } from './session.js';

const truthy = (value) => ['true', '1', 'yes'].includes(value?.trim().toLowerCase() ?? '');

export function isValidCountryCode(value) {
  return /^\d{1,4}$/.test(value);
}

export function getWebhookConfig() {
  if (!truthy(process.env.WA_WEBHOOK_ENABLED)) {
    return { enabled: false };
  }
  const url = process.env.WA_WEBHOOK_URL?.trim();
  const secret = process.env.WA_WEBHOOK_SECRET?.trim();
  if (!url) {
    throw new Error('WA_WEBHOOK_URL is required when webhooks are enabled');
  }
  try {
    const parsed = new URL(url);
    if (!['http:', 'https:'].includes(parsed.protocol)) {
      throw new Error('Invalid protocol');
    }
  } catch {
    throw new Error('WA_WEBHOOK_URL must be a valid http/https URL');
  }
  if (!secret) {
    throw new Error('WA_WEBHOOK_SECRET is required when webhooks are enabled');
  }

  const positiveInteger = (name, fallback) => {
    const raw = process.env[name];
    if (raw === undefined || raw.trim() === '') return fallback;
    const value = Number(raw);
    if (!Number.isInteger(value) || value <= 0) {
      throw new Error(`${name} must be a positive integer`);
    }
    return value;
  };

  return {
    enabled: true,
    url,
    secret,
    timeoutMs: positiveInteger('WA_WEBHOOK_TIMEOUT_MS', 10000),
    maxAttempts: positiveInteger('WA_WEBHOOK_MAX_ATTEMPTS', 8),
    includeGroups: truthy(process.env.WA_WEBHOOK_INCLUDE_GROUPS),
    includeFromMe: truthy(process.env.WA_WEBHOOK_INCLUDE_FROM_ME),
    processAppend: process.env.WA_WEBHOOK_PROCESS_APPEND === undefined || truthy(process.env.WA_WEBHOOK_PROCESS_APPEND),
  };
}

export function getTenancyConfig(defaultSessionOverride) {
  const rawMode = process.env.WA_MODE?.trim().toLowerCase();
  const mode = rawMode === 'multi' ? 'multi' : 'single';
  const defaultSession =
    process.env.WA_DEFAULT_SESSION?.trim() ||
    (typeof defaultSessionOverride === 'string' && defaultSessionOverride.trim()) ||
    'go-grand-session';
  const defaultCountryCode = process.env.WA_DEFAULT_COUNTRY_CODE?.trim() || '91';

  if (!SESSION_NAME_RE.test(defaultSession)) {
    throw new Error('WA_DEFAULT_SESSION / WHATSAPP_SESSION_ID is invalid (letters/numbers/-/_, max 32 characters)');
  }

  if (!isValidCountryCode(defaultCountryCode)) {
    throw new Error('WA_DEFAULT_COUNTRY_CODE is invalid (digits only, length 1-4)');
  }

  return { mode, defaultSession, defaultCountryCode };
}

