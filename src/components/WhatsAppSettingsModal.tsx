import React, { useState, useEffect, useRef } from 'react';
import { CheckCircle2, RefreshCw, LogOut, Send, Smartphone, AlertCircle, X, Server, Globe } from 'lucide-react';
import type { Socket } from 'socket.io-client';
import {
  getWhatsAppBackendUrl,
  probeWhatsAppBackendHealth,
  WHATSAPP_STATUS_TIMEOUT_MS,
} from '../config/apiConfig';
import { authenticatedFetch, getSupabaseAccessToken } from '../config/authConfig';
import { createAuthenticatedWhatsAppSocket } from '../config/whatsappSocketClient';
import { sendWhatsAppMessageViaBackend, classifyWhatsAppError } from '../utils/invoiceUtils';
import { useNotifications } from './NotificationSystem';

interface WhatsAppSettingsModalProps {
  isOpen: boolean;
  onClose: () => void;
}

const formatDisplayPhone = (rawNumber?: string | null) => {
  if (!rawNumber) return 'WhatsApp Owner';
  const clean = rawNumber.replace(/\D/g, '');
  if (clean.length === 12 && clean.startsWith('91')) {
    return `+91 ${clean.slice(2, 7)} ${clean.slice(7)}`;
  }
  if (clean.length === 10) {
    return `+91 ${clean.slice(0, 5)} ${clean.slice(5)}`;
  }
  return `+${clean}`;
};

export const WhatsAppSettingsModal: React.FC<WhatsAppSettingsModalProps> = ({ isOpen, onClose }) => {
  const { notifyWhatsAppState } = useNotifications();
  const [status, setStatus] = useState<'connecting' | 'qr_ready' | 'connected' | 'logged_out' | 'reconnecting' | 'disconnected' | 'error'>('connecting');
  const [connectedUser, setConnectedUser] = useState<string | null>(null);
  const [qrCode, setQrCode] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [serverOnline, setServerOnline] = useState<boolean>(false);
  const [authRequiredNotice, setAuthRequiredNotice] = useState<string | null>(null);
  const [testPhone, setTestPhone] = useState<string>('');
  const [testMessage, setTestMessage] = useState<string>('Hello from Go Grand Car Wash! 🚗');
  const [sendingTest, setSendingTest] = useState<boolean>(false);
  const [testFeedback, setTestFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);
  
  // Custom Cloud Backend URL Configuration
  const [customBackendUrl, setCustomBackendUrl] = useState<string>('');
  const [showServerConfig, setShowServerConfig] = useState<boolean>(false);
  const [urlSaveSuccess, setUrlSaveSuccess] = useState<boolean>(false);
  const retryTimerRef = useRef<number | null>(null);
  const retryAttemptRef = useRef(0);
  const socketRef = useRef<Socket | null>(null);

  const activeBackendUrl = getWhatsAppBackendUrl();

  const clearRetryTimer = () => {
    if (retryTimerRef.current !== null) {
      window.clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
  };

  const scheduleStatusRetry = () => {
    if (retryTimerRef.current !== null) return;

    const delays = [2000, 5000, 10000, 20000];
    const delay = delays[Math.min(retryAttemptRef.current, delays.length - 1)];
    retryAttemptRef.current += 1;
    retryTimerRef.current = window.setTimeout(() => {
      retryTimerRef.current = null;
      fetchStatus(true);
    }, delay);
  };

  const fetchStatus = async (automaticRetry = false) => {
    if (!automaticRetry) setIsLoading(true);
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), WHATSAPP_STATUS_TIMEOUT_MS);

    try {
      const token = await getSupabaseAccessToken().catch(() => null);
      let statusCode: number | undefined;

      if (token) {
        console.log(`[WHATSAPP HEALTH] GET ${activeBackendUrl}/api/whatsapp/status`);
        const res = await authenticatedFetch(`${activeBackendUrl}/api/whatsapp/status`, {
          method: 'GET',
          signal: controller.signal,
        });
        statusCode = res.status;

        if (res.ok) {
          const data = await res.json();
          retryAttemptRef.current = 0;
          clearRetryTimer();
          setServerOnline(true);
          setAuthRequiredNotice(null);
          if (data.connected) {
            setStatus('connected');
            setConnectedUser(data.user || null);
          } else if (data.qrCode) {
            setStatus('qr_ready');
            setQrCode(data.qrCode);
          } else if (data.status === 'logged_out' || data.diagnostics?.last_disconnect_code === 401 || data.diagnostics?.last_disconnect_reason === 'Logged out') {
            setStatus('logged_out');
          } else if (data.status === 'reconnecting' || data.diagnostics?.reconnect_attempts > 0) {
            setStatus('reconnecting');
          } else if (data.status === 'disconnected') {
            setStatus('disconnected');
          } else if (data.isConnecting) {
            setStatus('connecting');
          } else {
            setStatus('connecting');
          }
          return;
        }
      }

      // Public /api/whatsapp/health fallback distinguishes offline vs unauthenticated/transient status errors
      const health = await probeWhatsAppBackendHealth(activeBackendUrl);
      if (health.online) {
        retryAttemptRef.current = 0;
        clearRetryTimer();
        setServerOnline(true);
        if (health.whatsappConnected) {
          setStatus('connected');
          setConnectedUser(health.user || null);
        } else {
          setStatus('disconnected');
        }
        if (!token || statusCode === 401) {
          setAuthRequiredNotice(
            'Cloud backend is online, but Owner sign-in verification expired or is missing. Sign in again to manage QR or send messages.'
          );
        } else {
          setAuthRequiredNotice(null);
        }
      } else {
        setServerOnline(false);
        setAuthRequiredNotice(null);
        scheduleStatusRetry();
      }
    } catch (err) {
      console.warn('[WHATSAPP HEALTH] Status check failed; probing /api/whatsapp/health:', err);
      const health = await probeWhatsAppBackendHealth(activeBackendUrl);
      if (health.online) {
        retryAttemptRef.current = 0;
        clearRetryTimer();
        setServerOnline(true);
        if (health.whatsappConnected) {
          setStatus('connected');
          setConnectedUser(health.user || null);
        }
      } else {
        setServerOnline(false);
        setAuthRequiredNotice(null);
        scheduleStatusRetry();
      }
    } finally {
      clearTimeout(timeoutId);
      setIsLoading(false);
    }
  };

  const handleManualConnect = async () => {
    setIsLoading(true);
    try {
      const token = await getSupabaseAccessToken().catch(() => null);
      if (!token) {
        await fetchStatus(false);
        return;
      }
      console.log(`[WHATSAPP HEALTH] POST ${activeBackendUrl}/api/whatsapp/connect`);
      const res = await authenticatedFetch(`${activeBackendUrl}/api/whatsapp/connect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force: true }),
      });
      if (res.ok) {
        const data = await res.json();
        setServerOnline(true);
        setAuthRequiredNotice(null);
        if (data.connected) {
          setStatus('connected');
          setConnectedUser(data.user);
        } else if (data.qrCode) {
          setStatus('qr_ready');
          setQrCode(data.qrCode);
        }
      } else {
        await fetchStatus(false);
      }
    } catch {
      await fetchStatus(false);
    } finally {
      setIsLoading(false);
    }
  };

  // Proactive fast polling while waiting for QR code to ensure instantaneous rendering
  useEffect(() => {
    if (!isOpen || status === 'connected' || qrCode) return;

    const interval = setInterval(() => {
      fetchStatus(true);
      if (socketRef.current?.connected) {
        socketRef.current.emit('request_qr');
      }
    }, 2000);

    return () => clearInterval(interval);
  }, [isOpen, status, qrCode, activeBackendUrl]);

  useEffect(() => {
    if (!isOpen) return;

    // Sanitize any legacy stored value
    const stored = localStorage.getItem('go-grand-whatsapp-server-url') || '';
    if (stored === 'https://go-grand-whatsapp.onrender.com' || stored === 'http://localhost:5000') {
      localStorage.removeItem('go-grand-whatsapp-server-url');
      setCustomBackendUrl('');
    } else {
      setCustomBackendUrl(stored);
    }

    let socket: Socket | null = null;
    let disposeSocket: (() => void) | null = null;
    let cancelled = false;

    fetchStatus();

    (async () => {
      try {
        const initialToken = await getSupabaseAccessToken();
        if (cancelled || !initialToken) return;

        console.log(`[WHATSAPP SOCKET] Connecting to ${activeBackendUrl}`);
        const client = createAuthenticatedWhatsAppSocket({
          backendUrl: activeBackendUrl,
          getToken: getSupabaseAccessToken,
          onAuthFailure: () => setServerOnline(false),
          reconnectionAttempts: 5,
          reconnectionDelay: 3000,
          timeout: 12000,
          transports: ['websocket', 'polling'],
        });
        socket = client.socket;
        disposeSocket = client.dispose;
        if (cancelled) {
          disposeSocket();
          return;
        }
        socketRef.current = socket;

        socket.on('connect', () => {
          console.log('[WHATSAPP SOCKET] Connected');
          retryAttemptRef.current = 0;
          clearRetryTimer();
          setServerOnline(true);
          fetchStatus(true);
          // Automatically request fresh QR code immediately upon socket connection if unlinked
          socket?.emit('request_qr');
        });

        socket.on('disconnect', () => {
          console.log('[WHATSAPP SOCKET] Disconnected');
          fetchStatus(true);
        });

        socket.on('qr', (data: { qrCode: string }) => {
          setQrCode(data.qrCode);
          setStatus('qr_ready');
          setIsLoading(false);
          setServerOnline(true);
        });

        socket.on('status', (data: { status: any; connected: boolean; user?: string | null; qrCode?: string | null }) => {
          setServerOnline(true);
          if (data.connected) {
            setStatus('connected');
            setConnectedUser(data.user || null);
            setQrCode(null);
          } else if (data.qrCode) {
            setStatus('qr_ready');
            setQrCode(data.qrCode);
          } else if (data.status) {
            setStatus(data.status);
          }
          setIsLoading(false);
        });
      } catch {
        setServerOnline(false);
      }
    })();

    return () => {
      cancelled = true;
      clearRetryTimer();
      socketRef.current = null;
      if (socket) {
        socket.off('connect');
        socket.off('disconnect');
        socket.off('qr');
        socket.off('status');
      }
      if (disposeSocket) {
        disposeSocket();
      }
    };
  }, [isOpen, activeBackendUrl]);

  const handleSaveCustomServer = (e: React.FormEvent) => {
    e.preventDefault();
    const clean = customBackendUrl.trim().replace(/\/+$/, '');
    if (clean) {
      localStorage.setItem('go-grand-whatsapp-server-url', clean);
    } else {
      localStorage.removeItem('go-grand-whatsapp-server-url');
    }
    setUrlSaveSuccess(true);
    setTimeout(() => {
      setUrlSaveSuccess(false);
      window.location.reload();
    }, 1200);
  };

  const handleLogout = async () => {
    if (!window.confirm('Are you sure you want to unlink your WhatsApp account?')) return;
    setIsLoading(true);
    setStatus('connecting');
    setConnectedUser(null);
    setQrCode(null);
    try {
      const res = await authenticatedFetch(`${activeBackendUrl}/api/whatsapp/logout`, { method: 'POST' });
      if (res.ok) {
        // Immediately request fresh QR code via socket and backend trigger without waiting
        if (socketRef.current?.connected) {
          socketRef.current.emit('request_qr');
        }
        await handleManualConnect();
      }
    } catch (err) {
      console.error('Logout error:', err);
    } finally {
      setIsLoading(false);
    }
  };

  const handleSendTestMessage = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!testPhone || !testMessage) return;

    const notifId = notifyWhatsAppState('sending');
    setSendingTest(true);
    setTestFeedback(null);

    try {
      const res = await sendWhatsAppMessageViaBackend(testPhone, testMessage);
      notifyWhatsAppState(res.status, notifId, res.error ? { description: res.error } : undefined);

      if (res.status === 'sent') {
        setTestFeedback({
          type: 'success',
          message: `WhatsApp accepted the test message for sending to +91 ${testPhone.replace(/\D/g, '')}!`,
        });
        setTestPhone('');
      } else if (res.status === 'disconnected') {
        setTestFeedback({
          type: 'error',
          message: 'Your message was not sent because WhatsApp is disconnected. Reconnect and try again.',
        });
      } else if (res.status === 'server_error') {
        setTestFeedback({
          type: 'error',
          message: 'The messaging server could not complete your request. Please try again later.',
        });
      } else if (res.status === 'unconfirmed') {
        setTestFeedback({
          type: 'error',
          message: 'WhatsApp has not confirmed delivery. Check the message status before retrying.',
        });
      } else {
        setTestFeedback({
          type: 'error',
          message: res.error || 'Your WhatsApp message could not be sent. Please try again.',
        });
      }
    } catch (err: any) {
      const classified = classifyWhatsAppError(err);
      notifyWhatsAppState(classified.status, notifId, { description: classified.error || err.message });
      setTestFeedback({
        type: 'error',
        message: classified.error || (classified.status === 'server_error' ? 'The messaging server could not complete your request. Please try again later.' : 'Your WhatsApp message could not be sent. Please try again.'),
      });
    } finally {
      setSendingTest(false);
    }
  };

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      {/* Backdrop */}
      <div 
        className="fixed inset-0 bg-black/50 backdrop-blur-xs transition-opacity" 
        onClick={onClose} 
        aria-hidden="true"
      />

      {/* Modal Card */}
      <div className="relative z-10 w-full max-w-lg bg-white dark:bg-[#0A0A0A] rounded-3xl border border-slate-200 dark:border-[#1F1F1F] shadow-2xl overflow-hidden text-left animate-fade-in max-h-[90vh] flex flex-col transition-colors">
        {/* Header */}
        <div className="p-6 border-b border-slate-200 dark:border-[#1F1F1F] flex items-center justify-between">
          <div className="flex items-center space-x-3">
            <div className="p-2.5 rounded-2xl bg-emerald-500/10 text-emerald-600 dark:text-emerald-400">
              <Smartphone className="w-6 h-6" />
            </div>
            <div>
              <h3 className="font-extrabold text-lg text-slate-900 dark:text-white uppercase tracking-wider">
                WhatsApp Linked Device
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Official Multi-Device Engine (Baileys)
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="p-2 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-xl transition-colors cursor-pointer"
            aria-label="Close modal"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Content Body */}
        <div className="p-6 overflow-y-auto space-y-6 flex-1">
          {/* Server Status Pill */}
          <div className="flex items-center justify-between p-3 rounded-2xl bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700/50">
            <span className="text-xs font-semibold text-slate-600 dark:text-slate-300 flex items-center space-x-2">
              <span className={`w-2.5 h-2.5 rounded-full ${serverOnline ? 'bg-emerald-500 animate-pulse' : 'bg-rose-500'}`} />
              <span>Backend Engine Status:</span>
            </span>
            <div className="flex items-center space-x-2">
              <span className={`text-xs font-extrabold px-2.5 py-1 rounded-full ${
                serverOnline
                  ? 'bg-emerald-100 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-400 border border-emerald-200 dark:border-emerald-800/60'
                  : 'bg-rose-100 dark:bg-rose-950/40 text-rose-700 dark:text-rose-400 border border-rose-200 dark:border-rose-800/60'
              }`}>
                {serverOnline ? 'Online' : 'Server Offline'}
              </span>
              <button
                onClick={() => fetchStatus()}
                className="p-1 rounded-md text-slate-500 hover:text-slate-900 hover:bg-slate-200 dark:hover:bg-slate-700 transition-colors"
                title="Refresh Status"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />
              </button>
            </div>
          </div>

          {/* Server Offline Warning */}
          {!serverOnline && !isLoading && (
            <div className="p-4 bg-rose-50 dark:bg-rose-950/30 rounded-2xl border border-rose-200 dark:border-rose-900/50 text-rose-800 dark:text-rose-300 space-y-2">
              <div className="flex items-center space-x-2 font-bold text-xs">
                <AlertCircle className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0" />
                <span>WhatsApp Cloud Backend Offline</span>
              </div>
              <p className="text-xs leading-relaxed text-rose-700 dark:text-rose-400">
                The persistent Node.js WhatsApp engine is currently unreachable at:
                <br />
                <code className="text-[11px] font-mono bg-white dark:bg-slate-900 px-1.5 py-0.5 rounded border border-rose-300 dark:border-rose-800 inline-block mt-1">
                  {activeBackendUrl}
                </code>
              </p>
              <div className="pt-2 flex gap-2">
                <button
                  onClick={() => setShowServerConfig(!showServerConfig)}
                  className="px-3 py-1.5 bg-rose-200/60 dark:bg-rose-900/40 hover:bg-rose-200 text-rose-900 dark:text-rose-200 rounded-lg text-xs font-bold transition-colors cursor-pointer flex items-center gap-1.5"
                >
                  <Server className="w-3.5 h-3.5" />
                  <span>Configure Cloud Server URL</span>
                </button>
                <button
                  onClick={handleManualConnect}
                  className="px-3 py-1.5 bg-rose-600 hover:bg-rose-700 text-white rounded-lg text-xs font-bold transition-colors cursor-pointer"
                >
                  Retry Connection
                </button>
              </div>
            </div>
          )}

          {serverOnline && authRequiredNotice && (
            <div className="p-4 bg-amber-50 dark:bg-amber-950/30 rounded-2xl border border-amber-200 dark:border-amber-900/50 text-amber-800 dark:text-amber-300 space-y-1">
              <div className="flex items-center space-x-2 font-bold text-xs">
                <AlertCircle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
                <span>Authentication Verification Required</span>
              </div>
              <p className="text-xs leading-relaxed text-amber-700 dark:text-amber-400">
                {authRequiredNotice}
              </p>
            </div>
          )}

          {/* Cloud Server URL Configuration Box */}
          {showServerConfig && (
            <div className="p-4 bg-[#F7F7F7] dark:bg-slate-800/80 rounded-2xl border border-slate-300 dark:border-slate-700 space-y-3 animate-fade-in">
              <div className="flex items-center justify-between">
                <h4 className="text-xs font-bold text-slate-900 dark:text-white uppercase tracking-wider flex items-center gap-1.5">
                  <Globe className="w-4 h-4 text-emerald-600" />
                  <span>WhatsApp Cloud Backend URL</span>
                </h4>
                <button
                  type="button"
                  onClick={() => setShowServerConfig(false)}
                  className="text-slate-400 hover:text-slate-600 text-xs font-bold"
                >
                  Close
                </button>
              </div>
              <p className="text-xs text-slate-600 dark:text-slate-400 leading-relaxed">
                Enter your deployed Node.js WhatsApp backend URL (e.g. from Render, Railway, or VPS):
              </p>
              <form onSubmit={handleSaveCustomServer} className="flex gap-2">
                <input
                  type="url"
                  value={customBackendUrl}
                  onChange={(e) => setCustomBackendUrl(e.target.value)}
                  placeholder="https://go-grand.onrender.com"
                  className="flex-1 px-3 py-2 text-xs rounded-xl border border-slate-300 dark:border-slate-600 bg-white dark:bg-slate-900 text-slate-900 dark:text-white font-mono placeholder:font-sans focus:ring-2 focus:ring-emerald-500 focus:outline-none"
                />
                <button
                  type="submit"
                  className="px-4 py-2 bg-[#111111] hover:bg-neutral-800 dark:bg-emerald-500 dark:hover:bg-emerald-400 text-white dark:text-black font-bold text-xs rounded-xl transition-colors cursor-pointer shrink-0"
                >
                  Save URL
                </button>
              </form>
              {urlSaveSuccess && (
                <div className="p-2 rounded-lg bg-emerald-50 dark:bg-emerald-950/40 text-emerald-800 dark:text-emerald-300 text-xs font-bold flex items-center gap-1.5 border border-emerald-200 dark:border-emerald-800/60">
                  <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                  <span>Backend URL updated! Reconnecting...</span>
                </div>
              )}
            </div>
          )}

          {/* Connected State View */}
          {status === 'connected' && (
            <div className="p-5 bg-emerald-50/50 dark:bg-emerald-950/20 rounded-2xl border border-emerald-200 dark:border-emerald-900/50 space-y-4">
              <div className="flex items-center justify-between">
                <div className="flex items-center space-x-2 text-emerald-700 dark:text-emerald-400 font-bold text-sm">
                  <CheckCircle2 className="w-5 h-5" />
                  <span>WhatsApp Connected</span>
                </div>
                <button
                  onClick={handleLogout}
                  className="px-3 py-1.5 text-xs font-bold text-rose-600 dark:text-rose-400 hover:bg-rose-100 dark:hover:bg-rose-950/50 rounded-xl transition-colors flex items-center space-x-1.5 cursor-pointer"
                >
                  <LogOut className="w-3.5 h-3.5" />
                  <span>Unlink Phone</span>
                </button>
              </div>

              <div className="p-3 bg-white dark:bg-slate-900 rounded-xl border border-emerald-100 dark:border-emerald-950 flex items-center justify-between">
                <div>
                  <p className="text-[10px] uppercase font-bold text-slate-400">Linked Account</p>
                  <p className="text-sm font-extrabold text-slate-800 dark:text-slate-100">
                    {connectedUser ? formatDisplayPhone(connectedUser) : 'Detecting connected number...'}
                  </p>
                </div>
                <span className="text-[10px] font-extrabold uppercase px-2 py-0.5 rounded-md bg-emerald-100 dark:bg-emerald-950 text-emerald-800 dark:text-emerald-300">
                  Ready to Dispatch
                </span>
              </div>
            </div>
          )}

          {/* Non-Connected States */}
          {status !== 'connected' && serverOnline && (
            <div className="p-6 bg-slate-50 dark:bg-slate-800/40 rounded-2xl border border-slate-200 dark:border-slate-700/50 flex flex-col items-center justify-center text-center space-y-4">
              {status === 'qr_ready' && qrCode ? (
                <>
                  <div className="space-y-1">
                    <h4 className="font-bold text-sm text-slate-900 dark:text-white uppercase tracking-wider">
                      Link WhatsApp via QR Code
                    </h4>
                    <p className="text-xs text-slate-500 dark:text-slate-400">
                      Open WhatsApp on your mobile → Linked Devices → Link a Device
                    </p>
                  </div>
                  <div className="p-4 bg-white rounded-2xl shadow-md border border-slate-200">
                    <img src={qrCode} alt="WhatsApp Pairing QR Code" className="w-56 h-56 object-contain" />
                  </div>
                </>
              ) : status === 'logged_out' ? (
                <div className="py-8 space-y-3 flex flex-col items-center text-rose-500 dark:text-rose-400">
                  <AlertCircle className="w-8 h-8" />
                  <h4 className="font-bold text-sm uppercase tracking-wider">WhatsApp Session Revoked</h4>
                  <p className="text-xs font-medium">WhatsApp needs to be linked again.</p>
                  <button
                    onClick={async () => {
                      setIsLoading(true);
                      try {
                        await authenticatedFetch(`${activeBackendUrl}/api/whatsapp/logout`, { method: 'POST' });
                        await handleManualConnect();
                      } finally {
                        setIsLoading(false);
                      }
                    }}
                    className="mt-2 px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs font-bold transition-colors cursor-pointer"
                  >
                    Request New QR Code
                  </button>
                </div>
              ) : status === 'reconnecting' ? (
                <div className="py-8 space-y-3 flex flex-col items-center text-amber-500 dark:text-amber-400">
                  <RefreshCw className="w-8 h-8 animate-spin" />
                  <p className="text-xs font-medium">Reconnecting to WhatsApp...</p>
                  <button
                    type="button"
                    onClick={handleManualConnect}
                    className="mt-2 px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs font-bold transition-colors cursor-pointer"
                  >
                    Connect WhatsApp
                  </button>
                </div>
              ) : (
                <div className="py-8 space-y-3 flex flex-col items-center text-slate-500 dark:text-slate-400">
                  <RefreshCw className={`w-8 h-8 text-emerald-500 ${status === 'connecting' ? 'animate-spin' : ''}`} />
                  <p className="text-xs font-semibold text-slate-700 dark:text-slate-300">
                    {status === 'disconnected' ? 'WhatsApp Disconnected' : 'Preparing WhatsApp Engine...'}
                  </p>
                  <p className="text-[11px] text-slate-400 dark:text-slate-500 text-center max-w-xs">
                    Click Connect WhatsApp to generate a fresh QR code for Linked Devices pairing.
                  </p>
                  <button
                    type="button"
                    onClick={async () => {
                      setIsLoading(true);
                      try {
                        if (socketRef.current?.connected) {
                          socketRef.current.emit('request_qr');
                        }
                        await handleManualConnect();
                      } finally {
                        setIsLoading(false);
                      }
                    }}
                    className="mt-2 px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs font-bold flex items-center space-x-1.5 transition-colors cursor-pointer"
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                    <span>Connect WhatsApp</span>
                  </button>
                </div>
              )}
            </div>
          )}

          {/* Connected State - Test Message Sender */}
          {status === 'connected' && (
            <div className="space-y-4 border-t border-slate-200 dark:border-slate-800 pt-4">
              <h4 className="text-xs font-bold text-slate-900 dark:text-white uppercase tracking-wider">
                Send Test Invoice Message
              </h4>
              <form onSubmit={handleSendTestMessage} className="space-y-3">
                <div>
                  <input
                    type="tel"
                    value={testPhone}
                    onChange={(e) => setTestPhone(e.target.value)}
                    placeholder="Recipient Mobile Number (e.g. 9876543210)"
                    className="w-full px-3.5 py-2.5 text-xs sm:text-sm rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-white focus:ring-2 focus:ring-emerald-500 focus:outline-none"
                  />
                </div>
                <div>
                  <textarea
                    value={testMessage}
                    onChange={(e) => setTestMessage(e.target.value)}
                    rows={2}
                    placeholder="Test message text"
                    className="w-full px-3.5 py-2 text-xs sm:text-sm rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 text-slate-900 dark:text-white focus:ring-2 focus:ring-emerald-500 focus:outline-none"
                  />
                </div>

                <button
                  type="submit"
                  disabled={sendingTest || !testPhone}
                  className="w-full py-2.5 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white font-bold text-xs uppercase tracking-wider rounded-xl transition-colors cursor-pointer flex items-center justify-center space-x-2"
                >
                  {sendingTest ? (
                    <RefreshCw className="w-4 h-4 animate-spin" />
                  ) : (
                    <>
                      <Send className="w-4 h-4" />
                      <span>Send WhatsApp Test Alert</span>
                    </>
                  )}
                </button>
              </form>

              {testFeedback && (
                <div
                  className={`p-3 rounded-xl text-xs font-semibold flex items-center space-x-2 animate-fade-in ${
                    testFeedback.type === 'success'
                      ? 'bg-emerald-50 dark:bg-emerald-950/40 text-emerald-800 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800'
                      : 'bg-rose-50 dark:bg-rose-950/40 text-rose-800 dark:text-rose-300 border border-rose-200 dark:border-rose-800'
                  }`}
                >
                  {testFeedback.type === 'success' ? (
                    <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-600" />
                  ) : (
                    <AlertCircle className="w-4 h-4 shrink-0 text-rose-600" />
                  )}
                  <span>{testFeedback.message}</span>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="p-4 bg-slate-50 dark:bg-slate-800/80 border-t border-slate-100 dark:border-slate-800 flex items-center justify-between text-xs text-slate-500">
          <button
            type="button"
            onClick={() => setShowServerConfig(!showServerConfig)}
            className="text-[11px] font-semibold text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white flex items-center gap-1 cursor-pointer"
          >
            <Server className="w-3.5 h-3.5" />
            <span>Cloud Server Settings</span>
          </button>
          <button
            onClick={onClose}
            className="px-4 py-2 bg-slate-200 dark:bg-slate-700 hover:bg-slate-300 dark:hover:bg-slate-600 text-slate-800 dark:text-slate-200 font-bold rounded-xl transition-colors cursor-pointer"
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
};
