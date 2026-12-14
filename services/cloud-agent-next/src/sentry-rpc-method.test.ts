import { describe, expect, it } from 'vitest';
import { recordRpcMethodFailures, rpcMethodForError } from './sentry-rpc-method.js';

class Probe {
  method(): void {
    throw new TypeError('private-rpc-failure');
  }

  outer(): void {
    this.method();
  }

  async asyncMethod(): Promise<void> {
    throw new RangeError('private-async-rpc-failure');
  }

  fetch(): void {
    throw new SyntaxError('private-fetch-failure');
  }
}

recordRpcMethodFailures(Probe.prototype);

function thrownBy(call: () => void): unknown {
  try {
    call();
  } catch (error) {
    return error;
  }
  return undefined;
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
});
