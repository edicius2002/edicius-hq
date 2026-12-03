import { vi } from 'vitest';

// Feature tests exercise authenticated data paths without making Better Auth HTTP calls.
// Auth lifecycle tests supply their own Better Auth client.
vi.mock('better-auth/client', () => ({
  createAuthClient: () => ({
    getSession: async () => ({ data: { user: { id: 'test-owner' } }, error: null }),
    token: async () => ({ data: { token: 'test-token' }, error: null }),
    $store: { atoms: { $sessionSignal: { subscribe: () => () => {} } } },
  }),
}));
