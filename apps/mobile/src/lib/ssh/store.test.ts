/* eslint-disable max-lines -- one suite covers per-account isolation and legacy-row lifecycle across the SSH stores. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { bumpAuthEpoch } from '@/lib/auth/auth-epoch';

import { type SqlValue, type SshDatabase } from './database';
import { createSshTestDatabase, TEST_SSH_USER_ID } from './database.test-helpers';
import {
  createForward,
  getForward,
  listForwards,
  type SshForwardInput,
  updateForward,
} from './forwards';
import { createHost, deleteHost, getHost, listHosts, type SshHostInput, updateHost } from './hosts';
import { createKey, deleteKey, getKey, listKeys, type SshKeyInput, updateKey } from './keys';
import { findKnownHosts, listKnownHosts, removeKnownHost, trustHostKey } from './known-hosts';
import { getActiveSshAccountUserId, setActiveSshAccountUserId } from './session/owner';
import { createSnippet, getSnippet, listSnippets, updateSnippet } from './snippets';
import {
  claimLegacySshRows,
  clearSshRowsForAccount,
  clearSshRowsForOtherAccounts,
  deleteLegacySshRows,
  SshAccountRequiredError,
  sshDatabase,
} from './store';

const ids = vi.hoisted(() => {
  let next = 0;
  return {
    nextId: () => {
      next += 1;
      return `id-${next}`;
    },
  };
});

const kv = vi.hoisted(() => ({
  client: null as {
    getAllSync: <T>(source: string, ...params: SqlValue[]) => T[];
    runSync: (source: string, ...params: SqlValue[]) => void;
    withTransactionSync: (task: () => void) => void;
  } | null,
  open: null as Promise<{
    getAllSync: <T>(source: string, ...params: SqlValue[]) => T[];
    runSync: (source: string, ...params: SqlValue[]) => void;
    withTransactionSync: (task: () => void) => void;
  } | null> | null,
}));

vi.mock('expo-crypto', () => ({ randomUUID: ids.nextId }));
vi.mock('@/lib/persist/encrypted-kv', () => ({
  encryptedDatabase: () => kv.open ?? Promise.resolve(kv.client),
}));

const OTHER_SSH_USER_ID = '00000000-0000-4000-8000-000000000002';
const SSH_TABLES = [
  'ssh_forwards',
  'ssh_snippets',
  'ssh_known_hosts',
  'ssh_hosts',
  'ssh_keys',
] as const;

function exposeClient(db: SshDatabase) {
  return {
    getAllSync: <T>(source: string, ...params: SqlValue[]) => db.getAllSync<T>(source, params),
    runSync: (source: string, ...params: SqlValue[]) => {
      db.runSync(source, params);
    },
    withTransactionSync: (task: () => void) => {
      db.withTransactionSync(task);
    },
  };
}

let db: SshDatabase = createSshTestDatabase();

beforeEach(() => {
  db = createSshTestDatabase();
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

function seedAccount(database: SshDatabase, label: string) {
  const createdKey = createKey(database, keyInput(`${label}-key`));
  const createdHost = createHost(database, hostInput(`${label}-host`, { keyId: createdKey.id }));
  const createdSnippet = createSnippet(database, {
    label: `${label}-snippet`,
    command: `echo ${label}`,
    hostId: createdHost.id,
  });
  const createdForward = createForward(database, {
    hostId: createdHost.id,
    direction: 'local',
    bindPort: 8080,
    destinationHost: 'db.example.test',
    destinationPort: 5432,
  });
  const createdKnownHost = trustHostKey(database, {
    hostPattern: `${label}.example.com`,
    keyAlgorithm: 'ssh-ed25519',
    publicKeyBase64: `AQID-${label}`,
    fingerprintSha256: `SHA256:${label}`,
  });
  return {
    key: createdKey,
    host: createdHost,
    snippet: createdSnippet,
    forward: createdForward,
    knownHost: createdKnownHost,
  };
}

function detachUserId(database: SshDatabase, rows: ReturnType<typeof seedAccount>): void {
  database.runSync('update ssh_keys set user_id = null where id = ?', [rows.key.id]);
  database.runSync('update ssh_hosts set user_id = null where id = ?', [rows.host.id]);
  database.runSync('update ssh_known_hosts set user_id = null where id = ?', [rows.knownHost.id]);
  database.runSync('update ssh_snippets set user_id = null where id = ?', [rows.snippet.id]);
  database.runSync('update ssh_forwards set user_id = null where id = ?', [rows.forward.id]);
}

function countRows(
  database: SshDatabase,
  table: (typeof SSH_TABLES)[number],
  filter: { where?: string; params?: SqlValue[] } = {}
): number {
  return (
    database.getAllSync<{ count: number }>(
      `select count(*) as count from ${table} where ${filter.where ?? '1 = 1'}`,
      filter.params ?? []
    )[0]?.count ?? 0
  );
}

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

  it('rejects control characters in the tmux session name on create and update', () => {
    expect(() => host('bad', { tmuxSessionName: 'work\u0003session' })).toThrow();
    const created = host('web', { tmuxSessionName: 'work' });

    expect(() => updateHost(db, created.id, { tmuxSessionName: 'work\u001Bsession' })).toThrow();
    expect(getHost(db, created.id)?.tmuxSessionName).toBe('work');
  });

  it('accepts printable tmux session names', () => {
    expect(host('a', { tmuxSessionName: "my 'work' café" }).tmuxSessionName).toBe("my 'work' café");
    expect(host('b', { tmuxSessionName: '' }).tmuxSessionName).toBe('');
    expect(host('c', { tmuxSessionName: null }).tmuxSessionName).toBeNull();
  });

  it('still reads a stored row whose tmux session name contains control characters', () => {
    db.runSync(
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
        'igor',
        'password',
        1,
        'work\u0003session',
        0,
        1,
        1,
      ]
    );

    expect(getHost(db, 'legacy')?.tmuxSessionName).toBe('work\u0003session');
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
  it('ships a sort index matching the list ordering', () => {
    const columns = db.getAllSync<{ name: string }>(
      'pragma index_info(ssh_snippets_sort_order)',
      []
    );

    expect(columns.map(column => column.name)).toEqual(['user_id', 'sort_order', 'label']);
  });

  it('orders by sort order then label, and defaults the newline', () => {
    createSnippet(db, { label: 'zulu', command: 'z', sortOrder: 1 });
    createSnippet(db, { label: 'bravo', command: 'b' });
    const saved = createSnippet(db, { label: 'alpha', command: 'a' });

    expect(listSnippets(db).map(row => row.label)).toEqual(['alpha', 'bravo', 'zulu']);
    expect(saved.appendNewline).toBe(true);
    expect(getSnippet(db, saved.id)).toEqual(saved);
  });
});

describe('account isolation', () => {
  it('keeps every ssh table read, write, update and delete within its account', () => {
    const owner = createSshTestDatabase();
    const other: SshDatabase = { ...owner, userId: OTHER_SSH_USER_ID };
    const ownerKey = createKey(owner, keyInput('owner-key'));
    const ownerHost = createHost(owner, hostInput('owner-host', { keyId: ownerKey.id }));
    const ownerSnippet = createSnippet(owner, {
      label: 'owner-snippet',
      command: 'echo owner',
      hostId: ownerHost.id,
    });
    const ownerForward = createForward(owner, {
      hostId: ownerHost.id,
      direction: 'local',
      bindPort: 8080,
      destinationHost: 'db.example.test',
      destinationPort: 5432,
    });
    const ownerKnownHost = trustHostKey(owner, {
      hostPattern: 'example.com',
      keyAlgorithm: 'ssh-ed25519',
      publicKeyBase64: 'AQID',
      fingerprintSha256: 'SHA256:owner',
    });

    expect(listKeys(other)).toEqual([]);
    expect(listHosts(other)).toEqual([]);
    expect(listSnippets(other)).toEqual([]);
    expect(listForwards(other)).toEqual([]);
    expect(listKnownHosts(other)).toEqual([]);
    expect(getKey(other, ownerKey.id)).toBeNull();
    expect(getHost(other, ownerHost.id)).toBeNull();
    expect(getSnippet(other, ownerSnippet.id)).toBeNull();
    expect(getForward(other, ownerForward.id)).toBeNull();
    expect(findKnownHosts(other, 'example.com')).toEqual([]);
    expect(updateHost(other, ownerHost.id, { label: 'renamed' })).toBeNull();
    expect(updateKey(other, ownerKey.id, { label: 'renamed' })).toBeNull();
    expect(updateSnippet(other, ownerSnippet.id, { label: 'renamed' })).toBeNull();
    expect(() =>
      updateForward(other, ownerForward.id, {
        hostId: ownerHost.id,
        direction: 'local',
        bindPort: 8080,
        destinationHost: 'db.example.test',
        destinationPort: 5432,
      })
    ).toThrow();
    deleteHost(other, ownerHost.id);
    deleteKey(other, ownerKey.id);
    expect(listHosts(owner).map(row => row.label)).toEqual(['owner-host']);
    expect(listKeys(owner).map(row => row.label)).toEqual(['owner-key']);
    expect(getHost(owner, ownerHost.id)?.label).toBe('owner-host');
    expect(getKey(owner, ownerKey.id)?.label).toBe('owner-key');
    expect(findKnownHosts(owner, 'example.com')).toEqual([ownerKnownHost]);
  });

  it('allows distinct accounts to trust the same host key and rejects cross-account references', () => {
    const owner = createSshTestDatabase();
    const other: SshDatabase = { ...owner, userId: OTHER_SSH_USER_ID };
    const hostKey = {
      hostPattern: 'example.com',
      keyAlgorithm: 'ssh-ed25519',
      publicKeyBase64: 'AQID',
      fingerprintSha256: 'SHA256:shared',
    };
    const ownerKey = createKey(owner, keyInput('owner-key'));
    const ownerHost = createHost(owner, hostInput('owner-host'));
    const ownerSnippet = createSnippet(owner, { label: 'owner-snippet', command: 'echo owner' });
    const ownerForward = createForward(owner, {
      hostId: ownerHost.id,
      direction: 'local',
      bindPort: 8080,
      destinationHost: 'db.example.test',
      destinationPort: 5432,
    });

    trustHostKey(owner, hostKey);
    expect(() => trustHostKey(other, hostKey)).not.toThrow();
    expect(listKnownHosts(owner)).toHaveLength(1);
    expect(listKnownHosts(other)).toHaveLength(1);
    expect(() =>
      createHost(other, hostInput('with-foreign-key', { keyId: ownerKey.id }))
    ).toThrow();
    expect(() =>
      createHost(other, hostInput('with-foreign-jump', { jumpHostId: ownerHost.id }))
    ).toThrow();
    expect(() =>
      createSnippet(other, { label: 'foreign', command: 'echo', hostId: ownerHost.id })
    ).toThrow();
    expect(() =>
      createForward(other, {
        hostId: ownerHost.id,
        direction: 'local',
        bindPort: 8081,
        destinationHost: 'db.example.test',
        destinationPort: 5432,
      })
    ).toThrow();
    expect(listHosts(other)).toEqual([]);
    expect(getSnippet(owner, ownerSnippet.id)?.label).toBe('owner-snippet');
    expect(getForward(owner, ownerForward.id)?.bindPort).toBe(8080);
  });
});

describe('store lifecycle', () => {
  let raw: SshDatabase = db;
  let owner: SshDatabase = db;
  let other: SshDatabase = { ...db, userId: OTHER_SSH_USER_ID };

  beforeEach(() => {
    raw = createSshTestDatabase();
    kv.client = exposeClient(raw);
    setActiveSshAccountUserId(TEST_SSH_USER_ID);
    const legacy = seedAccount({ ...raw, userId: 'legacy-temp' }, 'legacy');
    detachUserId(raw, legacy);
    owner = raw;
    other = { ...raw, userId: OTHER_SSH_USER_ID };
    seedAccount(owner, 'owner');
    seedAccount(other, 'other');
  });

  afterEach(() => {
    setActiveSshAccountUserId(null);
    kv.client = null;
    kv.open = null;
  });

  it('refuses a handle when the active account changes while the database opens', async () => {
    const open = Promise.withResolvers<typeof kv.client>();
    kv.open = open.promise;
    setActiveSshAccountUserId(TEST_SSH_USER_ID);
    const pending = sshDatabase();
    setActiveSshAccountUserId(OTHER_SSH_USER_ID);
    open.resolve(kv.client);

    await expect(pending).rejects.toBeInstanceOf(SshAccountRequiredError);

    const clear = Promise.withResolvers<typeof kv.client>();
    kv.open = clear.promise;
    const clearing = sshDatabase();
    setActiveSshAccountUserId(null);
    clear.resolve(kv.client);

    await expect(clearing).rejects.toBeInstanceOf(SshAccountRequiredError);
  });

  it('refuses a handle when an account boundary returns to the same account while opening', async () => {
    const open = Promise.withResolvers<typeof kv.client>();
    kv.open = open.promise;
    setActiveSshAccountUserId(TEST_SSH_USER_ID);
    const pending = sshDatabase();
    setActiveSshAccountUserId(null);
    bumpAuthEpoch();
    setActiveSshAccountUserId(TEST_SSH_USER_ID);
    open.resolve(kv.client);

    await expect(pending).rejects.toBeInstanceOf(SshAccountRequiredError);
  });

  it('refuses to open a scoped handle without an active account and binds the active account', async () => {
    setActiveSshAccountUserId(null);
    await expect(sshDatabase()).rejects.toBeInstanceOf(SshAccountRequiredError);

    setActiveSshAccountUserId(OTHER_SSH_USER_ID);
    const scoped = await sshDatabase();

    expect(scoped.userId).toBe(OTHER_SSH_USER_ID);
    expect(getActiveSshAccountUserId()).toBe(OTHER_SSH_USER_ID);
    expect(listHosts(scoped).map(row => row.label)).toEqual(['other-host']);
  });

  it('removes the leaving account and legacy rows while keeping another account', async () => {
    await clearSshRowsForAccount(TEST_SSH_USER_ID);

    expect(listHosts(owner)).toEqual([]);
    expect(listKeys(owner)).toEqual([]);
    expect(listKnownHosts(owner)).toEqual([]);
    expect(listSnippets(owner)).toEqual([]);
    expect(listForwards(owner)).toEqual([]);
    expect(listHosts(other).map(row => row.label)).toEqual(['other-host']);
    expect(listKeys(other)).toHaveLength(1);
    expect(listKnownHosts(other)).toHaveLength(1);
    expect(listSnippets(other)).toHaveLength(1);
    expect(listForwards(other)).toHaveLength(1);
    for (const table of SSH_TABLES) {
      expect(countRows(raw, table, { where: 'user_id is null' }), table).toBe(0);
      expect(
        countRows(raw, table, { where: 'user_id = ?', params: [OTHER_SSH_USER_ID] }),
        table
      ).toBe(1);
    }
  });

  it('removes legacy and other accounts rows while keeping the incoming account', async () => {
    await clearSshRowsForOtherAccounts(TEST_SSH_USER_ID);

    expect(listHosts(owner).map(row => row.label)).toEqual(['owner-host']);
    expect(listKeys(owner)).toHaveLength(1);
    expect(listKnownHosts(owner)).toHaveLength(1);
    expect(listSnippets(owner)).toHaveLength(1);
    expect(listForwards(owner)).toHaveLength(1);
    expect(listHosts(other)).toEqual([]);
    expect(listKeys(other)).toEqual([]);
    expect(listKnownHosts(other)).toEqual([]);
    expect(listSnippets(other)).toEqual([]);
    expect(listForwards(other)).toEqual([]);
    for (const table of SSH_TABLES) {
      expect(countRows(raw, table, { where: 'user_id is null' }), table).toBe(0);
      expect(
        countRows(raw, table, { where: 'user_id = ?', params: [TEST_SSH_USER_ID] }),
        table
      ).toBe(1);
    }
  });

  it('removes every SSH row when the leaving account is unknown', async () => {
    await clearSshRowsForAccount(null);

    expect(listHosts(owner)).toEqual([]);
    expect(listHosts(other)).toEqual([]);
    for (const table of SSH_TABLES) {
      expect(countRows(raw, table), table).toBe(0);
    }
  });

  it('deletes only unclaimed legacy rows', async () => {
    await deleteLegacySshRows();

    expect(listHosts(owner).map(row => row.label)).toEqual(['owner-host']);
    expect(listHosts(other).map(row => row.label)).toEqual(['other-host']);
    for (const table of SSH_TABLES) {
      expect(countRows(raw, table, { where: 'user_id is null' }), table).toBe(0);
      expect(
        countRows(raw, table, { where: 'user_id = ?', params: [TEST_SSH_USER_ID] }),
        table
      ).toBe(1);
      expect(
        countRows(raw, table, { where: 'user_id = ?', params: [OTHER_SSH_USER_ID] }),
        table
      ).toBe(1);
    }
  });

  it('claims legacy rows for the restored account and drops conflicting known hosts and forwards', async () => {
    const ownerForward = listForwards(owner)[0];
    if (!ownerForward) {
      throw new Error('Expected the seeded owner forward');
    }
    raw.runSync(
      `insert into ssh_known_hosts (id, user_id, host_pattern, key_algorithm, public_key_base64,
         fingerprint_sha256, added_at)
       values (?, null, ?, ?, ?, ?, ?)`,
      ['legacy-conflict', 'owner.example.com', 'ssh-ed25519', 'AQID-conflict', 'SHA256:conflict', 1]
    );
    raw.runSync(
      `insert into ssh_forwards (id, user_id, host_id, direction, bind_host, bind_port,
         destination_host, destination_port, auto_start, label)
       values (?, null, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        'legacy-forward-conflict',
        ownerForward.hostId,
        ownerForward.direction,
        ownerForward.bindHost,
        ownerForward.bindPort,
        'db.example.test',
        5433,
        0,
        null,
      ]
    );

    await claimLegacySshRows(TEST_SSH_USER_ID);

    expect(listHosts(owner).map(row => row.label)).toEqual(['legacy-host', 'owner-host']);
    expect(listKeys(owner)).toHaveLength(2);
    expect(listSnippets(owner).map(row => row.label)).toEqual(['legacy-snippet', 'owner-snippet']);
    expect(listForwards(owner)).toHaveLength(2);
    expect(listKnownHosts(owner).map(row => row.hostPattern)).toEqual([
      'legacy.example.com',
      'owner.example.com',
    ]);
    expect(
      listKnownHosts(owner).find(row => row.hostPattern === 'owner.example.com')
    ).toMatchObject({ fingerprintSha256: 'SHA256:owner' });
    expect(listHosts(other).map(row => row.label)).toEqual(['other-host']);
    expect(
      countRows(raw, 'ssh_known_hosts', { where: 'id = ?', params: ['legacy-conflict'] })
    ).toBe(0);
    expect(
      countRows(raw, 'ssh_forwards', { where: 'id = ?', params: ['legacy-forward-conflict'] })
    ).toBe(0);
    expect(listForwards(owner).map(row => row.id)).toContain(ownerForward.id);
    for (const table of SSH_TABLES) {
      expect(countRows(raw, table, { where: 'user_id is null' }), table).toBe(0);
      expect(
        countRows(raw, table, { where: 'user_id = ?', params: [OTHER_SSH_USER_ID] }),
        table
      ).toBe(1);
    }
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
