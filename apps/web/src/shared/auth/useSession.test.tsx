import { act, render, screen } from '@testing-library/react';
import type { AuthChangeEvent, NeonAuthSession as Session } from '@/shared/auth/neonAuth';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const auth = vi.hoisted(() => ({
  getAccessToken: vi.fn(),
  getOwnerId: vi.fn(),
  subscribeToAuth: vi.fn(),
}));

vi.mock('@/shared/auth/neonAuth', () => auth);

import { useSession } from '@/shared/auth/useSession';

function deferred<Value>() {
  let resolve!: (value: Value) => void;
  const promise = new Promise<Value>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function SessionStatus() {
  const { status } = useSession();
  return <output>{status}</output>;
}

let emitAuth: (event: AuthChangeEvent, session: Session | null) => void;

beforeEach(() => {
  auth.getOwnerId.mockReset();
  auth.getAccessToken.mockReset();
  auth.subscribeToAuth.mockReset();
  auth.subscribeToAuth.mockImplementation(
    (callback: (event: AuthChangeEvent, session: Session | null) => void) => {
      emitAuth = callback;
      return vi.fn();
    },
  );
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('useSession', () => {
  it('subscribes before awaiting the initial session and keeps the gate closed meanwhile', async () => {
    const session = deferred<string | null>();
    auth.getOwnerId.mockReturnValue(session.promise);

    render(<SessionStatus />);

    expect(screen.getByText('checking')).toBeInTheDocument();
    expect(auth.subscribeToAuth).toHaveBeenCalledExactlyOnceWith(expect.any(Function));
    expect(auth.getOwnerId).toHaveBeenCalledExactlyOnceWith();
    expect(auth.subscribeToAuth.mock.invocationCallOrder[0]).toBeLessThan(
      auth.getOwnerId.mock.invocationCallOrder[0],
    );

    session.resolve(null);
    expect(await screen.findByText('anonymous')).toBeInTheDocument();
  });

  it('does not let a late initial read overwrite a newer auth event', async () => {
    const session = deferred<string | null>();
    auth.getOwnerId.mockReturnValue(session.promise);
    render(<SessionStatus />);

    emitAuth('SIGNED_IN', { user: { id: 'owner' } });
    expect(await screen.findByText('authenticated')).toBeInTheDocument();

    session.resolve(null);
    await act(async () => {
      await session.promise;
    });
    expect(screen.getByText('authenticated')).toBeInTheDocument();
  });

  it('unsubscribes and ignores a late initial read after unmount', async () => {
    const session = deferred<string | null>();
    const unsubscribe = vi.fn();
    auth.getOwnerId.mockReturnValue(session.promise);
    auth.subscribeToAuth.mockReturnValue(unsubscribe);
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { unmount } = render(<SessionStatus />);

    unmount();
    session.resolve('jwt-one');
    await act(async () => {
      await session.promise;
    });

    expect(unsubscribe).toHaveBeenCalledExactlyOnceWith();
    expect(consoleError).not.toHaveBeenCalled();
  });
});

it('exposes owner identity when an authenticated session changes without signing out', async () => {
  auth.getOwnerId.mockReturnValue(new Promise(() => {}));
  function Owner() {
    const session = useSession();
    return (
      <output>
        {session.status}:{session.ownerId ?? 'none'}
      </output>
    );
  }
  render(<Owner />);
  act(() => emitAuth('SIGNED_IN', { user: { id: 'owner-a' } }));
  expect(screen.getByText('authenticated:owner-a')).toBeInTheDocument();
  act(() => emitAuth('SIGNED_IN', { user: { id: 'owner-b' } }));
  expect(screen.getByText('authenticated:owner-b')).toBeInTheDocument();
  act(() => emitAuth('SIGNED_OUT', null));
  expect(screen.getByText('anonymous:none')).toBeInTheDocument();
});

it('waits for the Neon owner without requesting a token or mounting an unidentified owner', async () => {
  const owner = deferred<string | null>();
  auth.getOwnerId.mockReturnValue(owner.promise);
  auth.getAccessToken.mockResolvedValue('fast-token');
  render(<SessionStatus />);
  await act(async () => {
    await Promise.resolve();
  });
  expect(screen.getByText('checking')).toBeInTheDocument();
  expect(auth.getAccessToken).not.toHaveBeenCalled();
  owner.resolve('owner-a');
  expect(await screen.findByText('authenticated')).toBeInTheDocument();
});
it('reports a transient initial Neon session failure as recoverable', async () => {
  auth.getOwnerId.mockRejectedValue(new Error('offline'));
  render(<SessionStatus />);
  expect(await screen.findByText('error')).toBeInTheDocument();
});
