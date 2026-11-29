import React, { useEffect, useState } from 'react';
import { Navigate } from 'react-router-dom';
import {
  isOwnerAuthenticated,
  isStaffAuthenticated,
  reconcileActiveSession,
} from '../config/authConfig';

interface ProtectedRouteProps {
  children: React.ReactElement;
}

export const ProtectedRoute: React.FC<ProtectedRouteProps> = ({ children }) => {
  const [authorized, setAuthorized] = useState<boolean>(() => isOwnerAuthenticated());

  useEffect(() => {
    let active = true;
    reconcileActiveSession().then(({ valid }) => {
      if (active && !valid) {
        setAuthorized(false);
      }
    });
    const onInvalidated = () => {
      if (active) setAuthorized(false);
    };
    window.addEventListener('go-grand-auth-invalidated', onInvalidated);
    return () => {
      active = false;
      window.removeEventListener('go-grand-auth-invalidated', onInvalidated);
    };
  }, []);

  if (!authorized || !isOwnerAuthenticated()) {
    return <Navigate to="/owner/login" replace />;
  }

  return children;
};

export const OwnerProtectedRoute: React.FC<ProtectedRouteProps> = ProtectedRoute;

export const StaffProtectedRoute: React.FC<ProtectedRouteProps> = ({ children }) => {
  const [authorized, setAuthorized] = useState<boolean>(() => isStaffAuthenticated());

  useEffect(() => {
    let active = true;
    reconcileActiveSession().then(({ valid }) => {
      if (active && !valid) {
        setAuthorized(false);
      }
    });
    const onInvalidated = () => {
      if (active) setAuthorized(false);
    };
    window.addEventListener('go-grand-auth-invalidated', onInvalidated);
    return () => {
      active = false;
      window.removeEventListener('go-grand-auth-invalidated', onInvalidated);
    };
  }, []);

  if (!authorized || !isStaffAuthenticated()) {
    return <Navigate to="/staff/login" replace />;
  }

  return children;
};
