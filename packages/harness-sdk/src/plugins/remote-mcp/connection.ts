import { StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Effect, Exit } from 'effect';
import { authProviderFor, credentialFor } from './credential.js';
import { open, type Connection, type Opening, type PooledConnection } from './connection-open.js';
import { failed } from './failure.js';
import { defaultCallTimeoutMs, destinationPolicyFor, makeDeadline, type Deadline } from './http.js';
import type { RemoteMcpClientDeps } from './deps.js';
import {
  closeConnection,
  connectionKey,
  createSessionPool,
  idleSessionTtlMs,
  maxIdleSessions,
  maxIdleSessionsPerKey,
} from './pool.js';
import type { RemoteMcpError, RemoteMcpServer } from './server.js';

/** One operation checking a connection out of the pool, or opening a fresh one. */
interface Checkout extends Opening {
  readonly reusePool: boolean;
}

/** A connection checked out for one operation, and whether it needs connecting. */
interface Lease {
  readonly state: PooledConnection;
  readonly fresh: boolean;
  readonly revision: number;
}

/** One operation attempt against one lease, and whether it reused a pooled session. */
interface Attempt<A> extends Opening {
  readonly deadline: Deadline;
  readonly use: (connection: Connection) => Effect.Effect<A, RemoteMcpError>;
  readonly reused: { value: boolean };
  readonly invalidated: { value: boolean };
}

const sessions = createSessionPool<PooledConnection>({
  maxSize: maxIdleSessions,
  maxIdlePerKey: maxIdleSessionsPerKey,
  idleTtlMs: idleSessionTtlMs,
  dispose: closeConnection,
});

const removeClosed = (state: PooledConnection): void => {
  if (state.closed) {
    return;
  }
  state.closed = true;
  state.lifetime.abort();
  state.lifetime.stop();
  sessions.remove(state.key, state);
};

const connected = (
  connection: Connection,
  server: RemoteMcpServer
): Effect.Effect<void, RemoteMcpError> =>
  Effect.tryPromise({
    try: () => connection.client.connect(connection.transport),
    catch: cause => failed(server, cause),
  });

const acquire = ({ server, deps, credential, key, reusePool }: Checkout): Lease => {
  if (reusePool) {
    const idle = sessions.take(key);
    if (idle !== undefined) {
      if (!idle.value.closed) {
        return { state: idle.value, fresh: false, revision: idle.revision };
      }
      sessions.discard(idle.value.url);
    }
  }
  const state = open({ server, deps, credential, key });
  Object.assign(state.connection.client, {
    onclose: () => {
      removeClosed(state);
    },
  });
  const revision = sessions.checkout(server.url);
  return { state, fresh: true, revision };
};

const release = (lease: Lease, succeeded: boolean): void => {
  const { state } = lease;
  if (succeeded && !state.closed && !state.lifetime.signal.aborted) {
    const pooled = sessions.put({
      key: state.key,
      url: state.url,
      value: state,
      revision: lease.revision,
    });
    if (pooled) {
      return;
    }
  }
  sessions.discard(state.url);
  if (!state.closed) {
    closeConnection(state);
  }
};

/** Whether a reused pooled session answered that its server-side session is gone. */
const staleSession = (error: RemoteMcpError, deadline: Deadline): boolean =>
  error.kind === 'missing' &&
  !deadline.signal.aborted &&
  error.cause instanceof StreamableHTTPError &&
  error.cause.code === 404;

/** Drops every idle session for one server, after its credentials changed. */
const invalidateSessions = (serverUrl: string): void => {
  sessions.invalidateUrl(serverUrl);
};

/** Drops every idle session and invalidates every checked-out one, as signing out does. */
const clearSessions = (): void => {
  sessions.clear();
};

const runAttempt = <A>(
  { server, deps, credential, key, deadline, use, reused, invalidated }: Attempt<A>,
  reusePool: boolean
): Effect.Effect<A, RemoteMcpError> =>
  Effect.scoped(
    Effect.gen(function* () {
      let succeeded = false;
      const lease = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const held = acquire({ server, deps, credential, key, reusePool });
          reused.value = !held.fresh;
          return held;
        }),
        held =>
          Effect.sync(() => {
            held.state.lifetime.unlink(deadline.signal);
            const current = sessions.isCurrent(held.state.url, held.revision);
            if (!current) {
              invalidated.value = true;
            }
            release(held, succeeded && current);
          })
      );
      lease.state.lifetime.link(deadline.signal);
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

interface Operation<A> {
  readonly server: RemoteMcpServer;
  readonly deps: RemoteMcpClientDeps;
  readonly use: (connection: Connection) => Effect.Effect<A, RemoteMcpError>;
  readonly timeoutMs?: number;
}

/** One operation: deadline, credential, pooled connection, clean release on success. */
const withServer = <A>({
  server,
  deps,
  use,
  timeoutMs = deps.timeoutMs ?? defaultCallTimeoutMs,
}: Operation<A>): Effect.Effect<A, RemoteMcpError> =>
  Effect.scoped(
    Effect.gen(function* () {
      const deadline = yield* Effect.acquireRelease(
        Effect.sync(() => makeDeadline(timeoutMs, deps.signal)),
        made => Effect.sync(made.stop)
      );
      /* Bind the token accessor to the caller's deps object: class-based deps
         inherit it from their prototype and need the instance as `this`. */
      const credential = yield* credentialFor(server, deps.token?.bind(deps), deadline);
      if (server.auth.type === 'oauth' && deps.authProvider === undefined) {
        yield* authProviderFor(
          server,
          deps.authProvider,
          destinationPolicyFor(deps, deadline, server.url)
        );
      }
      const key = connectionKey(server, deps, credential);
      const attempt: Attempt<A> = {
        server,
        deps,
        credential,
        key,
        deadline,
        use,
        reused: { value: false },
        invalidated: { value: false },
      };
      return yield* runAttempt(attempt, true).pipe(
        Effect.catch(error =>
          attempt.reused.value && !attempt.invalidated.value && staleSession(error, deadline)
            ? runAttempt(attempt, false)
            : Effect.fail(error)
        )
      );
    })
  );

export type { Connection };
export { clearSessions, invalidateSessions, withServer };
