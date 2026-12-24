import { expect, it, vi } from 'vitest';

import { useSshBackup } from './use-backup';

const state = vi.hoisted(() => ({
  options: null as unknown,
  accountId: '00000000-0000-4000-8000-000000000002' as string | null,
}));
vi.mock('@tanstack/react-query', () => ({
  useQuery: (options: unknown) => {
    state.options = options;
    return {};
  },
}));
vi.mock('./use-ssh', () => ({ SSH_KEY: ['ssh'], useSshAccountId: () => state.accountId }));
vi.mock('./store', () => ({ sshDatabase: () => Promise.resolve({}) }));
vi.mock('./backup-payload', () => ({ readSshBackup: () => ({}) }));

it('reads the active account backup instead of waiting for the connectivity manager', () => {
  useSshBackup();
  expect(state.options).toMatchObject({
    networkMode: 'always',
    enabled: true,
    queryKey: ['ssh', 'backup', state.accountId],
  });
});

it('stays disabled and account-keyed while signed out', () => {
  state.accountId = null;
  useSshBackup();
  expect(state.options).toMatchObject({
    enabled: false,
    queryKey: ['ssh', 'backup', null],
  });
});
