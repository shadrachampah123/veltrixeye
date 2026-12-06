'use client';

import * as React from 'react';
import { usePathname, useRouter } from 'next/navigation';
import type { UserDto } from '@veltrixeye/contracts';
import { api, onUnauthorized } from '@/lib/api';
import { Spinner } from '@/components/ui';

/**
 * Where a signed-out visitor is sent after signing in. Only a same-site
 * absolute path is accepted (`/dashboard`, `/alerts?id=…`); anything else —
 * another origin, a protocol-relative URL, a backslash trick — falls back to
 * the dashboard so a crafted `?next=` can never send the browser elsewhere.
 */
export function safeNextPath(value: string | null | undefined): string {
  if (!value) return '/dashboard';
  if (!value.startsWith('/') || value.startsWith('//') || value.includes('\\')) return '/dashboard';
  if (Array.from(value).some((ch) => { const c = ch.charCodeAt(0); return c < 32 || c === 127; })) return '/dashboard';
  // Never bounce back to the sign-in/sign-up pages themselves.
  if (value === '/login' || value.startsWith('/login?') || value === '/register' || value.startsWith('/register?')) return '/dashboard';
  return value;
}

/** The `next` target of the CURRENT browser URL (client-only; null on the server). */
export function nextParamFromLocation(search: string): string | null {
  const all = new URLSearchParams(search).getAll('next');
  return all.length === 1 ? all[0] : null;
}

const LOGIN_PATH = '/login';

/**
 * The sign-in URL a signed-out visitor is sent to, remembering `pathname` so
 * sign-in can bring them back (`/settings` → `/login?next=%2Fsettings`). The
 * home page and the sign-in page itself are never remembered. Pure: the
 * Settings redirect round trip is pinned by test on this function plus
 * `nextParamFromLocation` and `safeNextPath`.
 */
export function loginRedirectPath(pathname: string | null | undefined): string {
  const next = pathname && pathname !== '/' && pathname !== LOGIN_PATH ? `?next=${encodeURIComponent(pathname)}` : '';
  return `${LOGIN_PATH}${next}`;
}

interface AuthContextValue {
  user: UserDto | null;
  loading: boolean;
  refresh: () => Promise<void>;
  logout: () => Promise<void>;
}

const AuthContext = React.createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = React.useState<UserDto | null>(null);
  const [loading, setLoading] = React.useState(true);

  const refresh = React.useCallback(async () => {
    try {
      const { user: u } = await api.me();
      setUser(u);
    } catch {
      setUser(null);
    } finally {
      setLoading(false);
    }
  }, []);

  React.useEffect(() => {
    void refresh();
  }, [refresh]);
  // A 401 from ANY call (session expired, revoked elsewhere, password changed)
  // drops the cached user at once; `RequireAuth` then returns the visitor to
  // sign-in instead of leaving a half-rendered page of failed reads.
  React.useEffect(() => onUnauthorized(() => setUser(null)), []);

  const logout = React.useCallback(async () => {
    try {
      await api.logout();
    } catch {
      // redirect regardless of API outcome
    }
    setUser(null);
  }, []);

  const value = React.useMemo(
    () => ({ user, loading, refresh, logout }),
    [user, loading, refresh, logout],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = React.useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider');
  return ctx;
}

/** Client-side guard: redirects to /login when there is no valid session. */
export function RequireAuth({ children }: { children: React.ReactNode }) {
  const { user, loading } = useAuth();
  const router = useRouter();
  const pathname = usePathname();
  React.useEffect(() => {
    if (!loading && !user) {
      // Remember where the visitor was going so sign-in can bring them back.
      router.replace(loginRedirectPath(pathname));
    }
  }, [loading, user, router, pathname]);
  if (loading) return <Spinner />;
  if (!user) return null;
  return <>{children}</>;
}
