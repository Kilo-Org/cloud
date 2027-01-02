/* eslint-disable import/max-dependencies, max-lines -- one transport adapter per MCP concern; the connect/retry flow reads better in one file */
import { UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js';
import { getDefaultStore } from 'jotai';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { jsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/types.js';
import { accountScopeGeneration, scopedStoreKey } from '../../src/shared/account-scope';
import { describeFetchError } from '../../src/shared/agent-turn-error';
import type {
  RemoteMcpAuth,
  RemoteMcpCachedTool,
  RemoteMcpServer,
  RemoteMcpStore,
} from '../../src/shared/remote-mcp';
import {
  boundCachedTools,
  MAX_CACHED_TOOLS_PER_SERVER,
  REMOTE_MCP_STORAGE_KEY,
  updateRemoteMcpServerStatus,
  updateRemoteMcpStore,
  upsertRemoteMcpServer,
  withoutRemoteMcpServerIf,
} from '../../src/shared/remote-mcp-storage';
import type { RemoteMcpStorageArea } from '../../src/shared/remote-mcp-storage';
import type { RemoteMcpToolRoute } from '../../src/shared/remote-mcp-tools';
import { RemoteMcpOAuthRedirectError } from '../../src/shared/remote-mcp-oauth';
import { assertAllowedRemoteMcpRequestUrl } from '../../src/shared/remote-mcp-url';
import { remoteMcpStoreAtom } from './agent-chat-atoms';
import type { RemoteMcpOAuthProvider } from './remote-mcp-oauth-provider';
import {
  AUTH_INCOMPLETE_MESSAGE,
  createRemoteMcpOAuthProvider,
  invalidateRemoteMcpOAuthStateCache,
} from './remote-mcp-oauth-provider';

type FetchLike = typeof fetch;

const NEEDS_CREDENTIALS_MESSAGE =
  'This server needs credentials. Add a bearer token, a custom header, or OAuth in Edit.';
const UNREACHABLE_MESSAGE =
  "Kilo couldn't reach this server. Check the URL and that the server is running.";

const STREAMABLE_HTTP_PREFIX = 'Streamable HTTP error: ';
const POSTING_PREFIX = /^Error POSTing to endpoint(?: \(HTTP \d+\))?: /u;

/*
 * The SDK wraps the server's own reason in transport boilerplate
 * ("Streamable HTTP error: Error POSTing to endpoint: <body>"). Show only the
 * reason, and drop an empty remainder so the row never renders bare scaffolding.
 */
const extractServerReason = (message: string): string | undefined => {
  let reason = message.startsWith(STREAMABLE_HTTP_PREFIX)
    ? message.slice(STREAMABLE_HTTP_PREFIX.length)
    : message;
  reason = reason.replace(POSTING_PREFIX, '').trim();

  return reason === '' ? undefined : reason;
};

/*
 * A remote MCP server is a third party, so the copy names it rather than Kilo:
 * the user's next step is the server URL, its credentials, or its health.
 */
const describeConnectFailure = (error: unknown) => {
  const needsAuth =
    (error instanceof StreamableHTTPError && error.code === 401) ||
    error instanceof UnauthorizedError;

  if (needsAuth) {
    return { message: NEEDS_CREDENTIALS_MESSAGE, needsAuth };
  }

  // The interactive sign-in opened but was closed, denied, or returned an invalid callback: retrying Connect is the next step.
  if (
    error instanceof RemoteMcpOAuthRedirectError ||
    (error instanceof Error && error.message === AUTH_INCOMPLETE_MESSAGE)
  ) {
    return { message: AUTH_INCOMPLETE_MESSAGE, needsAuth: true };
  }

  // A fetch network failure is a TypeError; no HTTP layer answered at all.
  if (error instanceof TypeError) {
    return { message: UNREACHABLE_MESSAGE, needsAuth };
  }

  const status = error instanceof StreamableHTTPError ? error.code : undefined;
  const described = describeFetchError(error, status);
  const reason = error instanceof Error ? extractServerReason(error.message) : undefined;

  return {
    message: reason === undefined ? described.title : `${described.title} ${reason}`,
    needsAuth,
  };
};

const buildAuthHeaders = (auth: RemoteMcpAuth) => {
  if (auth.type === 'bearer' && auth.token !== undefined) {
    return { Authorization: `Bearer ${auth.token}` };
  }
  if (auth.type === 'header' && auth.headerValue !== undefined) {
    return { [auth.headerName]: auth.headerValue };
  }
  return {};
};

const CONNECT_TIMEOUT_MS = 20_000;
// Interactive OAuth blocks on the user, so the auth-carrying connect gets a far longer budget.
const AUTH_TIMEOUT_MS = 5 * 60_000;
// A paginated tools/list can run indefinitely against a misbehaving server; cap the page count.
const MAX_LIST_TOOLS_PAGES = 64;

const combineSignal = (signal: AbortSignal | undefined, timeoutMs: number): AbortSignal =>
  signal === undefined
    ? AbortSignal.timeout(timeoutMs)
    : AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);

const isAborted = (signal: AbortSignal | undefined): boolean => signal?.aborted === true;

/*
 * The extension CSP forbids eval, but the SDK's default Ajv validator compiles
 * tool output schemas with `new Function`. We forward tool results to the model
 * without consuming output-schema validation, so inject a permissive validator.
 */
const permissiveJsonSchemaValidator: jsonSchemaValidator = {
  // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- generic identity: the value is never read, only `valid` is.
  getValidator: () => input => ({ data: input as never, errorMessage: undefined, valid: true }),
};

/*
 * StreamableHTTPClientTransport.sessionId is `string | undefined`, but the
 * Transport interface declares `sessionId?: string` (meaning just `string`
 * under exactOptionalPropertyTypes). Widen through unknown to satisfy the
 * Transport parameter — the runtime object is identical.
 */
const asTransport = (transport: StreamableHTTPClientTransport): Transport =>
  // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion, anti-slop/no-chained-type-assertions -- exactOptionalPropertyTypes makes `sessionId?: string` incompatible with `string | undefined`; the runtime object is identical, only the optional-property strictness differs.
  transport as unknown as Transport;

/*
 * Model-initiated tool calls and the background mount refresh are not user
 * gestures, so they must never open the user's browser: an unauthorized server
 * becomes a needs_auth outcome. Every other provider call (stored tokens,
 * non-interactive refresh) still delegates unchanged.
 */
const withoutInteractiveSignIn = (provider: RemoteMcpOAuthProvider): RemoteMcpOAuthProvider => ({
  ...provider,
  redirectToAuthorization(): Promise<void> {
    throw new UnauthorizedError('Interactive sign-in is required for this server.');
  },
});

const hasSameNonOAuthCredentials = (left: RemoteMcpAuth, right: RemoteMcpAuth): boolean => {
  if (left.type === 'oauth' || right.type === 'oauth') {
    return left.type === right.type;
  }
  switch (left.type) {
    case 'none': {
      return right.type === 'none';
    }
    case 'bearer': {
      return right.type === 'bearer' && left.token === right.token;
    }
    case 'header': {
      return (
        right.type === 'header' &&
        left.headerName === right.headerName &&
        left.headerValue === right.headerValue
      );
    }
  }
};

/*
 * Every OAuth provider writes state mid-connect, and an interactive connect can
 * block on the user for minutes. This wrapper keeps those writes out of another
 * account's store after a scope switch and hides a server that was reconfigured
 * (URL or auth changed) since the connect snapshot, so credentials issued for
 * the old configuration are never read or written under the new one.
 */
const createConnectStorageArea = (
  server: RemoteMcpServer,
  storageArea: RemoteMcpStorageArea
): RemoteMcpStorageArea => {
  const generation = accountScopeGeneration();
  const serverKey = scopedStoreKey(REMOTE_MCP_STORAGE_KEY);
  const hideReconfiguredServer = (raw: unknown) =>
    raw === undefined || raw === null
      ? raw
      : withoutRemoteMcpServerIf(
          raw,
          server.id,
          current =>
            current.url !== server.url || !hasSameNonOAuthCredentials(current.auth, server.auth)
        );
  return {
    getItem: async key => {
      if (accountScopeGeneration() !== generation) {
        return;
      }
      const value = await storageArea.getItem(key);
      return key === serverKey ? hideReconfiguredServer(value) : value;
    },
    setItem: (key, value) => {
      if (accountScopeGeneration() !== generation) {
        return;
      }
      return storageArea.setItem(key, value);
    },
  };
};

/*
 * Merge one connection outcome onto the latest persisted record. A server that
 * was removed or reconfigured since the connect snapshot keeps its current state.
 */
const mergeConnectOutcome = (
  store: RemoteMcpStore,
  original: RemoteMcpServer,
  outcome: RemoteMcpServer
): RemoteMcpStore => {
  const current = store.servers.find(server => server.id === original.id);
  if (
    current === undefined ||
    current.url !== original.url ||
    !hasSameNonOAuthCredentials(current.auth, original.auth)
  ) {
    return store;
  }
  return upsertRemoteMcpServer(store, {
    ...current,
    cachedTools: outcome.cachedTools,
    lastConnectedAt: outcome.lastConnectedAt,
    lastError: outcome.lastError,
    status: outcome.status,
  });
};

const makeAuthProvider = (
  server: RemoteMcpServer,
  storageArea?: RemoteMcpStorageArea,
  allowInteractiveSignIn = true
): RemoteMcpOAuthProvider | undefined => {
  if (server.auth.type !== 'oauth' || storageArea === undefined) {
    return undefined;
  }
  const provider = createRemoteMcpOAuthProvider({
    server,
    storageArea: createConnectStorageArea(server, storageArea),
  });
  return allowInteractiveSignIn ? provider : withoutInteractiveSignIn(provider);
};

const makeClient = (): Client =>
  new Client(
    { name: 'kilo-extension', version: '0.0.0' },
    { jsonSchemaValidator: permissiveJsonSchemaValidator }
  );

const MAX_IDLE_SESSIONS = 8;
const SESSION_IDLE_TTL_MS = 60_000;

interface SessionKey {
  readonly accountGeneration: number;
  readonly auth: string;
  readonly fetch: FetchLike;
  readonly server: RemoteMcpServer;
  readonly serverId: string;
  readonly storageArea: RemoteMcpStorageArea | undefined;
  readonly url: string;
}

interface InvalidationToken {
  readonly global: number;
  readonly server: number;
}

interface SessionEntry {
  readonly key: SessionKey;
  readonly keyId: string;
  readonly token: InvalidationToken;
  client: Client | undefined;
  connectAbort: AbortController | undefined;
  connectPromise: Promise<void> | undefined;
  inFlight: number;
  lastUsedAt: number;
  lastUsedSeq: number;
  timer: ReturnType<typeof setTimeout> | undefined;
  discarded: boolean;
  closed: boolean;
}

interface AcquiredSession {
  readonly client: Client;
  readonly entry: SessionEntry;
  readonly reused: boolean;
}

const sessions = new Map<string, SessionEntry>();
const serverEpochs = new Map<string, number>();
const objectIds = new WeakMap<object, number>();
let nextObjectId = 0;
let poolEpoch = 0;
let poolAccountGeneration = accountScopeGeneration();
let useCounter = 0;

// oxlint-disable-next-line anti-slop/no-object-parameters -- WeakMap keys are opaque object references; this gives each fetch/storage instance a stable id.
const objectId = (value: object): number => {
  const existing = objectIds.get(value);
  if (existing !== undefined) {
    return existing;
  }
  nextObjectId += 1;
  objectIds.set(value, nextObjectId);
  return nextObjectId;
};

const clearEntryTimer = (entry: SessionEntry): void => {
  if (entry.timer !== undefined) {
    clearTimeout(entry.timer);
    entry.timer = undefined;
  }
};

/*
 * Teardown must never mask a tool result or break pool eviction. Real clients
 * return a promise, while test doubles and alternate transports may return
 * undefined or throw synchronously.
 */
const closeClientSafely = async (client: Client): Promise<void> => {
  try {
    await client.close();
  } catch {
    // Closing an already-broken session is best effort.
  }
};

const removeSessionEntry = (entry: SessionEntry, close: boolean): void => {
  entry.closed = true;
  clearEntryTimer(entry);
  const { connectAbort } = entry;
  entry.connectAbort = undefined;
  connectAbort?.abort();
  if (sessions.get(entry.keyId) === entry) {
    sessions.delete(entry.keyId);
  }
  const { client } = entry;
  entry.client = undefined;
  if (client !== undefined) {
    delete client.onclose;
    if (close) {
      void closeClientSafely(client);
    }
  }
};

const bumpPoolEpoch = (): void => {
  poolEpoch += 1;
  // Old tokens carry the previous global epoch, so per-server epochs can be discarded.
  serverEpochs.clear();
};

const syncAccountScope = (): void => {
  const generation = accountScopeGeneration();
  if (generation === poolAccountGeneration) {
    return;
  }
  poolAccountGeneration = generation;
  bumpPoolEpoch();
  for (const entry of sessions.values()) {
    removeSessionEntry(entry, true);
  }
};

const purgeExpiredIdleSessions = (now: number): void => {
  for (const entry of sessions.values()) {
    if (
      entry.inFlight === 0 &&
      entry.client !== undefined &&
      now - entry.lastUsedAt >= SESSION_IDLE_TTL_MS
    ) {
      removeSessionEntry(entry, true);
    }
  }
};

export const invalidateRemoteMcpSession = (serverId: string): void => {
  syncAccountScope();
  serverEpochs.set(serverId, (serverEpochs.get(serverId) ?? 0) + 1);
  invalidateRemoteMcpOAuthStateCache(serverId);
  for (const entry of sessions.values()) {
    if (entry.key.serverId === serverId) {
      removeSessionEntry(entry, true);
    }
  }
};

export const clearRemoteMcpSessionPool = (): void => {
  bumpPoolEpoch();
  poolAccountGeneration = accountScopeGeneration();
  invalidateRemoteMcpOAuthStateCache();
  for (const entry of sessions.values()) {
    removeSessionEntry(entry, true);
  }
};

const authFingerprint = (auth: RemoteMcpAuth): string => {
  switch (auth.type) {
    case 'bearer': {
      return JSON.stringify(['bearer', auth.token ?? null]);
    }
    case 'header': {
      return JSON.stringify(['header', auth.headerName, auth.headerValue ?? null]);
    }
    case 'oauth': {
      return JSON.stringify(['oauth', auth.oauth ?? null]);
    }
    case 'none': {
      return 'none';
    }
  }
};

const makeSessionKey = (
  server: RemoteMcpServer,
  fetchFn: FetchLike,
  storageArea: RemoteMcpStorageArea | undefined
): SessionKey => ({
  accountGeneration: accountScopeGeneration(),
  auth: authFingerprint(server.auth),
  fetch: fetchFn,
  server,
  serverId: server.id,
  storageArea,
  url: server.url,
});

const makeSessionKeyId = (key: SessionKey): string =>
  JSON.stringify([
    key.accountGeneration,
    key.serverId,
    key.url,
    key.auth,
    objectId(key.fetch),
    key.storageArea === undefined ? 0 : objectId(key.storageArea),
  ]);

const matchesSessionKey = (entryKey: SessionKey, key: SessionKey): boolean =>
  entryKey.accountGeneration === key.accountGeneration &&
  entryKey.auth === key.auth &&
  entryKey.fetch === key.fetch &&
  entryKey.serverId === key.serverId &&
  entryKey.storageArea === key.storageArea &&
  entryKey.url === key.url;

const invalidationToken = (serverId: string): InvalidationToken => ({
  global: poolEpoch,
  server: serverEpochs.get(serverId) ?? 0,
});

const isTokenCurrent = (serverId: string, key: SessionKey, token: InvalidationToken): boolean =>
  token.global === poolEpoch &&
  token.server === (serverEpochs.get(serverId) ?? 0) &&
  key.accountGeneration === accountScopeGeneration();

const unrefTimer = (timer: ReturnType<typeof setTimeout>): void => {
  // Browser timers are numeric with no unref hook; Node timers expose one.
  timer.unref?.();
};

const scheduleIdleExpiry = (entry: SessionEntry): void => {
  clearEntryTimer(entry);
  entry.timer = setTimeout(() => {
    if (sessions.get(entry.keyId) === entry && entry.inFlight === 0) {
      removeSessionEntry(entry, true);
    }
  }, SESSION_IDLE_TTL_MS);
  unrefTimer(entry.timer);
};

const evictIdleSessions = (): void => {
  const idle: SessionEntry[] = [];
  for (const entry of sessions.values()) {
    if (!entry.closed && entry.inFlight === 0 && entry.client !== undefined) {
      idle.push(entry);
    }
  }
  if (idle.length <= MAX_IDLE_SESSIONS) {
    return;
  }
  const oldest = idle.toSorted((left, right) => left.lastUsedSeq - right.lastUsedSeq);
  for (const entry of oldest.slice(0, idle.length - MAX_IDLE_SESSIONS)) {
    removeSessionEntry(entry, true);
  }
};

const markEntryIdle = (entry: SessionEntry): void => {
  const { client } = entry;
  if (client === undefined) {
    return;
  }
  entry.lastUsedAt = Date.now();
  entry.lastUsedSeq = useCounter += 1;
  // eslint-disable-next-line unicorn/prefer-add-event-listener -- the MCP Client exposes onclose as a callback property, not an EventTarget.
  client.onclose = () => {
    if (sessions.get(entry.keyId) === entry) {
      removeSessionEntry(entry, true);
    }
  };
  scheduleIdleExpiry(entry);
  evictIdleSessions();
};

const releaseSession = (entry: SessionEntry, reusable: boolean): void => {
  syncAccountScope();
  if (entry.closed) {
    return;
  }
  entry.inFlight = Math.max(0, entry.inFlight - 1);
  if (entry.inFlight > 0) {
    return;
  }
  if (!reusable || entry.discarded || !isTokenCurrent(entry.key.serverId, entry.key, entry.token)) {
    removeSessionEntry(entry, true);
    return;
  }
  markEntryIdle(entry);
};

const discardSession = (entry: SessionEntry): void => {
  if (entry.closed) {
    return;
  }
  entry.discarded = true;
  entry.inFlight = Math.max(0, entry.inFlight - 1);
  if (sessions.get(entry.keyId) === entry) {
    sessions.delete(entry.keyId);
  }
  clearEntryTimer(entry);
  if (entry.inFlight === 0) {
    removeSessionEntry(entry, true);
  }
};

// oxlint-disable-next-line anti-slop/no-unknown-returns -- AbortSignal.reason is an arbitrary abort value forwarded to Promise.reject.
const abortReason = (signal: AbortSignal): unknown =>
  signal.reason === undefined ? new Error('The operation was aborted') : signal.reason;

const awaitWithAbort = <Value>(
  promise: Promise<Value>,
  signal: AbortSignal | undefined
): Promise<Value> => {
  if (signal === undefined) {
    return promise;
  }
  // eslint-disable-next-line promise/avoid-new -- bridge an abort signal onto an existing promise without leaking listeners
  return new Promise<Value>((resolve, reject) => {
    const onAbort = (): void => {
      // eslint-disable-next-line typescript/prefer-promise-reject-errors -- forward the AbortSignal's exact abort reason
      reject(abortReason(signal));
    };
    if (signal.aborted) {
      // oxlint-disable-next-line promise/prefer-await-to-then -- swallow the abandoned promise's rejection on abort
      void promise.catch(() => {});
      // eslint-disable-next-line typescript/prefer-promise-reject-errors -- forward the AbortSignal's exact abort reason
      reject(abortReason(signal));
    } else {
      signal.addEventListener('abort', onAbort, { once: true });
      // oxlint-disable-next-line promise/prefer-await-to-then -- settle the outer promise from the shared inner promise
      void promise.then(
        // oxlint-disable-next-line promise/always-return -- the outer promise settles through resolve/reject, not this callback's return value
        value => {
          signal.removeEventListener('abort', onAbort);
          resolve(value);
        },
        // oxlint-disable-next-line promise/prefer-await-to-callbacks -- the rejection handler settles the outer promise from the shared inner promise
        (error: unknown) => {
          signal.removeEventListener('abort', onAbort);
          // eslint-disable-next-line typescript/prefer-promise-reject-errors -- propagate the shared connect failure unchanged
          reject(error);
        }
      );
    }
  });
};

const detachWaiter = (entry: SessionEntry): void => {
  if (entry.closed) {
    return;
  }
  entry.inFlight = Math.max(0, entry.inFlight - 1);
  if (entry.inFlight > 0) {
    return;
  }
  if (entry.connectPromise !== undefined) {
    entry.connectAbort?.abort();
    removeSessionEntry(entry, true);
    return;
  }
  if (
    !entry.discarded &&
    entry.client !== undefined &&
    isTokenCurrent(entry.key.serverId, entry.key, entry.token)
  ) {
    markEntryIdle(entry);
    return;
  }
  removeSessionEntry(entry, true);
};

const startEntryConnect = (entry: SessionEntry): void => {
  const { key } = entry;
  const client = makeClient();
  const connectAbort = new AbortController();
  entry.connectAbort = connectAbort;
  const connectSignal = AbortSignal.any([
    connectAbort.signal,
    AbortSignal.timeout(CONNECT_TIMEOUT_MS),
  ]);
  let clientClosed = false;
  const closeOwnedClient = async (): Promise<void> => {
    if (clientClosed) {
      return;
    }
    clientClosed = true;
    await closeClientSafely(client);
  };
  const connectPromise = (async () => {
    try {
      await connectToolClient({
        client,
        combined: connectSignal,
        fetchFn: key.fetch,
        server: key.server,
        storageArea: key.storageArea,
      });
      if (
        entry.closed ||
        sessions.get(entry.keyId) !== entry ||
        !isTokenCurrent(key.serverId, key, entry.token)
      ) {
        throw new Error('Remote MCP session was invalidated while connecting.');
      }
      entry.client = client;
    } catch (error) {
      if (sessions.get(entry.keyId) === entry) {
        removeSessionEntry(entry, false);
      }
      await closeOwnedClient();
      throw error;
    } finally {
      entry.connectPromise = undefined;
      entry.connectAbort = undefined;
    }
  })();
  entry.connectPromise = connectPromise;
};

const acquireSession = async (
  key: SessionKey,
  signal: AbortSignal | undefined
): Promise<AcquiredSession> => {
  syncAccountScope();
  purgeExpiredIdleSessions(Date.now());
  const keyId = makeSessionKeyId(key);
  let entry = sessions.get(keyId);
  if (entry !== undefined && (entry.closed || !matchesSessionKey(entry.key, key))) {
    removeSessionEntry(entry, true);
    entry = undefined;
  }
  if (entry === undefined) {
    entry = {
      client: undefined,
      closed: false,
      connectAbort: undefined,
      connectPromise: undefined,
      discarded: false,
      inFlight: 0,
      key,
      keyId,
      lastUsedAt: Date.now(),
      lastUsedSeq: 0,
      timer: undefined,
      token: invalidationToken(key.serverId),
    };
    sessions.set(keyId, entry);
  }
  const reused = entry.client !== undefined;
  entry.inFlight += 1;
  clearEntryTimer(entry);
  if (entry.client !== undefined) {
    delete entry.client.onclose;
    return { client: entry.client, entry, reused };
  }
  if (entry.connectPromise === undefined) {
    startEntryConnect(entry);
  }
  const { connectPromise } = entry;
  if (connectPromise === undefined) {
    detachWaiter(entry);
    throw new Error('Remote MCP session failed to start connecting.');
  }
  try {
    await awaitWithAbort(connectPromise, signal);
  } catch (error) {
    detachWaiter(entry);
    throw error;
  }
  if (entry.closed || entry.client === undefined) {
    detachWaiter(entry);
    throw new Error('Remote MCP session was invalidated while connecting.');
  }
  return { client: entry.client, entry, reused };
};

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECT_HOPS = 5;
const REDIRECT_BLOCKED_MESSAGE =
  'Remote MCP redirect was blocked because it leaves the configured server origin.';
const OPAQUE_REDIRECT_MESSAGE =
  'Remote MCP redirects are not supported because the redirect target cannot be read; use the final server URL.';

const requestUrl = (input: RequestInfo | URL): URL => {
  if (input instanceof URL) {
    return input;
  }
  if (input instanceof Request) {
    return new URL(input.url);
  }
  return new URL(input);
};

const resolveRedirectUrl = (location: string, base: URL): URL => {
  try {
    return new URL(location, base);
  } catch {
    throw new Error('Remote MCP redirect location was invalid.');
  }
};

const BODY_HEADERS = [
  'content-encoding',
  'content-language',
  'content-length',
  'content-location',
  'content-type',
];

const stripBodyHeaders = (headers: HeadersInit): Headers => {
  const next = new Headers(headers);
  for (const name of BODY_HEADERS) {
    next.delete(name);
  }
  return next;
};

const cancelResponseBody = async (response: Response): Promise<void> => {
  try {
    await response.body?.cancel();
  } catch {
    // Ignore stream cancellation failures on discarded redirect responses.
  }
};

/*
 * Every request the transport (and its OAuth flow) issues runs through this
 * boundary: URLs must stay on the server origin (or a public HTTPS OAuth
 * endpoint when OAuth is configured), redirects are handled manually so a
 * cross-origin or downgrade Location is rejected before it is fetched, and
 * same-origin redirects keep standard Fetch method/body rules within a small
 * hop bound. Browser Fetch hides the target of every redirect behind an opaque
 * response, so those are rejected as unsupported redirects rather than being
 * misreported as leaving the server origin.
 */
const createTrustedFetch = (server: RemoteMcpServer, fetchFn: FetchLike): FetchLike => {
  const serverUrl = new URL(server.url);
  const allowCrossOrigin = server.auth.type === 'oauth';

  return async (input, init) => {
    let url = requestUrl(input);
    assertAllowedRemoteMcpRequestUrl(url, serverUrl, { allowCrossOrigin });

    const requestInput = input instanceof Request ? input : undefined;
    const {
      body: initBody,
      headers: initHeaders,
      method: initMethod,
      signal: initSignal,
      ...baseInit
    } = init ?? {};
    let method = (initMethod ?? requestInput?.method ?? 'GET').toUpperCase();
    let headers = initHeaders === undefined ? undefined : new Headers(initHeaders);
    if (headers === undefined && requestInput !== undefined) {
      headers = new Headers(requestInput.headers);
    }
    /*
     * Buffer a Request body once so it is a replayable ArrayBuffer rather than a
     * ReadableStream, which Fetch rejects without duplex:'half' and Chromium
     * rejects over HTTP/1.1.
     */
    const bufferedRequestBody =
      initBody === undefined && requestInput !== undefined && requestInput.body !== null
        ? await requestInput.clone().arrayBuffer()
        : undefined;
    let body: BodyInit | null | undefined = initBody === undefined ? bufferedRequestBody : initBody;
    let includeBody = initBody !== undefined || bufferedRequestBody !== undefined;
    const signal = initSignal ?? requestInput?.signal;

    const buildInit = (): RequestInit => {
      const hopInit: RequestInit = {
        ...baseInit,
        method,
        redirect: 'manual',
        ...(signal === undefined ? {} : { signal }),
        ...(headers === undefined ? {} : { headers: new Headers(headers) }),
      };
      if (includeBody) {
        hopInit.body = body ?? null;
      }
      return hopInit;
    };

    for (let hop = 0; ; hop += 1) {
      // eslint-disable-next-line no-await-in-loop -- redirect hops must be followed sequentially.
      const response = await fetchFn(url.href, buildInit());
      if (response.type === 'opaqueredirect') {
        // eslint-disable-next-line no-await-in-loop -- release stream before throwing.
        await cancelResponseBody(response);
        throw new Error(OPAQUE_REDIRECT_MESSAGE);
      }
      if (!REDIRECT_STATUSES.has(response.status)) {
        return response;
      }
      const location = response.headers.get('location');
      if (location === null) {
        return response;
      }
      // eslint-disable-next-line no-await-in-loop -- release discarded redirect response before next hop or error.
      await cancelResponseBody(response);
      if (hop >= MAX_REDIRECT_HOPS) {
        throw new Error('Remote MCP request exceeded the redirect limit.');
      }
      const next = resolveRedirectUrl(location, url);
      if (next.origin !== url.origin) {
        throw new Error(REDIRECT_BLOCKED_MESSAGE);
      }
      assertAllowedRemoteMcpRequestUrl(next, serverUrl, { allowCrossOrigin });

      const switchToGet =
        (response.status === 303 && method !== 'GET' && method !== 'HEAD') ||
        ((response.status === 301 || response.status === 302) && method === 'POST');
      if (switchToGet) {
        method = 'GET';
        body = null;
        includeBody = true;
        if (headers !== undefined) {
          headers = stripBodyHeaders(headers);
        }
      }
      url = next;
    }
  };
};

/*
 * Short-lived connect-and-list probes never consume server-initiated SSE
 * notifications. Returning 405 for the SDK's optional background GET SSE
 * stream prevents an un-awaited GET 401 from racing with tools/list on the
 * same OAuth provider's PKCE verifier and interactive sign-in flow.
 */
const withoutBackgroundSse = (serverUrl: string, fetchFn: FetchLike): FetchLike => {
  const targetHref = new URL(serverUrl).href;
  return (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const method = (
      init?.method ?? (input instanceof Request ? input.method : 'GET')
    ).toUpperCase();
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined)
    );
    if (
      method === 'GET' &&
      headers.get('accept') === 'text/event-stream' &&
      !headers.has('last-event-id') &&
      requestUrl(input).href === targetHref
    ) {
      // eslint-disable-next-line promise/prefer-await-to-then -- synthetic 405 short-circuits the optional SSE stream.
      return Promise.resolve(new Response(null, { status: 405 }));
    }
    return fetchFn(input, init);
  };
};

/*
 * A fresh transport per connect attempt: the SDK's connect() starts it, and a
 * started transport cannot be reused for the post-auth reconnect.
 */
const makeTransport = (
  server: RemoteMcpServer,
  fetchFn: FetchLike,
  authProvider?: RemoteMcpOAuthProvider
): StreamableHTTPClientTransport =>
  new StreamableHTTPClientTransport(new URL(server.url), {
    ...(authProvider === undefined ? {} : { authProvider }),
    fetch: createTrustedFetch(server, fetchFn),
    requestInit: { headers: buildAuthHeaders(server.auth) },
  });

/*
 * Follow MCP tools/list cursor pagination until the server stops returning a
 * nextCursor, repeats a cursor, or a bound is reached. The first request omits
 * params so single-page servers see the same wire request as before.
 */
const listAllTools = async (
  client: Client,
  signal: AbortSignal,
  timeout: number
): Promise<RemoteMcpCachedTool[]> => {
  const tools: RemoteMcpCachedTool[] = [];
  const seenCursors = new Set<string>();
  // eslint-disable-next-line init-declarations -- the first tools/list request omits the cursor.
  let cursor: string | undefined;

  for (let page = 0; page < MAX_LIST_TOOLS_PAGES; page += 1) {
    const params = cursor === undefined ? undefined : { cursor };
    // eslint-disable-next-line no-await-in-loop -- pages must be fetched in cursor order.
    const result = await client.listTools(params, { signal, timeout });

    // One page can be arbitrarily large, so the cap bounds the copy and not only the page count.
    for (const tool of result.tools.slice(0, MAX_CACHED_TOOLS_PER_SERVER - tools.length)) {
      tools.push({
        description: tool.description,
        inputSchema: tool.inputSchema,
        name: tool.name,
      });
    }

    const { nextCursor } = result;
    if (
      nextCursor === undefined ||
      nextCursor === '' ||
      tools.length >= MAX_CACHED_TOOLS_PER_SERVER ||
      seenCursors.has(nextCursor)
    ) {
      break;
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }

  return tools;
};

export const connectRemoteMcpServer = async ({
  allowInteractiveSignIn = true,
  fetch: fetchFn,
  server,
  signal,
  storageArea,
}: {
  readonly allowInteractiveSignIn?: boolean;
  readonly fetch: FetchLike;
  readonly server: RemoteMcpServer;
  readonly signal?: AbortSignal;
  readonly storageArea?: RemoteMcpStorageArea;
}): Promise<RemoteMcpServer> => {
  invalidateRemoteMcpSession(server.id);
  const authProvider = makeAuthProvider(server, storageArea, allowInteractiveSignIn);
  let client = makeClient();

  /*
   * Connect and list tools, transparently completing an interactive OAuth flow
   * once if the SDK reports either initialization or tools/list is unauthorized.
   * Only an interactive connect gets the longer timeout because it blocks on
   * the user; a background refresh still refreshes tokens but must not pin a
   * worker waiting on a hung request. The retry closes the first client and
   * uses a fresh client and transport because the first transport is already
   * started (and the first client may already be connected when initialize
   * succeeded without auth before tools/list challenged with 401).
   */
  const connectAndList = async () => {
    const connectFetch = withoutBackgroundSse(server.url, fetchFn);
    const initialTimeoutMs =
      allowInteractiveSignIn && authProvider !== undefined ? AUTH_TIMEOUT_MS : CONNECT_TIMEOUT_MS;
    const transport = makeTransport(server, connectFetch, authProvider);
    try {
      await client.connect(asTransport(transport), {
        signal: combineSignal(signal, initialTimeoutMs),
        timeout: initialTimeoutMs,
      });
      return await listAllTools(client, combineSignal(signal, initialTimeoutMs), initialTimeoutMs);
    } catch (error) {
      if (!(error instanceof UnauthorizedError) || authProvider === undefined) {
        throw error;
      }
      const code = authProvider.takeAuthorizationCode();
      if (code === undefined) {
        throw allowInteractiveSignIn ? new Error(AUTH_INCOMPLETE_MESSAGE, { cause: error }) : error;
      }
      await transport.finishAuth(code);
      await closeClientSafely(client);
      client = makeClient();
      await client.connect(
        asTransport(makeTransport(server, connectFetch, withoutInteractiveSignIn(authProvider))),
        { signal: combineSignal(signal, CONNECT_TIMEOUT_MS), timeout: CONNECT_TIMEOUT_MS }
      );
      return listAllTools(client, combineSignal(signal, CONNECT_TIMEOUT_MS), CONNECT_TIMEOUT_MS);
    }
  };

  try {
    const tools = await connectAndList();

    return {
      ...server,
      cachedTools: boundCachedTools(tools),
      lastConnectedAt: new Date().toISOString(),
      lastError: undefined,
      status: 'connected',
    };
  } catch (error) {
    const { message, needsAuth } = describeConnectFailure(error);

    return {
      ...server,
      cachedTools: [],
      lastError: message,
      status: needsAuth ? 'needs_auth' : 'unavailable',
    };
  } finally {
    await closeClientSafely(client);
  }
};

/*
 * Connect a server and persist the connection results. The merge runs on the
 * store the serialized update loads, so OAuth tokens written by the provider
 * mid-connect survive, and only the connection fields are saved. A server that
 * was reconfigured mid-connect keeps its current state. Returns the saved
 * servers, or undefined when the server was removed mid-connect.
 */
export const connectAndPersistRemoteMcpServer = async ({
  fetch: fetchFn,
  server,
  storageArea,
}: {
  readonly fetch: FetchLike;
  readonly server: RemoteMcpServer;
  readonly storageArea: RemoteMcpStorageArea;
}): Promise<readonly RemoteMcpServer[] | undefined> => {
  const updated = await connectRemoteMcpServer({ fetch: fetchFn, server, storageArea });

  const outcome = await updateRemoteMcpStore(storageArea, freshStore => {
    if (!freshStore.servers.some(found => found.id === server.id)) {
      return { result: undefined, store: freshStore };
    }
    const nextStore = mergeConnectOutcome(freshStore, server, updated);
    return { result: nextStore.servers, store: nextStore };
  });
  return outcome.status === 'applied' ? outcome.result : undefined;
};

export const REMOTE_MCP_MOUNT_REFRESH_TTL_MS = 5 * 60_000;
export const REMOTE_MCP_MOUNT_REFRESH_CONCURRENCY = 4;

export const isRemoteMcpServerFresh = (
  server: RemoteMcpServer,
  now: number = Date.now()
): boolean => {
  if (server.status !== 'connected' || server.lastConnectedAt === undefined) {
    return false;
  }
  const connectedAt = Date.parse(server.lastConnectedAt);
  if (!Number.isFinite(connectedAt)) {
    return false;
  }
  const age = now - connectedAt;
  return age >= 0 && age < REMOTE_MCP_MOUNT_REFRESH_TTL_MS;
};

/*
 * Refresh only enabled servers without a fresh connection, with bounded
 * concurrency, then persist every completed outcome in a single serialized
 * store update. Outcomes are merged onto the latest persisted records so
 * OAuth tokens written mid-connect and concurrent user edits survive, while
 * servers deleted or reconfigured mid-refresh are skipped. Each completed
 * outcome is also exposed through the optional progress callback as a
 * functional store update so the panel can use a ready server before the
 * slowest connection settles. The refresh never opens an interactive sign-in
 * prompt; a server that needs one is marked needs_auth for an explicit Connect.
 */
export const refreshRemoteMcpServersOnMount = async ({
  fetch: fetchFn,
  onProgress,
  servers,
  signal,
  storageArea,
}: {
  readonly fetch: FetchLike;
  readonly onProgress?: (update: (store: RemoteMcpStore) => RemoteMcpStore) => void;
  readonly servers: readonly RemoteMcpServer[];
  readonly signal?: AbortSignal;
  readonly storageArea: RemoteMcpStorageArea;
}): Promise<readonly RemoteMcpServer[] | undefined> => {
  const now = Date.now();
  const targets = servers.filter(server => server.enabled && !isRemoteMcpServerFresh(server, now));
  if (targets.length === 0 || isAborted(signal)) {
    return undefined;
  }

  const generation = accountScopeGeneration();
  const targetsById = new Map(targets.map(server => [server.id, server]));
  const outcomes = new Map<string, RemoteMcpServer>();
  let nextIndex = 0;

  const worker = async (): Promise<void> => {
    while (nextIndex < targets.length) {
      if (isAborted(signal) || accountScopeGeneration() !== generation) {
        return;
      }
      const server = targets[nextIndex];
      nextIndex += 1;
      if (server === undefined) {
        return;
      }
      // eslint-disable-next-line no-await-in-loop
      const outcome = await connectRemoteMcpServer({
        allowInteractiveSignIn: false,
        fetch: fetchFn,
        server,
        ...(signal === undefined ? {} : { signal }),
        storageArea,
      });
      if (isAborted(signal) || accountScopeGeneration() !== generation) {
        return;
      }
      outcomes.set(server.id, outcome);
      onProgress?.(current => mergeConnectOutcome(current, server, outcome));
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(REMOTE_MCP_MOUNT_REFRESH_CONCURRENCY, targets.length) }, worker)
  );

  if (outcomes.size === 0 || isAborted(signal) || accountScopeGeneration() !== generation) {
    return undefined;
  }

  const update = await updateRemoteMcpStore(storageArea, freshStore => {
    if (isAborted(signal) || accountScopeGeneration() !== generation) {
      return { result: undefined, store: freshStore };
    }
    let nextStore = freshStore;
    for (const freshServer of freshStore.servers) {
      const outcome = outcomes.get(freshServer.id);
      const original = targetsById.get(freshServer.id);
      if (outcome !== undefined && original !== undefined) {
        nextStore = mergeConnectOutcome(nextStore, original, outcome);
      }
    }
    if (nextStore === freshStore) {
      return { result: undefined, store: freshStore };
    }
    return { result: nextStore.servers, store: nextStore };
  });
  return update.status === 'applied' ? update.result : undefined;
};

/*
 * Persist needs-sign-in for a server the tool path could not authenticate, so
 * its settings row shows the Connect/Edit affordance with the reason instead of
 * the last good status.
 */
const persistNeedsAuth = async (
  storageArea: RemoteMcpStorageArea | undefined,
  serverId: string,
  message: string
): Promise<void> => {
  if (storageArea === undefined) {
    return;
  }

  const generation = accountScopeGeneration();
  const outcome = await updateRemoteMcpServerStatus(storageArea, serverId, {
    lastError: message,
    status: 'needs_auth',
  });
  if (outcome.status !== 'applied' || accountScopeGeneration() !== generation) {
    return;
  }
  const store = getDefaultStore();
  const current = store.get(remoteMcpStoreAtom);
  const target = current.servers.find(server => server.id === serverId);
  if (target === undefined || (target.status === 'needs_auth' && target.lastError === message)) {
    return;
  }
  const servers: RemoteMcpServer[] = [];
  for (const server of current.servers) {
    if (server.id === serverId) {
      servers.push({ ...server, lastError: message, status: 'needs_auth' });
    } else {
      servers.push(server);
    }
  }
  store.set(remoteMcpStoreAtom, { servers });
};

const isAuthFailure = (error: unknown): boolean =>
  error instanceof UnauthorizedError ||
  (error instanceof StreamableHTTPError && error.code === 401);

const shouldReconnectOnStaleSession = (error: unknown, combined: AbortSignal): boolean =>
  error instanceof StreamableHTTPError &&
  error.code === 404 &&
  !combined.aborted &&
  !isAuthFailure(error);

const connectToolClient = async ({
  client,
  server,
  fetchFn,
  storageArea,
  combined,
}: {
  readonly client: Client;
  readonly server: RemoteMcpServer;
  readonly fetchFn: FetchLike;
  readonly storageArea: RemoteMcpStorageArea | undefined;
  readonly combined: AbortSignal;
}): Promise<void> => {
  const authProvider = makeAuthProvider(server, storageArea);
  const transport = makeTransport(
    server,
    fetchFn,
    authProvider === undefined ? undefined : withoutInteractiveSignIn(authProvider)
  );
  await client.connect(asTransport(transport), { signal: combined });
};

export const callRemoteMcpTool = async ({
  arguments: args,
  fetch: fetchFn,
  route,
  server,
  signal,
  storageArea,
}: {
  readonly arguments: Record<string, unknown>;
  readonly fetch: FetchLike;
  readonly route: RemoteMcpToolRoute;
  readonly server: RemoteMcpServer;
  readonly signal?: AbortSignal;
  readonly storageArea?: RemoteMcpStorageArea;
}): Promise<CallToolResult> => {
  const combined = combineSignal(signal, CONNECT_TIMEOUT_MS);
  syncAccountScope();
  const key = makeSessionKey(server, fetchFn, storageArea);
  let entry: SessionEntry | undefined = undefined;

  // oxlint-disable-next-line anti-slop/no-unknown-returns -- CallToolResultSchema parses the SDK's compatibility-shaped result right below.
  const invoke = (client: Client): Promise<unknown> =>
    client.callTool({ arguments: args, name: route.remoteToolName }, CallToolResultSchema, {
      signal: combined,
    });

  try {
    let acquired = await acquireSession(key, combined);
    ({ entry } = acquired);
    let result: unknown = undefined;
    try {
      result = await invoke(acquired.client);
    } catch (error) {
      if (!acquired.reused || !shouldReconnectOnStaleSession(error, combined)) {
        throw error;
      }
      discardSession(acquired.entry);
      entry = undefined;
      acquired = await acquireSession(key, combined);
      ({ entry } = acquired);
      result = await invoke(acquired.client);
    }

    /*
     * The callTool overload statically returns the modern result unioned with the
     * legacy { toolResult } shape. Re-parse with the schema to collapse that to a
     * typed CallToolResult so callers never hand-inspect an unknown.
     */
    const parsed = CallToolResultSchema.parse(result);
    releaseSession(acquired.entry, true);
    entry = undefined;
    return parsed;
  } catch (error) {
    const described = describeConnectFailure(error);
    if (described.needsAuth) {
      invalidateRemoteMcpSession(server.id);
      // The user-facing tool result must not depend on whether the status write lands.
      await persistNeedsAuth(storageArea, server.id, described.message).catch(() => {});
    }

    return {
      content: [{ text: described.message, type: 'text' }],
      isError: true,
    };
  } finally {
    if (entry !== undefined) {
      discardSession(entry);
    }
  }
};
