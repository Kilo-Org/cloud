/* eslint-disable max-classes-per-file, max-lines, vitest/no-hooks -- fake IndexedDB classes model the browser API and each test needs a fresh database. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  isStoredSessionCorrupt,
  readSession,
  sessionChanges,
  utsSessionStore,
  writeSession,
} from './uts-session-store';

class FakeRequest extends EventTarget {
  result: unknown;
  error: unknown = null;
  private readonly run: () => unknown;
  constructor(run: () => unknown) {
    super();
    this.run = run;
  }
  start(): void {
    queueMicrotask(() => {
      try {
        this.result = this.run();
        this.dispatchEvent(new Event('success'));
      } catch (error) {
        this.error = error;
        this.dispatchEvent(new Event('error'));
      }
    });
  }
}

class FakeObjectStore {
  readonly name: string;
  private readonly data: Map<string, unknown>;
  private readonly tx: FakeTransaction;
  constructor(name: string, data: Map<string, unknown>, tx: FakeTransaction) {
    this.name = name;
    this.data = data;
    this.tx = tx;
  }
  get(key: string): FakeRequest {
    const request = new FakeRequest(() => this.data.get(key));
    request.start();
    return request;
  }
  put(value: unknown, key: string): undefined {
    this.data.set(key, value);
    this.tx.scheduleComplete();
  }
  delete(key: string): undefined {
    this.data.delete(key);
    this.tx.scheduleComplete();
  }
}

class FakeTransaction extends EventTarget {
  error: unknown = null;
  private readonly store: FakeObjectStore;
  private done = false;
  constructor(name: string, data: Map<string, unknown>) {
    super();
    this.store = new FakeObjectStore(name, data, this);
  }
  objectStore(name: string): FakeObjectStore {
    if (name !== this.store.name) {
      throw new DOMException('missing store', 'NotFoundError');
    }
    return this.store;
  }
  scheduleComplete(): void {
    queueMicrotask(() => {
      if (this.done) {
        return;
      }
      this.done = true;
      this.dispatchEvent(new Event('complete'));
    });
  }
  abort(): void {
    if (this.done) {
      throw new DOMException('transaction finished', 'InvalidStateError');
    }
    this.done = true;
    this.error = new DOMException('aborted', 'AbortError');
    this.dispatchEvent(new Event('abort'));
  }
}

class FakeDatabase extends EventTarget {
  readonly name: string;
  closed = false;
  failNextTransaction = false;
  private readonly stores: Map<string, Map<string, unknown>>;
  constructor(name: string, stores: Map<string, Map<string, unknown>>) {
    super();
    this.name = name;
    this.stores = stores;
  }
  createObjectStore(name: string): void {
    if (!this.stores.has(name)) {
      this.stores.set(name, new Map());
    }
  }
  transaction(name: string): FakeTransaction {
    if (this.closed) {
      throw new DOMException('database is closed', 'InvalidStateError');
    }
    if (this.failNextTransaction) {
      this.failNextTransaction = false;
      throw new DOMException('database is closing', 'InvalidStateError');
    }
    const data = this.stores.get(name);
    if (data === undefined) {
      throw new DOMException('missing store', 'NotFoundError');
    }
    return new FakeTransaction(name, data);
  }
  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.dispatchEvent(new Event('close'));
  }
}

class FakeOpenRequest extends EventTarget {
  result!: FakeDatabase;
  error: unknown = null;
  private readonly db: FakeDatabase;
  private readonly upgrade: boolean;
  private readonly fail: boolean;
  constructor(db: FakeDatabase, upgrade: boolean, fail: boolean) {
    super();
    this.db = db;
    this.upgrade = upgrade;
    this.fail = fail;
  }
  start(): void {
    queueMicrotask(() => {
      if (this.fail) {
        this.error = new DOMException('open failed', 'UnknownError');
        this.dispatchEvent(new Event('error'));
        return;
      }
      this.result = this.db;
      if (this.upgrade) {
        this.dispatchEvent(new Event('upgradeneeded'));
      }
      this.dispatchEvent(new Event('success'));
    });
  }
}

class FakeIndexedDB {
  readonly databases = new Map<string, Map<string, Map<string, unknown>>>();
  readonly openCalls: string[] = [];
  readonly created: FakeDatabase[] = [];
  failNextOpen = 0;
  throwNextOpen = false;
  staleNextTransaction = false;
  open(name: string): FakeOpenRequest {
    this.openCalls.push(name);
    if (this.throwNextOpen) {
      this.throwNextOpen = false;
      throw new Error('open threw');
    }
    if (this.failNextOpen > 0) {
      this.failNextOpen--;
      const request = new FakeOpenRequest(new FakeDatabase(name, new Map()), false, true);
      request.start();
      return request;
    }
    const existing = this.databases.get(name);
    const stores = existing ?? new Map<string, Map<string, unknown>>();
    this.databases.set(name, stores);
    const db = new FakeDatabase(name, stores);
    if (this.staleNextTransaction) {
      this.staleNextTransaction = false;
      db.failNextTransaction = true;
    }
    this.created.push(db);
    const request = new FakeOpenRequest(db, existing === undefined, false);
    request.start();
    return request;
  }
}

const refreshToken = `kilo_rt_${'A'.repeat(65)}`;
const record = {
  account: { grantId: '11111111-1111-4111-8111-111111111111', subject: 'subject' },
  keys: undefined,
  kind: 'active' as const,
  refreshToken,
};

describe('environment-separated account storage', () => {
  let fake = new FakeIndexedDB();
  beforeEach(() => {
    fake = new FakeIndexedDB();
    vi.stubGlobal('indexedDB', fake);
  });
  afterEach(() => {
    for (const db of fake.created) {
      if (!db.closed) {
        db.dispatchEvent(new Event('versionchange'));
      }
    }
    vi.unstubAllGlobals();
  });

  it('names a distinct database, lock and channel per environment', () => {
    expect(utsSessionStore('development')).toBe('kilo-uts-account-development');
    expect(utsSessionStore('production')).toBe('kilo-uts-account-production');
    expect(utsSessionStore('development')).not.toBe(utsSessionStore('production'));
    expect(sessionChanges('development').name).not.toBe(sessionChanges('production').name);
    expect(sessionChanges('production').name).toBe(utsSessionStore('production'));
  });

  it('reuses one channel per environment', () => {
    expect(sessionChanges('development')).toBe(sessionChanges('development'));
  });

  it('reuses one open connection across reads and writes', async () => {
    await expect(readSession('development')).resolves.toBeUndefined();
    await writeSession('development', record);
    await expect(isStoredSessionCorrupt('development')).resolves.toBe(false);
    await expect(readSession('development')).resolves.toMatchObject({ kind: 'active' });
    expect(fake.openCalls).toStrictEqual(['kilo-uts-account-development']);
    expect(fake.created).toMatchObject([{ closed: false }]);
  });

  it('deduplicates concurrent open requests', async () => {
    await Promise.all([
      readSession('development'),
      readSession('development'),
      isStoredSessionCorrupt('development'),
    ]);
    expect(fake.openCalls).toStrictEqual(['kilo-uts-account-development']);
    expect(fake.created).toHaveLength(1);
  });

  it('keeps a distinct database connection per environment', async () => {
    await writeSession('development', record);
    await writeSession('production', record);
    await expect(readSession('development')).resolves.toMatchObject({ kind: 'active' });
    await expect(readSession('production')).resolves.toMatchObject({ kind: 'active' });
    expect(fake.openCalls).toStrictEqual([
      'kilo-uts-account-development',
      'kilo-uts-account-production',
    ]);
    expect(fake.created).toHaveLength(2);
  });

  it('evicts a failed open so the next operation retries', async () => {
    fake.failNextOpen = 1;
    await expect(readSession('development')).rejects.toThrow('open failed');
    await expect(readSession('development')).resolves.toBeUndefined();
    expect(fake.openCalls).toHaveLength(2);
  });

  it('evicts a synchronous open throw so the next operation retries', async () => {
    fake.throwNextOpen = true;
    await expect(readSession('development')).rejects.toThrow('open threw');
    await expect(readSession('development')).resolves.toBeUndefined();
    expect(fake.openCalls).toHaveLength(2);
  });

  it('closes and evicts the connection on versionchange', async () => {
    await readSession('development');
    const db = fake.created[0]!;
    db.dispatchEvent(new Event('versionchange'));
    expect(db.closed).toBe(true);
    await readSession('development');
    expect(fake.openCalls).toHaveLength(2);
    expect(fake.created).toHaveLength(2);
  });

  it('evicts the connection on close so the next operation reopens', async () => {
    await readSession('development');
    fake.created[0]!.dispatchEvent(new Event('close'));
    await readSession('development');
    expect(fake.openCalls).toHaveLength(2);
  });

  it('retries once on a stale transaction handle', async () => {
    await readSession('development');
    const stale = fake.created[0]!;
    stale.failNextTransaction = true;
    await expect(readSession('development')).resolves.toBeUndefined();
    expect(stale.closed).toBe(true);
    expect(fake.openCalls).toHaveLength(2);
    expect(fake.created).toHaveLength(2);
  });

  it('evicts and closes idle connections after the TTL expires', async () => {
    let now = 0;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      await readSession('development');
      expect(fake.openCalls).toHaveLength(1);
      const first = fake.created[0]!;
      expect(first.closed).toBe(false);
      now = 24 * 60 * 60 * 1000;
      await readSession('development');
      expect(first.closed).toBe(true);
      expect(fake.openCalls).toHaveLength(2);
    } finally {
      nowSpy.mockRestore();
    }
  });
});
