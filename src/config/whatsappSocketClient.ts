import { io, type Socket } from 'socket.io-client';

export type TokenProvider = (forceRefresh?: boolean) => Promise<string | null>;

export interface AuthenticatedSocketClientConfig {
  backendUrl: string;
  getToken: TokenProvider;
  onAuthFailure?: () => void;
  ioFactory?: typeof io;
  reconnectionAttempts?: number;
  reconnectionDelay?: number;
  timeout?: number;
  transports?: string[];
}

export function isUnauthorizedSocketError(err: unknown): boolean {
  const message =
    err && typeof err === 'object' && 'message' in err
      ? String((err as { message?: unknown }).message || '')
      : String(err || '');
  return /unauthorized|invalid or expired|missing authorization|forbidden|invalid token|jwt expired/i.test(
    message
  );
}

export function createAuthenticatedWhatsAppSocket(
  config: AuthenticatedSocketClientConfig
): {
  socket: Socket;
  dispose: () => void;
} {
  const {
    backendUrl,
    getToken,
    onAuthFailure,
    ioFactory = io,
    reconnectionAttempts = 5,
    reconnectionDelay = 3000,
    timeout = 12000,
    transports = ['websocket', 'polling'],
  } = config;

  let disposed = false;
  let authRetryAttempted = false;
  let refreshInProgress = false;

  const socket = ioFactory(backendUrl, {
    auth: (cb: (data: object) => void) => {
      if (disposed) {
        cb({});
        return;
      }
      Promise.resolve(getToken(false))
        .then((token) => {
          if (disposed || !token) {
            disposed = true;
            try {
              socket.disconnect();
            } catch {
              // ignore disconnect errors during teardown
            }
            if (!token) {
              onAuthFailure?.();
            }
            cb({});
            return;
          }
          cb({ token });
        })
        .catch(() => {
          disposed = true;
          try {
            socket.disconnect();
          } catch {
            // ignore
          }
          onAuthFailure?.();
          cb({});
        });
    },
    reconnectionAttempts,
    reconnectionDelay,
    timeout,
    transports,
  });

  const handleConnect = () => {
    authRetryAttempted = false;
    refreshInProgress = false;
  };

  const handleConnectError = async (err: Error) => {
    if (disposed || !isUnauthorizedSocketError(err)) {
      return;
    }

    if (authRetryAttempted) {
      // Refresh was already tried for this connection cycle; halt to prevent infinite loops.
      disposed = true;
      try {
        socket.disconnect();
      } catch {
        // ignore
      }
      onAuthFailure?.();
      return;
    }

    if (refreshInProgress) {
      return;
    }

    authRetryAttempted = true;
    refreshInProgress = true;
    try {
      const refreshedToken = await getToken(true);
      if (disposed || !refreshedToken) {
        disposed = true;
        try {
          socket.disconnect();
        } catch {
          // ignore
        }
        onAuthFailure?.();
        return;
      }

      if (!socket.connected && !socket.active) {
        socket.connect();
      }
    } catch {
      disposed = true;
      try {
        socket.disconnect();
      } catch {
        // ignore
      }
      onAuthFailure?.();
    } finally {
      refreshInProgress = false;
    }
  };

  socket.on('connect', handleConnect);
  socket.on('connect_error', handleConnectError);

  const dispose = () => {
    disposed = true;
    socket.off('connect', handleConnect);
    socket.off('connect_error', handleConnectError);
    socket.disconnect();
  };

  return { socket, dispose };
}

