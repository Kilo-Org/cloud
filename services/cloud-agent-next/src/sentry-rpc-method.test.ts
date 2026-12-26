import { AsyncLocalStorage } from 'node:async_hooks';
import { describe, expect, it, vi } from 'vitest';
import {
  registerDurableObjectSentryContext,
  rpcMethodForError,
  wrapDurableObjectBuiltInHandlers,
  wrapDurableObjectPrototype,
} from './sentry-rpc-method.js';
import type { DurableObjectSentryContext } from './sentry-rpc-method.js';

const context: DurableObjectSentryContext = {
  component: 'session',
  identity: { sessionId: 'workspace_test' },
};

function makeProbeClass() {
  return class Probe {
    method(): void {
      throw new TypeError('rpc-failure');
    }

    outer(): void {
      this.method();
    }

    async asyncMethod(): Promise<void> {
      throw new RangeError('async-rpc-failure');
    }

    async returnsValue(): Promise<string> {
      return 'value';
    }

    nestedHelper(): Promise<string> {
      return Promise.resolve('nested');
    }

    outerPromise(): Promise<string> {
      return this.nestedHelper();
    }

    fetch(): void {
      throw new SyntaxError('fetch-failure');
    }

    webSocketMessage(): void {
      throw new Error('websocket-failure');
    }

    dup(): void {}

    connect(): void {}
  };
}

class HeldProbe {
  releases: Array<() => void> = [];

  async held(): Promise<string> {
    await new Promise<void>(resolve => this.releases.push(resolve));
    return 'value';
  }
}

class OwnHandlerProbe {
  fetch: (() => void) | undefined;
}

class SharedRejectionProbe {
  #shared?: Promise<never>;

  first(): Promise<never> {
    this.#shared ??= Promise.reject(new TypeError('shared-failure'));
    return this.#shared;
  }

  second(): Promise<never> {
    this.#shared ??= Promise.reject(new TypeError('shared-failure'));
    return this.#shared;
  }
}

class ThenableProbe {
  thenable(): PromiseLike<string> {
    return {
      then(onFulfilled, onRejected) {
        return Promise.reject(new Error('thenable-failure')).then(onFulfilled, onRejected);
      },
    };
  }
}

function thrownBy(call: () => void): unknown {
  try {
    call();
  } catch (error) {
    return error;
  }
  return undefined;
}

describe('Durable Object error-only method wrapper', () => {
  it('names the outermost RPC method that threw synchronously or rejected', async () => {
    const Probe = makeProbeClass();
    const onError = vi.fn();
    const wrapped = wrapDurableObjectPrototype(Probe.prototype, onError)!;
    const probe = new Probe();
    registerDurableObjectSentryContext(probe, context);

    const syncError = thrownBy(() => probe.outer());
    expect(rpcMethodForError(syncError)).toBe('outer');
    expect(onError).toHaveBeenCalledWith(syncError, context, 'outer');

    const asyncError = await probe.asyncMethod().catch((error: unknown) => error);
    expect(rpcMethodForError(asyncError)).toBe('asyncMethod');
    expect(onError).toHaveBeenCalledWith(asyncError, context, 'asyncMethod');

    const directError = thrownBy(() =>
      Reflect.apply(wrapped.get('method') as (...args: unknown[]) => unknown, probe, [])
    );
    expect(rpcMethodForError(directError)).toBe('method');
  });

  it('does not record or capture built-in handler failures as RPC methods', () => {
    const Probe = makeProbeClass();
    const onError = vi.fn();
    const wrapped = wrapDurableObjectPrototype(Probe.prototype, onError)!;
    const probe = new Probe();
    registerDurableObjectSentryContext(probe, context);

    const fetchError = thrownBy(() => probe.fetch());
    expect(rpcMethodForError(fetchError)).toBeUndefined();
    expect(onError).toHaveBeenCalledWith(fetchError, context, undefined);
    const webSocketError = thrownBy(() => probe.webSocketMessage());
    expect(rpcMethodForError(webSocketError)).toBeUndefined();
    expect(onError).toHaveBeenCalledWith(webSocketError, context, undefined);
    expect(wrapped.get('fetch')).toBe(Probe.prototype.fetch);
    expect(wrapped.has('dup')).toBe(false);
    expect(wrapped.has('connect')).toBe(false);
    expect(wrapped.has('constructor')).toBe(false);
  });

  it('wraps a prototype chain only once across instances', () => {
    const Probe = makeProbeClass();
    class Fresh extends Probe {
      count(): number {
        return 1;
      }
    }
    const onError = vi.fn();
    const wrapped = wrapDurableObjectPrototype(Fresh.prototype, onError);
    expect(wrapped).toBeDefined();
    expect(wrapDurableObjectPrototype(Fresh.prototype, onError)).toBeUndefined();
    const first = new Fresh();
    const second = new Fresh();
    registerDurableObjectSentryContext(first, context);
    registerDurableObjectSentryContext(second, context);
    expect(first.count()).toBe(1);
    expect(second.count()).toBe(1);
  });

  it('short-circuits nested method calls without re-entering the context', async () => {
    const Probe = makeProbeClass();
    const runSpy = vi.spyOn(AsyncLocalStorage.prototype, 'run');
    try {
      const onError = vi.fn();
      wrapDurableObjectPrototype(Probe.prototype, onError);
      const probe = new Probe();
      registerDurableObjectSentryContext(probe, context);
      expect(await probe.returnsValue()).toBe('value');
      expect(await probe.outerPromise()).toBe('nested');
      expect(runSpy).toHaveBeenCalledTimes(2);
      expect(onError).not.toHaveBeenCalled();
    } finally {
      runSpy.mockRestore();
    }
  });

  it('keeps the original promise identity for native async methods', () => {
    const held = new Promise<string>(() => {});
    class IdentityProbe {
      returnsPromise(): Promise<string> {
        return held;
      }
    }
    wrapDurableObjectPrototype(IdentityProbe.prototype, vi.fn());
    const probe = new IdentityProbe();
    registerDurableObjectSentryContext(probe, context);
    expect(probe.returnsPromise()).toBe(held);
  });

  it('rethrows a non-native thenable rejection unchanged after capture', async () => {
    const onError = vi.fn();
    wrapDurableObjectPrototype(ThenableProbe.prototype, onError);
    const probe = new ThenableProbe();
    registerDurableObjectSentryContext(probe, context);
    const error = await probe.thenable().then(
      () => undefined,
      (rejection: unknown) => rejection
    );
    expect(error).toBeInstanceOf(Error);
    if (!(error instanceof Error)) throw new Error('Expected Error');
    expect(error.message).toBe('thenable-failure');
    expect(onError).toHaveBeenCalledWith(error, context, 'thenable');
  });

  it('keeps the first method for a rejection shared by two calls', async () => {
    const onError = vi.fn();
    wrapDurableObjectPrototype(SharedRejectionProbe.prototype, onError);
    const probe = new SharedRejectionProbe();
    registerDurableObjectSentryContext(probe, context);
    const first = probe.first().catch((error: unknown) => error);
    const second = probe.second().catch((error: unknown) => error);
    const error = await first;
    expect(await second).toBe(error);
    expect(rpcMethodForError(error)).toBe('first');
  });

  it('isolates overlapping calls to the same instance', async () => {
    const onError = vi.fn();
    wrapDurableObjectPrototype(HeldProbe.prototype, onError);
    const probe = new HeldProbe();
    registerDurableObjectSentryContext(probe, context);
    const first = probe.held();
    const second = probe.held();
    expect(probe.releases).toHaveLength(2);
    for (const release of probe.releases) release();
    expect(await first).toBe('value');
    expect(await second).toBe('value');
  });

  it('leaves calls without a registered Durable Object context untouched', () => {
    const Probe = makeProbeClass();
    const onError = vi.fn();
    wrapDurableObjectPrototype(Probe.prototype, onError);
    const probe = new Probe();
    expect(thrownBy(() => probe.outer())).toBeInstanceOf(TypeError);
    expect(onError).not.toHaveBeenCalled();
  });

  it('wraps own built-in handlers without labeling them as RPC methods', () => {
    const onError = vi.fn();
    const probe = new OwnHandlerProbe();
    probe.fetch = () => {
      throw new RangeError('own-fetch-failure');
    };
    registerDurableObjectSentryContext(probe, context);
    wrapDurableObjectBuiltInHandlers(probe, onError);
    const error = thrownBy(() => probe.fetch?.());
    expect(error).toBeInstanceOf(RangeError);
    expect(onError).toHaveBeenCalledWith(error, context, undefined);

    onError.mockClear();
    const detached = probe.fetch;
    const detachedError = thrownBy(() => detached?.call(undefined));
    expect(detachedError).toBeInstanceOf(RangeError);
    expect(onError).toHaveBeenCalledWith(detachedError, context, undefined);
  });

  it('keeps the original error when reporting itself throws', () => {
    const Probe = makeProbeClass();
    wrapDurableObjectPrototype(Probe.prototype, () => {
      throw new Error('reporter-failure');
    });
    const probe = new Probe();
    registerDurableObjectSentryContext(probe, context);
    const error = thrownBy(() => probe.method());
    expect(error).toBeInstanceOf(TypeError);
    expect((error as TypeError).message).toBe('rpc-failure');
  });
});
