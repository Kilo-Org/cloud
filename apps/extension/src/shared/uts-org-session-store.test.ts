import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OrgSessionRecord } from './uts-org-session-store';

class FakeRequest extends EventTarget {
  result: unknown = undefined;
  error: unknown = undefined;
}

class FakeTransaction extends EventTarget {
  error: unknown = undefined;
  private finished = false;
  private pending = 0;

  constructor(private readonly store: Map<string, unknown>) {
    super();
  }

  objectStore(_name: string): FakeObjectStore {
    return new FakeObjectStore(this, this.store);
  }

  enqueue(work: () => unknown): FakeRequest {
    const request = new FakeRequest();
    this.pending += 1;
    queueMicrotask(() => {
      try {
        request.result = work();
      } catch (error) {
        request.error = error;
        this.error = error;
        this.finished = true;
        request.dispatchEvent(new Event('error'));
        this.dispatchEvent(new Event('abort'));
        return;
      }
      request.dispatchEvent(new Event('success'));
      this.pending -= 1;
      if (this.pending === 0) {
        queueMicrotask(() => {
          if (this.finished) {
            return;
          }
          this.finished = true;
          this.dispatchEvent(new Event('complete'));
        });
      }
    });
    return request;
  }
}

class FakeObjectStore {
  constructor(
    private readonly transaction: FakeTransaction,
    private readonly store: Map<string, unknown>
  ) {}

  get(key: IDBValidKey): FakeRequest {
    return this.transaction.enqueue(() => this.store.get(String(key)));
  }

  put(value: unknown, key: IDBValidKey): FakeRequest {
    return this.transaction.enqueue(() => {
      this.store.set(String(key), value);
      return key;
    });
  }

  delete(key: IDBValidKey): FakeRequest {
    return this.transaction.enqueue(() => {
      this.store.delete(String(key));
      return undefined;
    });
  }

  getAllKeys(): FakeRequest {
    return this.transaction.enqueue(() => [...this.store.keys()]);
  }

  getAll(): FakeRequest {
    return this.transaction.enqueue(() => [...this.store.values()]);
  }
}

class FakeDatabase extends EventTarget {
  closed = false;
  closeCount = 0;
  transactionError: unknown = undefined;

  constructor(readonly stores: Map<string, Map<string, unknown>>) {
    super();
  }

  createObjectStore(name: string): { name: string } {
    if (!this.stores.has(name)) {
      this.stores.set(name, new Map());
    }
    return { name };
  }

  transaction(storeName: string | string[], _mode?: string): FakeTransaction {
    if (this.closed) {
      throw new DOMException('The database connection is closing.', 'InvalidStateError');
    }
    if (this.transactionError !== undefined) {
      throw this.transactionError;
    }
    const name = Array.isArray(storeName) ? storeName[0] : storeName;
    const store = this.stores.get(name ?? '');
    if (store === undefined) {
      throw new DOMException(`The object store ${name} does not exist.`, 'NotFoundError');
    }
    return new FakeTransaction(store);
  }

  close(): void {
    this.closed = true;
    this.closeCount += 1;
  }
}

class FakeOpenRequest extends EventTarget {
  result: FakeDatabase | undefined = undefined;
  error: unknown = undefined;
}

function createFakeIndexedDB() {
  const storage = new Map<string, Map<string, Map<string, unknown>>>();
  const opened: FakeDatabase[] = [];
  const openNames: string[] = [];
  let nextOpenError: { error: unknown } | undefined;
  let nextOpenThrow: { error: unknown } | undefined;

  const indexedDB = {
    open(name: string): FakeOpenRequest {
      openNames.push(name);
      if (nextOpenThrow !== undefined) {
        const { error } = nextOpenThrow;
        nextOpenThrow = undefined;
        throw error;
      }
      const request = new FakeOpenRequest();
      if (nextOpenError !== undefined) {
        request.error = nextOpenError.error;
        nextOpenError = undefined;
        queueMicrotask(() => {
          request.dispatchEvent(new Event('error'));
        });
        return request;
      }
      let stores = storage.get(name);
      if (stores === undefined) {
        stores = new Map();
        storage.set(name, stores);
      }
      const database = new FakeDatabase(stores);
      request.result = database;
      opened.push(database);
      queueMicrotask(() => {
        if (!stores.has('sessions')) {
          request.dispatchEvent(new Event('upgradeneeded'));
        }
        request.dispatchEvent(new Event('success'));
      });
      return request;
    },
  };

  return {
    indexedDB,
    openNames,
    opened,
    setNextOpenError(error: unknown): void {
      nextOpenError = { error };
    },
    setNextOpenThrow(error: unknown): void {
      nextOpenThrow = { error };
    },
  };
}

class FakeBroadcastChannel {
  readonly messages: unknown[] = [];

  constructor(readonly name: string) {}

  postMessage(message: unknown): void {
    this.messages.push(message);
  }

  close(): void {}
}

const accountId = 'account-1';
const organizationId = '9a1f4c3e-6d82-4b57-8e90-2c3d4e5f6a7b';
const identity = { accountId, organizationId };
const refreshToken = `kilo_rt_${'A'.repeat(65)}`;
const revokingRecord: Extract<OrgSessionRecord, { kind: 'revoking' }> = {
  accountId,
  grantId: '11111111-1111-4111-8111-111111111111',
  kind: 'revoking',
  organizationId,
  refreshToken,
};

let fake: ReturnType<typeof createFakeIndexedDB>;
let store: typeof import('./uts-org-session-store');

beforeEach(async () => {
  vi.resetModules();
  fake = createFakeIndexedDB();
  vi.stubGlobal('indexedDB', fake.indexedDB);
  vi.stubGlobal('BroadcastChannel', FakeBroadcastChannel);
  store = await import('./uts-org-session-store');
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('uts organization session store', () => {
  it('reuses one cached handle across every store operation', async () => {
    await store.writeRetiringOrgSession('development', identity, revokingRecord);
    await expect(store.listRetiringOrgSessions('development', identity)).resolves.toEqual([
      {
        key: store.retiringRecordKey(identity, revokingRecord.grantId ?? null),
        record: revokingRecord,
      },
    ]);
    await store.writeOrgSession('development', identity, revokingRecord);
    await expect(store.readOrgSession('development', accountId, organizationId)).resolves.toEqual(
      revokingRecord
    );
    await store.moveOrgSessionToRetiring('development', identity, revokingRecord);
    await expect(store.listOrgSessions('development', accountId)).resolves.toHaveLength(1);
    await store.deleteOrgRecord(
      'development',
      store.retiringRecordKey(identity, revokingRecord.grantId ?? null)
    );
    await expect(store.listOrgSessions('development', accountId)).resolves.toEqual([]);

    expect(fake.openNames).toEqual([store.utsOrgSessionStore('development')]);
    expect(fake.opened).toHaveLength(1);
    expect(fake.opened[0]?.closed).toBe(false);
    expect(fake.opened[0]?.closeCount).toBe(0);
  });

  it('coalesces concurrent cold-start opens into one request', async () => {
    await Promise.all([
      store.readOrgSession('development', accountId, organizationId),
      store.readOrgSession('development', accountId, organizationId),
      store.listOrgSessions('development', accountId),
      store.listRetiringOrgSessions('development', identity),
    ]);

    expect(fake.openNames).toEqual([store.utsOrgSessionStore('development')]);
    expect(fake.opened).toHaveLength(1);
  });

  it('keeps cached handles isolated per environment', async () => {
    await store.readOrgSession('development', accountId, organizationId);
    await store.readOrgSession('production', accountId, organizationId);
    await store.readOrgSession('development', accountId, organizationId);
    await store.readOrgSession('production', accountId, organizationId);

    expect(fake.openNames).toEqual([
      store.utsOrgSessionStore('development'),
      store.utsOrgSessionStore('production'),
    ]);
    expect(fake.opened).toHaveLength(2);
    expect(fake.opened.every(database => !database.closed)).toBe(true);
  });

  it('evicts a failed open so the next operation retries', async () => {
    fake.setNextOpenError(new DOMException('open failed', 'UnknownError'));
    await expect(store.readOrgSession('development', accountId, organizationId)).rejects.toThrow(
      'open failed'
    );

    await expect(
      store.readOrgSession('development', accountId, organizationId)
    ).resolves.toBeUndefined();
    expect(fake.openNames).toHaveLength(2);
    expect(fake.opened).toHaveLength(1);
  });

  it('evicts a synchronous open throw so the next operation retries', async () => {
    fake.setNextOpenThrow(new Error('open blocked'));
    await expect(store.readOrgSession('development', accountId, organizationId)).rejects.toThrow(
      'open blocked'
    );

    await expect(
      store.readOrgSession('development', accountId, organizationId)
    ).resolves.toBeUndefined();
    expect(fake.openNames).toHaveLength(2);
    expect(fake.opened).toHaveLength(1);
  });

  it('closes and evicts a handle on versionchange without letting a stale close evict its replacement', async () => {
    await store.readOrgSession('development', accountId, organizationId);
    const first = fake.opened[0];
    expect(first).toBeDefined();
    first?.dispatchEvent(new Event('versionchange'));
    expect(first?.closed).toBe(true);

    await store.readOrgSession('development', accountId, organizationId);
    expect(fake.opened).toHaveLength(2);
    const second = fake.opened[1];
    expect(second?.closed).toBe(false);

    first?.dispatchEvent(new Event('close'));
    await store.readOrgSession('development', accountId, organizationId);
    expect(fake.opened).toHaveLength(2);
    expect(second?.closed).toBe(false);
  });

  it('evicts a handle on close event so the next operation reopens', async () => {
    await store.readOrgSession('development', accountId, organizationId);
    const first = fake.opened[0];
    expect(first).toBeDefined();
    first?.dispatchEvent(new Event('close'));

    await store.readOrgSession('development', accountId, organizationId);
    expect(fake.opened).toHaveLength(2);
  });

  it('refreshes a cached handle after its lazy max-age TTL', async () => {
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    await store.readOrgSession('development', accountId, organizationId);
    await store.readOrgSession('development', accountId, organizationId);
    expect(fake.opened).toHaveLength(1);

    now += 6 * 60 * 1000;
    await store.readOrgSession('development', accountId, organizationId);

    expect(fake.opened).toHaveLength(2);
    expect(fake.opened[0]?.closed).toBe(true);
    expect(fake.opened[1]?.closed).toBe(false);
  });

  it('evicts and retries once when opening a transaction throws InvalidStateError', async () => {
    await store.readOrgSession('development', accountId, organizationId);
    const first = fake.opened[0];
    expect(first).toBeDefined();
    if (first !== undefined) {
      first.transactionError = new DOMException(
        'The database connection is closing.',
        'InvalidStateError'
      );
    }

    await expect(
      store.readOrgSession('development', accountId, organizationId)
    ).resolves.toBeUndefined();
    expect(fake.opened).toHaveLength(2);
    expect(first?.closed).toBe(true);
    expect(fake.opened[1]?.closed).toBe(false);

    const second = fake.opened[1];
    if (second !== undefined) {
      second.transactionError = new DOMException('other failure', 'UnknownError');
    }
    await expect(store.readOrgSession('development', accountId, organizationId)).rejects.toThrow(
      'other failure'
    );
    expect(fake.opened).toHaveLength(2);
  });

  it('rejects an aborted write without modifying the store', async () => {
    const abort = new AbortController();
    abort.abort();
    await expect(
      store.writeOrgSession('development', identity, revokingRecord, abort.signal)
    ).rejects.toThrow();
    await store.writeOrgSession('development', identity, revokingRecord);
    await store.writeOrgSession('development', identity, undefined);
    await expect(
      store.readOrgSession('development', accountId, organizationId)
    ).resolves.toBeUndefined();
  });

  it('rejects a write aborted while opening the database without modifying the store', async () => {
    const abort = new AbortController();
    const pending = store.writeOrgSession('development', identity, revokingRecord, abort.signal);
    abort.abort();
    await expect(pending).rejects.toThrow();
    await expect(
      store.readOrgSession('development', accountId, organizationId)
    ).resolves.toBeUndefined();
  });
});
