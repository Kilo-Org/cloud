import { AsyncLocalStorage } from 'node:async_hooks';
import { describe, expect, it, vi } from 'vitest';
import {
  markBuiltInHandlers,
  recordRpcMethodFailures,
  rpcMethodForError,
} from './sentry-rpc-method.js';

class Probe {
  releases: Array<() => void> = [];

  method(): void {
    throw new TypeError('private-rpc-failure');
  }

  outer(): void {
    this.method();
  }

  async asyncMethod(): Promise<void> {
    throw new RangeError('private-async-rpc-failure');
  }

  async held(): Promise<void> {
    await new Promise<void>(resolve => this.releases.push(resolve));
    throw new Error('private-held-failure');
  }

  fetch(): void {
    throw new SyntaxError('private-fetch-failure');
  }
}

class SharedRejectionProbe {
  #shared?: Promise<never>;

  first(): Promise<never> {
    this.#shared ??= Promise.reject(new TypeError('private-shared-failure'));
    return this.#shared;
  }

  second(): Promise<never> {
    this.#shared ??= Promise.reject(new TypeError('private-shared-failure'));
    return this.#shared;
  }
}

class NestedPromiseProbe {
  value = Promise.resolve('value');
  nestedResult?: Promise<string>;

  helper(): Promise<string> {
    return this.value;
  }

  outer(): Promise<string> {
    this.nestedResult = this.helper();
    return Promise.resolve('outer');
  }
}

class AsyncNestedPromiseProbe {
  value = Promise.resolve('value');
  nestedResult?: Promise<string>;

  helper(): Promise<string> {
    return this.value;
  }

  async outer(): Promise<string> {
    await Promise.resolve();
    this.nestedResult = this.helper();
    return await this.value;
  }
}

class NestedFailureProbe {
  helper(): never {
    throw new TypeError('private-nested-failure');
  }

  caught(): unknown {
    try {
      this.helper();
    } catch (error) {
      // Swallowed helper failures must not be attributed to the RPC method.
      return error;
    }
    return undefined;
  }

  propagated(): void {
    this.helper();
  }
}

class BuiltInReentryProbe {
  owner?: { fetch: () => unknown };

  setup(): void {
    this.owner = builtInOwner(() => this.helper());
  }

  helper(): string {
    return 'value';
  }

  callFetch(): unknown {
    return this.owner!.fetch();
  }
}

recordRpcMethodFailures(Probe.prototype);
recordRpcMethodFailures(SharedRejectionProbe.prototype);
recordRpcMethodFailures(NestedPromiseProbe.prototype);
recordRpcMethodFailures(AsyncNestedPromiseProbe.prototype);
recordRpcMethodFailures(NestedFailureProbe.prototype);
recordRpcMethodFailures(BuiltInReentryProbe.prototype);

function thrownBy(call: () => void): unknown {
  try {
    call();
  } catch (error) {
    return error;
  }
  return undefined;
}

function builtInOwner(call: () => unknown): { fetch: () => unknown } {
  const owner = { fetch: call };
  markBuiltInHandlers(owner);
  return owner;
}

describe('Durable Object RPC method record', () => {
  it('names the method that threw synchronously or rejected', async () => {
    const probe = new Probe();
    expect(rpcMethodForError(thrownBy(() => probe.method()))).toBe('method');
    const rejection = await probe.asyncMethod().catch((error: unknown) => error);
    expect(rpcMethodForError(rejection)).toBe('asyncMethod');
  });

  it('names the method the caller invoked, not an internal call', () => {
    const probe = new Probe();
    expect(rpcMethodForError(thrownBy(() => probe.outer()))).toBe('outer');
  });

  it('does not record handlers the runtime does not dispatch over RPC', () => {
    const probe = new Probe();
    expect(rpcMethodForError(thrownBy(() => probe.fetch()))).toBeUndefined();
  });

  it('does not record a helper failure from a built-in handler', () => {
    const probe = new Probe();
    const owner = builtInOwner(() => probe.method());
    expect(rpcMethodForError(thrownBy(() => owner.fetch()))).toBeUndefined();
  });

  it('keeps the first method for a rejection shared by two calls', async () => {
    const probe = new SharedRejectionProbe();
    const first = probe.first().catch((error: unknown) => error);
    const second = probe.second().catch((error: unknown) => error);
    const error = await first;
    expect(await second).toBe(error);
    // The SDK sends the first capture of one error object, so a later call must
    // not overwrite the method that capture reports.
    expect(rpcMethodForError(error)).toBe('first');
  });

  it('keeps each concurrent call at its own depth', async () => {
    const probe = new Probe();
    const first = probe.held().catch((error: unknown) => error);
    const second = probe.held().catch((error: unknown) => error);
    expect(probe.releases).toHaveLength(2);
    for (const release of probe.releases) release();
    expect(rpcMethodForError(await first)).toBe('held');
    expect(rpcMethodForError(await second)).toBe('held');
  });

  it('short-circuits nested helpers without re-entering the call path', async () => {
    const runSpy = vi.spyOn(AsyncLocalStorage.prototype, 'run');
    try {
      const probe = new NestedPromiseProbe();
      expect(await probe.outer()).toBe('outer');
      expect(probe.nestedResult).toBe(probe.value);
      expect(runSpy).toHaveBeenCalledTimes(1);
    } finally {
      runSpy.mockRestore();
    }
  });

  it('keeps the enclosing context for nested async helpers across await', async () => {
    const runSpy = vi.spyOn(AsyncLocalStorage.prototype, 'run');
    try {
      const probe = new AsyncNestedPromiseProbe();
      expect(await probe.outer()).toBe('value');
      expect(probe.nestedResult).toBe(probe.value);
      expect(runSpy).toHaveBeenCalledTimes(1);
    } finally {
      runSpy.mockRestore();
    }
  });

  it('records only failures that escape the outer RPC method', () => {
    const probe = new NestedFailureProbe();
    const caught = probe.caught();
    expect(caught).toBeInstanceOf(TypeError);
    expect((caught as TypeError).message).toBe('private-nested-failure');
    expect(rpcMethodForError(caught)).toBeUndefined();
    expect(rpcMethodForError(thrownBy(() => probe.propagated()))).toBe('propagated');
  });

  it('short-circuits built-in handlers and helpers inside an active call path', () => {
    const probe = new BuiltInReentryProbe();
    probe.setup();
    const runSpy = vi.spyOn(AsyncLocalStorage.prototype, 'run');
    try {
      expect(probe.callFetch()).toBe('value');
      expect(runSpy).toHaveBeenCalledTimes(1);
    } finally {
      runSpy.mockRestore();
    }
  });
});
