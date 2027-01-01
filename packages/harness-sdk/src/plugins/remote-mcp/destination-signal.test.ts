import { describe, expect, it } from 'vitest';
import { bounded, makeDeadline, type RemoteMcpAbort } from './http.js';

const expireLater = (): ReturnType<typeof makeDeadline> => makeDeadline(1_000, { aborted: false });
const ok = (): Response => new Response('{}', { status: 200 });
const publicAddress = [198, 51, 96, 10].join('.');
const abortSource = (): { readonly signal: RemoteMcpAbort; readonly abort: () => void } => {
  const listeners = new Set<() => void>();
  let aborted = false;
  const signal: RemoteMcpAbort = {
    get aborted() {
      return aborted;
    },
    addEventListener(_type, listener) {
      listeners.add(listener);
    },
    removeEventListener(_type, listener) {
      listeners.delete(listener);
    },
  };
  const abort = (): void => {
    if (aborted) {
      return;
    }
    aborted = true;
    for (const listener of listeners) {
      listener();
    }
  };
  return { signal, abort };
};

type AbortSource = ReturnType<typeof abortSource>;
interface Outcome {
  readonly seenAborted: boolean | undefined;
  readonly rejected: boolean;
}

describe('request signal during resolution', () => {
  const resolveWithAbort = async (source: AbortSource, abortInside: boolean): Promise<Outcome> => {
    let seenAborted: boolean | undefined = undefined;
    const deadline = expireLater();
    if (!abortInside) {
      source.abort();
    }
    try {
      await bounded(
        {
          fetch: async () => {
            throw new Error('resolved request must use fetchPinned');
          },
          fetchPinned: async (_url, init) => {
            if (init.signal?.aborted === true) {
              throw new Error('request aborted');
            }
            return ok();
          },
          resolveHostAddresses: async (_hostname, signal) => {
            if (abortInside) {
              source.abort();
            }
            seenAborted = signal.aborted;
            return [publicAddress];
          },
        },
        deadline
      )('https://example.test/mcp', { signal: source.signal });
      return { seenAborted, rejected: false };
    } catch {
      return { seenAborted, rejected: true };
    } finally {
      deadline.stop();
    }
  };

  it('cancels resolution when the request signal aborts while resolving', async () => {
    const result = await resolveWithAbort(abortSource(), true);
    expect(result.seenAborted).toBe(true);
    expect(result.rejected).toBe(true);
  });

  it('cancels resolution when the request signal is already aborted', async () => {
    const result = await resolveWithAbort(abortSource(), false);
    expect(result.seenAborted).toBe(true);
    expect(result.rejected).toBe(true);
  });
});
