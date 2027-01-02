type Listener = () => void;

declare const listeners: Set<Listener>;
declare const subscribers: Set<Listener>;
declare const deleteObservers: Set<Listener>;
declare const store: { listeners: Set<Listener> };
declare const listenersRef: { current: Set<Listener> };
declare const snapshot: Set<Listener>;
declare const listenersById: Map<string, Set<Listener>>;
declare const listenersByPartId: Map<string, Set<Listener>>;
declare const slotListeners: Record<string, Listener>;
declare const id: string;
declare function cleanup(): void;

for (const listener of listeners) {
  listener(); // reported
}

try {
  for (const listener of listeners) {
    listener(); // reported
  }
} catch {}

for (const listener of listeners) {
  try {
    listener(); // reported
  } finally {
    cleanup();
  }
}

for (const listener of listeners) {
  try {
    cleanup();
  } catch {
    listener(); // reported
  }
}

for (const listener of listeners) {
  try {
    cleanup();
  } finally {
    listener(); // reported
  }
}

for (const listener of store.listeners) {
  listener(); // reported
}

class StoreHolder {
  listeners: Set<Listener> = new Set();

  notify() {
    for (const listener of this.listeners) {
      listener(); // reported
    }
  }
}

for (const listener of listenersRef.current) {
  listener(); // reported
}

for (const listener of new Set(listeners)) {
  listener(); // reported
}

for (const listener of [...listeners]) {
  listener(); // reported
}

for (const listener of listenersById.get(id) ?? []) {
  listener(); // reported
}

for (const listenerSet of listenersByPartId.values()) {
  for (const listener of listenerSet) {
    listener(); // reported
  }
}

for (const listener of Object.values(slotListeners)) {
  listener(); // reported
}

for (const listener of Array.from(listeners)) {
  listener(); // reported
}

for (const subscriber of subscribers) {
  subscriber(); // reported
}

for (const observer of deleteObservers) {
  observer(); // reported
}

for (const listener of snapshot) {
  listener(); // reported
}

for (const [listener, observed] of listenersByPartId) {
  listener(); // reported
  observed.delete(id);
}

for (const listener of listeners) {
  listener?.(); // reported
}

for (const listener of listeners) {
  (listener as Listener)(); // reported
}

for (const listener of listeners) {
  listener!(); // reported
}

listeners.forEach(listener => {
  listener(); // reported
});

subscribers.forEach(subscriber => subscriber()); // reported

snapshot.forEach(listener => {
  listener(); // reported
});

for (const fn of listeners) {
  fn(); // reported
}

listeners.forEach(fn => fn()); // reported

listeners.forEach(((fn: Listener) => {
  fn(); // reported
}) as (fn: Listener) => void);

for (const listener of listeners) {
  listener.call(null); // reported
  listener.apply(null, []); // reported
  (listener as { bind: (thisArg: null) => Listener }).bind(null)(); // reported
}

class PrivateStoreHolder {
  #listeners: Set<Listener> = new Set();

  notify() {
    for (const fn of this.#listeners) {
      fn(); // reported
    }
  }
}
