import type { OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import { Effect } from 'effect';
import { type Deadline, type RemoteMcpFetch, discard, validatedDestinationUrl } from './http.js';
import type { DestinationPolicy } from './url.js';
import { RemoteMcpError, type RemoteMcpServer } from './server.js';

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

const metadataOf = async (response: Response): Promise<unknown> => {
  const contentType = response.headers.get('content-type') ?? '';
  if (!contentType.toLowerCase().includes('json')) {
    return undefined;
  }
  try {
    return await response.clone().json();
  } catch {
    return undefined;
  }
};

const protocolOf = (value: string): string | undefined => {
  try {
    return new URL(value).protocol;
  } catch {
    return undefined;
  }
};

const authorizationEndpointOf = (metadata: object): unknown => {
  if (!('authorization_endpoint' in metadata)) {
    return undefined;
  }
  return metadata.authorization_endpoint;
};

const validateAuthorizationEndpointMetadata = async (response: Response): Promise<void> => {
  const metadata = await metadataOf(response);
  if (typeof metadata !== 'object' || !metadata) {
    return;
  }
  const endpoint = authorizationEndpointOf(metadata);
  if (typeof endpoint !== 'string') {
    return;
  }
  const protocol = protocolOf(endpoint);
  if (protocol !== 'http:' && protocol !== 'https:') {
    throw new Error(`remote MCP request must use http or https (${String(protocol)})`);
  }
};

const isAuthorizationServerMetadataUrl = (url: string | URL): boolean => {
  try {
    const parsed = new URL(typeof url === 'string' ? url : url.href);
    return (
      parsed.pathname.startsWith('/.well-known/oauth-authorization-server') ||
      parsed.pathname.includes('/.well-known/openid-configuration')
    );
  } catch {
    return false;
  }
};

const withAuthorizationEndpointValidation =
  (fetch: RemoteMcpFetch): RemoteMcpFetch =>
  async (url, init) => {
    const response = await fetch(url, init);
    if (isAuthorizationServerMetadataUrl(url)) {
      try {
        await validateAuthorizationEndpointMetadata(response);
      } catch (error) {
        discard(response);
        throw error;
      }
    }
    return response;
  };

type RedirectGuard = (url: URL) => Promise<void>;

interface ProviderCaches {
  readonly boundMethods: WeakMap<object, unknown>;
  readonly redirects: WeakMap<object, RedirectGuard>;
}

const bindProviderMethod = (
  provider: OAuthClientProvider,
  cache: WeakMap<object, unknown>,
  value: unknown
): unknown => {
  if (typeof value !== 'function') {
    return value;
  }
  const existing = cache.get(value);
  if (existing !== undefined) {
    return existing;
  }
  const rebound: unknown = value.bind(provider);
  cache.set(value, rebound);
  return rebound;
};

interface RedirectContext {
  readonly provider: OAuthClientProvider;
  readonly policy: DestinationPolicy;
  readonly redirects: WeakMap<object, RedirectGuard>;
}

const guardProviderRedirect = (context: RedirectContext, value: unknown): unknown => {
  if (typeof value !== 'function') {
    return value;
  }
  const existing = context.redirects.get(value);
  if (existing !== undefined) {
    return existing;
  }
  const guarded: RedirectGuard = async url => {
    const validated = await validatedDestinationUrl(url, context.policy);
    await Reflect.apply(value, context.provider, [validated]);
  };
  context.redirects.set(value, guarded);
  return guarded;
};

const providerHandler = (
  provider: OAuthClientProvider,
  policy: DestinationPolicy,
  caches: ProviderCaches
): ProxyHandler<OAuthClientProvider> => {
  const redirectContext: RedirectContext = {
    provider,
    policy,
    redirects: caches.redirects,
  };
  return {
    get(_target, property) {
      const value: unknown = Reflect.get(provider, property, provider);
      if (property === 'redirectToAuthorization') {
        return guardProviderRedirect(redirectContext, value);
      }
      return bindProviderMethod(provider, caches.boundMethods, value);
    },
    set(_target, property, value) {
      return Reflect.set(provider, property, value, provider);
    },
    has(_target, property) {
      return property in provider;
    },
    ownKeys() {
      return Reflect.ownKeys(provider);
    },
    getOwnPropertyDescriptor(_target, property) {
      const descriptor = Reflect.getOwnPropertyDescriptor(provider, property);
      if (descriptor === undefined) {
        return;
      }
      if (property === 'redirectToAuthorization') {
        if ('value' in descriptor) {
          return {
            ...descriptor,
            configurable: true,
            value: guardProviderRedirect(redirectContext, descriptor.value),
          };
        }
        const read = descriptor.get;
        if (read !== undefined) {
          return {
            ...descriptor,
            configurable: true,
            get: () => guardProviderRedirect(redirectContext, Reflect.apply(read, provider, [])),
          };
        }
      }
      return { ...descriptor, configurable: true };
    },
    deleteProperty(_target, property) {
      return Reflect.deleteProperty(provider, property);
    },
    defineProperty(_target, property, descriptor) {
      return Reflect.defineProperty(provider, property, descriptor);
    },
  };
};

/**
 * Wraps an OAuth provider so every authorization URL is checked against the
 * remote MCP destination policy before it reaches the caller's browser. All
 * other properties, getters and methods are forwarded with their `this`
 * binding preserved.
 */
function guardAuthProvider<A extends OAuthClientProvider>(
  provider: A,
  policy: DestinationPolicy
): A;
function guardAuthProvider(
  provider: OAuthClientProvider,
  policy: DestinationPolicy
): OAuthClientProvider {
  const caches: ProviderCaches = {
    boundMethods: new WeakMap(),
    redirects: new WeakMap(),
  };
  const target: OAuthClientProvider = {
    redirectUrl: undefined,
    clientMetadata: { redirect_uris: [] },
    clientInformation: () => ({ client_id: '' }),
    tokens: () => ({ access_token: '', token_type: 'Bearer' }),
    saveTokens: () => {},
    redirectToAuthorization: () => {},
    saveCodeVerifier: () => {},
    codeVerifier: () => '',
  };
  return new Proxy(target, providerHandler(provider, policy, caches));
}

/**
 * The provider an `oauth` server is opened with. One without a provider is a
 * caller's mistake, reported as one rather than sent as an anonymous request.
 */
const authProviderFor = (
  server: RemoteMcpServer,
  provider: OAuthClientProvider | undefined,
  policy: DestinationPolicy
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
  return Effect.succeed({ authProvider: guardAuthProvider(provider, policy) });
};

export type { RemoteMcpOAuthOption, RemoteMcpToken };
export {
  authProviderFor,
  credentialFor,
  ended,
  guardAuthProvider,
  withAuthorizationEndpointValidation,
};
