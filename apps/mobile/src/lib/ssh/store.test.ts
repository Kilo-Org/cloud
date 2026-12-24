/* eslint-disable max-lines -- one suite owns the store queries and their account-boundary clear */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { setProtectedDataAvailable } from '@/lib/protected-data';

import { type SqlValue } from './database';
import { createSshTestDatabase, type SshTestDatabase } from './database.test-helpers';
import { createForward, getForward, listForwards, type SshForwardInput } from './forwards';
import { createHost, deleteHost, getHost, listHosts, type SshHostInput, updateHost } from './hosts';
import { createKey, deleteKey, getKey, listKeys, type SshKeyInput, updateKey } from './keys';
import { findKnownHosts, listKnownHosts, removeKnownHost, trustHostKey } from './known-hosts';
import { createSnippet, getSnippet, listSnippets } from './snippets';
import { classifySshStorageFailure, clearSshStore, sshDatabase } from './store';

const ids = vi.hoisted(() => {
  let next = 0;
  return {
    nextId: () => {
      next += 1;
      return `id-${next}`;
    },
  };
});

type RawSshClient = {
  getAllSync: (source: string, params?: SqlValue[]) => unknown;
  runSync: (source: string, params?: SqlValue[]) => void;
  withTransactionSync: (task: () => void) => void;
  isInTransactionSync: () => boolean;
};

const persistMock = vi.hoisted(() => ({
  client: null as RawSshClient | null,
  encryptedDatabase: vi.fn<() => Promise<RawSshClient | null>>(),
}));

const telemetryMock = vi.hoisted(() => ({ captureTelemetry: vi.fn() }));

vi.mock('expo-crypto', () => ({ randomUUID: ids.nextId }));
vi.mock('@/lib/persist/encrypted-kv', () => ({
  encryptedDatabase: persistMock.encryptedDatabase,
}));
vi.mock('@/lib/telemetry/error-sink', () => telemetryMock);

function rawClient(
  database: SshTestDatabase,
  isInTransaction: () => boolean = () => database.isInTransactionSync()
): RawSshClient {
  return {
    getAllSync: (source, params = []) => database.getAllSync(source, params),
    runSync: (source, params = []) => {
      database.runSync(source, params);
    },
    withTransactionSync: task => {
      database.withTransactionSync(task);
    },
    isInTransactionSync: isInTransaction,
  };
}

let db: SshTestDatabase = createSshTestDatabase();

beforeEach(() => {
  db = createSshTestDatabase();
  persistMock.client = rawClient(db);
  persistMock.encryptedDatabase.mockReset();
  persistMock.encryptedDatabase.mockImplementation(() => Promise.resolve(persistMock.client));
  telemetryMock.captureTelemetry.mockReset();
  setProtectedDataAvailable(true);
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

describe('account-boundary clear', () => {
  function seedEverySshTable(): void {
    const storedKey = key('persisted', { passphrase: 'secret-passphrase' });
    const storedHost = host('persisted-host', {
      password: 'secret-password',
      keyId: storedKey.id,
      authMethod: 'key',
    });
    trustHostKey(db, {
      hostPattern: 'persisted.example.test',
      keyAlgorithm: 'ssh-ed25519',
      publicKeyBase64: 'AAAAC3NzaC1lZDI1NTE5',
      fingerprintSha256: 'SHA256:persisted',
    });
    createSnippet(db, {
      label: 'persisted-snippet',
      command: 'make deploy',
      hostId: storedHost.id,
    });
    createForward(db, {
      hostId: storedHost.id,
      direction: 'local',
      bindPort: 8080,
      destinationHost: 'db.example.test',
      destinationPort: 5432,
    });
  }

  it('deletes every persisted SSH table even while foreign keys are enforced', async () => {
    seedEverySshTable();

    await clearSshStore();

    expect(listKeys(db)).toEqual([]);
    expect(listHosts(db)).toEqual([]);
    expect(listKnownHosts(db)).toEqual([]);
    expect(listSnippets(db)).toEqual([]);
    expect(listForwards(db)).toEqual([]);
  });

  it('waits for an open shared transaction and keeps every row until it closes', async () => {
    seedEverySshTable();
    db.runSync('BEGIN', []);
    expect(db.isInTransactionSync()).toBe(true);

    let settled = false;
    const clearing = clearSshStore();
    const tracked = (async () => {
      await clearing;
      settled = true;
    })();
    await new Promise(resolve => {
      setTimeout(resolve, 10);
    });

    expect(settled).toBe(false);
    expect(listKeys(db).map(row => row.label)).toEqual(['persisted']);
    expect(listForwards(db)).toHaveLength(1);

    db.runSync('COMMIT', []);
    await tracked;

    expect(settled).toBe(true);
    expect(listKeys(db)).toEqual([]);
    expect(listForwards(db)).toEqual([]);
  });

  it('keeps every row and reports telemetry when an open transaction times out', async () => {
    seedEverySshTable();
    db.runSync('BEGIN', []);
    const now = vi.spyOn(Date, 'now');
    let ticks = 0;
    now.mockImplementation(() => {
      ticks += 1;
      return ticks * 3_000;
    });

    try {
      await clearSshStore();

      expect(telemetryMock.captureTelemetry).toHaveBeenCalledWith({
        error: expect.any(Error),
        level: 'warning',
        tags: { 'error.subsystem': 'ssh', 'error.operation': 'clear-store' },
      });
      expect(listKeys(db).map(row => row.label)).toEqual(['persisted']);
      expect(listForwards(db)).toHaveLength(1);
    } finally {
      now.mockRestore();
      db.runSync('COMMIT', []);
      await clearSshStore();
    }
  });

  it('defers the wipe while protected data is unavailable and completes it before opening', async () => {
    seedEverySshTable();
    setProtectedDataAvailable(false);

    await clearSshStore();

    expect(persistMock.encryptedDatabase).not.toHaveBeenCalled();
    expect(listKeys(db).map(row => row.label)).toEqual(['persisted']);
    expect(listForwards(db)).toHaveLength(1);

    setProtectedDataAvailable(true);
    const opened = await sshDatabase();

    expect(listKeys(opened)).toEqual([]);
    expect(listForwards(opened)).toEqual([]);
  });

  it('reports a delete failure without rejecting and retries before the next open', async () => {
    seedEverySshTable();
    const failure = new Error('database is locked');
    persistMock.client = {
      getAllSync: (source, params = []) => db.getAllSync(source, params),
      runSync: () => {
        throw failure;
      },
      withTransactionSync: task => {
        task();
      },
      isInTransactionSync: () => false,
    };

    await expect(clearSshStore()).resolves.toBeUndefined();

    expect(telemetryMock.captureTelemetry).toHaveBeenCalledWith({
      error: failure,
      level: 'warning',
      tags: { 'error.subsystem': 'ssh', 'error.operation': 'clear-store' },
    });
    expect(listKeys(db).map(row => row.label)).toEqual(['persisted']);

    persistMock.client = rawClient(db);
    const opened = await sshDatabase();

    expect(listKeys(opened)).toEqual([]);
    expect(listForwards(opened)).toEqual([]);
  });

  it('refuses to open the store while a pending wipe still cannot complete', async () => {
    seedEverySshTable();
    const failure = new Error('database is locked');
    persistMock.encryptedDatabase.mockRejectedValue(failure);

    try {
      await clearSshStore();
      const rejection = await sshDatabase().catch((error: unknown) => error);

      expect(rejection).toBeInstanceOf(Error);
      expect((rejection as Error).message).toContain('SSH data could not be cleared');
      expect(classifySshStorageFailure(rejection)).toBe('locked');
      expect(listKeys(db).map(row => row.label)).toEqual(['persisted']);
      expect(telemetryMock.captureTelemetry).toHaveBeenCalledTimes(2);
    } finally {
      persistMock.encryptedDatabase.mockReset();
      persistMock.encryptedDatabase.mockImplementation(() => Promise.resolve(persistMock.client));
      await clearSshStore();
    }
  });

  it('exposes a retry when the pending wipe times out on an open transaction', async () => {
    seedEverySshTable();
    db.runSync('BEGIN', []);
    const now = vi.spyOn(Date, 'now');
    let ticks = 0;
    now.mockImplementation(() => {
      ticks += 1;
      return ticks * 3_000;
    });

    try {
      await clearSshStore();
      const rejection = await sshDatabase().catch((error: unknown) => error);

      expect((rejection as Error).message).toContain('SSH data could not be cleared');
      expect(classifySshStorageFailure(rejection)).toBe('locked');
    } finally {
      now.mockRestore();
      db.runSync('COMMIT', []);
      await clearSshStore();
    }
  });

  it('keeps a permanent pending wipe failure unavailable', async () => {
    seedEverySshTable();
    const failure = new Error('encrypted-kv: the native build has no SQLCipher');
    failure.name = 'MissingSQLCipherError';
    persistMock.encryptedDatabase.mockRejectedValue(failure);

    try {
      await clearSshStore();
      const rejection = await sshDatabase().catch((error: unknown) => error);

      expect((rejection as Error).message).toContain('SSH data could not be cleared');
      expect(classifySshStorageFailure(rejection)).toBe('unavailable');
    } finally {
      persistMock.encryptedDatabase.mockReset();
      persistMock.encryptedDatabase.mockImplementation(() => Promise.resolve(persistMock.client));
      await clearSshStore();
    }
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
