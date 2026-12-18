/* eslint-disable import/max-dependencies, max-lines -- one transport adapter per MCP concern; the connect/retry flow reads better in one file */
import { UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js';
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
  normalizeRemoteMcpStore,
  REMOTE_MCP_STORAGE_KEY,
  updateRemoteMcpStore,
  upsertRemoteMcpServer,
} from '../../src/shared/remote-mcp-storage';
import type { RemoteMcpStorageArea } from '../../src/shared/remote-mcp-storage';
import type { RemoteMcpToolRoute } from '../../src/shared/remote-mcp-tools';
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

  // The interactive sign-in opened but never handed back a code: retrying Connect is the next step.
  if (error instanceof Error && error.message === AUTH_INCOMPLETE_MESSAGE) {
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

const makeAuthProvider = (
  server: RemoteMcpServer,
  storageArea?: RemoteMcpStorageArea,
  allowInteractiveSignIn = true
): RemoteMcpOAuthProvider | undefined => {
  if (server.auth.type !== 'oauth' || storageArea === undefined) {
    return undefined;
  }
  const provider = createRemoteMcpOAuthProvider({ server, storageArea });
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
  readonly serverId: string;
  readonly storageArea: RemoteMcpStorageArea | undefined;
  readonly url: string;
}

interface IdleSession {
  readonly client: Client;
  readonly key: SessionKey;
  lastUsedAt: number;
  lastUsedSeq: number;
  timer: ReturnType<typeof setTimeout> | undefined;
}

interface InvalidationToken {
  readonly global: number;
  readonly server: number;
}

const idleSessions = new Map<string, IdleSession>();
const serverEpochs = new Map<string, number>();
let poolEpoch = 0;
let poolAccountGeneration = accountScopeGeneration();
let useCounter = 0;

const clearIdleTimer = (entry: IdleSession): void => {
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

const removeIdleSession = (serverId: string, close: boolean): void => {
  const entry = idleSessions.get(serverId);
  if (entry === undefined) {
    return;
  }
  idleSessions.delete(serverId);
  clearIdleTimer(entry);
  if (close) {
    void closeClientSafely(entry.client);
  }
};

const bumpPoolEpoch = (): void => {
  poolEpoch += 1;
};

const syncAccountScope = (): void => {
  const generation = accountScopeGeneration();
  if (generation === poolAccountGeneration) {
    return;
  }
  poolAccountGeneration = generation;
  bumpPoolEpoch();
  for (const serverId of idleSessions.keys()) {
    removeIdleSession(serverId, true);
  }
};

const purgeExpiredIdleSessions = (now: number): void => {
  for (const [serverId, entry] of idleSessions) {
    if (now - entry.lastUsedAt >= SESSION_IDLE_TTL_MS) {
      removeIdleSession(serverId, true);
    }
  }
};

export const invalidateRemoteMcpSession = (serverId: string): void => {
  syncAccountScope();
  serverEpochs.set(serverId, (serverEpochs.get(serverId) ?? 0) + 1);
  invalidateRemoteMcpOAuthStateCache(serverId);
  removeIdleSession(serverId, true);
};

export const clearRemoteMcpSessionPool = (): void => {
  bumpPoolEpoch();
  poolAccountGeneration = accountScopeGeneration();
  invalidateRemoteMcpOAuthStateCache();
  for (const serverId of idleSessions.keys()) {
    removeIdleSession(serverId, true);
  }
};

const authFingerprint = (auth: RemoteMcpAuth): string => {
  switch (auth.type) {
    case 'bearer': {
      return `bearer:${auth.token ?? ''}`;
    }
    case 'header': {
      return `header:${auth.headerName}:${auth.headerValue ?? ''}`;
    }
    case 'oauth': {
      return `oauth:${JSON.stringify(auth.oauth ?? null)}`;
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
  serverId: server.id,
  storageArea,
  url: server.url,
});

const matchesSessionKey = (entry: IdleSession, key: SessionKey): boolean =>
  entry.key.accountGeneration === key.accountGeneration &&
  entry.key.auth === key.auth &&
  entry.key.fetch === key.fetch &&
  entry.key.serverId === key.serverId &&
  entry.key.storageArea === key.storageArea &&
  entry.key.url === key.url;

const invalidationToken = (serverId: string): InvalidationToken => ({
  global: poolEpoch,
  server: serverEpochs.get(serverId) ?? 0,
});

const isTokenCurrent = (serverId: string, key: SessionKey, token: InvalidationToken): boolean =>
  token.global === poolEpoch &&
  token.server === (serverEpochs.get(serverId) ?? 0) &&
  key.accountGeneration === accountScopeGeneration();

const checkoutIdleSession = (key: SessionKey): Client | undefined => {
  syncAccountScope();
  purgeExpiredIdleSessions(Date.now());
  const entry = idleSessions.get(key.serverId);
  if (entry === undefined) {
    return undefined;
  }
  if (!matchesSessionKey(entry, key)) {
    removeIdleSession(key.serverId, true);
    return undefined;
  }
  idleSessions.delete(key.serverId);
  clearIdleTimer(entry);
  delete entry.client.onclose;
  return entry.client;
};

const unrefTimer = (timer: ReturnType<typeof setTimeout>): void => {
  // Browser timers are numeric with no unref hook; Node timers expose one.
  timer.unref?.();
};

const scheduleIdleExpiry = (serverId: string, entry: IdleSession): void => {
  entry.timer = setTimeout(() => {
    if (idleSessions.get(serverId) === entry) {
      removeIdleSession(serverId, true);
    }
  }, SESSION_IDLE_TTL_MS);
  unrefTimer(entry.timer);
};

const releaseIdleSession = (client: Client, key: SessionKey, token: InvalidationToken): void => {
  syncAccountScope();
  if (!isTokenCurrent(key.serverId, key, token)) {
    void closeClientSafely(client);
    return;
  }
  removeIdleSession(key.serverId, true);
  while (idleSessions.size >= MAX_IDLE_SESSIONS) {
    let oldestId: string | undefined = undefined;
    let oldestSeq = Number.POSITIVE_INFINITY;
    for (const [serverId, entry] of idleSessions) {
      if (entry.lastUsedSeq < oldestSeq) {
        oldestId = serverId;
        oldestSeq = entry.lastUsedSeq;
      }
    }
    if (oldestId === undefined) {
      break;
    }
    removeIdleSession(oldestId, true);
  }
  const entry: IdleSession = {
    client,
    key,
    lastUsedAt: Date.now(),
    lastUsedSeq: (useCounter += 1),
    timer: undefined,
  };
  idleSessions.set(key.serverId, entry);
  // eslint-disable-next-line unicorn/prefer-add-event-listener -- the MCP Client exposes onclose as a callback property, not an EventTarget.
  client.onclose = () => {
    if (idleSessions.get(key.serverId) === entry) {
      removeIdleSession(key.serverId, true);
    }
  };
  scheduleIdleExpiry(key.serverId, entry);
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
    fetch: fetchFn,
    requestInit: { headers: buildAuthHeaders(server.auth) },
  });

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
  const client = makeClient();

  /*
   * Connect and list tools, transparently completing an interactive OAuth flow
   * once if the SDK reports the connection is unauthorized. Only an interactive
   * connect gets the longer timeout because it blocks on the user; a background
   * refresh still refreshes tokens but must not pin a worker waiting on a hung
   * request. The retry uses a fresh transport because the first one is already
   * started.
   */
  const connectAndList = async () => {
    const transport = makeTransport(server, fetchFn, authProvider);
    try {
      await client.connect(asTransport(transport), {
        signal: combineSignal(
          signal,
          allowInteractiveSignIn && authProvider !== undefined
            ? AUTH_TIMEOUT_MS
            : CONNECT_TIMEOUT_MS
        ),
      });
    } catch (error) {
      if (!(error instanceof UnauthorizedError) || authProvider === undefined) {
        throw error;
      }
      const code = authProvider.takeAuthorizationCode();
      if (code === undefined) {
        throw allowInteractiveSignIn ? new Error(AUTH_INCOMPLETE_MESSAGE, { cause: error }) : error;
      }
      await transport.finishAuth(code);
      await client.connect(asTransport(makeTransport(server, fetchFn, authProvider)), {
        signal: combineSignal(signal, CONNECT_TIMEOUT_MS),
      });
    }
    return client.listTools(undefined, { signal: combineSignal(signal, CONNECT_TIMEOUT_MS) });
  };

  try {
    const { tools } = await connectAndList();

    const cachedTools: RemoteMcpCachedTool[] = tools.map(tool => ({
      description: tool.description,
      inputSchema: tool.inputSchema,
      name: tool.name,
    }));

    return {
      ...server,
      cachedTools,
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
    await client.close();
  }
};

/*
 * Connect a server and persist the connection results. The merge runs on the
 * store the serialized update loads, so OAuth tokens written by the provider
 * mid-connect survive, and only the connection fields are saved. Returns the
 * saved servers, or undefined when the server was removed mid-connect.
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
    const freshServer = freshStore.servers.find(found => found.id === server.id);
    if (freshServer === undefined) {
      return { result: undefined, store: freshStore };
    }
    const nextStore = upsertRemoteMcpServer(freshStore, {
      ...freshServer,
      cachedTools: updated.cachedTools,
      lastConnectedAt: updated.lastConnectedAt,
      lastError: updated.lastError,
      status: updated.status,
    });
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
 * OAuth providers created by a mount refresh may write state mid-connect. This
 * wrapper keeps those writes out of another account's store after a scope
 * switch and drops the write when the server was reconfigured (URL or auth
 * changed) since the refresh snapshot, matching the final merge's skip rule.
 */
const createRefreshStorageArea = ({
  generation,
  server,
  storageArea,
}: {
  readonly generation: number;
  readonly server: RemoteMcpServer;
  readonly storageArea: RemoteMcpStorageArea;
}): RemoteMcpStorageArea => {
  const serverKey = scopedStoreKey(REMOTE_MCP_STORAGE_KEY);
  const hideReconfiguredServer = (raw: unknown) => {
    if (raw === undefined || raw === null) {
      return raw;
    }
    const store = normalizeRemoteMcpStore(raw);
    const current = store.servers.find(entry => entry.id === server.id);
    if (
      current === undefined ||
      (current.url === server.url && hasSameNonOAuthCredentials(current.auth, server.auth))
    ) {
      return raw;
    }
    return {
      servers: store.servers
        .filter(entry => entry.id !== server.id)
        .map(({ cachedTools: _cachedTools, ...record }) => record),
    };
  };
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

const mergeRefreshOutcome = (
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
        storageArea: createRefreshStorageArea({ generation, server, storageArea }),
      });
      if (isAborted(signal) || accountScopeGeneration() !== generation) {
        return;
      }
      outcomes.set(server.id, outcome);
      onProgress?.(current => mergeRefreshOutcome(current, server, outcome));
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
        nextStore = mergeRefreshOutcome(nextStore, original, outcome);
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

  await updateRemoteMcpStore(storageArea, store => {
    const freshServer = store.servers.find(found => found.id === serverId);
    if (freshServer === undefined) {
      return { result: undefined, store };
    }

    return {
      result: undefined,
      store: upsertRemoteMcpServer(store, {
        ...freshServer,
        lastError: message,
        status: 'needs_auth',
      }),
    };
  });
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
  const token = invalidationToken(server.id);
  let client = checkoutIdleSession(key);
  let reused = client !== undefined;

  try {
    if (client === undefined) {
      client = makeClient();
      await connectToolClient({ client, combined, fetchFn, server, storageArea });
    }

    let result: unknown = undefined;
    try {
      result = await client.callTool(
        { arguments: args, name: route.remoteToolName },
        CallToolResultSchema,
        { signal: combined }
      );
    } catch (error) {
      if (!reused || !shouldReconnectOnStaleSession(error, combined)) {
        throw error;
      }
      await closeClientSafely(client);
      client = makeClient();
      reused = false;
      await connectToolClient({ client, combined, fetchFn, server, storageArea });
      result = await client.callTool(
        { arguments: args, name: route.remoteToolName },
        CallToolResultSchema,
        { signal: combined }
      );
    }

    /*
     * The callTool overload statically returns the modern result unioned with the
     * legacy { toolResult } shape. Re-parse with the schema to collapse that to a
     * typed CallToolResult so callers never hand-inspect an unknown.
     */
    const parsed = CallToolResultSchema.parse(result);
    releaseIdleSession(client, key, token);
    client = undefined;
    return parsed;
  } catch (error) {
    const described = describeConnectFailure(error);
    if (described.needsAuth) {
      // The user-facing tool result must not depend on whether the status write lands.
      await persistNeedsAuth(storageArea, server.id, described.message).catch(() => {});
    }

    return {
      content: [{ text: described.message, type: 'text' }],
      isError: true,
    };
  } finally {
    if (client !== undefined) {
      await closeClientSafely(client);
    }
  }
};
