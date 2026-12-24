import { describe, expect, it, vi } from 'vitest';

import { requireAccountUserId, SshAccountRequiredError } from './database';
import { createSshTestDatabase, withSshTestAccount } from './database.test-helpers';
import { createForward, listForwards } from './forwards';
import { createHost, listHosts } from './hosts';
import { createKey, listKeys } from './keys';
import { listKnownHosts, trustHostKey } from './known-hosts';
import {
  adoptLegacySshRowsForAccount,
  clearLegacySshRows,
  clearSshStoreForSignOut,
} from './sign-out';
import { createSnippet, listSnippets } from './snippets';

vi.mock('expo-crypto', () => ({ randomUUID: () => crypto.randomUUID() }));

const HOST_KEY = {
  hostPattern: 'web.example.com',
  keyAlgorithm: 'ssh-ed25519',
  publicKeyBase64: 'AAAA',
  fingerprintSha256: 'SHA256:web',
};

function populate(db: ReturnType<typeof createSshTestDatabase>, secret: string) {
  const key = createKey(db, {
    label: `key-${secret}`,
    algorithm: 'ed25519',
    source: 'generated',
    privateKeyOpenssh: `private-${secret}`,
    publicKeyOpenssh: `public-${secret}`,
    fingerprintSha256: `SHA256:${secret}`,
  });
  const host = createHost(db, {
    label: `host-${secret}`,
    hostname: `${secret}.test`,
    username: 'user',
    authMethod: 'key',
    keyId: key.id,
  });
  trustHostKey(db, HOST_KEY);
  createSnippet(db, { label: `snippet-${secret}`, command: 'pwd', hostId: host.id });
  createForward(db, {
    hostId: host.id,
    direction: 'local',
    bindPort: 8080,
    destinationHost: 'localhost',
    destinationPort: 80,
  });
  return { key, host };
}

function moveToLegacy(db: ReturnType<typeof createSshTestDatabase>): void {
  for (const table of [
    'ssh_forwards',
    'ssh_snippets',
    'ssh_known_hosts',
    'ssh_hosts',
    'ssh_keys',
  ]) {
    db.runSync(`update ${table} set account_user_id = ''`, []);
  }
}

describe('clearing the SSH store at an account boundary', () => {
  it('wipes the leaving account and legacy rows while keeping another account', async () => {
    const accountA = createSshTestDatabase('account-a');
    const accountB = withSshTestAccount(accountA, 'account-b');
    populate(accountA, 'a');
    populate(accountB, 'b');
    accountA.runSync("update ssh_keys set account_user_id = '' where label = 'key-a'", []);

    await clearSshStoreForSignOut(accountA, 'account-a');

    expect(listKeys(accountA)).toEqual([]);
    expect(listHosts(accountA)).toEqual([]);
    expect(listKnownHosts(accountA)).toEqual([]);
    expect(listSnippets(accountA)).toEqual([]);
    expect(listForwards(accountA)).toEqual([]);
    expect(listKeys(accountA).filter(row => row.label === 'key-a')).toEqual([]);
    expect(listHosts(accountB)).toHaveLength(1);
    expect(listKeys(accountB)).toHaveLength(1);
    expect(listKnownHosts(accountB)).toHaveLength(1);
    expect(listSnippets(accountB)).toHaveLength(1);
    expect(listForwards(accountB)).toHaveLength(1);
    expect(
      accountA.getAllSync<{ count: number }>(
        "select count(*) as count from ssh_keys where account_user_id = ''",
        []
      )
    ).toEqual([{ count: 0 }]);
  });

  it('wipes every account when the leaving account is unknown', async () => {
    const accountA = createSshTestDatabase('account-a');
    const accountB = withSshTestAccount(accountA, 'account-b');
    populate(accountA, 'a');
    populate(accountB, 'b');

    await clearSshStoreForSignOut(accountA, null);

    for (const db of [accountA, accountB]) {
      expect(listKeys(db)).toEqual([]);
      expect(listHosts(db)).toEqual([]);
      expect(listKnownHosts(db)).toEqual([]);
      expect(listSnippets(db)).toEqual([]);
      expect(listForwards(db)).toEqual([]);
    }
  });

  it('waits for an open shared transaction before wiping', async () => {
    const accountA = createSshTestDatabase('account-a');
    populate(accountA, 'a');
    let open = true;
    const db = { ...accountA, isInTransactionSync: () => open };

    const pending = clearSshStoreForSignOut(db, 'account-a');
    setTimeout(() => {
      open = false;
    }, 5);
    await pending;

    expect(listKeys(accountA)).toEqual([]);
    expect(listHosts(accountA)).toEqual([]);
  });

  it('skips the wipe when its fence closes before the transaction opens', async () => {
    const accountA = createSshTestDatabase('account-a');
    populate(accountA, 'a');

    await clearSshStoreForSignOut(accountA, 'account-a', () => false);

    expect(listKeys(accountA)).toHaveLength(1);
    expect(listHosts(accountA)).toHaveLength(1);
  });
});

describe('adopting legacy SSH rows on session restore', () => {
  it('moves legacy rows to the restored account and resolves known-host collisions', async () => {
    const accountA = createSshTestDatabase('account-a');
    const accountB = withSshTestAccount(accountA, 'account-b');
    populate(accountA, 'legacy');
    moveToLegacy(accountA);

    trustHostKey(accountA, { ...HOST_KEY, publicKeyBase64: 'AAAA-scoped' });

    await adoptLegacySshRowsForAccount(accountA, 'account-a');

    expect(listKeys(accountA).map(row => row.label)).toEqual(['key-legacy']);
    expect(listHosts(accountA).map(row => row.label)).toEqual(['host-legacy']);
    expect(listSnippets(accountA).map(row => row.label)).toEqual(['snippet-legacy']);
    expect(listForwards(accountA)).toHaveLength(1);
    expect(listKnownHosts(accountA)).toMatchObject([
      { hostPattern: HOST_KEY.hostPattern, publicKeyBase64: 'AAAA-scoped' },
    ]);
    expect(listKeys(accountB)).toEqual([]);
    expect(listHosts(accountB)).toEqual([]);
    expect(
      accountA.getAllSync<{ count: number }>(
        "select count(*) as count from ssh_keys where account_user_id = ''",
        []
      )
    ).toEqual([{ count: 0 }]);
  });

  it('refuses to adopt rows without a valid account', async () => {
    const db = createSshTestDatabase('account-a');
    await expect(adoptLegacySshRowsForAccount(db, '')).rejects.toThrow(SshAccountRequiredError);
    for (const id of [null, '', '   ']) {
      expect(() => requireAccountUserId(id)).toThrow(SshAccountRequiredError);
    }
    expect(requireAccountUserId(' account-a ')).toBe('account-a');
  });

  it('clears only legacy rows before a fresh sign-in publishes its account', async () => {
    const accountA = createSshTestDatabase('account-a');
    const accountB = withSshTestAccount(accountA, 'account-b');
    populate(accountA, 'a');
    populate(accountB, 'b');
    accountA.runSync("update ssh_keys set account_user_id = '' where label = 'key-a'", []);

    await clearLegacySshRows(accountA);

    expect(listKeys(accountA)).toEqual([]);
    expect(listHosts(accountA).map(row => row.label)).toEqual(['host-a']);
    expect(listHosts(accountB).map(row => row.label)).toEqual(['host-b']);
    expect(
      accountA.getAllSync<{ count: number }>(
        "select count(*) as count from ssh_keys where account_user_id = ''",
        []
      )
    ).toEqual([{ count: 0 }]);
  });
});
