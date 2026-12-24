import { expect, it, vi } from 'vitest';

import { mergeSshBackup } from './backup-merge';
import { parseSshBackup, readSshBackup } from './backup-payload';
import { createSshTestDatabase, TEST_SSH_USER_ID } from './database.test-helpers';
import { createHost, listHosts } from './hosts';

vi.mock('expo-crypto', () => ({ randomUUID: () => crypto.randomUUID() }));

it('exports a legacy host with an unusable tmux session name and restores it', () => {
  const source = createSshTestDatabase();
  source.runSync(
    `insert into ssh_hosts (
      id, user_id, label, hostname, port, username, auth_method, tmux_attach, tmux_session_name,
      sort_order, created_at, updated_at
    ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      'legacy',
      TEST_SSH_USER_ID,
      'legacy',
      'legacy.test',
      22,
      'test',
      'password',
      1,
      'work\u0003session',
      0,
      1,
      1,
    ]
  );
  const exported = readSshBackup(source);
  expect(exported.hosts[0]?.tmuxSessionName).toBeNull();
  const restored = createSshTestDatabase();
  mergeSshBackup(restored, parseSshBackup(JSON.stringify(exported)));
  expect(listHosts(restored)).toMatchObject([
    { label: 'legacy', tmuxAttach: true, tmuxSessionName: null },
  ]);
});

it('restores a host that still waits for its key', () => {
  const source = createSshTestDatabase();
  createHost(source, {
    label: 'imported',
    hostname: 'imported.test',
    username: 'test',
    authMethod: 'key',
  });
  const destination = createSshTestDatabase();
  mergeSshBackup(destination, parseSshBackup(JSON.stringify(readSshBackup(source))));
  expect(listHosts(destination)).toMatchObject([
    { label: 'imported', authMethod: 'key', keyId: null },
  ]);
});
