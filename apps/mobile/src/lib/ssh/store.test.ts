/* eslint-disable max-lines -- one suite owns every SSH store table's scoping contract */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type SshDatabase } from './database';
import {
  createSshDatabaseFromClient,
  createSshTestClient,
  createSshTestDatabase,
  scopeSshTestDatabase,
} from './database.test-helpers';
import {
  createForward,
  deleteForward,
  getForward,
  listForwards,
  type SshForwardInput,
} from './forwards';
import { createHost, deleteHost, getHost, listHosts, type SshHostInput, updateHost } from './hosts';
import { createKey, deleteKey, getKey, listKeys, type SshKeyInput, updateKey } from './keys';
import { findKnownHosts, listKnownHosts, removeKnownHost, trustHostKey } from './known-hosts';
import { createSnippet, deleteSnippet, getSnippet, listSnippets, updateSnippet } from './snippets';
import { setActiveSshAccountUserId } from './session/owner';
import {
  claimLegacySshDataForAccount,
  clearSshAccountData,
  clearSshAccountDataIfSignedOut,
  sshDatabase,
} from './store';

const encrypted = vi.hoisted(() => ({
  client: null as unknown,
  open: null as null | (() => Promise<unknown>),
}));

vi.mock('@/lib/persist/encrypted-kv', () => ({
  encryptedDatabase: () => (encrypted.open ? encrypted.open() : Promise.resolve(encrypted.client)),
}));

const ids = vi.hoisted(() => {
  let next = 0;
  return {
    nextId: () => {
      next += 1;
      return `id-${next}`;
    },
  };
});

vi.mock('expo-crypto', () => ({ randomUUID: ids.nextId }));

let db: SshDatabase = createSshTestDatabase();

beforeEach(() => {
  db = createSshTestDatabase();
  encrypted.client = null;
  encrypted.open = null;
  setActiveSshAccountUserId(null);
});

/** Fixture casts cover the rejection paths, which deliberately pass values the input type forbids. */
const hostInput = (label: string, extra: Record<string, unknown> = {}): SshHostInput =>
  ({
    label,
    hostname: `${label}.example.com`,
    username: 'igor',
    authMethod: 'password',
    ...extra,
  }) as unknown as SshHostInput;

const keyInput = (label: string, extra: Record<string, unknown> = {}): SshKeyInput =>
  ({
    label,
    algorithm: 'ed25519',
    source: 'generated',
    privateKeyOpenssh: `-----BEGIN OPENSSH PRIVATE KEY----- ${label}`,
    publicKeyOpenssh: `ssh-ed25519 AAAA ${label}`,
    fingerprintSha256: `SHA256:${label}`,
    ...extra,
  }) as unknown as SshKeyInput;

const host = (label: string, extra: Record<string, unknown> = {}) =>
  createHost(db, hostInput(label, extra));

const key = (label: string, extra: Record<string, unknown> = {}) =>
  createKey(db, keyInput(label, extra));

describe('the connection', () => {
  it('enforces foreign keys once the migrations have run', () => {
    expect(db.getAllSync<{ foreign_keys: number }>('PRAGMA foreign_keys', [])).toEqual([
      { foreign_keys: 1 },
    ]);
  });
});

describe('hosts', () => {
  it('lists by sort order, then label', () => {
    host('zulu', { sortOrder: 1 });
    host('alpha', { sortOrder: 0 });
    host('bravo', { sortOrder: 0 });

    expect(listHosts(db).map(row => row.label)).toEqual(['alpha', 'bravo', 'zulu']);
  });

  it('defaults the port, tmux, sort order and references', () => {
    const created = host('web');

    expect(created).toMatchObject({
      port: 22,
      tmuxAttach: false,
      sortOrder: 0,
      lastConnectedAt: null,
      keyId: null,
      jumpHostId: null,
    });
    expect(created.createdAt).toBe(created.updatedAt);
  });

  it('rejects a port outside 1-65535 and an unknown auth method on create', () => {
    expect(() => host('zero', { port: 0 })).toThrow();
    expect(() => host('high', { port: 65536 })).toThrow();
    expect(() => host('agent', { authMethod: 'agent' })).toThrow();
    expect(listHosts(db)).toEqual([]);
  });

  it('rejects a port outside 1-65535 on update', () => {
    const created = host('web');

    expect(() => updateHost(db, created.id, { port: 70000 })).toThrow();
    expect(getHost(db, created.id)?.port).toBe(22);
  });

  it('keeps the fields a patch does not name', () => {
    const created = host('web', { password: 'hunter2', tmuxAttach: true, tmuxSessionName: 'work' });

    const renamed = updateHost(db, created.id, { label: 'prod', lastConnectedAt: 500 });

    expect(renamed).toMatchObject({
      label: 'prod',
      password: 'hunter2',
      tmuxAttach: true,
      tmuxSessionName: 'work',
      lastConnectedAt: 500,
    });
  });

  it('nulls a host key reference when its key is deleted', () => {
    const created = key('laptop');
    const withKey = host('secure', { keyId: created.id, authMethod: 'key' });

    deleteKey(db, created.id);

    expect(getHost(db, withKey.id)?.keyId).toBeNull();
  });

  it('nulls a jump host reference when the jump host is deleted', () => {
    const jump = host('bastion');
    const behind = host('internal', { jumpHostId: jump.id });

    deleteHost(db, jump.id);

    expect(getHost(db, behind.id)?.jumpHostId).toBeNull();
  });

  it('deletes its snippets and forwards with it', () => {
    const doomed = host('doomed');
    const kept = host('kept');
    createSnippet(db, { label: 'deploy', command: 'make deploy', hostId: doomed.id });
    createSnippet(db, { label: 'global', command: 'uptime' });
    createForward(db, {
      hostId: doomed.id,
      direction: 'local',
      bindPort: 8080,
      destinationHost: 'db.internal',
      destinationPort: 5432,
    });
    createForward(db, {
      hostId: kept.id,
      direction: 'remote',
      bindPort: 9000,
      destinationHost: 'localhost',
      destinationPort: 3000,
    });

    deleteHost(db, doomed.id);

    expect(listSnippets(db).map(row => row.label)).toEqual(['global']);
    expect(listForwards(db).map(row => row.hostId)).toEqual([kept.id]);
  });
});

describe('keys', () => {
  it('creates, lists, reads and deletes one key', () => {
    const zulu = key('zulu');
    key('alpha');

    expect(listKeys(db).map(row => row.label)).toEqual(['alpha', 'zulu']);
    expect(getKey(db, zulu.id)).toEqual(zulu);

    deleteKey(db, zulu.id);

    expect(listKeys(db).map(row => row.label)).toEqual(['alpha']);
    expect(getKey(db, zulu.id)).toBeNull();
  });

  it('defaults the passphrase to null and rejects an unknown algorithm', () => {
    expect(key('laptop').passphrase).toBeNull();
    expect(() => key('bad', { algorithm: 'dsa' })).toThrow();
    expect(listKeys(db).map(row => row.label)).toEqual(['laptop']);
  });

  it('keeps the passphrase when a patch does not name it', () => {
    const created = key('laptop', { algorithm: 'rsa', passphrase: 'phrase' });

    const renamed = updateKey(db, created.id, { label: 'desktop' });

    expect(renamed).toMatchObject({ label: 'desktop', passphrase: 'phrase', algorithm: 'rsa' });
  });
});

describe('known hosts', () => {
  const hostKey = {
    hostPattern: '[example.com]:2222',
    keyAlgorithm: 'ssh-ed25519',
    publicKeyBase64: 'AAAAC3NzaC1lZDI1NTE5',
    fingerprintSha256: 'SHA256:first',
  };

  it('finds trusted keys by pattern ordered by algorithm', () => {
    const rsa = trustHostKey(db, {
      ...hostKey,
      keyAlgorithm: 'ssh-rsa',
      publicKeyBase64: 'AAAAB3NzaC1yc2E',
      fingerprintSha256: 'SHA256:rsa',
    });
    const ed25519 = trustHostKey(db, hostKey);

    expect(findKnownHosts(db, hostKey.hostPattern)).toEqual([ed25519, rsa]);
    expect(findKnownHosts(db, 'example.com')).toEqual([]);
  });

  it('rejects a second key for the same pattern and algorithm', () => {
    trustHostKey(db, hostKey);

    expect(() =>
      trustHostKey(db, {
        ...hostKey,
        publicKeyBase64: 'AAAAC3NzaC1yc2E',
        fingerprintSha256: 'SHA256:second',
      })
    ).toThrow();
    expect(listKnownHosts(db)).toHaveLength(1);
  });

  it('removes one entry', () => {
    const trusted = trustHostKey(db, hostKey);

    removeKnownHost(db, trusted.id);

    expect(listKnownHosts(db)).toEqual([]);
    expect(findKnownHosts(db, hostKey.hostPattern)).toEqual([]);
  });

  it('refuses an empty pattern or key', () => {
    expect(() => trustHostKey(db, { ...hostKey, hostPattern: '' })).toThrow();
    expect(() => trustHostKey(db, { ...hostKey, publicKeyBase64: '' })).toThrow();
    expect(listKnownHosts(db)).toEqual([]);
  });
});

describe('snippets', () => {
  it('orders by sort order then label, and defaults the newline', () => {
    createSnippet(db, { label: 'zulu', command: 'z', sortOrder: 1 });
    createSnippet(db, { label: 'bravo', command: 'b' });
    const saved = createSnippet(db, { label: 'alpha', command: 'a' });

    expect(listSnippets(db).map(row => row.label)).toEqual(['alpha', 'bravo', 'zulu']);
    expect(saved.appendNewline).toBe(true);
    expect(getSnippet(db, saved.id)).toEqual(saved);
  });
});

describe('forwards', () => {
  it('defaults the bind host and auto start and rejects a bad port or direction', () => {
    const owner = host('owner');
    const created = createForward(db, {
      hostId: owner.id,
      direction: 'local',
      bindPort: 8080,
      destinationHost: 'db.internal',
      destinationPort: 5432,
    });

    expect(created).toMatchObject({ bindHost: '127.0.0.1', autoStart: false, label: null });
    expect(getForward(db, created.id)).toEqual(created);
    expect(() =>
      createForward(db, {
        hostId: owner.id,
        direction: 'local',
        bindPort: 0,
        destinationHost: 'db.internal',
        destinationPort: 5432,
      })
    ).toThrow();
    expect(() =>
      createForward(db, {
        hostId: owner.id,
        direction: 'dynamic',
        bindPort: 1080,
        destinationHost: 'db.internal',
        destinationPort: 5432,
      } as unknown as SshForwardInput)
    ).toThrow();
    expect(listForwards(db)).toHaveLength(1);
  });
});

describe('account scoping', () => {
  const accountA = '00000000-0000-4000-8000-000000000001';
  const accountB = '00000000-0000-4000-8000-000000000002';

  it('keeps one account’s keys, hosts, known hosts, snippets and forwards out of another', () => {
    const shared = createSshTestDatabase(accountA);
    const other = scopeSshTestDatabase(shared, accountB);

    const secret = createKey(shared, keyInput('laptop', { passphrase: 'private-passphrase' }));
    const target = createHost(
      shared,
      hostInput('prod', { keyId: secret.id, password: 'host-secret' })
    );
    const known = trustHostKey(shared, {
      hostPattern: 'prod.example.com',
      keyAlgorithm: 'ssh-ed25519',
      publicKeyBase64: 'AAAAC3NzaC1lZDI1NTE5',
      fingerprintSha256: 'SHA256:prod',
    });
    const snippet = createSnippet(shared, {
      label: 'deploy',
      command: 'make deploy',
      hostId: target.id,
    });
    const forward = createForward(shared, {
      hostId: target.id,
      direction: 'local',
      bindPort: 8080,
      destinationHost: 'db.example.com',
      destinationPort: 5432,
    });

    expect(listKeys(other)).toEqual([]);
    expect(getKey(other, secret.id)).toBeNull();
    expect(updateKey(other, secret.id, { label: 'taken' })).toBeNull();
    deleteKey(other, secret.id);

    expect(listHosts(other)).toEqual([]);
    expect(getHost(other, target.id)).toBeNull();
    expect(updateHost(other, target.id, { label: 'taken' })).toBeNull();
    deleteHost(other, target.id);

    expect(listKnownHosts(other)).toEqual([]);
    expect(findKnownHosts(other, 'prod.example.com')).toEqual([]);
    removeKnownHost(other, known.id);

    expect(listSnippets(other)).toEqual([]);
    expect(getSnippet(other, snippet.id)).toBeNull();
    updateSnippet(other, snippet.id, { label: 'taken' });
    deleteSnippet(other, snippet.id);

    expect(listForwards(other)).toEqual([]);
    expect(getForward(other, forward.id)).toBeNull();
    deleteForward(other, forward.id);

    expect(getKey(shared, secret.id)).toMatchObject({
      label: 'laptop',
      passphrase: 'private-passphrase',
    });
    expect(getHost(shared, target.id)).toMatchObject({
      label: 'prod',
      password: 'host-secret',
      keyId: secret.id,
    });
    expect(listKnownHosts(shared)).toHaveLength(1);
    expect(listSnippets(shared)).toHaveLength(1);
    expect(listForwards(shared)).toHaveLength(1);
  });

  it('refuses cross-account references and allows the same host key per account', () => {
    const shared = createSshTestDatabase(accountA);
    const other = scopeSshTestDatabase(shared, accountB);
    const secret = createKey(shared, keyInput('laptop'));
    const jump = createHost(shared, hostInput('bastion'));

    expect(() => createHost(other, hostInput('stolen', { keyId: secret.id }))).toThrow();
    expect(() => createHost(other, hostInput('behind', { jumpHostId: jump.id }))).toThrow();
    expect(() => createSnippet(other, { label: 's', command: 'x', hostId: jump.id })).toThrow();
    expect(() =>
      createForward(other, {
        hostId: jump.id,
        direction: 'local',
        bindPort: 9000,
        destinationHost: 'local.example.com',
        destinationPort: 80,
      })
    ).toThrow();

    const hostKey = {
      hostPattern: 'shared.example.com',
      keyAlgorithm: 'ssh-ed25519',
      publicKeyBase64: 'AAAAC3NzaC1lZDI1NTE5',
      fingerprintSha256: 'SHA256:shared',
    };
    trustHostKey(shared, hostKey);
    trustHostKey(other, hostKey);

    expect(listKnownHosts(shared)).toHaveLength(1);
    expect(listKnownHosts(other)).toHaveLength(1);
  });

  it('fails closed when no account is active', async () => {
    setActiveSshAccountUserId(null);
    await expect(sshDatabase()).rejects.toThrow('no active account');
  });

  it('refuses a connection when the active account switches while opening', async () => {
    const client = createSshTestClient();
    const gate = Promise.withResolvers<unknown>();
    encrypted.open = () => gate.promise;
    setActiveSshAccountUserId(accountA);

    const opening = sshDatabase();
    setActiveSshAccountUserId(accountB);
    gate.resolve(client);

    await expect(opening).rejects.toThrow('ssh: active account changed');
  });

  it('refuses a connection when sign-out completes while opening', async () => {
    const client = createSshTestClient();
    const gate = Promise.withResolvers<unknown>();
    encrypted.open = () => gate.promise;
    setActiveSshAccountUserId(accountA);

    const opening = sshDatabase();
    setActiveSshAccountUserId(null);
    gate.resolve(client);

    await expect(opening).rejects.toThrow('ssh: active account changed');
  });

  it('claims only legacy unscoped rows once and clears the departing account plus legacy rows', async () => {
    const client = createSshTestClient();
    encrypted.client = client;
    const dbA = createSshDatabaseFromClient(client, accountA);
    const dbB = createSshDatabaseFromClient(client, accountB);

    const legacyKey = createKey(dbA, keyInput('legacy'));
    client.runSync('update ssh_keys set account_id = null where id = ?', legacyKey.id);
    const keyA = createKey(dbA, keyInput('owned-a'));
    const keyB = createKey(dbB, keyInput('owned-b'));

    await claimLegacySshDataForAccount(accountA);

    expect(getKey(dbA, legacyKey.id)).toMatchObject({ label: 'legacy' });
    expect(getKey(dbB, legacyKey.id)).toBeNull();
    expect(
      listKeys(dbA)
        .map(row => row.label)
        .sort()
    ).toEqual(['legacy', 'owned-a']);
    expect(listKeys(dbB).map(row => row.label)).toEqual(['owned-b']);

    await clearSshAccountData(accountA);

    expect(getKey(dbA, keyA.id)).toBeNull();
    expect(getKey(dbA, legacyKey.id)).toBeNull();
    expect(getKey(dbB, keyB.id)).toMatchObject({ label: 'owned-b' });

    await clearSshAccountData(null);

    expect(listKeys(dbB)).toEqual([]);
    encrypted.client = null;
  });

  it('wipes every row on a signed-out launch only while no account is active', async () => {
    const client = createSshTestClient();
    encrypted.client = client;
    const dbA = createSshDatabaseFromClient(client, accountA);
    const keyA = createKey(dbA, keyInput('owned-a'));

    setActiveSshAccountUserId(accountA);
    await clearSshAccountDataIfSignedOut();
    expect(getKey(dbA, keyA.id)).toMatchObject({ label: 'owned-a' });

    setActiveSshAccountUserId(null);
    await clearSshAccountDataIfSignedOut();
    expect(listKeys(dbA)).toEqual([]);
    encrypted.client = null;
  });
});
