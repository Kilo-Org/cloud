/* eslint-disable max-lines -- one suite covers the SSH storage wipe, pending-clear reconciliation, and access fencing. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { type SshDatabase } from './database';
import { createSshTestDatabase } from './database.test-helpers';
import { createForward, listForwards } from './forwards';
import { createHost, listHosts } from './hosts';
import { createKey, listKeys } from './keys';
import { listKnownHosts, trustHostKey } from './known-hosts';
import { createSnippet, listSnippets } from './snippets';

const markerMock = vi.hoisted(() => {
  type MarkerRead =
    | { status: 'value'; value: string | null; retried: boolean }
    | { status: 'unreadable' };
  const markers = new Map<string, string>();
  let readResult: MarkerRead | null = null;
  let writeFailures = 0;
  let writeOk = true;
  let deleteOk = true;
  let readGate: { promise: Promise<void>; started: () => void } | null = null;
  let deleteGate: { promise: Promise<void>; started: () => void } | null = null;
  const readCalls: string[] = [];
  const writeCalls: string[] = [];
  const deleteCalls: string[] = [];
  return {
    markers,
    readCalls,
    writeCalls,
    deleteCalls,
    setReadResult(result: MarkerRead | null) {
      readResult = result;
    },
    setReadGate(promise: Promise<void>, started?: () => void) {
      readGate = { promise, started: started ?? (() => undefined) };
    },
    setDeleteGate(promise: Promise<void>, started?: () => void) {
      deleteGate = { promise, started: started ?? (() => undefined) };
    },
    setWriteFailures(count: number) {
      writeFailures = count;
    },
    setWriteOk(ok: boolean) {
      writeOk = ok;
    },
    setDeleteOk(ok: boolean) {
      deleteOk = ok;
    },
    reset() {
      markers.clear();
      readResult = null;
      writeFailures = 0;
      writeOk = true;
      deleteOk = true;
      readGate = null;
      deleteGate = null;
      readCalls.length = 0;
      writeCalls.length = 0;
      deleteCalls.length = 0;
    },
    PENDING_CLEAR_MARKER_VALUE: '1',
    readPendingClearMarker: async (key: string) => {
      readCalls.push(key);
      if (readResult !== null) {
        return readResult;
      }
      const value = markers.get(key) ?? null;
      const gate = readGate;
      if (gate !== null && value !== null) {
        readGate = null;
        gate.started();
        await gate.promise;
      }
      return { status: 'value' as const, value, retried: false };
    },
    writePendingClearMarker: (key: string) => {
      writeCalls.push(key);
      if (writeFailures > 0) {
        writeFailures -= 1;
        return Promise.resolve(false);
      }
      if (!writeOk) {
        return Promise.resolve(false);
      }
      markers.set(key, '1');
      return Promise.resolve(true);
    },
    deletePendingClearMarker: async (key: string) => {
      deleteCalls.push(key);
      const gate = deleteGate;
      if (gate !== null) {
        deleteGate = null;
        gate.started();
        await gate.promise;
      }
      if (!deleteOk) {
        return false;
      }
      markers.delete(key);
      return true;
    },
  };
});

const telemetryMock = vi.hoisted(() => ({
  captureTelemetry: vi.fn(),
  addTelemetryBreadcrumb: vi.fn(),
}));

const cryptoMock = vi.hoisted(() => ({ next: 0 }));

vi.mock('expo-crypto', () => ({
  randomUUID: () => {
    cryptoMock.next += 1;
    return `00000000-0000-4000-8000-${String(cryptoMock.next).padStart(12, '0')}`;
  },
}));

const dbMock = vi.hoisted(() => {
  type SqlValue = string | number | null;
  type Database = {
    getAllSync: <T>(source: string, params: SqlValue[]) => T[];
    runSync: (source: string, params: SqlValue[]) => void;
    withTransactionSync: (task: () => void) => void;
  };
  let database: Database | null = null;
  let openFailures = 0;
  let openGate: Promise<void> | null = null;
  let openStarted: (() => void) | null = null;
  let openCalls = 0;
  return {
    setDatabase(next: Database | null) {
      database = next;
    },
    setOpenFailures(count: number) {
      openFailures = count;
    },
    setOpenGate(gate: Promise<void> | null, started?: () => void) {
      openGate = gate;
      openStarted = started ?? null;
    },
    getOpenCalls() {
      return openCalls;
    },
    reset() {
      database = null;
      openFailures = 0;
      openGate = null;
      openStarted = null;
      openCalls = 0;
    },
    encryptedDatabase: async () => {
      openCalls += 1;
      openStarted?.();
      const gate = openGate;
      openGate = null;
      openStarted = null;
      if (gate !== null) {
        await gate;
      }
      if (openFailures > 0) {
        openFailures -= 1;
        throw new Error('database is locked');
      }
      const active = database;
      if (active === null) {
        throw new Error('SSH test database is not initialized');
      }
      return {
        getAllSync: <T>(source: string, ...params: unknown[]) =>
          active.getAllSync<T>(source, params as SqlValue[]),
        runSync: (source: string, ...params: unknown[]) => {
          active.runSync(source, params as SqlValue[]);
        },
        withTransactionSync: (task: () => void) => {
          active.withTransactionSync(task);
        },
      };
    },
  };
});

vi.mock('@/lib/auth/secure-store-value', () => ({
  PENDING_CLEAR_MARKER_VALUE: markerMock.PENDING_CLEAR_MARKER_VALUE,
  readPendingClearMarker: markerMock.readPendingClearMarker,
  writePendingClearMarker: markerMock.writePendingClearMarker,
  deletePendingClearMarker: markerMock.deletePendingClearMarker,
}));

vi.mock('@/lib/telemetry/error-sink', () => telemetryMock);

vi.mock('@/lib/persist/encrypted-kv', () => ({
  encryptedDatabase: dbMock.encryptedDatabase,
}));

const MARKER_KEY = 'pending-clear-ssh-storage';

function seedSshRows(db: SshDatabase): void {
  const key = createKey(db, {
    label: 'laptop',
    algorithm: 'ed25519',
    source: 'generated',
    privateKeyOpenssh: 'fixture-private-key',
    publicKeyOpenssh: 'fixture-public-key',
    fingerprintSha256: 'fixture-fingerprint',
    passphrase: 'fixture-value',
  });
  const host = createHost(db, {
    label: 'production',
    hostname: 'host.example.test',
    username: 'deploy',
    authMethod: 'key',
    password: 'fixture-value',
    keyId: key.id,
  });
  trustHostKey(db, {
    hostPattern: 'host.example.test',
    keyAlgorithm: 'ssh-ed25519',
    publicKeyBase64: 'fixture-host-key',
    fingerprintSha256: 'fixture-host-fingerprint',
  });
  createSnippet(db, { label: 'deploy', command: 'make deploy', hostId: host.id });
  createForward(db, {
    hostId: host.id,
    direction: 'local',
    bindPort: 8080,
    destinationHost: 'db.example.test',
    destinationPort: 5432,
  });
}

function rowsAreEmpty(db: SshDatabase): boolean {
  return (
    listKeys(db).length === 0 &&
    listHosts(db).length === 0 &&
    listKnownHosts(db).length === 0 &&
    listSnippets(db).length === 0 &&
    listForwards(db).length === 0
  );
}

function createFailingDb(base: SshDatabase, failingSql: string): SshDatabase {
  return {
    ...base,
    runSync: (source, params) => {
      if (source === failingSql) {
        throw new Error('database is locked');
      }
      base.runSync(source, params);
    },
  };
}

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  markerMock.reset();
  dbMock.reset();
});

async function yieldToEventLoop(): Promise<void> {
  await new Promise<void>(resolve => {
    setTimeout(resolve, 0);
  });
}

async function freshModules() {
  const storageClear = await import('./storage-clear');
  const store = await import('./store');
  return {
    beginSshStorageClear: storageClear.beginSshStorageClear,
    clearSshStorageBestEffort: storageClear.clearSshStorageBestEffort,
    isSshStorageClearPending: storageClear.isSshStorageClearPending,
    sshDatabase: store.sshDatabase,
  };
}

describe('SSH SQLCipher storage clear', () => {
  it('keeps existing SSH rows intact when no clear is pending', async () => {
    const db = createSshTestDatabase();
    seedSshRows(db);
    dbMock.setDatabase(db);
    const { sshDatabase } = await freshModules();

    const handle = await sshDatabase();

    expect(listKeys(handle)).toHaveLength(1);
    expect(listKeys(handle)[0]?.passphrase).toBe('fixture-value');
    expect(listHosts(handle)).toHaveLength(1);
    expect(listHosts(handle)[0]?.password).toBe('fixture-value');
    expect(listKnownHosts(handle)).toHaveLength(1);
    expect(listSnippets(handle)).toHaveLength(1);
    expect(listForwards(handle)).toHaveLength(1);
    expect(markerMock.writeCalls).toEqual([]);
  });

  it('atomically wipes all five SSH tables and leaves other tables untouched', async () => {
    const db = createSshTestDatabase();
    db.runSync('create table non_ssh_keep (id text primary key)', []);
    db.runSync('insert into non_ssh_keep (id) values (?)', ['keep-me']);
    seedSshRows(db);
    dbMock.setDatabase(db);
    const { clearSshStorageBestEffort } = await freshModules();

    await clearSshStorageBestEffort();

    expect(rowsAreEmpty(db)).toBe(true);
    expect(db.getAllSync<{ id: string }>('select id from non_ssh_keep', [])).toEqual([
      { id: 'keep-me' },
    ]);
    expect(telemetryMock.captureTelemetry).not.toHaveBeenCalled();
  });

  it('rolls back the wipe and records telemetry and a durable marker when the wipe fails', async () => {
    const base = createSshTestDatabase();
    seedSshRows(base);
    const db = createFailingDb(base, 'delete from ssh_hosts');
    dbMock.setDatabase(db);
    const { clearSshStorageBestEffort, isSshStorageClearPending } = await freshModules();

    await clearSshStorageBestEffort();

    expect(rowsAreEmpty(db)).toBe(false);
    expect(listKeys(db)).toHaveLength(1);
    expect(listHosts(db)).toHaveLength(1);
    expect(listKnownHosts(db)).toHaveLength(1);
    expect(listSnippets(db)).toHaveLength(1);
    expect(listForwards(db)).toHaveLength(1);
    expect(isSshStorageClearPending()).toBe(true);
    expect(markerMock.writeCalls).toEqual([MARKER_KEY]);
    expect(markerMock.markers.get(MARKER_KEY)).toBe('1');
    expect(telemetryMock.captureTelemetry).toHaveBeenCalledWith({
      error: expect.any(Error),
      level: 'warning',
      tags: { 'error.subsystem': 'ssh-storage', 'error.operation': 'clear' },
    });
  });

  it('retries the durable marker write when the first write is refused', async () => {
    const base = createSshTestDatabase();
    seedSshRows(base);
    dbMock.setDatabase(createFailingDb(base, 'delete from ssh_hosts'));
    markerMock.setWriteFailures(1);
    const { clearSshStorageBestEffort } = await freshModules();

    await clearSshStorageBestEffort();

    expect(markerMock.writeCalls).toEqual([MARKER_KEY, MARKER_KEY]);
    expect(markerMock.markers.get(MARKER_KEY)).toBe('1');
  });

  it('retries the durable marker once protected data becomes available again', async () => {
    const { setProtectedDataAvailable } = await import('@/lib/protected-data');
    const base = createSshTestDatabase();
    seedSshRows(base);
    dbMock.setDatabase(createFailingDb(base, 'delete from ssh_hosts'));
    markerMock.setWriteOk(false);
    setProtectedDataAvailable(false);
    try {
      const { clearSshStorageBestEffort } = await freshModules();

      await clearSshStorageBestEffort();

      expect(markerMock.writeCalls).toEqual([MARKER_KEY]);
      expect(markerMock.markers.has(MARKER_KEY)).toBe(false);

      markerMock.setWriteOk(true);
      setProtectedDataAvailable(true);
      await vi.waitFor(() => {
        expect(markerMock.markers.get(MARKER_KEY)).toBe('1');
      });
    } finally {
      setProtectedDataAvailable(true);
    }
  });

  it('records a durable marker when a retry reconcile fails for an in-memory clear', async () => {
    const base = createSshTestDatabase();
    seedSshRows(base);
    dbMock.setDatabase(createFailingDb(base, 'delete from ssh_hosts'));
    markerMock.setWriteOk(false);
    const { clearSshStorageBestEffort, sshDatabase } = await freshModules();

    await clearSshStorageBestEffort();
    expect(markerMock.markers.has(MARKER_KEY)).toBe(false);

    markerMock.setWriteOk(true);
    await expect(sshDatabase()).rejects.toThrow();

    expect(markerMock.markers.get(MARKER_KEY)).toBe('1');
    expect(rowsAreEmpty(base)).toBe(false);
  });

  it('reconciles an in-memory pending clear before returning a database handle', async () => {
    const base = createSshTestDatabase();
    seedSshRows(base);
    const failing = createFailingDb(base, 'delete from ssh_hosts');
    dbMock.setDatabase(failing);
    markerMock.setWriteOk(false);
    const { clearSshStorageBestEffort } = await freshModules();

    await clearSshStorageBestEffort();
    expect(markerMock.writeCalls).toEqual([MARKER_KEY, MARKER_KEY]);
    expect(markerMock.markers.has(MARKER_KEY)).toBe(false);

    dbMock.setDatabase(base);
    const { sshDatabase } = await freshModules();
    const db = await sshDatabase();

    expect(rowsAreEmpty(db)).toBe(true);
    expect(markerMock.markers.has(MARKER_KEY)).toBe(false);
    expect(markerMock.deleteCalls).not.toContain(MARKER_KEY);
  });

  it('reconciles a durable pending-clear marker after a cold restart', async () => {
    const db = createSshTestDatabase();
    seedSshRows(db);
    dbMock.setDatabase(db);
    markerMock.markers.set(MARKER_KEY, '1');
    const { sshDatabase } = await freshModules();

    const handle = await sshDatabase();

    expect(rowsAreEmpty(handle)).toBe(true);
    expect(markerMock.markers.has(MARKER_KEY)).toBe(false);
  });

  it('serializes concurrent database opens so a stale reconcile cannot wipe newer rows', async () => {
    const db = createSshTestDatabase();
    seedSshRows(db);
    dbMock.setDatabase(db);
    markerMock.markers.set(MARKER_KEY, '1');
    const { sshDatabase } = await freshModules();

    const deleteGate = Promise.withResolvers<undefined>();
    const deleteStarted = Promise.withResolvers<undefined>();
    markerMock.setDeleteGate(deleteGate.promise, () => {
      deleteStarted.resolve(undefined);
    });

    const first = sshDatabase();
    await deleteStarted.promise;

    const readGate = Promise.withResolvers<undefined>();
    markerMock.setReadGate(readGate.promise);
    const second = sshDatabase();
    await yieldToEventLoop();

    deleteGate.resolve(undefined);
    const firstHandle = await first;
    createHost(firstHandle, {
      label: 'new-account',
      hostname: 'new.example.com',
      username: 'deploy',
      authMethod: 'password',
      password: 'fixture-value',
    });

    readGate.resolve(undefined);
    const secondHandle = await second;

    expect(listHosts(firstHandle)).toHaveLength(1);
    expect(listHosts(secondHandle)).toHaveLength(1);
  });

  it('serializes a pending-clear reconcile against an overlapping account-boundary clear', async () => {
    const base = createSshTestDatabase();
    seedSshRows(base);
    dbMock.setDatabase(base);
    markerMock.markers.set(MARKER_KEY, '1');
    const { clearSshStorageBestEffort, sshDatabase } = await freshModules();

    const deleteGate = Promise.withResolvers<undefined>();
    const deleteStarted = Promise.withResolvers<undefined>();
    markerMock.setDeleteGate(deleteGate.promise, () => {
      deleteStarted.resolve(undefined);
    });

    const opening = sshDatabase();
    await deleteStarted.promise;

    dbMock.setDatabase(createFailingDb(base, 'delete from ssh_hosts'));
    const clearing = clearSshStorageBestEffort();
    await yieldToEventLoop();

    deleteGate.resolve(undefined);
    await opening;
    await clearing;

    expect(markerMock.markers.get(MARKER_KEY)).toBe('1');
    expect(telemetryMock.captureTelemetry).toHaveBeenCalledWith(
      expect.objectContaining({
        level: 'warning',
        tags: { 'error.subsystem': 'ssh-storage', 'error.operation': 'clear' },
      })
    );
  });

  it('fails closed without wiping when the durable marker cannot be read', async () => {
    const db = createSshTestDatabase();
    seedSshRows(db);
    dbMock.setDatabase(db);
    markerMock.setReadResult({ status: 'unreadable' });
    const { sshDatabase } = await freshModules();

    await expect(sshDatabase()).rejects.toThrow();

    expect(rowsAreEmpty(db)).toBe(false);
    expect(dbMock.getOpenCalls()).toBe(0);
  });

  it('fails closed when the pending wipe keeps failing', async () => {
    const base = createSshTestDatabase();
    seedSshRows(base);
    dbMock.setDatabase(createFailingDb(base, 'delete from ssh_hosts'));
    markerMock.markers.set(MARKER_KEY, '1');
    const { sshDatabase } = await freshModules();

    await expect(sshDatabase()).rejects.toThrow();

    expect(rowsAreEmpty(base)).toBe(false);
    expect(markerMock.markers.has(MARKER_KEY)).toBe(true);
  });

  it('fails closed when the pending-clear marker cannot be removed', async () => {
    const db = createSshTestDatabase();
    seedSshRows(db);
    dbMock.setDatabase(db);
    markerMock.markers.set(MARKER_KEY, '1');
    markerMock.setDeleteOk(false);
    const { sshDatabase } = await freshModules();

    await expect(sshDatabase()).rejects.toThrow();

    expect(rowsAreEmpty(db)).toBe(true);
    expect(markerMock.markers.has(MARKER_KEY)).toBe(true);
  });

  it('refuses to open while a sign-out is active', async () => {
    const db = createSshTestDatabase();
    dbMock.setDatabase(db);
    const { setSignOutActive } = await import('@/lib/auth/sign-out-state');
    const { sshDatabase } = await freshModules();
    setSignOutActive(true);
    try {
      await expect(sshDatabase()).rejects.toThrow();
      expect(dbMock.getOpenCalls()).toBe(0);
    } finally {
      setSignOutActive(false);
    }
  });

  it('fences an open across an auth-epoch change while the database is opening', async () => {
    const db = createSshTestDatabase();
    dbMock.setDatabase(db);
    const gate = Promise.withResolvers<undefined>();
    const started = Promise.withResolvers<undefined>();
    dbMock.setOpenGate(gate.promise, () => {
      started.resolve(undefined);
    });
    const { bumpAuthEpoch } = await import('@/lib/auth/auth-epoch');
    const { sshDatabase } = await freshModules();

    const opening = sshDatabase();
    await started.promise;
    bumpAuthEpoch();
    gate.resolve(undefined);

    await expect(opening).rejects.toThrow();
  });

  it('fences an open across a storage-clear generation change while the database is opening', async () => {
    const db = createSshTestDatabase();
    dbMock.setDatabase(db);
    const gate = Promise.withResolvers<undefined>();
    const started = Promise.withResolvers<undefined>();
    dbMock.setOpenGate(gate.promise, () => {
      started.resolve(undefined);
    });
    const { beginSshStorageClear } = await freshModules();
    const { sshDatabase } = await freshModules();

    const opening = sshDatabase();
    await started.promise;
    beginSshStorageClear();
    gate.resolve(undefined);

    await expect(opening).rejects.toThrow();
  });

  it('fences later writes through a handle opened before an account transition', async () => {
    const db = createSshTestDatabase();
    const created = createHost(db, {
      label: 'production',
      hostname: 'host.example.test',
      username: 'deploy',
      authMethod: 'password',
      password: 'fixture-value',
    });
    dbMock.setDatabase(db);
    const { bumpAuthEpoch } = await import('@/lib/auth/auth-epoch');
    const { sshDatabase } = await freshModules();

    const handle = await sshDatabase();
    expect(listHosts(handle).map(host => host.id)).toEqual([created.id]);

    bumpAuthEpoch();

    expect(() => handle.getAllSync('select 1', [])).toThrow();
    expect(() => {
      handle.runSync('delete from ssh_keys where id = ?', ['missing']);
    }).toThrow();
  });
});
