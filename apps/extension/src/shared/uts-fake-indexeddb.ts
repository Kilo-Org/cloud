/* eslint-disable max-classes-per-file -- fake IndexedDB classes model the browser API. */

class FakeRequest extends EventTarget {
  result: unknown;
  // oxlint-disable-next-line anti-slop/no-known-value-widening -- fake IndexedDB request errors can be any thrown value
  error: unknown = null;
  // oxlint-disable-next-line anti-slop/no-unknown-returns -- fake IndexedDB requests resolve arbitrary stored values
  private readonly run: () => unknown;
  private readonly tx: FakeTransaction | undefined;
  // oxlint-disable-next-line anti-slop/no-unknown-returns -- fake IndexedDB requests resolve arbitrary stored values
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
  getAllKeys(): FakeRequest {
    const request = new FakeRequest(() => [...this.data.keys()], this.tx);
    request.start();
    this.tx.scheduleComplete();
    return request;
  }
  getAll(): FakeRequest {
    const request = new FakeRequest(() => [...this.data.values()], this.tx);
    request.start();
    this.tx.scheduleComplete();
    return request;
  }
}

class FakeTransaction extends EventTarget {
  // oxlint-disable-next-line anti-slop/no-known-value-widening -- fake IndexedDB transaction errors can be any thrown value
  error: unknown = null;
  private readonly store: FakeObjectStore;
  private done = false;
  private pending = 0;
  private active = false;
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
  // oxlint-disable-next-line anti-slop/no-known-value-widening -- fake IndexedDB open errors can be any thrown value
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

export class FakeIndexedDB {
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
