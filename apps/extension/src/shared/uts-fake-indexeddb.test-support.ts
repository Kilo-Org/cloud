type Listener = (event: Event) => void;

type StoredValue = object | string | undefined;

class FakeRequest {
  result: StoredValue = undefined;
  error: DOMException | null = null;
  private readonly listeners = new Map<string, Set<Listener>>();

  addEventListener(type: string, listener: Listener, options?: { once?: boolean }): void {
    const listeners = this.listeners.get(type) ?? new Set<Listener>();
    const wrapped: Listener = event => {
      if (options?.once === true) {
        listeners.delete(wrapped);
      }
      listener(event);
    };
    listeners.add(wrapped);
    this.listeners.set(type, listeners);
  }

  succeed(value: StoredValue): void {
    this.result = value;
    queueMicrotask(() => {
      this.dispatch('success');
    });
  }

  dispatch(type: string): void {
    const event = new Event(type);
    for (const listener of [...(this.listeners.get(type) ?? [])]) {
      listener(event);
    }
  }
}

class FakeTransaction {
  error: DOMException | null = null;
  private readonly listeners = new Map<string, Set<Listener>>();
  private completed = false;
  private aborted = false;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly stores: Map<string, Map<string, StoredValue>>) {}

  addEventListener(type: string, listener: Listener, options?: { once?: boolean }): void {
    const listeners = this.listeners.get(type) ?? new Set<Listener>();
    const wrapped: Listener = event => {
      if (options?.once === true) {
        listeners.delete(wrapped);
      }
      listener(event);
    };
    listeners.add(wrapped);
    this.listeners.set(type, listeners);
  }

  objectStore(name: string): FakeObjectStore {
    const store = this.stores.get(name);
    if (store === undefined) {
      throw new DOMException(`No object store ${name}`, 'NotFoundError');
    }
    return new FakeObjectStore(this, store);
  }

  scheduleCompletion(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
    }
    this.timer = setTimeout(() => {
      if (this.aborted) {
        return;
      }
      this.completed = true;
      this.dispatch('complete');
    }, 0);
  }

  abort(): void {
    if (this.completed || this.aborted) {
      throw new DOMException('The transaction has finished.', 'InvalidStateError');
    }
    this.aborted = true;
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
    }
    this.error = new DOMException('The transaction was aborted.', 'AbortError');
    queueMicrotask(() => {
      this.dispatch('abort');
    });
  }

  private dispatch(type: string): void {
    const event = new Event(type);
    for (const listener of [...(this.listeners.get(type) ?? [])]) {
      listener(event);
    }
  }
}

class FakeObjectStore {
  constructor(
    private readonly transaction: FakeTransaction,
    private readonly entries: Map<string, StoredValue>
  ) {}

  get(key: string): FakeRequest {
    const request = new FakeRequest();
    request.succeed(this.entries.get(key));
    this.transaction.scheduleCompletion();
    return request;
  }

  put(value: StoredValue, key: string): FakeRequest {
    this.entries.set(key, value);
    const request = new FakeRequest();
    request.succeed(key);
    this.transaction.scheduleCompletion();
    return request;
  }

  delete(key: string): FakeRequest {
    this.entries.delete(key);
    const request = new FakeRequest();
    request.succeed(undefined);
    this.transaction.scheduleCompletion();
    return request;
  }

  getAllKeys(): FakeRequest {
    const request = new FakeRequest();
    request.succeed([...this.entries.keys()]);
    this.transaction.scheduleCompletion();
    return request;
  }

  getAll(): FakeRequest {
    const request = new FakeRequest();
    request.succeed([...this.entries.values()]);
    this.transaction.scheduleCompletion();
    return request;
  }
}

class FakeDatabase {
  private readonly stores = new Map<string, Map<string, StoredValue>>();

  createObjectStore(name: string): void {
    if (!this.stores.has(name)) {
      this.stores.set(name, new Map<string, StoredValue>());
    }
  }

  transaction(storeNames: string | readonly string[]): FakeTransaction {
    const name = Array.isArray(storeNames) ? storeNames[0] : storeNames;
    if (name === undefined) {
      throw new DOMException('A transaction needs a store name', 'InvalidAccessError');
    }
    if (!this.stores.has(name)) {
      throw new DOMException(`No object store ${name}`, 'NotFoundError');
    }
    return new FakeTransaction(this.stores);
  }

  close(): void {}

  rawStore(name: string): Map<string, StoredValue> | undefined {
    return this.stores.get(name);
  }
}

class FakeIndexedDB {
  private readonly databases = new Map<string, FakeDatabase>();

  open(name: string): FakeRequest {
    const request = new FakeRequest();
    const existing = this.databases.get(name);
    const database = existing ?? new FakeDatabase();
    this.databases.set(name, database);
    setTimeout(() => {
      request.result = database;
      if (existing === undefined) {
        request.dispatch('upgradeneeded');
      }
      request.dispatch('success');
    }, 0);
    return request;
  }

  seed(databaseName: string, objectStore: string, key: string, value: object): void {
    const database = this.databases.get(databaseName) ?? new FakeDatabase();
    this.databases.set(databaseName, database);
    database.createObjectStore(objectStore);
    database.rawStore(objectStore)?.set(key, value);
  }
}

export interface FakeIndexedDBInstallation {
  readonly seed: (databaseName: string, objectStore: string, key: string, value: object) => void;
  readonly restore: () => void;
}

export function installFakeIndexedDB(): FakeIndexedDBInstallation {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
  const fake = new FakeIndexedDB();
  Object.assign(globalThis, { indexedDB: fake });
  return {
    seed: (databaseName, objectStore, key, value) => {
      fake.seed(databaseName, objectStore, key, value);
    },
    restore: () => {
      if (original === undefined) {
        Object.assign(globalThis, { indexedDB: undefined });
      } else {
        Object.defineProperty(globalThis, 'indexedDB', original);
      }
    },
  };
}
