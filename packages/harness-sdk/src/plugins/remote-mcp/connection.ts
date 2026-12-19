import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Effect, Exit } from 'effect';
import {
  authProviderFor,
  credentialFor,
  guardAuthProvider,
  type RemoteMcpOAuthOption,
  withAuthorizationEndpointValidation,
} from './credential.js';
import { failed } from './failure.js';
import {
  bounded,
  defaultCallTimeoutMs,
  destinationPolicyFor,
  headersFor,
  makeDeadline,
  type Deadline,
  type RemoteMcpAbort,
  type RemoteMcpFetch,
} from './http.js';
import type { RemoteMcpClientDeps } from './deps.js';
import {
  connectionKey,
  createSessionPool,
  idleSessionTtlMs,
  maxIdleSessions,
  maxIdleSessionsPerKey,
} from './pool.js';
import type { RemoteMcpError, RemoteMcpServer } from './server.js';
import { permissiveJsonSchemaValidator } from './validator.js';

type DestinationPolicy = ReturnType<typeof destinationPolicyFor>;
type RemoteMcpTransport = Omit<StreamableHTTPClientTransport, 'sessionId'>;

/** Initialized sessions are checked out for one operation and pooled only on success. */
interface Connection {
  readonly client: Client;
  readonly transport: RemoteMcpTransport;
}

/** What one operation binds while it owns a connection. */
interface Active {
  readonly deadline: Deadline;
  readonly fetch: RemoteMcpFetch;
  readonly policy: DestinationPolicy;
}

/** The per-operation state a connection's fetch and auth provider read. */
interface ActiveSlot {
  current: Active | undefined;
}

/** One initialized session that may be idle in the pool or owned by an operation. */
interface PooledConnection {
  readonly connection: Connection;
  readonly key: string;
  readonly url: string;
  readonly slot: ActiveSlot;
  closed: boolean;
}

/** A connection checked out for one operation, and whether it needs connecting. */
interface Lease {
  readonly state: PooledConnection;
  readonly fresh: boolean;
}

/** What a connection is opened from. One object, because it is one decision. */
interface Opening {
  readonly server: RemoteMcpServer;
  readonly deps: RemoteMcpClientDeps;
  readonly credential: Readonly<Record<string, string>>;
  readonly key: string;
  readonly slot: ActiveSlot;
}

/** One operation checking a connection out of the pool, or opening a fresh one. */
interface Checkout {
  readonly server: RemoteMcpServer;
  readonly deps: RemoteMcpClientDeps;
  readonly credential: Readonly<Record<string, string>>;
  readonly key: string;
  readonly active: Active;
}

const inactiveSignal: RemoteMcpAbort = { aborted: true };

/** The OAuth guard is built once, so its policy follows the connection's active operation. */
const dynamicPolicy = (slot: ActiveSlot): DestinationPolicy => ({
  get loopbackOrigin() {
    return slot.current?.policy.loopbackOrigin;
  },
  get resolveHostAddresses() {
    return slot.current?.policy.resolveHostAddresses;
  },
  get signal() {
    return slot.current?.policy.signal ?? inactiveSignal;
  },
});

const closeState = (state: PooledConnection): void => {
  state.closed = true;
  state.slot.current = undefined;
  try {
    void Promise.resolve(state.connection.client.close()).catch(() => {});
  } catch {
    // The client may already have closed its transport.
  }
};

const sessions = createSessionPool<PooledConnection>({
  maxSize: maxIdleSessions,
  maxIdlePerKey: maxIdleSessionsPerKey,
  idleTtlMs: idleSessionTtlMs,
  dispose: closeState,
});

const removeClosed = (state: PooledConnection): void => {
  if (state.closed) {
    return;
  }
  state.closed = true;
  state.slot.current = undefined;
  sessions.remove(state.key, state);
};

const oauthOptionFor = (
  server: RemoteMcpServer,
  deps: RemoteMcpClientDeps,
  slot: ActiveSlot
): RemoteMcpOAuthOption => {
  if (server.auth.type !== 'oauth' || deps.authProvider === undefined) {
    return {};
  }
  return { authProvider: guardAuthProvider(deps.authProvider, dynamicPolicy(slot)) };
};

const open = ({ server, deps, credential, key, slot }: Opening): PooledConnection => {
  const oauth = oauthOptionFor(server, deps, slot);
  const operationFetch: RemoteMcpFetch = (url, init) => {
    const active = slot.current;
    if (active === undefined) {
      return Promise.reject(new Error('remote MCP connection is used outside an operation'));
    }
    return active.fetch(url, init);
  };
  const fetchFn =
    oauth.authProvider === undefined
      ? operationFetch
      : withAuthorizationEndpointValidation(operationFetch);
  const transport: RemoteMcpTransport = new StreamableHTTPClientTransport(new URL(server.url), {
    fetch: fetchFn,
    requestInit: { headers: headersFor(server, credential) },
    ...oauth,
  });
  const client = new Client(
    { name: 'kilo-harness', version: '0.0.0' },
    { jsonSchemaValidator: deps.jsonSchemaValidator ?? permissiveJsonSchemaValidator }
  );
  const state: PooledConnection = {
    connection: { client, transport },
    key,
    url: server.url,
    slot,
    closed: false,
  };
  Object.assign(client, {
    onclose: () => {
      removeClosed(state);
    },
  });
  return state;
};

const connected = (
  connection: Connection,
  server: RemoteMcpServer
): Effect.Effect<void, RemoteMcpError> =>
  Effect.tryPromise({
    try: () => connection.client.connect(connection.transport),
    catch: cause => failed(server, cause),
  });

const acquire = ({ server, deps, credential, key, active }: Checkout): Lease => {
  const idle = sessions.take(key);
  if (idle !== undefined && !idle.closed) {
    idle.slot.current = active;
    return { state: idle, fresh: false };
  }
  const slot: ActiveSlot = { current: active };
  const state = open({ server, deps, credential, key, slot });
  return { state, fresh: true };
};

const release = (lease: Lease, succeeded: boolean): void => {
  const { state } = lease;
  state.slot.current = undefined;
  if (succeeded && !state.closed) {
    sessions.put(state.key, state.url, state);
    return;
  }
  if (!state.closed) {
    closeState(state);
  }
};

/** Drops every idle session for one server, after its credentials changed. */
const invalidateSessions = (serverUrl: string): void => {
  sessions.invalidateUrl(serverUrl);
};

/**
 * One operation: a deadline, a credential, a pooled connection bound to both,
 * and released cleanly only if the operation itself finished cleanly.
 */
const withServer = <A>(
  server: RemoteMcpServer,
  deps: RemoteMcpClientDeps,
  use: (connection: Connection) => Effect.Effect<A, RemoteMcpError>
): Effect.Effect<A, RemoteMcpError> =>
  Effect.scoped(
    Effect.gen(function* () {
      const deadline = yield* Effect.acquireRelease(
        Effect.sync(() => makeDeadline(deps.timeoutMs ?? defaultCallTimeoutMs, deps.signal)),
        made => Effect.sync(made.stop)
      );
      const credential = yield* credentialFor(server, deps.token, deadline);
      if (server.auth.type === 'oauth' && deps.authProvider === undefined) {
        yield* authProviderFor(
          server,
          deps.authProvider,
          destinationPolicyFor(deps, deadline, server.url)
        );
      }
      const active: Active = {
        deadline,
        fetch: bounded(deps, deadline, server.url),
        policy: destinationPolicyFor(deps, deadline, server.url),
      };
      const key = connectionKey(server, deps, credential);
      let succeeded = false;
      const lease = yield* Effect.acquireRelease(
        Effect.sync(() => acquire({ server, deps, credential, key, active })),
        held =>
          Effect.sync(() => {
            release(held, succeeded);
          })
      );
      return yield* Effect.onExit(
        Effect.gen(function* () {
          if (lease.fresh) {
            yield* connected(lease.state.connection, server);
          }
          return yield* use(lease.state.connection);
        }),
        exit =>
          Effect.sync(() => {
            succeeded = Exit.isSuccess(exit);
          })
      );
    })
  );

export type { Connection };
export { invalidateSessions, withServer };
