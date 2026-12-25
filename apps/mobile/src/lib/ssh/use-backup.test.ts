import { expect, it, vi } from 'vitest';

import { useSshBackup } from './use-backup';

const state = vi.hoisted(() => ({
  options: null as unknown,
  scope: { accountId: 'account-1' as string | null, enabled: true },
}));
vi.mock('@tanstack/react-query', () => ({
  useQuery: (options: unknown) => {
    state.options = options;
    return {};
  },
}));
vi.mock('./use-ssh', () => ({
  SSH_KEY: ['ssh'],
  useSshAccountScope: () => state.scope,
}));
vi.mock('./store', () => ({ sshDatabase: () => Promise.resolve({}) }));
vi.mock('./backup-payload', () => ({ readSshBackup: () => ({}) }));

it('reads the on-device backup instead of waiting for the connectivity manager', () => {
  useSshBackup();
  expect(state.options).toMatchObject({
    networkMode: 'always',
    enabled: true,
    queryKey: ['ssh', 'backup', 'account-1'],
  });
});

it('does not run while signed out or signing out', () => {
  state.scope = { accountId: null, enabled: false };
  useSshBackup();
  expect(state.options).toMatchObject({ enabled: false, queryKey: ['ssh', 'backup', null] });
  state.scope = { accountId: 'account-1', enabled: true };
});
