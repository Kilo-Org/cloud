declare function handler(): void;
declare function createMemoryStorage(): {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  clear(): void;
  key(index: number): string | null;
};
declare function forgetOperationId(storage: unknown, userId: string): void;
declare const safeLocalStorage: ReturnType<typeof createMemoryStorage>;
declare const other: {
  localStorage: ReturnType<typeof createMemoryStorage>;
};
declare const event: { storageArea: unknown };

export function guardedStorageCalls() {
  try {
    localStorage.getItem('a');
  } catch {}
  try {
    localStorage.setItem('a', 'b');
  } catch {
    handler();
  }
  try {
    localStorage.removeItem('a');
  } catch {}
  try {
    localStorage.clear();
  } catch {}
  try {
    localStorage.key(0);
  } catch {}
  try {
    window.localStorage.getItem('a');
  } catch {}
  try {
    globalThis.sessionStorage.setItem('a', 'b');
  } catch {}
  try {
    self.sessionStorage.removeItem('a');
  } catch {}
  try {
    localStorage?.getItem('a');
  } catch {}
  try {
    window['localStorage']['setItem']('a', 'b');
  } catch {}
  try {
    try {
      localStorage.getItem('inner');
    } finally {
      handler();
    }
  } catch {}
  const localOnly = createMemoryStorage();
  localOnly.getItem('a');
  safeLocalStorage.getItem('a');
  other.localStorage.getItem('a');
  if (event.storageArea !== window.localStorage) return;
  forgetOperationId(window.localStorage, 'user');
  const storage = localStorage;
  storage.getItem('a');
  void localStorage;
}

export function shadowedStorage() {
  const localStorage = createMemoryStorage();
  localStorage.getItem('a');
  localStorage.setItem('a', 'b');
  const sessionStorage = createMemoryStorage();
  sessionStorage.removeItem('a');
  function inner(localStorage: ReturnType<typeof createMemoryStorage>) {
    localStorage.clear();
  }
  inner(createMemoryStorage());
}
