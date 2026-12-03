import { useEffect, useState } from 'react';

import { getOwnerId, subscribeToAuth } from '@/shared/auth/neonAuth';

export type SessionStatus = 'checking' | 'authenticated' | 'anonymous' | 'error';

/** Keeps the application gate in step with the browser's Neon session. */
export function useSession(): {
  status: SessionStatus;
  ownerId: string | null;
  retry: () => void;
} {
  const [attempt, setAttempt] = useState(0);
  const [status, setStatus] = useState<SessionStatus>('checking');
  const [ownerId, setOwnerId] = useState<string | null>(null);

  useEffect(() => {
    let mounted = true;
    let receivedAuthEvent = false;
    const unsubscribe = subscribeToAuth((_event, session) => {
      receivedAuthEvent = true;
      if (mounted) {
        setOwnerId(session?.user?.id ?? null);
        setStatus(session ? 'authenticated' : 'anonymous');
      }
    });

    void getOwnerId().then(
      (id) => {
        if (!mounted || receivedAuthEvent) return;
        setOwnerId(id);
        setStatus(id ? 'authenticated' : 'anonymous');
      },
      () => {
        if (mounted && !receivedAuthEvent) setStatus('error');
      },
    );

    return () => {
      mounted = false;
      unsubscribe();
    };
  }, [attempt]);

  return {
    status,
    ownerId,
    retry: () => {
      setStatus('checking');
      setAttempt((value) => value + 1);
    },
  };
}
