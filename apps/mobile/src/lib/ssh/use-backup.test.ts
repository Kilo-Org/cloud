import { expect, it, vi } from 'vitest';

import { useSshBackup } from './use-backup';

const state = vi.hoisted(() => ({
  options: null as unknown,
  userId: 'user-1' as string | null,
}));
vi.mock('@tanstack/react-query', () => ({
  useQuery: (options: unknown) => {
    state.options = options;
    return {};
  },
}));
vi.mock('./use-ssh', () => ({
  SSH_KEY: ['ssh'],
  useSshAccountUserId: () => state.userId,
}));
vi.mock('./store', () => ({ sshDatabase: () => Promise.resolve({}) }));
vi.mock('./backup-payload', () => ({ readSshBackup: () => ({}) }));

it('reads the on-device backup instead of waiting for the connectivity manager', () => {
  state.userId = 'user-1';
  useSshBackup();
  expect(state.options).toMatchObject({ networkMode: 'always', enabled: true });
  expect(state.options).not.toHaveProperty('enabled', false);
});

it('stays disabled while signed out so no account can read the backup', () => {
  state.userId = null;
  useSshBackup();
  expect(state.options).toMatchObject({ networkMode: 'always', enabled: false });
});
