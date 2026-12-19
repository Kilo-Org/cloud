import {
  auth,
  type OAuthClientProvider,
  UnauthorizedError,
} from '@modelcontextprotocol/sdk/client/auth.js';
import { Effect } from 'effect';
import { ended, guardedProvider } from './credential.js';
import { failed } from './failure.js';
import {
  bounded,
  makeDeadline,
  type RemoteMcpAbort,
  type RemoteMcpFetch,
  type RemoteMcpRequest,
} from './http.js';
import type { RemoteMcpError, RemoteMcpServer } from './server.js';
import { makeUrlPolicy, type RemoteMcpUrlPolicy } from './url.js';

/** How long a sign-in may take, the person's time in the browser included. */
const defaultSignInTimeoutMs = 5 * 60_000;

/** The library's OAuth provider, plus the code its redirect brought back. */
interface RemoteMcpSignInProvider extends OAuthClientProvider {
  /** The code the last redirect carried, handed over once. None when the person turned back. */
  takeAuthorizationCode(): string | undefined;
}

interface RemoteMcpSignInDeps {
  fetch(url: string | URL, init?: RemoteMcpRequest): Promise<Response>;
  authProvider: RemoteMcpSignInProvider;
  signal?: RemoteMcpAbort;
  /** How long the whole sign-in may take. Five minutes by default. */
  timeoutMs?: number;
}

const takeCode = (deps: RemoteMcpSignInDeps): string => {
  const code = deps.authProvider.takeAuthorizationCode();
  if (code === undefined) {
    throw new UnauthorizedError('the sign-in ended without an authorization code');
  }
  return code;
};

const exchangeCode = async (
  provider: OAuthClientProvider,
  options: { serverUrl: string; fetchFn: RemoteMcpFetch },
  code: string
): Promise<void> => {
  const result = await auth(provider, { ...options, authorizationCode: code });
  if (result !== 'AUTHORIZED') {
    throw new UnauthorizedError('the authorization server did not issue a token');
  }
};

interface RemoteMcpSignInFlow {
  readonly server: RemoteMcpServer;
  readonly deps: RemoteMcpSignInDeps;
  readonly policy: RemoteMcpUrlPolicy;
  readonly provider: OAuthClientProvider;
  readonly fetchFn: RemoteMcpFetch;
}

const signInFlow = async ({
  server,
  deps,
  policy,
  provider,
  fetchFn,
}: RemoteMcpSignInFlow): Promise<void> => {
  const options = { serverUrl: server.url, fetchFn };
  if ((await auth(provider, options)) !== 'AUTHORIZED') {
    policy.throwIfViolated();
    await exchangeCode(provider, options, takeCode(deps));
  }
  policy.throwIfViolated();
};

const authorize = async (flow: RemoteMcpSignInFlow): Promise<void> => {
  try {
    await signInFlow(flow);
  } catch (error) {
    throw flow.policy.violation() ?? error;
  }
};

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
      const policy = yield* Effect.try({
        try: () => makeUrlPolicy(server.url),
        catch: cause => failed(server, cause),
      });
      const deadline = yield* Effect.acquireRelease(
        Effect.sync(() => makeDeadline(deps.timeoutMs ?? defaultSignInTimeoutMs, deps.signal)),
        made => Effect.sync(made.stop)
      );
      const provider = guardedProvider(deps.authProvider, policy);
      const fetchFn = bounded(deps, deadline, policy);
      /* Raced against the deadline, because the browser wait inside
         `redirectToAuthorization` is the caller's and no request signal reaches it. */
      const signedIn = Effect.tryPromise({
        try: () => authorize({ server, deps, policy, provider, fetchFn }),
        catch: cause => failed(server, cause),
      });
      yield* Effect.raceFirst(signedIn, ended(server, deadline));
    })
  );

export type { RemoteMcpSignInDeps, RemoteMcpSignInProvider };
export { remoteMcpSignIn };
