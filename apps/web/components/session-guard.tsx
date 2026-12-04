// components/session-guard.tsx
'use client';

import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { authClient } from '@/lib/auth-client';

/**
 * SessionGuard — client-side session expiry detection
 *
 * Monitors the Better Auth client-side session (via useSession()) and
 * intercepts global fetch 401 responses. If either signal indicates an
 * expired/invalid session, the user is immediately redirected to sign-in.
 *
 * Layers of protection:
 * 1. useSession() periodically polls Better Auth's /api/auth/get-session
 *    endpoint. When the session expires, useSession().data becomes null.
 * 2. A global fetch interceptor catches 401s from any API call made while
 *    the page was idle (the session might still appear valid client-side
 *    between polls).
 *
 * Together these cover the "refresh on /dashboard with expired session"
 * gap: the server-side layout check handles SSR, and SessionGuard handles
 * the client-side SPA navigation and polling cases.
 *
 * A 401 is NOT treated as proof the session died. Exchange-backed API
 * routes (positions margin limits, orders, etc.) forward the exchange's
 * own 401 (invalid OKX/Binance API key — e.g. while an admin is
 * impersonating a user whose exchange credentials are broken) to the
 * browser. Redirecting on that 401 would reload the whole page and blow
 * away UI state (observed: opening the add-margin dialog during
 * impersonation instantly refreshed the page). So before redirecting we
 * re-check the session against the auth server; only a confirmed dead
 * session redirects.
 *
 * Known scope limitation: only intercepts `window.fetch`. EventSource/SSE
 * (chat-widget/help-widget support streams) and WebSocket (market ticker)
 * connections are not covered — but both of those use unauthenticated,
 * secret-token-based access (not the Better Auth session cookie), so a
 * session expiry does not affect them either way.
 */
export function SessionGuard({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const { data: session, isPending } = authClient.useSession();
  const redirectingRef = useRef(false);
  const verifyingRef = useRef(false);
  const [isRedirecting, setIsRedirecting] = useState(false);

  const redirectToSignIn = () => {
    if (redirectingRef.current) return;
    redirectingRef.current = true;
    setIsRedirecting(true);
    // Preserve both path and query string so filters/view state survive
    // the round trip through sign-in.
    const currentPath = window.location.pathname + window.location.search;
    const signInUrl = `/auth/sign-in?callbackUrl=${encodeURIComponent(currentPath)}`;
    router.replace(signInUrl);
  };

  /**
   * Verify the session against the auth server before redirecting.
   *
   * Called on a fetch 401 or a null useSession() snapshot. If the auth
   * server still returns a live session, the 401 came from a downstream
   * service (exchange API credentials), not from session expiry — no
   * redirect. Only a confirmed dead session redirects.
   *
   * Better Auth's client does NOT throw on HTTP or network errors; it
   * resolves with `{ data, error }`. get-session returns 200 + a null
   * body for a missing session, and `{ data: null, error }` when the
   * auth server itself failed (5xx) or the request never reached it.
   * Redirect only on the confirmed-dead shape (null data, no error) or
   * an explicit 401 from the auth server; on any other failure stay put
   * — the next 401 / useSession poll re-verifies, and the SSR layout
   * check remains the backstop. Redirecting on a transient auth-server
   * error would recreate this bug (page state destroyed).
   */
  const verifyThenRedirect = async () => {
    if (redirectingRef.current || verifyingRef.current) return;
    verifyingRef.current = true;
    try {
      const { data: liveSession, error } = await authClient.getSession();
      if (liveSession?.user) {
        // Session is alive — the 401 was a downstream/exchange failure.
        return;
      }
      const status = (error as { status?: number } | null | undefined)?.status;
      if (!error || status === 401) {
        redirectToSignIn();
      }
    } catch {
      // Network-level failure — cannot confirm the session is dead, so
      // stay put and let a later 401 / poll re-verify.
    } finally {
      verifyingRef.current = false;
    }
  };

  // 1. useSession() signal — session became null (expired or invalidated)
  useEffect(() => {
    if (!isPending && !session) {
      void verifyThenRedirect();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session, isPending]);

  // 2. Global fetch interceptor — catches 401 from any API call
  useEffect(() => {
    const originalFetch = window.fetch;
    window.fetch = async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ): Promise<Response> => {
      const response = await originalFetch(input, init);
      if (response.status === 401 && !redirectingRef.current) {
        // Ignore 401s from auth endpoints themselves (sign-in, sign-up, etc.)
        const url =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.pathname
              : input.url;
        if (!url.includes('/api/auth/')) {
          void verifyThenRedirect();
        }
      }
      return response;
    };

    return () => {
      window.fetch = originalFetch;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Avoid flashing a frame of authenticated dashboard content while the
  // client-side redirect (router.replace) is in flight.
  if (isRedirecting) return null;

  return <>{children}</>;
}
