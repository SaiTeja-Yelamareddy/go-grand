import React, { createContext, useContext, useEffect, useState, useRef } from 'react';
import { io, Socket } from 'socket.io-client';
import {
  getWhatsAppBackendUrl,
  probeWhatsAppBackendHealth,
} from '../config/apiConfig';
import { authenticatedFetch, getSupabaseAccessToken } from '../config/authConfig';
import {
  fetchWhatsAppStatusWithHealth,
  connectWhatsAppWithAuth,
  extractConnectedUserPhone,
  resolveWhatsAppConnectionState,
  type WhatsAppErrorKind,
} from '../utils/whatsappStatusClient';
import { useNotifications } from '../components/NotificationSystem';

interface WhatsAppContextType {
  status: 'connecting' | 'qr_ready' | 'connected' | 'logged_out' | 'reconnecting' | 'error';
  connectedUser: string | null;
  qrCode: string | null;
  serverOnline: boolean;
  statusError: { kind: WhatsAppErrorKind; message: string } | null;
  isLoading: boolean;
  fetchStatus: (automaticRetry?: boolean) => Promise<void>;
  handleManualConnect: () => Promise<void>;
  handleLogout: () => Promise<void>;
}

const WhatsAppContext = createContext<WhatsAppContextType | null>(null);

export const WhatsAppProvider: React.FC<React.PropsWithChildren> = ({ children }) => {
  const [status, setStatus] = useState<'connecting' | 'qr_ready' | 'connected' | 'logged_out' | 'reconnecting' | 'error'>('connecting');
  const [connectedUser, setConnectedUser] = useState<string | null>(null);
  const [qrCode, setQrCode] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [serverOnline, setServerOnline] = useState<boolean>(false);
  const [statusError, setStatusError] = useState<{ kind: WhatsAppErrorKind; message: string } | null>(null);
  
  const { notify, dismiss, confirm } = useNotifications();
  const notificationIdRef = useRef<string | null>(null);
  const isRecoveringRef = useRef<boolean>(false);
  
  const retryTimerRef = useRef<number | null>(null);
  const retryAttemptRef = useRef(0);
  const activeBackendUrl = getWhatsAppBackendUrl();
  const socketRef = useRef<Socket | null>(null);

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

  const applyStatusPayload = (data: any) => {
    setConnectedUser((prevUser) => {
      const next = resolveWhatsAppConnectionState(data, prevUser);
      setStatus(next.status);
      setQrCode(next.qrCode);
      return next.connectedUser;
    });
  };

  const fetchStatus = async (automaticRetry = false) => {
    if (!automaticRetry) setIsLoading(true);
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 12000);

    try {
      const result = await fetchWhatsAppStatusWithHealth(
        {
          baseUrl: activeBackendUrl,
          getAccessToken: () => getSupabaseAccessToken(),
          authFetch: authenticatedFetch,
          probeHealth: probeWhatsAppBackendHealth,
        },
        controller.signal
      );

      if (result.serverOnline) {
        retryAttemptRef.current = 0;
        clearRetryTimer();
        setServerOnline(true);

        if (isRecoveringRef.current) {
          isRecoveringRef.current = false;
          if (notificationIdRef.current) dismiss(notificationIdRef.current);
          notify({
            type: 'success',
            title: 'WhatsApp Ready ✓',
            message: 'The WhatsApp service is connected.',
            duration: 4000,
          });
        }

        if (result.errorKind && result.errorMessage) {
          setStatusError({ kind: result.errorKind, message: result.errorMessage });
          if (result.health?.whatsappConnected) {
            setStatus('connected');
            setQrCode(null);
            const healthPhone = extractConnectedUserPhone(result.health);
            setConnectedUser((prev) => healthPhone || prev);
          } else {
            setStatus('connecting');
            setConnectedUser(null);
          }
        } else {
          setStatusError(null);
          applyStatusPayload(result.data);
        }
        return;
      }

      setServerOnline(false);
      setStatusError(
        result.errorMessage ? { kind: 'offline', message: result.errorMessage } : null
      );

      if (!isRecoveringRef.current) {
        isRecoveringRef.current = true;
        const id = notify({
          type: 'loading',
          title: 'Connecting to WhatsApp',
          message: 'Waking up the WhatsApp service… This may take a few seconds.',
          duration: 0,
          dismissible: true,
        });
        notificationIdRef.current = id;
      }

      scheduleStatusRetry();
    } finally {
      clearTimeout(timeoutId);
      setIsLoading(false);
    }
  };

  const handleManualConnect = async () => {
    setIsLoading(true);
    try {
      const result = await connectWhatsAppWithAuth({
        baseUrl: activeBackendUrl,
        getAccessToken: () => getSupabaseAccessToken(),
        authFetch: authenticatedFetch,
        probeHealth: probeWhatsAppBackendHealth,
      });

      if (result.serverOnline) {
        retryAttemptRef.current = 0;
        clearRetryTimer();
        setServerOnline(true);
        if (result.errorKind && result.errorMessage) {
          setStatusError({ kind: result.errorKind, message: result.errorMessage });
        } else {
          setStatusError(null);
          if (result.data?.connected || result.data?.qrCode) {
            applyStatusPayload(result.data);
          }
          if (!result.data?.connected || !extractConnectedUserPhone(result.data)) {
            await fetchStatus(true);
          }
        }
      } else {
        setServerOnline(false);
        setStatusError(
          result.errorMessage ? { kind: 'offline', message: result.errorMessage } : null
        );
        scheduleStatusRetry();
      }
    } finally {
      setIsLoading(false);
    }
  };
  
  const handleLogout = async () => {
    const ok = await confirm({
      title: 'Unlink WhatsApp',
      message: 'Are you sure you want to unlink your WhatsApp account?',
      confirmText: 'Unlink',
      variant: 'danger',
    });
    if (!ok) return;
    setIsLoading(true);
    try {
      const res = await authenticatedFetch(`${activeBackendUrl}/api/whatsapp/logout`, { method: 'POST' });
      if (res.ok) {
        setStatus('connecting');
        setConnectedUser(null);
        setQrCode(null);
      }
    } catch (err) {
      console.error('Logout error:', err);
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    fetchStatus();

    try {
      const socket = io(activeBackendUrl, {
        reconnectionAttempts: 5,
        reconnectionDelay: 3000,
        timeout: 12000,
        transports: ['websocket', 'polling'],
      });
      socketRef.current = socket;

      socket.on('connect', () => {
        retryAttemptRef.current = 0;
        clearRetryTimer();
        setServerOnline(true);
        fetchStatus(true);
      });

      socket.on('disconnect', () => {
        setServerOnline(false);
        scheduleStatusRetry();
      });

      socket.on('qr', (data: { qrCode: string }) => {
        setQrCode(data.qrCode);
        setConnectedUser(null);
        setStatus('qr_ready');
        setIsLoading(false);
        setServerOnline(true);
      });

      socket.on('status', (data: { status: any; connected: boolean; user?: string; qrCode?: string }) => {
        setServerOnline(true);
        applyStatusPayload(data);
        setIsLoading(false);
      });
    } catch {
      setServerOnline(false);
    }

    return () => {
      clearRetryTimer();
      if (socketRef.current) {
        socketRef.current.off('connect');
        socketRef.current.off('disconnect');
        socketRef.current.off('qr');
        socketRef.current.off('status');
        socketRef.current.disconnect();
      }
    };
  }, [activeBackendUrl]);

  const value = {
    status,
    connectedUser,
    qrCode,
    serverOnline,
    statusError,
    isLoading,
    fetchStatus,
    handleManualConnect,
    handleLogout
  };

  return <WhatsAppContext.Provider value={value}>{children}</WhatsAppContext.Provider>;
};

export const useWhatsApp = () => {
  const context = useContext(WhatsAppContext);
  if (!context) throw new Error('useWhatsApp must be used within a WhatsAppProvider');
  return context;
};
