import { describe, expect, it } from 'vitest';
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

recordRpcMethodFailures(Probe.prototype);
recordRpcMethodFailures(SharedRejectionProbe.prototype);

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
});
