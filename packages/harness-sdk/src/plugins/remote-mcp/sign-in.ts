import {
  auth,
  type OAuthClientProvider,
  UnauthorizedError,
} from '@modelcontextprotocol/sdk/client/auth.js';
import { Effect } from 'effect';
import { invalidateSessions } from './connection.js';
import { ended, guardAuthProvider, withAuthorizationEndpointValidation } from './credential.js';
import { failed } from './failure.js';
import {
  bounded,
  destinationPolicyFor,
  makeDeadline,
  type RemoteMcpAbort,
  type RemoteMcpHostResolver,
  type RemoteMcpPinnedDestination,
  type RemoteMcpPinnedFetch,
  type RemoteMcpRequest,
} from './http.js';
import type { RemoteMcpError, RemoteMcpServer } from './server.js';

/** How long a sign-in may take, the person's time in the browser included. */
const defaultSignInTimeoutMs = 5 * 60_000;

/** The library's OAuth provider, plus the code its redirect brought back. */
interface RemoteMcpSignInProvider extends OAuthClientProvider {
  /** The code the last redirect carried, handed over once. None when the person turned back. */
  takeAuthorizationCode(): string | undefined;
}

interface RemoteMcpSignInDeps {
  fetch(url: string | URL, init?: RemoteMcpRequest): Promise<Response>;
  /** Resolves a hostname to every address it answers with, when available. */
  resolveHostAddresses?: RemoteMcpHostResolver;
  /** Fetches using the validated resolved addresses rather than resolving again. */
  fetchPinned?: RemoteMcpPinnedFetch;
  authProvider: RemoteMcpSignInProvider;
  signal?: RemoteMcpAbort;
  /** How long the whole sign-in may take. Five minutes by default. */
  timeoutMs?: number;
}

/**
 * Signs a person in to an `oauth` server.
 *
 * The library does the protocol: it discovers the authorization server
 * (RFC 9728, RFC 8414), registers the app (RFC 7591) when the provider holds
 * no client, and refreshes a stored token when it can. Only when it cannot
 * does it call `redirectToAuthorization`, which opens the browser; the code
 * that comes back is exchanged for tokens the provider saves. A person who
 * turns back leaves no code, and the sign-in fails `unauthorized`.
 */
const remoteMcpSignIn = (
  server: RemoteMcpServer,
  deps: RemoteMcpSignInDeps
): Effect.Effect<void, RemoteMcpError> =>
  Effect.scoped(
    Effect.gen(function* () {
      const deadline = yield* Effect.acquireRelease(
        Effect.sync(() => makeDeadline(deps.timeoutMs ?? defaultSignInTimeoutMs, deps.signal)),
        made => Effect.sync(made.stop)
      );
      const policy = destinationPolicyFor(deps, deadline, server.url);
      const fetchFn = withAuthorizationEndpointValidation(bounded(deps, deadline, server.url));
      const options = { serverUrl: server.url, fetchFn };
      const authProvider = guardAuthProvider(deps.authProvider, policy);
      /* Raced against the deadline, because the browser wait inside
         `redirectToAuthorization` is the caller's and no request signal reaches it. */
      const signedIn = Effect.tryPromise({
        try: async () => {
          if ((await auth(authProvider, options)) === 'AUTHORIZED') {
            return;
          }
          const authorizationCode = authProvider.takeAuthorizationCode();
          if (authorizationCode === undefined) {
            throw new UnauthorizedError('the sign-in ended without an authorization code');
          }
          if ((await auth(authProvider, { ...options, authorizationCode })) !== 'AUTHORIZED') {
            throw new UnauthorizedError('the authorization server did not issue a token');
          }
        },
        catch: cause => failed(server, cause),
      });
      yield* Effect.raceFirst(signedIn, ended(server, deadline));
      yield* Effect.sync(() => {
        invalidateSessions(server.url);
      });
    })
  );

export type {
  RemoteMcpPinnedDestination,
  RemoteMcpPinnedFetch,
  RemoteMcpSignInDeps,
  RemoteMcpSignInProvider,
};
export { remoteMcpSignIn };
