/* eslint-disable max-lines -- the SSH store behavior suite shares one SQLite harness across hosts, keys, known hosts, snippets, forwards and account scoping. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ACTIVE_USER_ID_KEY, SSH_LEGACY_ROWS_STATE_KEY } from '@/lib/storage-keys';

import { type SshDatabase } from './database';
import { createSshTestDatabase } from './database.test-helpers';
import {
  createForward,
  deleteForward,
  getForward,
  listForwards,
  type SshForwardInput,
  updateForward,
} from './forwards';
import { createHost, deleteHost, getHost, listHosts, type SshHostInput, updateHost } from './hosts';
import { createKey, deleteKey, getKey, listKeys, type SshKeyInput, updateKey } from './keys';
import { findKnownHosts, listKnownHosts, removeKnownHost, trustHostKey } from './known-hosts';
import {
  createSnippet,
  deleteSnippet,
  getSnippet,
  listSnippets,
  reorderSnippets,
  updateSnippet,
} from './snippets';
import {
  claimLegacySshRows,
  clearSshRowsForSignOut,
  purgeLegacySshRows,
  sshDatabase,
} from './store';

const secureStoreMock = vi.hoisted(() => {
  const items = new Map<string, string>();
  return {
    items,
    getItemAsync: vi.fn((key: string) => Promise.resolve(items.get(key) ?? null)),
    setItemAsync: vi.fn((key: string, value: string) => {
      items.set(key, value);
      return Promise.resolve();
    }),
    deleteItemAsync: vi.fn((key: string) => {
      items.delete(key);
      return Promise.resolve();
    }),
  };
});

vi.mock('expo-secure-store', () => ({
  getItemAsync: secureStoreMock.getItemAsync,
  setItemAsync: secureStoreMock.setItemAsync,
  deleteItemAsync: secureStoreMock.deleteItemAsync,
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

const sshStoreEnv = vi.hoisted(() => ({
  activeUserId: null as string | null,
  openGate: null as Promise<void> | null,
  client: undefined as
    | {
        getAllSync: <T>(source: string, ...params: (string | number | null)[]) => T[];
        runSync: (source: string, ...params: (string | number | null)[]) => void;
        withTransactionSync: (task: () => void) => void;
      }
    | undefined,
}));

vi.mock('@/lib/persist/encrypted-kv', () => ({
  encryptedDatabase: async () => {
    const gate = sshStoreEnv.openGate;
    if (gate) {
      await gate;
    }
    const client = sshStoreEnv.client;
    if (!client) {
      throw new Error('test encrypted database is not configured');
    }
    return client;
  },
}));

vi.mock('./session/owner', () => ({
  getActiveSshAccountUserId: () => sshStoreEnv.activeUserId,
}));

let db: SshDatabase = createSshTestDatabase();

beforeEach(() => {
  db = createSshTestDatabase();
  sshStoreEnv.activeUserId = null;
  sshStoreEnv.openGate = null;
  sshStoreEnv.client = rawClientFor(db);
  secureStoreMock.items.clear();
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

function rawClientFor(database: SshDatabase) {
  return {
    getAllSync: <T>(source: string, ...params: (string | number | null)[]): T[] =>
      database.getAllSync<T>(source, params),
    runSync: (source: string, ...params: (string | number | null)[]): void => {
      database.runSync(source, params);
    },
    withTransactionSync: (task: () => void): void => {
      database.withTransactionSync(task);
    },
  };
}

const SSH_TABLE_NAMES = [
  'ssh_forwards',
  'ssh_snippets',
  'ssh_known_hosts',
  'ssh_hosts',
  'ssh_keys',
] as const;

// eslint-disable-next-line max-params -- the seed names its account, fixture suffix and port independently
function seedAccount(database: SshDatabase, account: string, suffix: string, port: number) {
  const scoped: SshDatabase = { ...database, userId: account };
  const createdKey = createKey(scoped, keyInput(`key-${suffix}`));
  const createdHost = createHost(
    scoped,
    hostInput(`host-${suffix}`, { authMethod: 'key', keyId: createdKey.id })
  );
  const createdKnownHost = trustHostKey(scoped, {
    hostPattern: `[${suffix}.example.com]:${port}`,
    keyAlgorithm: 'ssh-ed25519',
    publicKeyBase64: 'AAAAC3NzaC1lZDI1NTE5',
    fingerprintSha256: `SHA256:${suffix}`,
  });
  const createdSnippet = createSnippet(scoped, {
    label: `snippet-${suffix}`,
    command: 'pwd',
    hostId: createdHost.id,
  });
  const createdForward = createForward(scoped, {
    hostId: createdHost.id,
    direction: 'local',
    bindPort: port,
    destinationHost: 'db.example.com',
    destinationPort: 5432,
  });
  return {
    key: createdKey,
    host: createdHost,
    knownHost: createdKnownHost,
    snippet: createdSnippet,
    forward: createdForward,
  };
}

function markAccountRowsLegacy(database: SshDatabase, account: string): void {
  for (const table of SSH_TABLE_NAMES) {
    database.runSync(`update ${table} set user_id = ? where user_id = ?`, ['', account]);
  }
}

function countRows(
  database: SshDatabase,
  table: (typeof SSH_TABLE_NAMES)[number],
  userId?: string
): number {
  const rows =
    userId === undefined
      ? database.getAllSync<{ count: number }>(`select count(*) as count from ${table}`, [])
      : database.getAllSync<{ count: number }>(
          `select count(*) as count from ${table} where user_id = ?`,
          [userId]
        );
  return rows[0]?.count ?? 0;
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

describe('account isolation', () => {
  const scopedTo = (userId: string): SshDatabase => ({ ...db, userId });

  const knownHost = {
    hostPattern: '[shared.example.com]:2222',
    keyAlgorithm: 'ssh-ed25519',
    publicKeyBase64: 'AAAAC3NzaC1lZDI1NTE5',
    fingerprintSha256: 'SHA256:shared',
  };

  it('keeps every SSH collection and reference invisible to another account', () => {
    const first = scopedTo('account-a');
    const second = scopedTo('account-b');
    const createdKey = createKey(first, keyInput('laptop', { passphrase: 'secret' }));
    const createdHost = createHost(first, {
      ...hostInput('web', { authMethod: 'key', keyId: createdKey.id }),
      password: 'host-secret',
    });
    const createdKnownHost = trustHostKey(first, knownHost);
    const createdSnippet = createSnippet(first, {
      label: 'deploy',
      command: 'make deploy',
      hostId: createdHost.id,
    });
    const createdForward = createForward(first, {
      hostId: createdHost.id,
      direction: 'local',
      bindPort: 8080,
      destinationHost: 'db.example.com',
      destinationPort: 5432,
    });

    expect(listKeys(first).map(row => row.id)).toEqual([createdKey.id]);
    expect(listKeys(second)).toEqual([]);
    expect(getKey(second, createdKey.id)).toBeNull();
    expect(listHosts(second)).toEqual([]);
    expect(getHost(second, createdHost.id)).toBeNull();
    expect(listKnownHosts(second)).toEqual([]);
    expect(findKnownHosts(second, knownHost.hostPattern)).toEqual([]);
    expect(listSnippets(second)).toEqual([]);
    expect(getSnippet(second, createdSnippet.id)).toBeNull();
    expect(listForwards(second)).toEqual([]);
    expect(getForward(second, createdForward.id)).toBeNull();

    updateHost(second, createdHost.id, { label: 'hijacked' });
    updateKey(second, createdKey.id, { label: 'hijacked' });
    deleteHost(second, createdHost.id);
    deleteKey(second, createdKey.id);
    removeKnownHost(second, createdKnownHost.id);
    expect(listHosts(first)[0]?.label).toBe('web');
    expect(listKeys(first)[0]?.label).toBe('laptop');

    expect(() =>
      createHost(second, hostInput('borrow', { authMethod: 'key', keyId: createdKey.id }))
    ).toThrow();
    expect(() => createHost(second, hostInput('jump', { jumpHostId: createdHost.id }))).toThrow();
    expect(() =>
      createSnippet(second, { label: 'borrow', command: 'id', hostId: createdHost.id })
    ).toThrow();
    expect(() =>
      createForward(second, {
        hostId: createdHost.id,
        direction: 'local',
        bindPort: 9090,
        destinationHost: 'destination.example.com',
        destinationPort: 80,
      })
    ).toThrow();

    const otherKnownHost = trustHostKey(second, {
      ...knownHost,
      publicKeyBase64: 'AAAAC3NzaC1lZDI1NTE5b3RoZXI',
      fingerprintSha256: 'SHA256:other',
    });
    expect(findKnownHosts(second, knownHost.hostPattern)).toEqual([otherKnownHost]);
    expect(findKnownHosts(first, knownHost.hostPattern)).toEqual([createdKnownHost]);
  });

  it('keeps cross-account updates, deletes, reorders and host references inside their own account', () => {
    const first = scopedTo('account-a');
    const second = scopedTo('account-b');
    const firstKey = createKey(first, keyInput('first-key'));
    const firstHost = createHost(
      first,
      hostInput('first-host', { authMethod: 'key', keyId: firstKey.id })
    );
    const firstSnippet = createSnippet(first, {
      label: 'first-snippet',
      command: 'pwd',
      hostId: firstHost.id,
    });
    const firstSnippet2 = createSnippet(first, {
      label: 'first-snippet-2',
      command: 'ls',
      hostId: firstHost.id,
      sortOrder: 1,
    });
    const firstForward = createForward(first, {
      hostId: firstHost.id,
      direction: 'local',
      bindPort: 8080,
      destinationHost: 'db.example.com',
      destinationPort: 5432,
    });
    const secondKey = createKey(second, keyInput('second-key'));
    const secondHost = createHost(
      second,
      hostInput('second-host', { authMethod: 'key', keyId: secondKey.id })
    );
    const secondSnippet = createSnippet(second, {
      label: 'second-snippet',
      command: 'id',
      hostId: secondHost.id,
    });
    const secondForward = createForward(second, {
      hostId: secondHost.id,
      direction: 'remote',
      bindPort: 9090,
      destinationHost: 'destination.example.com',
      destinationPort: 3000,
    });
    const firstOrder = listSnippets(first).map(row => [row.id, row.sortOrder]);

    expect(updateSnippet(second, firstSnippet.id, { label: 'hijacked' })).toBeNull();
    expect(getSnippet(first, firstSnippet.id)?.label).toBe('first-snippet');
    expect(() => updateSnippet(second, secondSnippet.id, { hostId: firstHost.id })).toThrow();
    deleteSnippet(second, firstSnippet.id);
    expect(getSnippet(first, firstSnippet.id)).not.toBeNull();
    expect(() => {
      reorderSnippets(second, [firstSnippet.id]);
    }).toThrow();
    expect(() => {
      reorderSnippets(second, [secondSnippet.id, firstSnippet2.id]);
    }).toThrow();
    expect(listSnippets(first).map(row => [row.id, row.sortOrder])).toEqual(firstOrder);

    expect(() => updateHost(second, secondHost.id, { keyId: firstKey.id })).toThrow();
    expect(() => updateHost(second, secondHost.id, { jumpHostId: firstHost.id })).toThrow();
    expect(getHost(second, secondHost.id)).toMatchObject({
      keyId: secondKey.id,
      jumpHostId: null,
    });

    const secondForwardInput = {
      hostId: secondHost.id,
      direction: 'remote' as const,
      bindPort: 9090,
      destinationHost: 'destination.example.com',
      destinationPort: 3000,
      autoStart: false,
      label: null,
    };
    expect(() =>
      updateForward(second, secondForward.id, { ...secondForwardInput, hostId: firstHost.id })
    ).toThrow();
    expect(() => updateForward(second, firstForward.id, secondForwardInput)).toThrow();
    expect(getForward(second, secondForward.id)?.hostId).toBe(secondHost.id);
    expect(getForward(first, firstForward.id)?.hostId).toBe(firstHost.id);
    deleteForward(second, firstForward.id);
    expect(getForward(first, firstForward.id)).not.toBeNull();
    deleteForward(second, secondForward.id);
    expect(getForward(second, secondForward.id)).toBeNull();
  });

  it('refuses a database handle without an account scope', () => {
    expect(() => listKeys(scopedTo(''))).toThrow();
    expect(() => listKeys(scopedTo('   '))).toThrow();
  });
});

describe('store account scope', () => {
  it('fails closed without an active account and binds the database to the active account', async () => {
    sshStoreEnv.activeUserId = null;
    await expect(sshDatabase()).rejects.toThrow('no signed-in account');

    sshStoreEnv.activeUserId = 'account-a';
    const scoped = await sshDatabase();
    expect(scoped.userId).toBe('account-a');
  });

  it('refuses a handle when the active account changes while the database opens', async () => {
    sshStoreEnv.activeUserId = 'account-a';
    const switchGate = Promise.withResolvers<undefined>();
    sshStoreEnv.openGate = switchGate.promise;
    const switched = sshDatabase();
    sshStoreEnv.activeUserId = 'account-b';
    switchGate.resolve(undefined);
    await expect(switched).rejects.toThrow('signed-in account changed');

    const signOutGate = Promise.withResolvers<undefined>();
    sshStoreEnv.openGate = signOutGate.promise;
    const signedOut = sshDatabase();
    sshStoreEnv.activeUserId = null;
    signOutGate.resolve(undefined);
    await expect(signedOut).rejects.toThrow('no signed-in account');
  });

  it('claims unscoped legacy rows for the restoring account only', async () => {
    const legacy = seedAccount(db, 'account-legacy', 'legacy', 8080);
    markAccountRowsLegacy(db, 'account-legacy');
    seedAccount(db, 'account-b', 'kept', 8081);
    sshStoreEnv.activeUserId = 'account-c';
    secureStoreMock.items.set(ACTIVE_USER_ID_KEY, 'account-c');

    await expect(claimLegacySshRows('   ')).rejects.toThrow();
    await claimLegacySshRows('account-c');

    for (const table of SSH_TABLE_NAMES) {
      expect(countRows(db, table, 'account-c')).toBe(1);
      expect(countRows(db, table, 'account-b')).toBe(1);
      expect(countRows(db, table, '')).toBe(0);
    }
    expect(listKeys({ ...db, userId: 'account-c' }).map(row => row.id)).toEqual([legacy.key.id]);
    expect(getHost({ ...db, userId: 'account-c' }, legacy.host.id)).not.toBeNull();
    expect(secureStoreMock.items.has(SSH_LEGACY_ROWS_STATE_KEY)).toBe(true);
  });

  it('does not claim legacy rows without the stored identity of the restoring account', async () => {
    seedAccount(db, 'account-legacy', 'legacy', 8080);
    markAccountRowsLegacy(db, 'account-legacy');
    seedAccount(db, 'account-b', 'kept', 8081);
    sshStoreEnv.activeUserId = 'account-c';

    await claimLegacySshRows('account-c');

    for (const table of SSH_TABLE_NAMES) {
      expect(countRows(db, table, 'account-c')).toBe(0);
      expect(countRows(db, table, '')).toBe(1);
    }

    secureStoreMock.items.set(ACTIVE_USER_ID_KEY, 'account-legacy');
    await claimLegacySshRows('account-c');

    for (const table of SSH_TABLE_NAMES) {
      expect(countRows(db, table, 'account-c')).toBe(0);
      expect(countRows(db, table, '')).toBe(1);
    }

    secureStoreMock.items.set(ACTIVE_USER_ID_KEY, 'account-c');
    sshStoreEnv.activeUserId = 'account-b';
    await claimLegacySshRows('account-c');

    for (const table of SSH_TABLE_NAMES) {
      expect(countRows(db, table, 'account-c')).toBe(0);
      expect(countRows(db, table, '')).toBe(1);
    }
  });

  it('does not claim legacy rows after a purge that could not open the store', async () => {
    const legacy = seedAccount(db, 'account-legacy', 'legacy', 8080);
    markAccountRowsLegacy(db, 'account-legacy');
    seedAccount(db, 'account-b', 'kept', 8081);
    sshStoreEnv.client = undefined;

    await expect(purgeLegacySshRows()).rejects.toThrow('not configured');
    expect(secureStoreMock.items.has(SSH_LEGACY_ROWS_STATE_KEY)).toBe(true);

    sshStoreEnv.client = rawClientFor(db);
    sshStoreEnv.activeUserId = 'account-b';
    secureStoreMock.items.set(ACTIVE_USER_ID_KEY, 'account-b');
    await claimLegacySshRows('account-b');

    for (const table of SSH_TABLE_NAMES) {
      expect(countRows(db, table, '')).toBe(1);
      expect(countRows(db, table, 'account-b')).toBe(1);
    }
    expect(listKeys({ ...db, userId: 'account-b' }).map(row => row.id)).not.toContain(
      legacy.key.id
    );

    await purgeLegacySshRows();

    for (const table of SSH_TABLE_NAMES) {
      expect(countRows(db, table, '')).toBe(0);
      expect(countRows(db, table, 'account-b')).toBe(1);
    }
  });

  it('purges only unscoped legacy rows', async () => {
    seedAccount(db, 'account-legacy', 'legacy', 8080);
    markAccountRowsLegacy(db, 'account-legacy');
    seedAccount(db, 'account-b', 'kept', 8081);

    await purgeLegacySshRows();

    for (const table of SSH_TABLE_NAMES) {
      expect(countRows(db, table, '')).toBe(0);
      expect(countRows(db, table, 'account-b')).toBe(1);
      expect(countRows(db, table)).toBe(1);
    }
  });

  it('clears the departing account and legacy rows without touching another account', async () => {
    seedAccount(db, 'account-a', 'departing', 8080);
    seedAccount(db, 'account-legacy', 'legacy', 8082);
    markAccountRowsLegacy(db, 'account-legacy');
    seedAccount(db, 'account-b', 'kept', 8081);

    await clearSshRowsForSignOut('account-a');

    for (const table of SSH_TABLE_NAMES) {
      expect(countRows(db, table, 'account-a')).toBe(0);
      expect(countRows(db, table, '')).toBe(0);
      expect(countRows(db, table, 'account-b')).toBe(1);
      expect(countRows(db, table)).toBe(1);
    }
  });

  it.each([null, '', '   '])(
    'deletes every SSH row when the departing account is unknown (%j)',
    async userId => {
      seedAccount(db, 'account-a', 'one', 8080);
      seedAccount(db, 'account-b', 'two', 8081);

      await clearSshRowsForSignOut(userId);

      for (const table of SSH_TABLE_NAMES) {
        expect(countRows(db, table)).toBe(0);
      }
    }
  );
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
