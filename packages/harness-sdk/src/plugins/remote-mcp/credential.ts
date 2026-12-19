import type { OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import { Effect } from 'effect';
import type { Deadline } from './http.js';
import { RemoteMcpError, type RemoteMcpServer } from './server.js';
import type { RemoteMcpUrlPolicy } from './url.js';

/** Where a bearer server's token comes from: asked once per operation. */
type RemoteMcpToken = () => Effect.Effect<string, RemoteMcpError>;

/**
 * Fails when the deadline ends: its timer ran out or the caller let go. Raced
 * against the token, so a slow token source is held to the same bound as the
 * requests after it.
 */
const ended = (server: RemoteMcpServer, deadline: Deadline): Effect.Effect<never, RemoteMcpError> =>
  Effect.callback<never, RemoteMcpError>(resume => {
    const end = (): void => {
      resume(
        Effect.fail(
          new RemoteMcpError({
            serverId: server.id,
            kind: 'unreachable',
            cause: 'the deadline ended before the credential arrived',
          })
        )
      );
    };
    if (deadline.signal.aborted) {
      end();
      return;
    }
    deadline.signal.addEventListener?.('abort', end);
    return Effect.sync(() => {
      deadline.signal.removeEventListener?.('abort', end);
    });
  });

/**
 * The credential header for one operation, asked only where the server wants
 * one, and asked under the operation's deadline. A bearer server with no
 * accessor is a caller's mistake, and it is reported as one rather than sent as
 * an anonymous request.
 */
const credentialFor = (
  server: RemoteMcpServer,
  token: RemoteMcpToken | undefined,
  deadline: Deadline
): Effect.Effect<Readonly<Record<string, string>>, RemoteMcpError> => {
  if (server.auth.type !== 'bearer') {
    return Effect.succeed({});
  }
  if (token === undefined) {
    return Effect.fail(
      new RemoteMcpError({
        serverId: server.id,
        kind: 'unauthorized',
        cause: 'this server needs a bearer token and no source for one was given',
      })
    );
  }
  return Effect.raceFirst(
    token().pipe(Effect.map(value => ({ Authorization: `Bearer ${value}` }))),
    ended(server, deadline)
  );
};

/** What the transport is handed for OAuth: the provider, or nothing at all. */
interface RemoteMcpOAuthOption {
  readonly authProvider?: OAuthClientProvider;
}

/** A proxy target whose members are configurable, inheriting everything else from the provider. */
const delegateOf = (provider: OAuthClientProvider): OAuthClientProvider => {
  const delegate: OAuthClientProvider = {
    get redirectUrl() {
      return provider.redirectUrl;
    },
    get clientMetadata() {
      return provider.clientMetadata;
    },
    clientInformation: () => provider.clientInformation(),
    tokens: () => provider.tokens(),
    saveTokens: tokens => provider.saveTokens(tokens),
    redirectToAuthorization: url => provider.redirectToAuthorization(url),
    saveCodeVerifier: verifier => provider.saveCodeVerifier(verifier),
    codeVerifier: () => provider.codeVerifier(),
  };
  Object.setPrototypeOf(delegate, provider);
  return delegate;
};

/**
 * The provider the library sees: every method forwards to the caller's
 * provider, except `redirectToAuthorization`, which checks the authorization
 * URL against this operation's policy before the caller can open a browser.
 *
 * The proxy wraps a delegate that inherits from the caller's provider rather
 * than the provider itself, so a frozen provider's non-configurable own
 * properties never conflict with the wrapped members.
 */
const guardedProvider = (
  provider: OAuthClientProvider,
  policy: RemoteMcpUrlPolicy
): OAuthClientProvider =>
  new Proxy(delegateOf(provider), {
    get(_delegate, property): unknown {
      if (property === 'redirectToAuthorization') {
        return async (url: URL): Promise<void> => {
          policy.validate(url);
          await provider.redirectToAuthorization(url);
        };
      }
      const value: unknown = Reflect.get(provider, property, provider);
      return typeof value === 'function' ? value.bind(provider) : value;
    },
  });

/**
 * The provider an `oauth` server is opened with. One without a provider is a
 * caller's mistake, reported as one rather than sent as an anonymous request.
 */
const authProviderFor = (
  server: RemoteMcpServer,
  provider: OAuthClientProvider | undefined
): Effect.Effect<RemoteMcpOAuthOption, RemoteMcpError> => {
  if (server.auth.type !== 'oauth') {
    return Effect.succeed({});
  }
  if (provider === undefined) {
    return Effect.fail(
      new RemoteMcpError({
        serverId: server.id,
        kind: 'unauthorized',
        cause: 'this server signs in with OAuth and no provider for it was given',
      })
    );
  }
  return Effect.succeed({ authProvider: provider });
};

export type { RemoteMcpOAuthOption, RemoteMcpToken };
export { authProviderFor, credentialFor, ended, guardedProvider };
