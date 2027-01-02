type Listener = () => void;

declare const listeners: Set<Listener>;
declare const subscribers: Set<Listener>;
declare const store: { listeners: Set<Listener> };
declare const listenersById: Map<string, Set<Listener>>;
declare const handlers: Set<() => void>;
declare const primaryHandlers: Set<Listener>;
declare const fallbackHandlers: Set<Listener>;
declare const id: string;
declare const items: Array<{ run: () => void }>;
declare function queueMicrotask(callback: () => void): void;
declare function cleanup(): void;
declare function register(value: Listener): void;

for (const listener of listeners) {
  try {
    listener();
  } catch {
    cleanup();
  }
}

for (const listener of store.listeners) {
  try {
    listener();
  } catch {
    cleanup();
  } finally {
    cleanup();
  }
}

for (const listener of listeners)
  try {
    listener();
  } catch {}

listeners.forEach(listener => {
  try {
    listener();
  } catch {}
});

for (const listener of listeners) {
  listeners.delete(listener);
}

for (const listener of listeners) {
  listener.unsubscribe();
}

for (const subscriber of subscribers) {
  register(subscriber);
  const active = false;
  active.toString();
}

for (const listener of listeners) {
  const copy = listener;
  register(copy);
}

for (const listener of listeners) {
  queueMicrotask(() => listener());
}

for (const listener of listeners) {
  function deferred() {
    listener();
  }
  deferred();
}

for (const listener of listeners) {
  const defer = function () {
    listener();
  };
  defer();
}

for (const listener of listeners) {
  Promise.resolve().then(() => listener());
}

for (const listener of listeners) {
  {
    const listener = () => {};
    listener();
  }
}

for (const handler of handlers) {
  handler();
}

for (const item of items) {
  item.run();
}

items.forEach(item => {
  item.run();
});

handlers.forEach(handler => {
  handler();
});

for (const listener of listeners) {
  const bound = listener.bind(null);
  register(bound);
}

for (const handler of listeners.has(id) ? primaryHandlers : fallbackHandlers) {
  handler();
}

for (const handler of (listeners.clear(), handlers)) {
  handler();
}

for (const [key, value] of listenersById) {
  value.delete(key);
}
