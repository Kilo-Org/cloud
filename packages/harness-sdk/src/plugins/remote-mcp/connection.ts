import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Effect, Result } from 'effect';
import {
  authProviderFor,
  credentialFor,
  guardedProvider,
  type RemoteMcpOAuthOption,
} from './credential.js';
import { failed } from './failure.js';
import { bounded, defaultCallTimeoutMs, headersFor, makeDeadline, type Deadline } from './http.js';
import type { RemoteMcpClientDeps } from './deps.js';
import type { RemoteMcpError, RemoteMcpServer } from './server.js';
import { makeUrlPolicy, type RemoteMcpUrlPolicy } from './url.js';
import { permissiveJsonSchemaValidator } from './validator.js';

/**
 * One connection to one server: how it is opened, and the one operation that
 * opens it, uses it, and closes it again. Everything the client value offers —
 * discovery, a call, a resource — runs inside `withServer`, so each operation
 * reads the credential accessor again and is bounded by its own deadline.
 */

/**
 * The transport the client library is handed. Not the library's `Transport`
 * itself: the class reads `sessionId` as `string | undefined` and the interface
 * declares it `sessionId?: string`, which `exactOptionalPropertyTypes` refuses
 * to join. Nothing here reads the member — the library owns it — so it is left
 * off the seam, not asserted.
 */
type RemoteMcpTransport = Omit<StreamableHTTPClientTransport, 'sessionId'>;

/** Everything one operation needs, opened once and closed at the end. */
interface Connection {
  readonly client: Client;
  readonly transport: RemoteMcpTransport;
}

/** What a connection is opened from. One object, because it is one decision. */
interface Opening {
  readonly server: RemoteMcpServer;
  readonly deps: RemoteMcpClientDeps;
  readonly credential: Readonly<Record<string, string>>;
  readonly oauth: RemoteMcpOAuthOption;
  readonly deadline: Deadline;
  readonly policy: RemoteMcpUrlPolicy;
}

const open = ({ server, deps, credential, oauth, deadline, policy }: Opening): Connection => {
  const guardedOAuth =
    oauth.authProvider === undefined
      ? oauth
      : { authProvider: guardedProvider(oauth.authProvider, policy) };
  const transport: RemoteMcpTransport = new StreamableHTTPClientTransport(new URL(server.url), {
    fetch: bounded(deps, deadline, policy),
    requestInit: { headers: headersFor(server, credential) },
    ...guardedOAuth,
  });
  const client = new Client(
    { name: 'kilo-harness', version: '0.0.0' },
    { jsonSchemaValidator: deps.jsonSchemaValidator ?? permissiveJsonSchemaValidator }
  );
  return { client, transport };
};

const connected = (
  connection: Connection,
  server: RemoteMcpServer,
  policy: RemoteMcpUrlPolicy
): Effect.Effect<void, RemoteMcpError> =>
  Effect.tryPromise({
    try: async () => {
      await connection.client.connect(connection.transport);
      policy.throwIfViolated();
    },
    catch: cause => failed(server, policy.violation() ?? cause),
  });

const policyFor = (server: RemoteMcpServer): Effect.Effect<RemoteMcpUrlPolicy, RemoteMcpError> =>
  Effect.try({
    try: () => makeUrlPolicy(server.url),
    catch: cause => failed(server, cause),
  });

const settle = <A>(
  server: RemoteMcpServer,
  policy: RemoteMcpUrlPolicy,
  outcome: Result.Result<A, RemoteMcpError>
): Effect.Effect<A, RemoteMcpError> => {
  const violation = policy.violation();
  if (violation !== undefined) {
    return Effect.fail(failed(server, violation));
  }
  return Result.isFailure(outcome) ? Effect.fail(outcome.failure) : Effect.succeed(outcome.success);
};

/**
 * One operation: a deadline, a credential, a connection, and it all closed
 * again. The deadline comes first, so it bounds the credential too.
 */
const withServer = <A>(
  server: RemoteMcpServer,
  deps: RemoteMcpClientDeps,
  use: (connection: Connection) => Effect.Effect<A, RemoteMcpError>
): Effect.Effect<A, RemoteMcpError> =>
  Effect.scoped(
    Effect.gen(function* () {
      const policy = yield* policyFor(server);
      const deadline = yield* Effect.acquireRelease(
        Effect.sync(() => makeDeadline(deps.timeoutMs ?? defaultCallTimeoutMs, deps.signal)),
        made => Effect.sync(made.stop)
      );
      const credential = yield* credentialFor(server, deps.token, deadline);
      const oauth = yield* authProviderFor(server, deps.authProvider);
      const connection = yield* Effect.acquireRelease(
        Effect.sync(() => open({ server, deps, credential, oauth, deadline, policy })),
        closed => Effect.ignore(Effect.tryPromise(() => closed.client.close()))
      );
      yield* connected(connection, server, policy);
      const outcome = yield* Effect.result(use(connection));
      return yield* settle(server, policy, outcome);
    })
  );

export type { Connection };
export { withServer };
