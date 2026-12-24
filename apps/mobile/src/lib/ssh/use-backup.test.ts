import { expect, it, vi } from 'vitest';

import { useSshBackup } from './use-backup';

const state = vi.hoisted(() => ({
  options: null as unknown,
  account: '00000000-0000-4000-8000-000000000001' as string | null,
}));
vi.mock('@tanstack/react-query', () => ({
  useQuery: (options: unknown) => {
    state.options = options;
    return {};
  },
}));
vi.mock('./use-ssh', () => ({ SSH_KEY: ['ssh'] }));
vi.mock('./use-active-account', () => ({
  useActiveSshAccountUserId: () => state.account,
}));
vi.mock('./store', () => ({ sshDatabase: () => Promise.resolve({}) }));
vi.mock('./backup-payload', () => ({ readSshBackup: () => ({}) }));

it('reads the on-device backup instead of waiting for the connectivity manager', () => {
  state.account = '00000000-0000-4000-8000-000000000001';
  useSshBackup();
  expect(state.options).toMatchObject({
    queryKey: ['ssh', 'backup', state.account],
    networkMode: 'always',
    enabled: true,
  });
});

it('stays disabled while no account is active', () => {
  state.account = null;
  useSshBackup();
  expect(state.options).toMatchObject({
    queryKey: ['ssh', 'backup', null],
    networkMode: 'always',
    enabled: false,
  });
});
