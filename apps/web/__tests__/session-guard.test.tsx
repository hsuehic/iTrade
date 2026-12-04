import React from 'react';
import { act, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Regression tests for the SessionGuard fetch-401 handling.
 *
 * Bug (seen while an admin impersonates a user whose OKX API key is
 * rejected with 401): opening the add-margin popup fired
 * GET /api/portfolio/positions/:id/margin, the route forwarded the
 * exchange's 401, and SessionGuard treated ANY 401 as "session expired"
 * and redirected to /auth/sign-in — reloading the page and closing the
 * popup.
 *
 * Expected behaviour after the fix: a 401 only redirects after the guard
 * re-checks the session against the auth server and confirms it is dead.
 * A live session (exchange-credential 401) must NOT redirect.
 */
import { SessionGuard } from '../components/session-guard';

// ---- mock next/navigation ----
const replaceMock = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: replaceMock }),
}));

// ---- mock @/lib/auth-client ----
// Mutable store read at call time by the mock factory. Tests reassign
// fields per case; vi.hoisted keeps it available to the hoisted mocks.
const { store, getSessionMock } = vi.hoisted(() => {
  const store: {
    useSessionState: { data: unknown; isPending: boolean };
    getSessionResult: { data: { user?: unknown } | null; error?: unknown };
  } = {
    useSessionState: {
      data: { user: { id: 'u1' }, session: { impersonatedBy: 'admin' } },
      isPending: false,
    },
    getSessionResult: { data: { user: { id: 'u1' } } },
  };
  return { store, getSessionMock: vi.fn(async () => store.getSessionResult) };
});

vi.mock('@/lib/auth-client', () => ({
  authClient: {
    useSession: () => store.useSessionState,
    getSession: getSessionMock,
  },
}));

// ---- global fetch control ----
// Original jsdom fetch (not used for responses, just kept for restore).
const originalFetch = window.fetch;

/**
 * Install a fetch double that returns `status` for every request.
 */
function installFetch(status: number) {
  window.fetch = vi.fn(async () => {
    return new Response(JSON.stringify({}), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as unknown as typeof window.fetch;
}

function restoreFetch() {
  window.fetch = originalFetch;
}

describe('SessionGuard fetch 401 handling', () => {
  beforeEach(() => {
    replaceMock.mockClear();
    getSessionMock.mockClear();
    store.useSessionState = {
      data: { user: { id: 'u1' }, session: { impersonatedBy: 'admin' } },
      isPending: false,
    };
    store.getSessionResult = { data: { user: { id: 'u1' } } };
  });

  afterEach(() => {
    restoreFetch();
    vi.clearAllMocks();
    act(() => {
      /* flush */
    });
  });

  it('does NOT redirect when a 401 arrives but the session is still alive (exchange-credential 401)', async () => {
    installFetch(401);
    render(
      <SessionGuard>
        <div>content</div>
      </SessionGuard>,
    );

    // Simulate the app firing the margin-limits API call that returns 401
    // (the impersonated user's OKX key is rejected).
    await act(async () => {
      await fetch('/api/portfolio/positions/1/margin');
    });

    // Guard verifies with the auth server before any redirect.
    await waitFor(() => expect(getSessionMock).toHaveBeenCalled());

    // Give the redirect path (if wrongly taken) a moment to fire.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(replaceMock).not.toHaveBeenCalled();
    expect(screen.getByText('content')).toBeInTheDocument();
  });

  it('redirects to sign-in when a 401 arrives and the session is confirmed dead', async () => {
    installFetch(401);
    store.getSessionResult = { data: null };

    render(
      <SessionGuard>
        <div>content</div>
      </SessionGuard>,
    );

    await act(async () => {
      await fetch('/api/portfolio/positions/1/margin');
    });

    await waitFor(() =>
      expect(replaceMock).toHaveBeenCalledWith(expect.stringContaining('/auth/sign-in')),
    );
  });

  it('ignores 401s from auth endpoints themselves', async () => {
    installFetch(401);
    store.getSessionResult = { data: null };

    render(
      <SessionGuard>
        <div>content</div>
      </SessionGuard>,
    );

    await act(async () => {
      await fetch('/api/auth/get-session');
    });

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(getSessionMock).not.toHaveBeenCalled();
    expect(replaceMock).not.toHaveBeenCalled();
  });

  it('redirects when useSession reports a null session', async () => {
    installFetch(200);
    store.useSessionState = { data: null, isPending: false };
    store.getSessionResult = { data: null };

    render(
      <SessionGuard>
        <div>content</div>
      </SessionGuard>,
    );

    await waitFor(() =>
      expect(replaceMock).toHaveBeenCalledWith(expect.stringContaining('/auth/sign-in')),
    );
  });

  it('does NOT redirect when get-session itself fails (5xx/network) — session unconfirmed', async () => {
    installFetch(401);
    store.getSessionResult = { data: null, error: { status: 500 } };

    render(
      <SessionGuard>
        <div>content</div>
      </SessionGuard>,
    );

    await act(async () => {
      await fetch('/api/portfolio/positions/1/margin');
    });

    await waitFor(() => expect(getSessionMock).toHaveBeenCalled());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(replaceMock).not.toHaveBeenCalled();
  });

  it('redirects when the auth server itself returns 401', async () => {
    installFetch(401);
    store.getSessionResult = { data: null, error: { status: 401 } };

    render(
      <SessionGuard>
        <div>content</div>
      </SessionGuard>,
    );

    await act(async () => {
      await fetch('/api/portfolio/positions/1/margin');
    });

    await waitFor(() =>
      expect(replaceMock).toHaveBeenCalledWith(expect.stringContaining('/auth/sign-in')),
    );
  });

  it('does NOT redirect when the session re-check rejects (network-level failure)', async () => {
    installFetch(401);
    getSessionMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));

    render(
      <SessionGuard>
        <div>content</div>
      </SessionGuard>,
    );

    await act(async () => {
      await fetch('/api/portfolio/positions/1/margin');
    });

    await waitFor(() => expect(getSessionMock).toHaveBeenCalled());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(replaceMock).not.toHaveBeenCalled();
  });

  it('verifies only once for a burst of concurrent 401s', async () => {
    installFetch(401);

    render(
      <SessionGuard>
        <div>content</div>
      </SessionGuard>,
    );

    await act(async () => {
      await Promise.all([
        fetch('/api/portfolio/positions/1/margin'),
        fetch('/api/portfolio/positions/2/margin'),
        fetch('/api/orders'),
      ]);
    });

    await waitFor(() => expect(getSessionMock).toHaveBeenCalled());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(getSessionMock).toHaveBeenCalledTimes(1);
    expect(replaceMock).not.toHaveBeenCalled();
  });

  it('does NOT redirect when useSession is stale-null but the session is alive on the server', async () => {
    installFetch(200);
    // useSession snapshot says "no session" (e.g. between polls after a
    // transient auth-server hiccup), but the authoritative re-check
    // returns a live impersonated session.
    store.useSessionState = { data: null, isPending: false };
    store.getSessionResult = { data: { user: { id: 'u1' } } };

    render(
      <SessionGuard>
        <div>content</div>
      </SessionGuard>,
    );

    await waitFor(() => expect(getSessionMock).toHaveBeenCalled());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(replaceMock).not.toHaveBeenCalled();
    expect(screen.getByText('content')).toBeInTheDocument();
  });

  it('is not latched: after an ignored exchange 401, a later real session death still redirects', async () => {
    installFetch(401);

    render(
      <SessionGuard>
        <div>content</div>
      </SessionGuard>,
    );

    // First 401: exchange credential failure, session alive -> ignored.
    store.getSessionResult = { data: { user: { id: 'u1' } } };
    await act(async () => {
      await fetch('/api/portfolio/positions/1/margin');
    });
    await waitFor(() => expect(getSessionMock).toHaveBeenCalledTimes(1));
    expect(replaceMock).not.toHaveBeenCalled();

    // Session genuinely dies later (e.g. revoked server-side).
    store.getSessionResult = { data: null };
    await act(async () => {
      await fetch('/api/portfolio/positions/1/margin');
    });

    await waitFor(() =>
      expect(replaceMock).toHaveBeenCalledWith(expect.stringContaining('/auth/sign-in')),
    );
  });
});
