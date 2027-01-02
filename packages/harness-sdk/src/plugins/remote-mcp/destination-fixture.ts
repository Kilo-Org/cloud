import {
  bounded,
  makeDeadline,
  type RemoteMcpAbort,
  type RemoteMcpPinnedFetch,
  type RemoteMcpRequest,
} from './http.js';

const expireLater = (): ReturnType<typeof makeDeadline> => makeDeadline(1_000, { aborted: false });

const abortSource = (): { readonly signal: RemoteMcpAbort; readonly abort: () => void } => {
  let aborted = false;
  const listeners = new Set<() => void>();
  const signal: RemoteMcpAbort = {
    get aborted() {
      return aborted;
    },
    addEventListener: (_type, listener) => listeners.add(listener),
    removeEventListener: (_type, listener) => listeners.delete(listener),
  };
  return {
    signal,
    abort: () => {
      aborted = true;
      for (const listener of listeners) {
        listener();
      }
    },
  };
};

interface AttemptFields {
  readonly serverUrl?: string;
  readonly resolveHostAddresses?: (hostname: string) => Promise<readonly string[]>;
  readonly fetchPinned?: RemoteMcpPinnedFetch;
}
interface AttemptResult {
  allowed: boolean;
  called: number;
  pinnedCalled: number;
  seenUrl: string | URL | undefined;
  seenAddresses: readonly string[] | undefined;
  error: unknown;
}
const attempt = async (url: string | URL, fields: AttemptFields = {}): Promise<AttemptResult> => {
  const seen: AttemptResult = {
    allowed: false,
    called: 0,
    pinnedCalled: 0,
    seenUrl: undefined,
    seenAddresses: undefined,
    error: undefined,
  };
  const { fetchPinned } = fields;
  const deadline = expireLater();
  const host = {
    fetch: async (requested: string | URL) => {
      seen.called += 1;
      seen.seenUrl = requested;
      return new Response('{}', { status: 200 });
    },
    ...(fields.resolveHostAddresses === undefined
      ? {}
      : { resolveHostAddresses: fields.resolveHostAddresses }),
    ...(fetchPinned === undefined
      ? {}
      : {
          fetchPinned: async (
            requested: string | URL,
            addresses: readonly string[],
            init?: RemoteMcpRequest
          ) => {
            seen.pinnedCalled += 1;
            seen.seenUrl = requested;
            seen.seenAddresses = addresses;
            return fetchPinned(requested, addresses, init);
          },
        }),
  };
  try {
    await bounded(host, deadline, fields.serverUrl)(url);
    return { ...seen, allowed: true };
  } catch (error) {
    return { ...seen, error };
  } finally {
    deadline.stop();
  }
};

const pinnedReply = (): Promise<Response> => Promise.resolve(new Response('{}', { status: 200 }));
const abortableReply = (_url: unknown, init?: RemoteMcpRequest): Promise<Response> => {
  if (init?.signal?.aborted === true) {
    throw new Error('request aborted');
  }
  return pinnedReply();
};
const pinnedAbortableReply: RemoteMcpPinnedFetch = (_url, _addresses, init) =>
  abortableReply(_url, init);

export {
  abortSource,
  abortableReply,
  attempt,
  expireLater,
  pinnedAbortableReply,
  pinnedReply,
  type AttemptFields,
  type AttemptResult,
};
