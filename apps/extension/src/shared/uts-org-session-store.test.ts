/* eslint-disable max-classes-per-file, max-lines, vitest/no-hooks -- fake IndexedDB classes model the browser API and each test needs a fresh database. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OrgSessionRecord } from './uts-org-session-store';
import {
  listOrgSessions,
  listRetiringOrgSessions,
  moveOrgSessionToRetiring,
  onOrgSessionChange,
  orgSessionChanges,
  readOrgSession,
  utsOrgSessionStore,
  writeOrgSession,
  writeRetiringOrgSession,
} from './uts-org-session-store';

class FakeRequest extends EventTarget {
  result: unknown;
  error: unknown = null;
  private readonly run: () => unknown;
  private readonly tx: FakeTransaction | undefined;
  constructor(run: () => unknown, tx?: FakeTransaction) {
    super();
    this.run = run;
    this.tx = tx;
  }
  start(): void {
    this.tx?.begin();
    queueMicrotask(() => {
      try {
        this.result = this.run();
        this.dispatchEvent(new Event('success'));
      } catch (error) {
        this.error = error;
        this.dispatchEvent(new Event('error'));
      }
      this.tx?.end();
    });
  }
}

class FakeKeyRange {
  readonly lower: string;
  readonly upper: string;
  readonly lowerOpen: boolean;
  readonly upperOpen: boolean;
  constructor(lower: string, upper: string, lowerOpen: boolean, upperOpen: boolean) {
    this.lower = lower;
    this.upper = upper;
    this.lowerOpen = lowerOpen;
    this.upperOpen = upperOpen;
  }
  static bound(lower: string, upper: string, lowerOpen = false, upperOpen = false): FakeKeyRange {
    return new FakeKeyRange(lower, upper, lowerOpen, upperOpen);
  }
  includes(key: string): boolean {
    const aboveLower = this.lowerOpen ? key > this.lower : key >= this.lower;
    const belowUpper = this.upperOpen ? key < this.upper : key <= this.upper;
    return aboveLower && belowUpper;
  }
}

class FakeObjectStore {
  readonly name: string;
  private readonly data: Map<string, unknown>;
  private readonly tx: FakeTransaction;
  private readonly reads: string[];
  constructor(name: string, data: Map<string, unknown>, tx: FakeTransaction, reads: string[]) {
    this.name = name;
    this.data = data;
    this.tx = tx;
    this.reads = reads;
  }
  private matchingKeys(query?: FakeKeyRange): string[] {
    const keys = [...this.data.keys()].sort();
    return query === undefined ? keys : keys.filter(key => query.includes(key));
  }
  get(key: string): FakeRequest {
    const request = new FakeRequest(() => this.data.get(key), this.tx);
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
  getAllKeys(query?: FakeKeyRange): FakeRequest {
    const request = new FakeRequest(() => {
      const keys = this.matchingKeys(query);
      this.reads.push(...keys);
      return keys;
    }, this.tx);
    request.start();
    this.tx.scheduleComplete();
    return request;
  }
  getAll(query?: FakeKeyRange): FakeRequest {
    const request = new FakeRequest(
      () => this.matchingKeys(query).map(key => this.data.get(key)),
      this.tx
    );
    request.start();
    this.tx.scheduleComplete();
    return request;
  }
}

class FakeTransaction extends EventTarget {
  error: unknown = null;
  private readonly store: FakeObjectStore;
  private done = false;
  private pending = 0;
  private active = false;
  constructor(name: string, data: Map<string, unknown>, reads: string[]) {
    super();
    this.store = new FakeObjectStore(name, data, this, reads);
  }
  objectStore(name: string): FakeObjectStore {
    if (name !== this.store.name) {
      throw new DOMException('missing store', 'NotFoundError');
    }
    return this.store;
  }
  begin(): void {
    this.pending++;
  }
  end(): void {
    this.pending--;
    this.maybeComplete();
  }
  scheduleComplete(): void {
    this.active = true;
    queueMicrotask(() => {
      this.maybeComplete();
    });
  }
  private maybeComplete(): void {
    if (this.done || !this.active || this.pending > 0) {
      return;
    }
    this.done = true;
    this.dispatchEvent(new Event('complete'));
  }
  abort(): void {
    if (this.done) {
      throw new DOMException('transaction finished', 'InvalidStateError');
    }
    this.done = true;
    this.dispatchEvent(new Event('abort'));
  }
}

class FakeDatabase extends EventTarget {
  readonly name: string;
  closed = false;
  failNextTransaction = false;
  private readonly stores: Map<string, Map<string, unknown>>;
  private readonly reads: string[];
  constructor(name: string, stores: Map<string, Map<string, unknown>>, reads: string[]) {
    super();
    this.name = name;
    this.stores = stores;
    this.reads = reads;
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
    return new FakeTransaction(name, data, this.reads);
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
  readonly reads: string[] = [];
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
      const request = new FakeOpenRequest(
        new FakeDatabase(name, new Map(), this.reads),
        false,
        true
      );
      request.start();
      return request;
    }
    const existing = this.databases.get(name);
    const stores = existing ?? new Map<string, Map<string, unknown>>();
    this.databases.set(name, stores);
    const db = new FakeDatabase(name, stores, this.reads);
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
const accountId = 'account-1';
const organizationId = '22222222-2222-4222-8222-222222222222';
const identity = { accountId, organizationId };
const revoking = {
  accountId,
  grantId: '33333333-3333-4333-8333-333333333333',
  kind: 'revoking' as const,
  organizationId,
  refreshToken,
};

describe('environment-separated organization storage', () => {
  let fake = new FakeIndexedDB();
  beforeEach(() => {
    fake = new FakeIndexedDB();
    vi.stubGlobal('indexedDB', fake);
    vi.stubGlobal('IDBKeyRange', FakeKeyRange);
  });
  afterEach(() => {
    for (const db of fake.created) {
      if (!db.closed) {
        db.dispatchEvent(new Event('versionchange'));
      }
    }
    vi.unstubAllGlobals();
  });

  it('names a distinct database and channel per environment', () => {
    expect(utsOrgSessionStore('development')).toBe('kilo-uts-org-development');
    expect(utsOrgSessionStore('production')).toBe('kilo-uts-org-production');
    expect(orgSessionChanges('development').name).not.toBe(orgSessionChanges('production').name);
    expect(orgSessionChanges('production').name).toBe(utsOrgSessionStore('production'));
  });

  it('reuses one open connection across reads, writes and listings', async () => {
    await writeOrgSession('development', identity, revoking);
    await expect(readOrgSession('development', accountId, organizationId)).resolves.toMatchObject({
      kind: 'revoking',
    });
    await writeRetiringOrgSession('development', identity, revoking);
    await expect(listRetiringOrgSessions('development', identity)).resolves.toHaveLength(2);
    await expect(listOrgSessions('development', accountId)).resolves.toHaveLength(2);
    await moveOrgSessionToRetiring('development', identity, revoking);
    await expect(readOrgSession('development', accountId, organizationId)).resolves.toBeUndefined();
    expect(fake).toMatchObject({
      created: [{ closed: false }],
      openCalls: ['kilo-uts-org-development'],
    });
  });

  it('deduplicates concurrent open requests', async () => {
    await Promise.all([
      readOrgSession('development', accountId, organizationId),
      listOrgSessions('development', accountId),
      listRetiringOrgSessions('development', identity),
    ]);
    expect(fake.openCalls).toStrictEqual(['kilo-uts-org-development']);
    expect(fake.created).toHaveLength(1);
  });

  it('keeps a distinct database connection per environment', async () => {
    await writeOrgSession('development', identity, revoking);
    await writeOrgSession('production', identity, revoking);
    await expect(readOrgSession('development', accountId, organizationId)).resolves.toMatchObject({
      kind: 'revoking',
    });
    await expect(readOrgSession('production', accountId, organizationId)).resolves.toMatchObject({
      kind: 'revoking',
    });
    expect(fake.openCalls).toStrictEqual(['kilo-uts-org-development', 'kilo-uts-org-production']);
    expect(fake.created).toHaveLength(2);
  });

  it('presents an active record with unreadable keys as revoking', async () => {
    const malformed = {
      account: { grantId: '11111111-1111-4111-8111-111111111111', subject: accountId },
      keys: undefined,
      kind: 'active' as const,
      organizationId,
      refreshToken,
    };
    // eslint-disable-next-line typescript/no-unsafe-type-assertion -- test stores an active record whose keys cannot be parsed
    await writeOrgSession('development', identity, malformed as unknown as OrgSessionRecord);
    await expect(readOrgSession('development', accountId, organizationId)).resolves.toMatchObject({
      accountId,
      kind: 'revoking',
      organizationId,
    });
  });

  it('evicts a failed open so the next operation retries', async () => {
    fake.failNextOpen = 1;
    await expect(readOrgSession('development', accountId, organizationId)).rejects.toThrow(
      'open failed'
    );
    await expect(readOrgSession('development', accountId, organizationId)).resolves.toBeUndefined();
    expect(fake.openCalls).toHaveLength(2);
  });

  it('evicts a synchronous open throw so the next operation retries', async () => {
    fake.throwNextOpen = true;
    await expect(readOrgSession('development', accountId, organizationId)).rejects.toThrow(
      'open threw'
    );
    await expect(readOrgSession('development', accountId, organizationId)).resolves.toBeUndefined();
    expect(fake.openCalls).toHaveLength(2);
  });

  it('closes and evicts the connection on versionchange', async () => {
    await readOrgSession('development', accountId, organizationId);
    const db = fake.created[0]!;
    db.dispatchEvent(new Event('versionchange'));
    expect(db.closed).toBe(true);
    await readOrgSession('development', accountId, organizationId);
    expect(fake.openCalls).toHaveLength(2);
    expect(fake.created).toHaveLength(2);
  });

  it('evicts the connection on close so the next operation reopens', async () => {
    await readOrgSession('development', accountId, organizationId);
    fake.created[0]!.dispatchEvent(new Event('close'));
    await readOrgSession('development', accountId, organizationId);
    expect(fake.openCalls).toHaveLength(2);
  });

  it('retries once on a stale transaction handle', async () => {
    await readOrgSession('development', accountId, organizationId);
    const stale = fake.created[0]!;
    stale.failNextTransaction = true;
    await expect(readOrgSession('development', accountId, organizationId)).resolves.toBeUndefined();
    expect(stale.closed).toBe(true);
    expect(fake.openCalls).toHaveLength(2);
    expect(fake.created).toHaveLength(2);
  });

  it('aborts an in-flight write when its signal aborts', async () => {
    await writeOrgSession('development', identity, revoking);
    const controller = new AbortController();
    const pending = writeOrgSession('development', identity, undefined, controller.signal);
    await Promise.resolve();
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('notifies listeners for active, revoking and cleared live-slot writes', async () => {
    const active = {
      account: {
        grantId: '11111111-1111-4111-8111-111111111111',
        subject: accountId,
      },
      keys: {},
      kind: 'active' as const,
      organizationId,
      refreshToken,
    };
    const changes: unknown[] = [];
    const off = onOrgSessionChange('development', change => changes.push(change));
    // eslint-disable-next-line typescript/no-unsafe-type-assertion -- test writes a raw active record without real crypto keys
    const activeRecord = active as unknown as OrgSessionRecord;
    await writeOrgSession('development', identity, activeRecord);
    await writeOrgSession('development', identity, revoking);
    await writeOrgSession('development', identity);
    off();
    expect(changes).toStrictEqual([identity, identity, identity]);
  });

  it('broadcasts live-slot writes to other store subscribers', async () => {
    const active = {
      account: {
        grantId: '11111111-1111-4111-8111-111111111111',
        subject: accountId,
      },
      keys: {},
      kind: 'active' as const,
      organizationId,
      refreshToken,
    };
    const receiver = new BroadcastChannel(utsOrgSessionStore('development'));
    const received = Promise.withResolvers<unknown>();
    receiver.addEventListener('message', event => {
      received.resolve(event.data);
    });
    try {
      // eslint-disable-next-line typescript/no-unsafe-type-assertion -- test writes a raw active record without real crypto keys
      await writeOrgSession('development', identity, active as unknown as OrgSessionRecord);
      await expect(received.promise).resolves.toStrictEqual(identity);
    } finally {
      receiver.close();
    }
  });

  it('does not notify when a live-slot write is aborted', async () => {
    const listener = vi.fn();
    const off = onOrgSessionChange('development', listener);
    const controller = new AbortController();
    const pending = writeOrgSession('development', identity, revoking, controller.signal);
    await Promise.resolve();
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    off();
    expect(listener).not.toHaveBeenCalled();
  });

  it('bounds account listings to the requested account key prefix', async () => {
    const otherOrganizationId = '44444444-4444-4444-8444-444444444444';
    const wrongIdentityOrganizationId = '55555555-5555-4555-8555-555555555555';
    const active = {
      account: {
        grantId: '11111111-1111-4111-8111-111111111111',
        subject: accountId,
      },
      keys: {},
      kind: 'active' as const,
      organizationId: otherOrganizationId,
      refreshToken,
    };
    // eslint-disable-next-line typescript/no-unsafe-type-assertion -- test writes a raw active record without real crypto keys
    const activeRecord = active as unknown as OrgSessionRecord;
    await writeOrgSession('development', identity, revoking);
    await writeOrgSession(
      'development',
      { accountId, organizationId: otherOrganizationId },
      activeRecord
    );
    await writeOrgSession(
      'development',
      { accountId, organizationId: wrongIdentityOrganizationId },
      { ...revoking, accountId: 'other-account', organizationId: wrongIdentityOrganizationId }
    );
    await writeRetiringOrgSession('development', identity, revoking);
    await writeOrgSession(
      'development',
      { accountId: 'account-10', organizationId },
      {
        ...revoking,
        accountId: 'account-10',
      }
    );
    await writeOrgSession(
      'development',
      { accountId: 'account-2', organizationId },
      {
        ...revoking,
        accountId: 'account-2',
      }
    );
    fake.reads.length = 0;
    const found = await listOrgSessions('development', accountId);
    expect(found.map(entry => entry.key).toSorted()).toStrictEqual(
      [
        `account-1:${organizationId}`,
        `account-1:${organizationId}:revoking:${revoking.grantId}`,
        `account-1:${otherOrganizationId}`,
      ].toSorted()
    );
    expect(
      found.find(entry => entry.key === `account-1:${otherOrganizationId}`)?.record
    ).toMatchObject({
      accountId,
      kind: 'revoking',
      organizationId: otherOrganizationId,
    });
    expect(fake.reads.toSorted()).toStrictEqual(
      [
        `account-1:${organizationId}`,
        `account-1:${organizationId}:revoking:${revoking.grantId}`,
        `account-1:${otherOrganizationId}`,
        `account-1:${wrongIdentityOrganizationId}`,
      ].toSorted()
    );
  });

  it('bounds retiring listings to the requested identity key prefix', async () => {
    const otherOrganizationId = '44444444-4444-4444-8444-444444444444';
    const secondGrantId = '66666666-6666-4666-8666-666666666666';
    const wrongIdentityGrantId = '77777777-7777-4777-8777-777777777777';
    await writeRetiringOrgSession('development', identity, revoking);
    await writeRetiringOrgSession('development', identity, {
      ...revoking,
      grantId: secondGrantId,
    });
    await writeRetiringOrgSession('development', identity, {
      ...revoking,
      accountId: 'other-account',
      grantId: wrongIdentityGrantId,
    });
    await writeOrgSession('development', identity, revoking);
    await writeRetiringOrgSession(
      'development',
      { accountId, organizationId: otherOrganizationId },
      { ...revoking, organizationId: otherOrganizationId }
    );
    await writeRetiringOrgSession(
      'development',
      { accountId: 'account-10', organizationId },
      { ...revoking, accountId: 'account-10' }
    );
    fake.reads.length = 0;
    const found = await listRetiringOrgSessions('development', identity);
    expect(found).toHaveLength(3);
    expect(found.every(entry => entry.record.accountId === accountId)).toBe(true);
    expect(found.every(entry => entry.record.organizationId === organizationId)).toBe(true);
    expect(fake.reads.toSorted()).toStrictEqual(
      [
        `account-1:${organizationId}`,
        `account-1:${organizationId}:revoking:${revoking.grantId}`,
        `account-1:${organizationId}:revoking:${secondGrantId}`,
        `account-1:${organizationId}:revoking:${wrongIdentityGrantId}`,
      ].toSorted()
    );
    expect(found.map(entry => entry.key).toSorted()).toStrictEqual(
      [
        `account-1:${organizationId}`,
        `account-1:${organizationId}:revoking:${revoking.grantId}`,
        `account-1:${organizationId}:revoking:${secondGrantId}`,
      ].toSorted()
    );
  });
});
