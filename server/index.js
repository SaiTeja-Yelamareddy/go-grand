import express from 'express';
import cors from 'cors';
import http from 'http';
import { Server as SocketIOServer } from 'socket.io';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import { createClient } from '@supabase/supabase-js';
import { generateInvoicePDF } from './pdfGenerator.js';
import {
  createCorsOptions,
  parseAllowedOrigins,
  createAuthMiddleware,
  registerAuthRoutes,
  validateServerAuthConfiguration,
  resolveWhatsAppSessionId,
} from './authMiddleware.js';
import {
  getDatabaseUsageMetrics,
  createDatabaseBackup,
  listBackups,
  getBackupSummary,
  initBackupScheduler,
} from './backupService.js';
import { getTenancyConfig, getWebhookConfig } from './whatsapp/config.js';
import { createSupabaseWhatsAppStore } from './whatsapp/supabase-storage.js';
import { createWebhookHandler } from './whatsapp/webhook.js';
import { createSessionManager } from './whatsapp/whatsapp.js';
import { registerWhatsAppRoutes } from './whatsapp/routes.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

dotenv.config({ path: path.join(__dirname, '../.env') });
dotenv.config({ path: path.join(__dirname, '.env') });

const PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 5000;

const SUPABASE_URL = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
let WHATSAPP_SESSION_ID;
try {
  WHATSAPP_SESSION_ID = resolveWhatsAppSessionId(process.env.WHATSAPP_SESSION_ID, process.env.NODE_ENV);
} catch (sessionErr) {
  console.error(`❌ [WHATSAPP SESSION CONFIG] ${sessionErr.message}`);
  process.exit(1);
}

if (!SUPABASE_URL || !SUPABASE_KEY) {
  console.error('❌ [WHATSAPP SUPABASE PERSISTENCE] Missing SUPABASE_URL or server SUPABASE_KEY (SUPABASE_SERVICE_ROLE_KEY) environment variables.');
  process.exit(1);
}

console.log(`🌐 [WHATSAPP SUPABASE PERSISTENCE] Initializing Supabase client (${SUPABASE_URL}) for session: '${WHATSAPP_SESSION_ID}'`);
const supabase = createClient(SUPABASE_URL, SUPABASE_KEY, {
  auth: {
    persistSession: false,
  },
});

const tenancy = getTenancyConfig(WHATSAPP_SESSION_ID);
const webhookConfig = getWebhookConfig();

const allowedOrigins = parseAllowedOrigins(
  process.env.CORS_ALLOWED_ORIGINS || process.env.ALLOWED_ORIGINS || process.env.FRONTEND_URL,
  process.env.NODE_ENV
);
try {
  validateServerAuthConfiguration({
    supabaseUrl: SUPABASE_URL,
    supabaseKey: SUPABASE_KEY,
    supabase,
    nodeEnv: process.env.NODE_ENV,
    allowedOrigins,
  });
} catch (configErr) {
  console.error(`❌ [AUTH CONFIG] ${configErr.message}`);
  process.exit(1);
}

const app = express();

// Security Headers Middleware
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-XSS-Protection', '1; mode=block');
  res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  next();
});

const corsOptions = createCorsOptions({ allowedOrigins, nodeEnv: process.env.NODE_ENV });
app.use(cors(corsOptions));
app.options('*', cors(corsOptions));
app.use(express.json({ limit: '10mb' }));

const server = http.createServer(app);
const io = new SocketIOServer(server, {
  cors: corsOptions,
});

// Authorization Middleware for Protected WhatsApp & Owner Endpoints (Fail-Closed)
const API_SECRET = process.env.WHATSAPP_API_SECRET;
const { requireApiAuth, requireOwnerAuth, authenticateSocket } = createAuthMiddleware({
  supabase,
  apiSecret: API_SECRET,
});
io.use(authenticateSocket);

// Owner & Staff Supabase Auth routes (unchanged Go Grand core authentication)
registerAuthRoutes(app, {
  supabase,
  createAuthClient: () =>
    createClient(SUPABASE_URL, SUPABASE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
    }),
});

// New primary WhatsApp backend derived from expressjs-baileys (Baileys v7 + Supabase PostgreSQL)
const waStore = createSupabaseWhatsAppStore(supabase);
const webhookHandler = createWebhookHandler(waStore, webhookConfig);
const sessionManager = createSessionManager({
  store: waStore,
  webhookHandler,
  onSessionCreated: (session) => {
    if (session.id !== tenancy.defaultSession && tenancy.mode === 'single') return;
    session.on('qr', (payload) => {
      if (payload?.qrCode) {
        io.emit('qr', { qrCode: payload.qrCode });
      }
    });
    session.on('status', (payload) => {
      io.emit('status', payload);
    });
  },
});

registerWhatsAppRoutes(app, {
  tenancy,
  store: waStore,
  sessionManager,
  requireApiAuth,
  requireOwnerAuth,
  generateInvoicePDF,
});

// Database Usage Monitoring & Automated Backup Endpoints (Owner-Only)
app.get('/api/database/usage', requireOwnerAuth, async (_req, res) => {
  const metrics = await getDatabaseUsageMetrics(supabase);
  res.json(metrics);
});

app.post('/api/database/backup', requireOwnerAuth, async (_req, res) => {
  console.log('📡 [/api/database/backup] Manual database backup requested by Owner.');
  const backupResult = await createDatabaseBackup(supabase);
  res.json(backupResult);
});

app.get('/api/database/backups', requireOwnerAuth, (_req, res) => {
  const backups = listBackups();
  res.json({
    success: true,
    count: backups.length,
    backups,
    summary: getBackupSummary(),
  });
});

// Socket.IO Supervisor real-time QR & connection status bridge
io.on('connection', (socket) => {
  const wa = sessionManager.getOrCreateSession(tenancy.defaultSession);
  const current = wa.getStatus();
  socket.emit('status', current);
  if (current.qrCode) {
    socket.emit('qr', { qrCode: current.qrCode });
  }

  socket.on('request_qr', () => {
    const activeWa = sessionManager.getOrCreateSession(tenancy.defaultSession);
    const s = activeWa.getStatus();
    if (s.connected) {
      socket.emit('status', s);
      return;
    }
    if (s.qrCode) {
      socket.emit('qr', { qrCode: s.qrCode });
      socket.emit('status', s);
      return;
    }
    activeWa.stopped = false;
    activeWa.connect(false).catch((err) => {
      console.error(`[SOCKET] request_qr connect failed:`, err?.message || err);
    });
  });
});

let dispatcherHandle = { stop() {} };

server.listen(PORT, '0.0.0.0', async () => {
  console.log(`🚀 Go Grand Server running on port ${PORT} (session=${tenancy.defaultSession}, mode=${tenancy.mode})`);
  initBackupScheduler(supabase);
  await sessionManager.restoreSessions(tenancy).catch((err) => {
    console.error('❌ [WHATSAPP] Session restore error:', err?.message || err);
  });
  if (webhookConfig.enabled) {
    dispatcherHandle = webhookHandler.startDispatcher();
  }
});

let isShuttingDown = false;
async function handleGracefulShutdown(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(`🛑 [SHUTDOWN] Received ${signal}. Flushing WhatsApp auth state and closing sockets...`);
  try {
    dispatcherHandle.stop();
  } catch {}
  await sessionManager.stopAllSessions().catch(() => {});
  server.close(() => {
    console.log('🛑 [SHUTDOWN] HTTP server closed cleanly.');
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 5000);
}

process.on('SIGTERM', () => handleGracefulShutdown('SIGTERM'));
process.on('SIGINT', () => handleGracefulShutdown('SIGINT'));
