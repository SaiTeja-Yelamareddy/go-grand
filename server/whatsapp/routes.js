import express from 'express';
import QRCode from 'qrcode';
import { beginIdempotentRequest, completeIdempotentRequest, computeRequestHash, failIdempotentRequest } from './idempotency.js';
import { isValidCountryCode } from './config.js';
import { SESSION_NAME_RE } from './session.js';
import { normalizePhone, parseMediaAttachment } from './utils.js';

/**
 * Registers BOTH:
 * 1. ExpressJS-Baileys REST routes (`/status`, `/qr`, `/check-number`, `/send-message`, `/send-media`, `/restart-socket`, `/restart`, `/logout`, `/sessions`)
 * 2. Go Grand Supervisor & Invoice compatibility endpoints (`/health`, `/api/whatsapp/*`)
 * all backed by the single primary WhatsAppSession manager.
 */
export function registerWhatsAppRoutes(
  app,
  {
    tenancy,
    store,
    sessionManager,
    requireApiAuth,
    requireOwnerAuth,
    generateInvoicePDF,
  }
) {
  const getQrPath = (wa) => (tenancy.mode === 'multi' ? `/${wa.id}/qr` : '/qr');

  const resolveCountryCode = (value) => {
    if (value === undefined) return tenancy.defaultCountryCode;
    if (typeof value !== 'string') return null;
    const normalized = value.trim();
    return isValidCountryCode(normalized) ? normalized : null;
  };

  const formatPrimaryStatusPayload = (wa) => {
    const s = wa.getStatus();
    return {
      connected: s.connected,
      status: s.status,
      user: s.user,
      account: s.account || null,
      qrCode: s.qrCode,
      isConnecting: s.isConnecting,
      sessionPersistence: 'supabase',
      sessionId: wa.id,
      diagnostics: wa.getDiagnostics(),
    };
  };

  // Public health check endpoints (zero secrets exposed)
  app.get('/health', (_req, res) => {
    const wa = sessionManager.getSessionIfExists(tenancy.defaultSession);
    const s = wa ? wa.getStatus() : { connected: false, status: 'disconnected', user: null };
    res.json({
      status: 'ok',
      service: 'go-grand-whatsapp-server',
      sessionId: tenancy.defaultSession,
      whatsapp: {
        connected: s.connected,
        status: s.status,
        authenticated: Boolean(s.connected && s.user),
        user: s.user,
      },
      uptime: Math.floor(process.uptime()),
      timestamp: new Date().toISOString(),
    });
  });

  app.get('/api/whatsapp/health', async (_req, res) => {
    const wa = sessionManager.getSessionIfExists(tenancy.defaultSession);
    const s = wa ? wa.getStatus() : { connected: false, status: 'disconnected', user: null };
    const persistedAuthDiag = wa?.authHandle?.getDiagnostics
      ? await wa.authHandle.getDiagnostics().catch((err) => ({ diagnostic_error: err.message }))
      : store.getDiagnosticsSummary();

    res.json({
      status: 'ok',
      service: 'go-grand-whatsapp-server',
      sessionPersistence: 'supabase',
      sessionId: tenancy.defaultSession,
      whatsappConnected: s.connected,
      user: s.user,
      uptime: Math.floor(process.uptime()),
      timestamp: new Date().toISOString(),
      diagnostics: {
        ...(wa ? wa.getDiagnostics() : store.getDiagnosticsSummary()),
        persisted_auth: persistedAuthDiag,
      },
    });
  });

  // --------------------------------------------------------------------------
  // Go Grand Supervisor & Frontend API Contract (/api/whatsapp/*)
  // --------------------------------------------------------------------------
  app.get('/api/whatsapp/status', requireApiAuth, async (req, res) => {
    const wa = sessionManager.getOrCreateSession(tenancy.defaultSession);
    const payload = formatPrimaryStatusPayload(wa);
    if (req.query.diagnostics === 'true' && wa.authHandle?.getDiagnostics) {
      payload.diagnostics.persisted_auth = await wa.authHandle
        .getDiagnostics()
        .catch((err) => ({ diagnostic_error: err.message }));
    }
    res.json(payload);
  });

  app.post('/api/whatsapp/connect', requireApiAuth, async (req, res) => {
    const wa = sessionManager.getOrCreateSession(tenancy.defaultSession);
    const force = Boolean(req.body?.force);
    wa.stopped = false;
    await wa.connect(force).catch((err) => {
      console.error(`[${wa.id}] /api/whatsapp/connect error:`, err?.message || err);
    });
    res.json(formatPrimaryStatusPayload(wa));
  });

  app.post('/api/whatsapp/restart-socket', requireApiAuth, async (_req, res) => {
    const wa = sessionManager.getOrCreateSession(tenancy.defaultSession);
    wa.restartSocket();
    res.json({
      success: true,
      message: 'WhatsApp WebSocket restarted; reconnecting automatically with persisted Supabase credentials.',
    });
  });

  app.post('/api/whatsapp/logout', requireApiAuth, async (_req, res) => {
    try {
      const wa = sessionManager.getOrCreateSession(tenancy.defaultSession);
      await wa.logout();
      sessionManager.removeSession(wa.id);
      const fresh = sessionManager.getOrCreateSession(tenancy.defaultSession);
      res.json({ success: true, message: 'Logged out successfully', sessionId: fresh.id });
    } catch (err) {
      res.status(500).json({ success: false, error: err?.message || 'Logout failed' });
    }
  });

  app.get('/api/whatsapp/diagnostic', requireOwnerAuth, async (_req, res) => {
    try {
      const wa = sessionManager.getSessionIfExists(tenancy.defaultSession);
      const persistedAuth = wa?.authHandle?.getDiagnostics
        ? await wa.authHandle.getDiagnostics()
        : { ...store.getDiagnosticsSummary(), session_exists: false };
      res.json({
        success: true,
        backend_online: true,
        session_id: tenancy.defaultSession,
        session_persistence: 'supabase',
        persisted_auth: persistedAuth,
        socket: {
          state: wa ? wa.status : 'disconnected',
          authenticated: Boolean(wa && wa.status === 'connected' && wa.getConnectedPhoneNumber()),
          last_connected_at: wa?.lastConnectedAt || null,
        },
      });
    } catch (err) {
      res.status(503).json({
        success: false,
        backend_online: true,
        session_persistence: 'supabase',
        error: 'WhatsApp persistence diagnostic unavailable',
      });
    }
  });

  app.get('/api/whatsapp/messages/recent', requireApiAuth, (_req, res) => {
    const wa = sessionManager.getSessionIfExists(tenancy.defaultSession);
    res.json({
      success: true,
      sessionId: tenancy.defaultSession,
      messages: wa ? wa.getRecentIncomingMessages() : [],
    });
  });

  app.get('/api/whatsapp/queue/status', requireApiAuth, (_req, res) => {
    const wa = sessionManager.getSessionIfExists(tenancy.defaultSession);
    const s = wa ? wa.getStatus() : { connected: false };
    res.json({
      success: true,
      whatsappConnected: s.connected,
      deliveryStateReady: true,
      queueLength: 0,
      uncertainCount: 0,
    });
  });

  const handleGoGrandSend = async ({ req, res, buildContent, normalizeInput }) => {
    const wa = sessionManager.getOrCreateSession(tenancy.defaultSession);
    if (wa.getStatus().status !== 'connected') {
      return res.status(503).json({
        success: false,
        status: 'disconnected',
        whatsappConnected: false,
        error: 'Your message was not sent because WhatsApp is disconnected. Reconnect and try again.',
      });
    }

    const { phoneNumber, idempotencyKey } = req.body || {};
    const normalized = normalizePhone(phoneNumber, tenancy.defaultCountryCode);
    if (!normalized) {
      return res.status(400).json({
        success: false,
        status: 'failed',
        error: 'Valid recipient phone number is required.',
      });
    }

    if (idempotencyKey !== undefined && (typeof idempotencyKey !== 'string' || !idempotencyKey.trim())) {
      return res.status(400).json({ success: false, status: 'failed', error: 'Invalid idempotencyKey.' });
    }

    if (idempotencyKey) {
      const check = beginIdempotentRequest(
        store,
        wa.id,
        idempotencyKey,
        computeRequestHash(normalizeInput(normalized))
      );
      if (check.action === 'replay') {
        return res.json({ ...JSON.parse(check.responseBody), duplicate: true });
      }
      if (check.action === 'in_flight') {
        return res.status(409).json({
          success: false,
          status: 'unconfirmed',
          error: 'A message request with this key is already in progress.',
        });
      }
      if (check.action === 'mismatch') {
        return res.status(422).json({
          success: false,
          status: 'failed',
          error: 'idempotencyKey was already used with different message content.',
        });
      }
    }

    try {
      const content = await buildContent(normalized);
      if (!content) {
        if (idempotencyKey) {
          failIdempotentRequest(store, wa.id, idempotencyKey, JSON.stringify({ success: false, error: 'Empty payload' }));
        }
        return res.status(500).json({
          success: false,
          status: 'server_error',
          error: 'Failed preparing WhatsApp message payload.',
        });
      }

      const { messageId } = await wa.sendContentMessage(normalized, content);
      const body = {
        success: true,
        status: 'sent',
        messageId,
        recipient: normalized,
      };
      if (idempotencyKey) {
        completeIdempotentRequest(store, wa.id, idempotencyKey, JSON.stringify(body), messageId);
      }
      return res.json(body);
    } catch (err) {
      const msg = err?.message || 'Send failed';
      const body =
        msg === 'not connected'
          ? {
              success: false,
              status: 'disconnected',
              whatsappConnected: false,
              error: 'Your message was not sent because WhatsApp is disconnected. Reconnect and try again.',
            }
          : msg === 'number not registered on WhatsApp'
          ? {
              success: false,
              status: 'failed',
              error: 'This phone number is not registered on WhatsApp.',
            }
          : {
              success: false,
              status: 'server_error',
              error: 'The messaging server could not complete your request. Please try again later.',
            };

      if (idempotencyKey) {
        failIdempotentRequest(store, wa.id, idempotencyKey, JSON.stringify(body));
      }

      if (msg === 'not connected') return res.status(503).json(body);
      if (msg === 'number not registered on WhatsApp') return res.status(400).json(body);
      return res.status(500).json(body);
    }
  };

  app.post('/api/whatsapp/send-invoice', requireApiAuth, async (req, res) => {
    const { phoneNumber, message } = req.body || {};
    if (!phoneNumber || typeof message !== 'string' || !message.trim()) {
      return res.status(400).json({ success: false, error: 'Phone number and message text are required.' });
    }
    return handleGoGrandSend({
      req,
      res,
      normalizeInput: (phone) => ({ type: 'text', phone, message }),
      buildContent: async () => ({ text: message }),
    });
  });

  app.post('/api/whatsapp/send-vehicle-ready-qr', requireApiAuth, async (req, res) => {
    const { job, phoneNumber, upiId, textMessage } = req.body || {};
    if (!job || !phoneNumber) {
      return res.status(400).json({ success: false, error: 'Job details and phone number are required.' });
    }
    const priceNum = parseFloat(String(job.price || '0').replace(/[^0-9.]/g, '')) || 0;
    const discountNum = parseFloat(String(job.discount || '0').replace(/[^0-9.]/g, '')) || 0;
    const finalAmount = Math.max(0, priceNum - discountNum).toFixed(2);
    const targetUpiId = (upiId || '').trim();

    return handleGoGrandSend({
      req,
      res,
      normalizeInput: (phone) => ({ type: 'ready_qr', phone, textMessage, finalAmount, targetUpiId }),
      buildContent: async () => {
        if (targetUpiId && parseFloat(finalAmount) > 0) {
          try {
            const payeeName = encodeURIComponent('GO GRAND Car Wash and Detailing');
            const vehNo = String(job.vehicleNumber || 'Vehicle').toUpperCase().replace(/[^A-Z0-9]/g, '');
            const note = encodeURIComponent(`GO GRAND Bill - ${vehNo}`);
            const upiUri = `upi://pay?pa=${targetUpiId}&pn=${payeeName}&am=${finalAmount}&cu=INR&tn=${note}`;
            const qrPngBuffer = await QRCode.toBuffer(upiUri, {
              type: 'png',
              width: 600,
              margin: 2,
              color: { dark: '#000000', light: '#FFFFFF' },
            });
            return { image: qrPngBuffer, caption: textMessage || '', mimetype: 'image/png' };
          } catch (qrErr) {
            console.warn('UPI QR Buffer generation fallback:', qrErr?.message || qrErr);
          }
        }
        return { text: textMessage || '' };
      },
    });
  });

  app.get('/api/whatsapp/invoice-pdf', requireApiAuth, async (req, res) => {
    try {
      const jobData = {
        id: req.query.id || Date.now().toString(),
        vehicleNumber: req.query.vehicleNumber || 'VEHICLE',
        vehicleName: req.query.vehicleName || 'Standard Car',
        customerName: req.query.customerName || 'Valued Customer',
        phoneNumber: req.query.phoneNumber || '',
        price: req.query.price || '0',
        services: req.query.services ? String(req.query.services).split(',') : ['Car Wash & Detailing'],
        createdAt: req.query.createdAt || new Date().toISOString(),
      };
      const pdfBuffer = await generateInvoicePDF(jobData);
      const vehNo = String(jobData.vehicleNumber || 'Vehicle').toUpperCase();
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `inline; filename="Invoice_${vehNo}_GoGrand.pdf"`);
      res.send(pdfBuffer);
    } catch (err) {
      res.status(500).send('Error generating PDF invoice');
    }
  });

  app.post('/api/whatsapp/send-invoice-pdf', requireApiAuth, async (req, res) => {
    const { job, phoneNumber, textMessage } = req.body || {};
    if (!job || !phoneNumber) {
      return res.status(400).json({ success: false, error: 'Job details and phone number are required.' });
    }
    const vehNo = String(job.vehicleNumber || 'Vehicle').toUpperCase();
    const fileName = `Invoice_${vehNo}_GoGrand.pdf`;
    return handleGoGrandSend({
      req,
      res,
      normalizeInput: (phone) => ({ type: 'pdf', phone, fileName, textMessage, jobId: job.id }),
      buildContent: async () => {
        const pdfBuffer = await generateInvoicePDF(job);
        if (!pdfBuffer) return null;
        return {
          document: pdfBuffer,
          mimetype: 'application/pdf',
          fileName,
          caption: textMessage || '',
        };
      },
    });
  });

  app.post('/api/whatsapp/send-promotional', requireApiAuth, async (req, res) => {
    const { phoneNumber, message } = req.body || {};
    if (!phoneNumber || typeof message !== 'string' || !message.trim()) {
      return res.status(400).json({ success: false, error: 'Phone number and message text are required.' });
    }
    return handleGoGrandSend({
      req,
      res,
      normalizeInput: (phone) => ({ type: 'promo', phone, message }),
      buildContent: async () => ({ text: message }),
    });
  });

  // Trigger compatibility endpoints mapped cleanly onto the single session
  app.post('/api/whatsapp/trigger/vehicle-received', requireApiAuth, (req, res) => {
    req.body = {
      phoneNumber: req.body?.phoneNumber,
      message: req.body?.textMessage || '',
      idempotencyKey: req.body?.idempotencyKey || (req.body?.job?.id ? `recv_${req.body.job.id}` : undefined),
    };
    return handleGoGrandSend({
      req,
      res,
      normalizeInput: (phone) => ({ type: 'trigger_recv', phone, message: req.body.message }),
      buildContent: async () => ({ text: req.body.message }),
    });
  });

  app.post('/api/whatsapp/trigger/vehicle-ready', requireApiAuth, (req, res) => {
    const job = req.body?.job;
    if (!job || !req.body?.phoneNumber) {
      return res.status(400).json({ success: false, error: 'Job and phoneNumber are required' });
    }
    req.body.idempotencyKey = req.body.idempotencyKey || (job?.id ? `ready_${job.id}` : undefined);
    return handleGoGrandSend({
      req,
      res,
      normalizeInput: (phone) => ({ type: 'trigger_ready', phone, textMessage: req.body?.textMessage }),
      buildContent: async () => ({ text: req.body?.textMessage || '' }),
    });
  });

  app.post('/api/whatsapp/trigger/whatsapp-bill', requireApiAuth, (req, res) => {
    const job = req.body?.job;
    if (!job || !req.body?.phoneNumber) {
      return res.status(400).json({ success: false, error: 'Job and phoneNumber are required' });
    }
    const vehNo = String(job.vehicleNumber || 'Vehicle').toUpperCase();
    const fileName = `Invoice_${vehNo}_GoGrand.pdf`;
    req.body.idempotencyKey = req.body.idempotencyKey || (job?.id ? `bill_${job.id}` : undefined);
    return handleGoGrandSend({
      req,
      res,
      normalizeInput: (phone) => ({ type: 'trigger_bill', phone, fileName, textMessage: req.body?.textMessage }),
      buildContent: async () => {
        const pdfBuffer = await generateInvoicePDF(job);
        return pdfBuffer ? { document: pdfBuffer, mimetype: 'application/pdf', fileName, caption: req.body?.textMessage || '' } : null;
      },
    });
  });

  // --------------------------------------------------------------------------
  // ExpressJS-Baileys Reference REST API Routes (/status, /qr, /send-message, /send-media, /restart-socket, /restart, /logout, /check-number)
  // --------------------------------------------------------------------------
  if (tenancy.mode === 'multi') {
    app.get('/sessions', requireApiAuth, (_req, res) => {
      res.json(sessionManager.getSessions().map((s) => s.getStatus()));
    });
  } else {
    app.all('/sessions', requireApiAuth, (_req, res) => {
      res.status(404).json({ error: 'the /sessions endpoint is only available when WA_MODE=multi' });
    });
  }

  const router = express.Router({ mergeParams: true });

  router.use((req, res, next) => {
    const id = tenancy.mode === 'multi' ? req.params.session : tenancy.defaultSession;
    if (tenancy.mode === 'multi' && !SESSION_NAME_RE.test(id)) {
      return res.status(400).json({ error: 'invalid session name (letters/numbers/-/_, max 32 characters)' });
    }
    res.locals.sessionId = id;
    next();
  });

  const getSession = (res) => sessionManager.getOrCreateSession(res.locals.sessionId);

  router.get('/status', requireApiAuth, (_req, res) => {
    res.json(getSession(res).getStatus());
  });

  router.get('/qr', requireApiAuth, async (_req, res) => {
    const wa = getSession(res);
    if (wa.getStatus().status === 'connected') {
      return res.json({ message: 'already connected', user: wa.getConnectedPhoneNumber() });
    }
    const qr = wa.getQR();
    if (!qr) {
      return res.status(404).json({ message: 'QR is not available yet, try again in a few seconds' });
    }
    const dataUrl = await QRCode.toDataURL(qr);
    res.setHeader('Content-Type', 'text/html');
    res.send(`
      <html>
        <head><meta http-equiv="refresh" content="20"></head>
        <body style="display:flex;flex-direction:column;align-items:center;font-family:sans-serif">
          <img src="${dataUrl}" width="300" height="300" />
        </body>
      </html>
    `);
  });

  router.get('/check-number', requireApiAuth, async (req, res) => {
    const countryCode = resolveCountryCode(req.query.countryCode);
    if (!countryCode) {
      return res.status(400).json({ error: 'invalid countryCode query parameter' });
    }
    const normalized = normalizePhone(req.query.phone, countryCode);
    if (!normalized) {
      return res.status(400).json({ error: 'the phone query parameter must be a valid phone number' });
    }
    const wa = getSession(res);
    try {
      const result = await wa.checkNumber(normalized);
      res.json({ phone: normalized, exists: result.exists });
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'failed';
      if (msg === 'not connected') {
        return res.status(400).json({ error: `WhatsApp is not connected yet, scan the QR first at ${getQrPath(wa)}` });
      }
      res.status(500).json({ error: 'failed to check the phone number' });
    }
  });

  router.post('/send-message', requireApiAuth, async (req, res) => {
    const { phone, message, countryCode, idempotencyKey } = req.body ?? {};
    if (typeof message !== 'string' || !message.trim()) {
      return res.status(400).json({ error: 'phone and message are required' });
    }
    const effectiveCountryCode = resolveCountryCode(countryCode);
    if (!effectiveCountryCode) {
      return res.status(400).json({ error: 'invalid countryCode' });
    }
    const normalized = normalizePhone(phone, effectiveCountryCode);
    if (!normalized) {
      return res.status(400).json({ error: 'invalid phone number' });
    }
    if (idempotencyKey !== undefined && (typeof idempotencyKey !== 'string' || idempotencyKey.length < 1 || idempotencyKey.length > 255)) {
      return res.status(400).json({ error: 'idempotencyKey must be a string between 1 and 255 characters' });
    }
    const sessionId = res.locals.sessionId;
    if (idempotencyKey) {
      const check = beginIdempotentRequest(store, sessionId, idempotencyKey, computeRequestHash({ phone: normalized, message }));
      if (check.action === 'replay') return res.json({ ...JSON.parse(check.responseBody), duplicate: true });
      if (check.action === 'in_flight') return res.status(409).json({ error: 'a request with this idempotencyKey is still processing' });
      if (check.action === 'mismatch') return res.status(422).json({ error: 'idempotencyKey was already used with a different request' });
    }

    const wa = getSession(res);
    try {
      const { messageId } = await wa.sendTextMessage(normalized, message);
      const body = { success: true, messageId };
      if (idempotencyKey) completeIdempotentRequest(store, sessionId, idempotencyKey, JSON.stringify(body), messageId);
      res.json(body);
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'failed';
      const body =
        msg === 'not connected'
          ? { error: `WhatsApp is not connected yet, scan the QR first at ${getQrPath(wa)}` }
          : msg === 'number not registered on WhatsApp'
          ? { error: 'phone number is not registered on WhatsApp' }
          : { error: 'failed to send the message' };
      if (idempotencyKey) failIdempotentRequest(store, sessionId, idempotencyKey, JSON.stringify(body));
      if (msg === 'not connected' || msg === 'number not registered on WhatsApp') {
        return res.status(400).json(body);
      }
      res.status(500).json(body);
    }
  });

  router.post('/send-media', requireApiAuth, async (req, res) => {
    const { phone, media, filename, caption, countryCode, idempotencyKey } = req.body ?? {};
    const effectiveCountryCode = resolveCountryCode(countryCode);
    if (!effectiveCountryCode) {
      return res.status(400).json({ error: 'invalid countryCode' });
    }
    const normalized = normalizePhone(phone, effectiveCountryCode);
    if (!normalized) {
      return res.status(400).json({ error: 'invalid phone number' });
    }
    const attachment = parseMediaAttachment(media, filename);
    if (!attachment) {
      return res.status(400).json({ error: 'media must be a valid http/https URL' });
    }
    if (caption !== undefined && typeof caption !== 'string') {
      return res.status(400).json({ error: 'caption must be a string' });
    }
    if (idempotencyKey !== undefined && (typeof idempotencyKey !== 'string' || idempotencyKey.length < 1 || idempotencyKey.length > 255)) {
      return res.status(400).json({ error: 'idempotencyKey must be a string between 1 and 255 characters' });
    }
    const sessionId = res.locals.sessionId;
    if (idempotencyKey) {
      const check = beginIdempotentRequest(
        store,
        sessionId,
        idempotencyKey,
        computeRequestHash({ phone: normalized, media, filename, caption, kind: attachment.kind })
      );
      if (check.action === 'replay') return res.json({ ...JSON.parse(check.responseBody), duplicate: true });
      if (check.action === 'in_flight') return res.status(409).json({ error: 'a request with this idempotencyKey is still processing' });
      if (check.action === 'mismatch') return res.status(422).json({ error: 'idempotencyKey was already used with a different request' });
    }

    const wa = getSession(res);
    try {
      const { messageId } = await wa.sendMediaMessage(normalized, attachment, caption);
      const body = { success: true, kind: attachment.kind, messageId };
      if (idempotencyKey) completeIdempotentRequest(store, sessionId, idempotencyKey, JSON.stringify(body), messageId);
      res.json(body);
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'failed';
      const body =
        msg === 'not connected'
          ? { error: `WhatsApp is not connected yet, scan the QR first at ${getQrPath(wa)}` }
          : msg === 'number not registered on WhatsApp'
          ? { error: 'phone number is not registered on WhatsApp' }
          : { error: 'failed to send the media' };
      if (idempotencyKey) failIdempotentRequest(store, sessionId, idempotencyKey, JSON.stringify(body));
      if (msg === 'not connected' || msg === 'number not registered on WhatsApp') {
        return res.status(400).json(body);
      }
      res.status(500).json(body);
    }
  });

  router.post('/restart-socket', requireApiAuth, (_req, res) => {
    const wa = getSession(res);
    wa.restartSocket();
    res.json({ success: true, message: 'the websocket was restarted and will reconnect automatically' });
  });

  router.post('/restart', requireApiAuth, async (_req, res) => {
    const wa = getSession(res);
    await wa.restart();
    res.json({ success: true, message: `session reset, scan a new QR at ${getQrPath(wa)}` });
  });

  router.post('/logout', requireApiAuth, async (_req, res) => {
    const wa = getSession(res);
    await wa.logout();
    sessionManager.removeSession(wa.id);
    res.json({ success: true, message: `session "${wa.id}" deleted` });
  });

  app.use(tenancy.mode === 'multi' ? '/:session' : '/', router);
}

