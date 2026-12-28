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

class LazyThenableProbe {
  thenCalls = 0;

  readonly thenableValue: PromiseLike<string> = {
    then: (onFulfilled, onRejected) => {
      this.thenCalls += 1;
      return Promise.reject(new Error('lazy-thenable-failure')).then(onFulfilled, onRejected);
    },
  };

  thenable(): PromiseLike<string> {
    return this.thenableValue;
  }
}

class NestedLazyThenableProbe {
  thenCalls = 0;

  lazyThenable(): PromiseLike<string> {
    return {
      then: (onFulfilled, onRejected) => {
        this.thenCalls += 1;
        return Promise.resolve('lazy-value').then(onFulfilled, onRejected);
      },
    };
  }

  async outerAwaitingLazyThenable(): Promise<string> {
    return await this.lazyThenable();
  }
}

function makeNestedRejectionProbeClass() {
  return class NestedRejectionProbe {
    async background(): Promise<never> {
      throw new TypeError('background-failure');
    }

    async outerWithDetached(): Promise<string> {
      void this.background();
      return 'value';
    }

    async outerAwaitingNested(): Promise<never> {
      return await this.background();
    }

    async outerReturningNested(): Promise<never> {
      return this.background();
    }

    async outerCatchingNested(): Promise<string> {
      try {
        await this.background();
      } catch {
        return 'caught';
      }
      return 'unreachable';
    }

    async outerCatchingWithThen(): Promise<string> {
      void this.background().catch(() => {});
      return 'value';
    }

    async outerWrappingNested(): Promise<never> {
      try {
        await this.background();
      } catch (error) {
        throw new Error('wrapped-failure', { cause: error });
      }
      throw new Error('unreachable');
    }

    async outerDetachedThen(): Promise<string> {
      void this.background().then(() => {});
      return 'value';
    }

    async outerCatchingThenChain(): Promise<string> {
      try {
        await this.background().then(() => {});
      } catch {
        return 'caught';
      }
      return 'unreachable';
    }

    async outerReturningThenChain(): Promise<unknown> {
      return this.background().then(() => {});
    }
  };
}

class MultiLevelNestedThenableProbe {
  failure = new TypeError('multi-level-thenable-failure');
  thenCalls = 0;

  inner(): PromiseLike<never> {
    return {
      then: (onFulfilled, onRejected) => {
        this.thenCalls += 1;
        return Promise.reject(this.failure).then(onFulfilled, onRejected);
      },
    };
  }

  middle(): PromiseLike<never> {
    return this.inner();
  }

  outer(): PromiseLike<never> {
    return this.middle();
  }
}

class NestedCustomThenableProbe {
  failure = new TypeError('nested-rpc-failure');
  thenCalls = 0;

  rpcResult(): PromiseLike<never> {
    return {
      then: (onFulfilled, onRejected) => {
        this.thenCalls += 1;
        return Promise.reject(this.failure).then(onFulfilled, onRejected);
      },
    };
  }

  async catchesRpcResult(): Promise<string> {
    try {
      await this.rpcResult();
    } catch {
      return 'caught';
    }
    return 'unreachable';
  }

  async ignoresThenChain(): Promise<string> {
    void this.rpcResult().then(() => {});
    await Promise.resolve();
    await Promise.resolve();
    return 'value';
  }

  async returnsRpcResult(): Promise<never> {
    return await this.rpcResult();
  }
}

function makeSharedNestedPromiseProbeClass() {
  return class SharedNestedPromiseProbe {
    readonly failure = new TypeError('shared-nested-failure');
    readonly rejection = Promise.withResolvers<never>();
    readonly caught = Promise.withResolvers<void>();
    readonly finish = Promise.withResolvers<void>();

    first(): Promise<never> {
      return this.rejection.promise;
    }

    second(): Promise<never> {
      return this.rejection.promise;
    }

    async catchFirst(): Promise<string> {
      const handled = this.first();
      void this.second();
      try {
        await handled;
      } catch {
        this.caught.resolve();
      }
      await this.finish.promise;
      return 'caught';
    }

    async catchSecond(): Promise<string> {
      void this.first();
      const handled = this.second();
      try {
        await handled;
      } catch {
        this.caught.resolve();
      }
      await this.finish.promise;
      return 'caught';
    }

    async ignoreBoth(): Promise<string> {
      void this.first();
      void this.second();
      return 'value';
    }
  };
}

class DistinctPromiseSameErrorProbe {
  readonly failure = new TypeError('distinct-promise-failure');
  readonly firstGate = Promise.withResolvers<never>();
  readonly secondGate = Promise.withResolvers<never>();
  readonly caught = Promise.withResolvers<void>();
  readonly finish = Promise.withResolvers<void>();

  first(): Promise<never> {
    return this.firstGate.promise;
  }

  second(): Promise<never> {
    return this.secondGate.promise;
  }

  async catchFirstIgnoreSecond(): Promise<string> {
    const handled = this.first();
    void this.second();
    try {
      await handled;
    } catch {
      this.caught.resolve();
    }
    await this.finish.promise;
    return 'caught';
  }

  async catchBoth(): Promise<string> {
    const first = this.first();
    const second = this.second();
    await Promise.allSettled([first, second]);
    return 'caught';
  }
}

class OverlappingSharedPromiseProbe {
  readonly failure = new TypeError('overlapping-shared-failure');
  readonly rejection = Promise.withResolvers<never>();
  readonly caught = Promise.withResolvers<void>();
  readonly finish = Promise.withResolvers<void>();

  shared(): Promise<never> {
    return this.rejection.promise;
  }

  async handleShared(): Promise<string> {
    const pending = this.shared();
    try {
      await pending;
    } catch {
      this.caught.resolve();
    }
    await this.finish.promise;
    return 'caught';
  }

  async leaveSharedDetached(): Promise<string> {
    void this.shared();
    await this.finish.promise;
    return 'value';
  }
}

class SharedDetachedErrorProbe {
  readonly failure = new TypeError('shared-detached-failure');

  first(): Promise<never> {
    return Promise.reject(this.failure);
  }

  second(): Promise<never> {
    return Promise.reject(this.failure);
  }

  async outerDetachedSameError(): Promise<string> {
    void this.first();
    void this.second();
    return 'value';
  }

  async outerPropagatingSameError(): Promise<never> {
    void this.first();
    void this.second();
    throw this.failure;
  }
}

class SyncThrowingThenableProbe {
  readonly failure = new TypeError('sync-thenable-failure');
  thenCalls = 0;

  throwsInThen(): PromiseLike<never> {
    return {
      then: () => {
        this.thenCalls += 1;
        throw this.failure;
      },
    };
  }
}

class SyncUndefinedFailureThenableProbe {
  thenable(): { then(): never } {
    return {
      then: () => {
        throw undefined;
      },
    };
  }
}

class SynchronousCallbackThenableProbe {
  readonly consumerFailure = new RangeError('consumer-callback-failure');

  thenable(): { then(onFulfilled?: (value: string) => unknown): Promise<string> } {
    return {
      then(onFulfilled) {
        onFulfilled?.('value');
        return Promise.resolve('value');
      },
    };
  }
}

class SyncNestedExceptionProbe {
  helper(): never {
    throw new TypeError('sync-helper-failure');
  }

  outerCatchingSync(): string {
    try {
      this.helper();
    } catch {
      return 'caught';
    }
    return 'unreachable';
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
    class NestedIdentityProbe extends IdentityProbe {
      returnsNestedPromise(): Promise<string> {
        return this.returnsPromise();
      }
    }
    wrapDurableObjectPrototype(NestedIdentityProbe.prototype, vi.fn());
    const probe = new NestedIdentityProbe();
    registerDurableObjectSentryContext(probe, context);
    expect(probe.returnsPromise()).toBe(held);
    expect(probe.returnsNestedPromise()).toBe(held);
  });

  it('keeps promise identity and outer attribution through multiple nested helpers', async () => {
    const fulfilled = Promise.resolve('deep-value');
    const failure = new TypeError('deep-failure');
    const rejected = Promise.reject(failure);
    class MultiHelperIdentityProbe {
      fulfilledLeaf(): Promise<string> {
        return fulfilled;
      }

      fulfilledMiddle(): Promise<string> {
        return this.fulfilledLeaf();
      }

      fulfilledOuter(): Promise<string> {
        return this.fulfilledMiddle();
      }

      rejectedLeaf(): Promise<never> {
        return rejected;
      }

      rejectedMiddle(): Promise<never> {
        return this.rejectedLeaf();
      }

      rejectedOuter(): Promise<never> {
        return this.rejectedMiddle();
      }
    }
    const onError = vi.fn();
    wrapDurableObjectPrototype(MultiHelperIdentityProbe.prototype, onError);
    const probe = new MultiHelperIdentityProbe();
    registerDurableObjectSentryContext(probe, context);

    const fulfilledResult = probe.fulfilledOuter();
    const rejectedResult = probe.rejectedOuter();
    expect(fulfilledResult).toBe(fulfilled);
    expect(rejectedResult).toBe(rejected);
    await expect(fulfilledResult).resolves.toBe('deep-value');
    await expect(rejectedResult).rejects.toBe(failure);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(failure, context, 'rejectedOuter');
    expect(rpcMethodForError(failure)).toBe('rejectedOuter');
  });

  it('observes a custom thenable lazily without invoking then eagerly', async () => {
    const onError = vi.fn();
    wrapDurableObjectPrototype(LazyThenableProbe.prototype, onError);
    const probe = new LazyThenableProbe();
    registerDurableObjectSentryContext(probe, context);
    const result = probe.thenable();
    expect(result).not.toBeInstanceOf(Promise);
    expect(probe.thenCalls).toBe(0);
    expect(onError).not.toHaveBeenCalled();
    const error = await result.then(
      () => undefined,
      (rejection: unknown) => rejection
    );
    expect(probe.thenCalls).toBe(1);
    expect(error).toBeInstanceOf(Error);
    if (!(error instanceof Error)) throw new Error('Expected Error');
    expect(error.message).toBe('lazy-thenable-failure');
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(error, context, 'thenable');
    expect(rpcMethodForError(error)).toBe('thenable');
  });

  it('captures synchronous custom then throws on direct and awaited use', async () => {
    const onError = vi.fn();
    wrapDurableObjectPrototype(SyncThrowingThenableProbe.prototype, onError);
    const probe = new SyncThrowingThenableProbe();
    registerDurableObjectSentryContext(probe, context);

    const directResult = probe.throwsInThen();
    expect(probe.thenCalls).toBe(0);
    expect(onError).not.toHaveBeenCalled();
    const directError = thrownBy(() => {
      void directResult.then(() => undefined);
    });
    expect(directError).toBe(probe.failure);
    expect(probe.thenCalls).toBe(1);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(probe.failure, context, 'throwsInThen');
    expect(rpcMethodForError(probe.failure)).toBe('throwsInThen');

    onError.mockClear();
    let awaitedError: unknown;
    try {
      await probe.throwsInThen();
    } catch (error) {
      awaitedError = error;
    }
    expect(awaitedError).toBe(probe.failure);
    expect(probe.thenCalls).toBe(2);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(probe.failure, context, 'throwsInThen');
    expect(rpcMethodForError(probe.failure)).toBe('throwsInThen');
  });

  it('does not attribute a synchronous consumer callback exception to the RPC method', () => {
    const onError = vi.fn();
    wrapDurableObjectPrototype(SynchronousCallbackThenableProbe.prototype, onError);
    const probe = new SynchronousCallbackThenableProbe();
    registerDurableObjectSentryContext(probe, context);

    const result = probe.thenable();
    const error = thrownBy(() =>
      result.then(() => {
        throw probe.consumerFailure;
      })
    );
    expect(error).toBe(probe.consumerFailure);
    expect(rpcMethodForError(probe.consumerFailure)).toBeUndefined();
    expect(onError).not.toHaveBeenCalled();
  });

  it('captures a synchronous thenable failure when then throws undefined', () => {
    const onError = vi.fn();
    wrapDurableObjectPrototype(SyncUndefinedFailureThenableProbe.prototype, onError);
    const probe = new SyncUndefinedFailureThenableProbe();
    registerDurableObjectSentryContext(probe, context);

    const result = probe.thenable();
    let threw = false;
    try {
      result.then();
    } catch (error) {
      threw = true;
      expect(error).toBeUndefined();
    }
    expect(threw).toBe(true);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(undefined, context, 'thenable');
  });

  it('does not attribute a consumer callback throwing NaN to the RPC method', () => {
    const onError = vi.fn();
    wrapDurableObjectPrototype(SynchronousCallbackThenableProbe.prototype, onError);
    const probe = new SynchronousCallbackThenableProbe();
    registerDurableObjectSentryContext(probe, context);

    const result = probe.thenable();
    const error = thrownBy(() =>
      result.then(() => {
        throw Number.NaN;
      })
    );
    expect(Number.isNaN(error)).toBe(true);
    expect(onError).not.toHaveBeenCalled();
  });

  it('does not double-consume a nested lazy thenable', async () => {
    const onError = vi.fn();
    wrapDurableObjectPrototype(NestedLazyThenableProbe.prototype, onError);
    const probe = new NestedLazyThenableProbe();
    registerDurableObjectSentryContext(probe, context);
    await expect(probe.outerAwaitingLazyThenable()).resolves.toBe('lazy-value');
    expect(probe.thenCalls).toBe(1);
    expect(onError).not.toHaveBeenCalled();
  });

  it('observes nested custom thenables without double-consuming them', async () => {
    const onError = vi.fn();
    wrapDurableObjectPrototype(NestedCustomThenableProbe.prototype, onError);
    const probe = new NestedCustomThenableProbe();
    registerDurableObjectSentryContext(probe, context);

    await expect(probe.catchesRpcResult()).resolves.toBe('caught');
    expect(probe.thenCalls).toBe(1);
    expect(onError).not.toHaveBeenCalled();

    await expect(probe.ignoresThenChain()).resolves.toBe('value');
    await Promise.resolve();
    await Promise.resolve();
    expect(probe.thenCalls).toBe(2);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(probe.failure, context, undefined);

    onError.mockClear();
    await expect(probe.returnsRpcResult()).rejects.toBe(probe.failure);
    expect(probe.thenCalls).toBe(3);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(probe.failure, context, 'returnsRpcResult');
  });

  it('attributes a custom thenable returned through multiple nested helpers to the outer method', async () => {
    const onError = vi.fn();
    wrapDurableObjectPrototype(MultiLevelNestedThenableProbe.prototype, onError);
    const probe = new MultiLevelNestedThenableProbe();
    registerDurableObjectSentryContext(probe, context);

    const result = probe.outer();
    expect(probe.thenCalls).toBe(0);

    const error = await result.then(
      () => undefined,
      (reason: unknown) => reason
    );
    expect(error).toBe(probe.failure);
    expect(probe.thenCalls).toBe(1);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(probe.failure, context, 'outer');
    expect(rpcMethodForError(probe.failure)).toBe('outer');
  });

  it('captures detached nested rejections without labeling the outer call', async () => {
    const onError = vi.fn();
    const NestedRejectionProbe = makeNestedRejectionProbeClass();
    wrapDurableObjectPrototype(NestedRejectionProbe.prototype, onError);
    const probe = new NestedRejectionProbe();
    registerDurableObjectSentryContext(probe, context);
    await expect(probe.outerWithDetached()).resolves.toBe('value');
    expect(onError).toHaveBeenCalledTimes(1);
    const error = onError.mock.calls[0]?.[0];
    expect(error).toBeInstanceOf(TypeError);
    expect((error as TypeError).message).toBe('background-failure');
    expect(onError).toHaveBeenCalledWith(error, context, undefined);
    expect(rpcMethodForError(error)).toBeUndefined();
  });

  it.each(['outerAwaitingNested', 'outerReturningNested'] as const)(
    'captures an observed nested rejection once with the outer method for %s',
    async methodName => {
      const onError = vi.fn();
      const NestedRejectionProbe = makeNestedRejectionProbeClass();
      wrapDurableObjectPrototype(NestedRejectionProbe.prototype, onError);
      const probe = new NestedRejectionProbe();
      registerDurableObjectSentryContext(probe, context);
      const error = await probe[methodName]().catch((rejection: unknown) => rejection);
      expect(error).toBeInstanceOf(TypeError);
      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledWith(error, context, methodName);
      expect(rpcMethodForError(error)).toBe(methodName);
    }
  );

  it('reports an ignored then chain and a caught then chain correctly', async () => {
    const onError = vi.fn();
    const NestedRejectionProbe = makeNestedRejectionProbeClass();
    wrapDurableObjectPrototype(NestedRejectionProbe.prototype, onError);
    const probe = new NestedRejectionProbe();
    registerDurableObjectSentryContext(probe, context);

    await expect(probe.outerCatchingThenChain()).resolves.toBe('caught');
    expect(onError).not.toHaveBeenCalled();

    await expect(probe.outerDetachedThen()).resolves.toBe('value');
    await Promise.resolve();
    await Promise.resolve();
    expect(onError).toHaveBeenCalledTimes(1);
    const detachedError = onError.mock.calls[0]?.[0];
    expect(detachedError).toBeInstanceOf(TypeError);
    expect((detachedError as TypeError).message).toBe('background-failure');

    onError.mockClear();
    const propagatedError = await probe.outerReturningThenChain().catch((error: unknown) => error);
    expect(propagatedError).toBeInstanceOf(TypeError);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(propagatedError, context, 'outerReturningThenChain');
  });

  it('deduplicates detached rejections of the same error object', async () => {
    const onError = vi.fn();
    wrapDurableObjectPrototype(SharedDetachedErrorProbe.prototype, onError);
    const probe = new SharedDetachedErrorProbe();
    registerDurableObjectSentryContext(probe, context);

    await expect(probe.outerDetachedSameError()).resolves.toBe('value');
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(probe.failure, context, undefined);

    onError.mockClear();
    await expect(probe.outerPropagatingSameError()).rejects.toBe(probe.failure);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(probe.failure, context, 'outerPropagatingSameError');
  });

  it('does not report nested rejections the outer method catches or wraps', async () => {
    const onError = vi.fn();
    const NestedRejectionProbe = makeNestedRejectionProbeClass();
    wrapDurableObjectPrototype(NestedRejectionProbe.prototype, onError);
    const probe = new NestedRejectionProbe();
    registerDurableObjectSentryContext(probe, context);
    await expect(probe.outerCatchingNested()).resolves.toBe('caught');
    await expect(probe.outerCatchingWithThen()).resolves.toBe('value');
    expect(onError).not.toHaveBeenCalled();

    const wrapped = await probe.outerWrappingNested().catch((rejection: unknown) => rejection);
    expect(wrapped).toBeInstanceOf(Error);
    if (!(wrapped instanceof Error)) throw new Error('Expected Error');
    expect(wrapped.message).toBe('wrapped-failure');
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(wrapped, context, 'outerWrappingNested');
    expect(rpcMethodForError(wrapped.cause)).toBeUndefined();
  });

  it('does not report a synchronous nested failure the outer method catches', () => {
    const onError = vi.fn();
    wrapDurableObjectPrototype(SyncNestedExceptionProbe.prototype, onError);
    const probe = new SyncNestedExceptionProbe();
    registerDurableObjectSentryContext(probe, context);
    expect(probe.outerCatchingSync()).toBe('caught');
    expect(onError).not.toHaveBeenCalled();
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

  it.each(['catchFirst', 'catchSecond'] as const)(
    'does not report a handled shared nested promise when catching %s',
    async methodName => {
      const onError = vi.fn();
      const SharedNestedPromiseProbe = makeSharedNestedPromiseProbeClass();
      wrapDurableObjectPrototype(SharedNestedPromiseProbe.prototype, onError);
      const probe = new SharedNestedPromiseProbe();
      registerDurableObjectSentryContext(probe, context);

      const outer = probe[methodName]();
      probe.rejection.reject(probe.failure);
      await probe.caught.promise;
      expect(onError).not.toHaveBeenCalled();

      probe.finish.resolve();
      await expect(outer).resolves.toBe('caught');
      await Promise.resolve();
      expect(onError).not.toHaveBeenCalled();
    }
  );

  it('reports an unhandled shared nested rejection once', async () => {
    const onError = vi.fn();
    const SharedNestedPromiseProbe = makeSharedNestedPromiseProbeClass();
    wrapDurableObjectPrototype(SharedNestedPromiseProbe.prototype, onError);
    const probe = new SharedNestedPromiseProbe();
    registerDurableObjectSentryContext(probe, context);

    await expect(probe.ignoreBoth()).resolves.toBe('value');
    probe.rejection.reject(probe.failure);
    await Promise.resolve();
    await Promise.resolve();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(probe.failure, context, undefined);
  });

  it('keeps distinct promises rejecting with the same error independently observable', async () => {
    const onError = vi.fn();
    wrapDurableObjectPrototype(DistinctPromiseSameErrorProbe.prototype, onError);
    const probe = new DistinctPromiseSameErrorProbe();
    registerDurableObjectSentryContext(probe, context);

    const outer = probe.catchFirstIgnoreSecond();
    probe.firstGate.reject(probe.failure);
    probe.secondGate.reject(probe.failure);
    await probe.caught.promise;
    expect(onError).not.toHaveBeenCalled();

    probe.finish.resolve();
    await expect(outer).resolves.toBe('caught');
    await Promise.resolve();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(probe.failure, context, undefined);

    onError.mockClear();
    const bothProbe = new DistinctPromiseSameErrorProbe();
    registerDurableObjectSentryContext(bothProbe, context);
    const bothCall = bothProbe.catchBoth();
    bothProbe.firstGate.reject(bothProbe.failure);
    bothProbe.secondGate.reject(bothProbe.failure);
    await expect(bothCall).resolves.toBe('caught');
    await Promise.resolve();
    expect(onError).not.toHaveBeenCalled();
  });

  it('keeps shared promise observations scoped to overlapping invocations', async () => {
    const onError = vi.fn();
    wrapDurableObjectPrototype(OverlappingSharedPromiseProbe.prototype, onError);
    const probe = new OverlappingSharedPromiseProbe();
    registerDurableObjectSentryContext(probe, context);

    const handling = probe.handleShared();
    const detached = probe.leaveSharedDetached();
    probe.rejection.reject(probe.failure);
    await probe.caught.promise;
    expect(onError).not.toHaveBeenCalled();

    probe.finish.resolve();
    await expect(handling).resolves.toBe('caught');
    await expect(detached).resolves.toBe('value');
    await Promise.resolve();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(probe.failure, context, undefined);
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

  it('settles and reports when observing a returned promise throws synchronously', () => {
    const onError = vi.fn();
    class ObserverProbe {
      result(): Promise<string> {
        return Promise.resolve('value');
      }
    }
    wrapDurableObjectPrototype(ObserverProbe.prototype, onError);
    const probe = new ObserverProbe();
    registerDurableObjectSentryContext(probe, context);
    const originalThen = Promise.prototype.then;
    let throwNext = true;
    const spy = vi.spyOn(Promise.prototype, 'then').mockImplementation(function (
      this: Promise<unknown>,
      ...args: Parameters<Promise<unknown>['then']>
    ) {
      if (throwNext) {
        throwNext = false;
        throw new TypeError('observer-failure');
      }
      return Reflect.apply(originalThen, this, args) as Promise<unknown>;
    });
    try {
      const result = probe.result();
      expect(result).toBeInstanceOf(Promise);
      const observerError = onError.mock.calls[0]?.[0];
      expect(observerError).toBeInstanceOf(TypeError);
      expect((observerError as TypeError).message).toBe('observer-failure');
      expect(onError).toHaveBeenCalledWith(observerError, context, 'result');
    } finally {
      spy.mockRestore();
    }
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

  it('wraps an own built-in handler replaced after the first pass exactly once', () => {
    const onError = vi.fn();
    const probe = new OwnHandlerProbe();
    registerDurableObjectSentryContext(probe, context);
    probe.fetch = () => {
      throw new RangeError('first-fetch-failure');
    };
    wrapDurableObjectBuiltInHandlers(probe, onError);
    probe.fetch = () => {
      throw new SyntaxError('replacement-fetch-failure');
    };
    wrapDurableObjectBuiltInHandlers(probe, onError);
    const error = thrownBy(() => probe.fetch?.());
    expect(error).toBeInstanceOf(SyntaxError);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(error, context, undefined);
    wrapDurableObjectBuiltInHandlers(probe, onError);
    const repeatedError = thrownBy(() => probe.fetch?.());
    expect(repeatedError).toBeInstanceOf(SyntaxError);
    expect(onError).toHaveBeenCalledTimes(2);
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
