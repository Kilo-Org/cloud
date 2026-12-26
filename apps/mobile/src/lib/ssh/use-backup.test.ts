import { afterEach, expect, it, vi } from 'vitest';

import { useSshBackup, useSshExportMinPassphraseChars } from './use-backup';

const state = vi.hoisted(() => ({
  options: null as unknown,
  minPassphraseChars: 8,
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
vi.mock('./native', () => ({
  sshPackage: () => Promise.resolve({ exportMinPassphraseChars: () => state.minPassphraseChars }),
}));
afterEach(() => {
  state.minPassphraseChars = 8;
});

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

it('loads the export passphrase minimum from the native package', async () => {
  state.minPassphraseChars = 10;
  useSshExportMinPassphraseChars();
  const options = state.options as {
    queryFn: () => Promise<number>;
  };
  expect(options).toMatchObject({
    networkMode: 'always',
    staleTime: Infinity,
    queryKey: ['ssh', 'export-min-passphrase-chars'],
  });
  await expect(options.queryFn()).resolves.toBe(10);
});
