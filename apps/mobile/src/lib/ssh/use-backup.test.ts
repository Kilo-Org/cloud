import { expect, it, vi } from 'vitest';

import { useSshBackup } from './use-backup';

const state = vi.hoisted(() => ({
  options: null as unknown,
  auth: { userId: 'user-1' as string | null, isSigningOut: false },
}));
vi.mock('@tanstack/react-query', () => ({
  useQuery: (options: unknown) => {
    state.options = options;
    return {};
  },
}));
vi.mock('@/lib/auth/auth-context', () => ({
  useAuth: () => ({
    utsUserId: state.auth.userId ?? undefined,
    isSigningOut: state.auth.isSigningOut,
  }),
}));
vi.mock('./use-ssh', () => ({ SSH_KEY: ['ssh'] }));
vi.mock('./store', () => ({ sshDatabase: vi.fn(() => Promise.resolve({})) }));
vi.mock('./backup-payload', () => ({ readSshBackup: () => ({}) }));

it('reads the on-device backup instead of waiting for the connectivity manager', () => {
  state.auth.userId = 'user-1';
  state.auth.isSigningOut = false;
  useSshBackup();
  expect(state.options).toMatchObject({
    networkMode: 'always',
    enabled: true,
    queryKey: ['ssh', 'backup', 'user-1'],
  });
  expect(state.options).not.toHaveProperty('enabled', false);
});

it('disables the backup query when signed out or signing out', () => {
  state.auth.userId = null;
  useSshBackup();
  expect(state.options).toMatchObject({ enabled: false });

  state.auth.userId = 'user-1';
  state.auth.isSigningOut = true;
  useSshBackup();
  expect(state.options).toMatchObject({ enabled: false });
});
