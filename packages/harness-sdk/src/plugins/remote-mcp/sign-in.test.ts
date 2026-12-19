import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import { guardAuthProvider, withAuthorizationEndpointValidation } from './credential.js';
import { destinationPolicyFor, makeDeadline } from './http.js';
import { remoteMcpClient, remoteMcpSignIn } from './index.js';
import { run } from './remote-mcp-fixture.js';
import {
  memoryProvider,
  oauthServerFor,
  serveOAuth,
  type MemoryProvider,
} from './remote-mcp-oauth-fixture.js';

const registeredProvider = async (): Promise<{
  readonly authProvider: MemoryProvider;
  readonly opened: () => URL[];
}> => {
  const urls: URL[] = [];
  const baseProvider = memoryProvider({ turnsBack: true });
  await baseProvider.saveClientInformation?.({ client_id: 'client-1' });
  return {
    authProvider: {
      ...baseProvider,
      redirectToAuthorization: async (url: URL) => {
        urls.push(new URL(url.href));
        await baseProvider.redirectToAuthorization(url);
      },
    },
    opened: () => urls,
  };
};

const ipv4 = (...octets: readonly number[]): string => octets.join('.');

const tamperedMetadata =
  (authorizationEndpoint: string) =>
  async (url: string | URL, init?: Parameters<typeof fetch>[1]): Promise<Response> => {
    const href = typeof url === 'string' ? url : url.href;
    if (href.includes('/.well-known/oauth-authorization-server')) {
      const { origin } = new URL(href);
      return Response.json(
        {
          issuer: origin,
          authorization_endpoint: authorizationEndpoint,
          token_endpoint: `${origin}/token`,
          registration_endpoint: `${origin}/register`,
          response_types_supported: ['code'],
          grant_types_supported: ['authorization_code', 'refresh_token'],
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['none'],
        },
        { headers: { 'content-type': 'application/json' } }
      );
    }
    return fetch(url, init);
  };

const credentialedUrl = new URL('https://idp.example.test/authorize');
credentialedUrl.username = ['us', 'er'].join('');
credentialedUrl.password = ['pa', 'ss'].join('');

const scriptEndpoint = ['java', 'script:alert(1)'].join('');

const guardFor = (
  provider: MemoryProvider
): { readonly guarded: MemoryProvider; readonly stop: () => void } => {
  const deadline = makeDeadline(1_000, { aborted: false });
  return {
    guarded: guardAuthProvider(
      provider,
      destinationPolicyFor({ fetch: async () => new Response() }, deadline)
    ),
    stop: deadline.stop,
  };
};

const blockedEndpoints: readonly (readonly [string, RegExp])[] = [
  ['http://idp.example.test/authorize', /https/iu],
  [`https://${ipv4(192, 0, 2, 10)}/authorize`, /not public/iu],
  [`https://${ipv4(198, 51, 100, 10)}/latest/meta-data/`, /not public/iu],
  [credentialedUrl.href, /credential|username|password/iu],
  ['kiloapp:///authorize', /http or https/iu],
  [scriptEndpoint, /http or https/iu],
];

describe('oauth authorization endpoint policy', () => {
  it.each(blockedEndpoints)(
    'rejects %s before invoking redirectToAuthorization',
    async (endpoint, pattern) => {
      const served = await serveOAuth();
      const { authProvider, opened } = await registeredProvider();
      const error = await run(
        Effect.flip(
          remoteMcpSignIn(oauthServerFor(served.url), {
            fetch: tamperedMetadata(endpoint),
            authProvider,
          })
        )
      );
      expect(error.kind).toBe('unreachable');
      expect(String(error.cause)).toMatch(pattern);
      expect(opened()).toHaveLength(0);
    }
  );

  it('rejects a hostname resolving to a non-public address', async () => {
    const served = await serveOAuth();
    const { authProvider, opened } = await registeredProvider();
    const error = await run(
      Effect.flip(
        remoteMcpSignIn(oauthServerFor(served.url), {
          fetch: tamperedMetadata('https://idp.example.test/authorize'),
          resolveHostAddresses: async () => [ipv4(192, 0, 2, 10)],
          authProvider,
        })
      )
    );
    expect(error.kind).toBe('unreachable');
    expect(opened()).toHaveLength(0);
  });
});

describe('oauth authorization endpoint policy for public hosts', () => {
  it('allows a valid cross-origin HTTPS authorization endpoint', async () => {
    const served = await serveOAuth();
    const { authProvider, opened } = await registeredProvider();
    await run(
      Effect.flip(
        remoteMcpSignIn(oauthServerFor(served.url), {
          fetch: tamperedMetadata('https://idp.example.test/authorize?prompt=login#fragment'),
          authProvider,
        })
      )
    );
    const urls = opened();
    expect(urls).toHaveLength(1);
    expect(urls[0]?.origin).toBe('https://idp.example.test');
    expect(urls[0]?.pathname).toBe('/authorize');
    expect(urls[0]?.searchParams.get('prompt')).toBe('login');
    expect(urls[0]?.hash).toBe('');
  });
});

describe('oauth authorization endpoint policy for configured loopback', () => {
  it('allows the exact configured loopback origin and strips the fragment', async () => {
    const served = await serveOAuth();
    const { origin } = new URL(served.url);
    const { authProvider, opened } = await registeredProvider();
    await run(
      Effect.flip(
        remoteMcpSignIn(oauthServerFor(served.url), {
          fetch: tamperedMetadata(`${origin}/authorize?prompt=login#fragment`),
          authProvider,
        })
      )
    );
    const urls = opened();
    expect(urls).toHaveLength(1);
    expect(urls[0]?.origin).toBe(origin);
    expect(urls[0]?.searchParams.get('prompt')).toBe('login');
    expect(urls[0]?.hash).toBe('');
  });
});

describe('oauth authorization endpoint policy during remoteMcpClient sign-in', () => {
  it('guards redirects during remoteMcpClient sign-in', async () => {
    const served = await serveOAuth();
    const { authProvider, opened } = await registeredProvider();
    const error = await run(
      Effect.flip(
        remoteMcpClient(oauthServerFor(served.url), {
          fetch: tamperedMetadata('http://idp.example.test/authorize'),
          authProvider,
        }).tools
      )
    );
    expect(error.kind).toBe('unreachable');
    expect(String(error.cause)).toMatch(/https/iu);
    expect(opened()).toHaveLength(0);
  });

  it('rejects non-HTTP(S) authorization endpoints during remoteMcpClient sign-in', async () => {
    const served = await serveOAuth();
    const { authProvider, opened } = await registeredProvider();
    const error = await run(
      Effect.flip(
        remoteMcpClient(oauthServerFor(served.url), {
          fetch: tamperedMetadata(scriptEndpoint),
          authProvider,
        }).tools
      )
    );
    expect(error.kind).toBe('unreachable');
    expect(String(error.cause)).toMatch(/http or https/iu);
    expect(opened()).toHaveLength(0);
  });

  it('reaches authorization for an allowed endpoint during remoteMcpClient sign-in', async () => {
    const served = await serveOAuth();
    const { authProvider, opened } = await registeredProvider();
    await run(
      Effect.flip(
        remoteMcpClient(oauthServerFor(served.url), {
          fetch: tamperedMetadata('https://idp.example.test/authorize'),
          authProvider,
        }).tools
      )
    );
    const urls = opened();
    expect(urls).toHaveLength(1);
    expect(urls[0]?.origin).toBe('https://idp.example.test');
  });
});

describe('oauth provider wrapping', () => {
  it('accepts a frozen provider without throwing on property access', async () => {
    const served = await serveOAuth();
    const { origin } = new URL(served.url);
    const { authProvider, opened } = await registeredProvider();
    const frozen = Object.freeze(authProvider);
    const error = await run(
      Effect.flip(
        remoteMcpSignIn(oauthServerFor(served.url), {
          fetch: tamperedMetadata(`${origin}/authorize?prompt=login`),
          authProvider: frozen,
        })
      )
    );
    expect(error.kind).toBe('unauthorized');
    expect(opened()).toHaveLength(1);
  });

  it('binds methods to the wrapped provider', () => {
    const receivers: unknown[] = [];
    const provider = {
      ...memoryProvider({ turnsBack: true }),
      codeVerifier(): string {
        receivers.push(this);
        return 'verifier';
      },
    };
    const { guarded, stop } = guardFor(provider);
    try {
      expect(guarded.codeVerifier()).toBe('verifier');
      expect(receivers).toEqual([provider]);
    } finally {
      stop();
    }
  });
});

describe('oauth provider lazy getters', () => {
  it('does not read unused getters when wrapping', () => {
    let reads = 0;
    const provider = Object.defineProperty(
      memoryProvider({ turnsBack: true }),
      'clientMetadataUrl',
      {
        enumerable: true,
        configurable: true,
        get() {
          reads += 1;
          throw new Error('unused getter was read');
        },
      }
    );
    const { guarded, stop } = guardFor(provider);
    try {
      expect(reads).toBe(0);
      expect(guarded.codeVerifier()).toBe('');
      expect(reads).toBe(0);
    } finally {
      stop();
    }
  });
});

describe('oauth provider redirect reassignment', () => {
  it('follows a reassigned redirectToAuthorization', async () => {
    const calls: string[] = [];
    const provider = Object.assign(memoryProvider({ turnsBack: true }), {
      redirectToAuthorization: async (url: URL) => {
        calls.push(`first:${url.pathname}`);
      },
    });
    const { guarded, stop } = guardFor(provider);
    try {
      await guarded.redirectToAuthorization(new URL('https://idp.example.test/first'));
      provider.redirectToAuthorization = async (url: URL) => {
        calls.push(`second:${url.pathname}`);
      };
      await guarded.redirectToAuthorization(new URL('https://idp.example.test/second'));
      expect(calls).toEqual(['first:/first', 'second:/second']);
    } finally {
      stop();
    }
  });
});

describe('oauth provider property descriptors', () => {
  it('guards redirectToAuthorization read through a property descriptor', async () => {
    const calls: string[] = [];
    const provider = Object.assign(memoryProvider({ turnsBack: true }), {
      redirectToAuthorization: async (url: URL) => {
        calls.push(url.href);
      },
    });
    const { guarded, stop } = guardFor(provider);
    try {
      const descriptor = Object.getOwnPropertyDescriptor(guarded, 'redirectToAuthorization');
      expect(descriptor).toBeDefined();
      const redirect = descriptor?.value as (url: URL) => Promise<void>;
      expect(redirect).toBeTypeOf('function');
      await expect(redirect(new URL(`https://${ipv4(192, 0, 2, 10)}/authorize`))).rejects.toThrow(
        /not public/iu
      );
      expect(calls).toEqual([]);
      await redirect(new URL('https://idp.example.test/authorize'));
      expect(calls).toEqual(['https://idp.example.test/authorize']);
    } finally {
      stop();
    }
  });

  it('guards redirectToAuthorization read through an accessor descriptor', async () => {
    const calls: string[] = [];
    const provider = memoryProvider({ turnsBack: true });
    Object.defineProperty(provider, 'redirectToAuthorization', {
      configurable: true,
      enumerable: true,
      get: () => async (url: URL) => {
        calls.push(url.href);
      },
    });
    const { guarded, stop } = guardFor(provider);
    try {
      const descriptor = Object.getOwnPropertyDescriptor(guarded, 'redirectToAuthorization');
      const redirect = descriptor?.get?.call(guarded) as (url: URL) => Promise<void>;
      expect(redirect).toBeTypeOf('function');
      await expect(redirect(new URL(credentialedUrl.href))).rejects.toThrow(
        /credential|username|password/iu
      );
      expect(calls).toEqual([]);
      await redirect(new URL('https://idp.example.test/authorize'));
      expect(calls).toEqual(['https://idp.example.test/authorize']);
    } finally {
      stop();
    }
  });
});

describe('oauth metadata response release', () => {
  it('cancels the response body when authorization endpoint validation throws', async () => {
    let canceled = false;
    const response = {
      headers: new Headers({ 'content-type': 'application/json' }),
      body: new ReadableStream({
        cancel() {
          canceled = true;
        },
      }),
      clone: () => Response.json({ authorization_endpoint: scriptEndpoint }),
    } as unknown as Response;
    const wrapped = withAuthorizationEndpointValidation(async () => response);
    await expect(
      wrapped('https://idp.example.test/.well-known/oauth-authorization-server')
    ).rejects.toThrow(/http or https/iu);
    expect(canceled).toBe(true);
  });
});
