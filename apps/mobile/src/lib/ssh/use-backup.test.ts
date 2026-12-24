import { beforeEach, expect, it, vi } from 'vitest';

import { useSshBackup } from './use-backup';

const state = vi.hoisted(() => ({
  options: null as null | Record<string, unknown>,
  userId: 'user-1' as string | undefined,
}));
vi.mock('@tanstack/react-query', () => ({
  useQuery: (options: Record<string, unknown>) => {
    state.options = options;
    return {};
  },
}));
vi.mock('@/lib/auth/auth-context', () => ({
  useAuth: () => ({ utsUserId: state.userId }),
}));
vi.mock('./use-ssh', () => ({ SSH_KEY: ['ssh'] }));
vi.mock('./store', () => ({ sshDatabase: () => Promise.resolve({}) }));
vi.mock('./backup-payload', () => ({ readSshBackup: () => ({}) }));

beforeEach(() => {
  state.options = null;
  state.userId = 'user-1';
});

it('reads the on-device backup instead of waiting for the connectivity manager', () => {
  useSshBackup();
  expect(state.options).toMatchObject({
    networkMode: 'always',
    enabled: true,
    queryKey: ['ssh', 'user-1', 'backup'],
  });
});

it('disables the backup query and keys it per account while signed out', () => {
  useSshBackup();
  expect(state.options?.enabled).toBe(true);

  state.userId = 'user-2';
  useSshBackup();
  expect(state.options?.queryKey).toEqual(['ssh', 'user-2', 'backup']);

  state.userId = undefined;
  useSshBackup();
  expect(state.options).toMatchObject({
    enabled: false,
    queryKey: ['ssh', null, 'backup'],
  });
});
