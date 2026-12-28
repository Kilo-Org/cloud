import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import { guardAuthProvider } from './credential.js';
import { destinationPolicyFor, makeDeadline } from './http.js';
import { remoteMcpSignIn } from './index.js';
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

const metadataWithEndpoint =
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

const urlWithUserInfo = new URL('https://idp.example.test/authorize');
urlWithUserInfo.username = ['us', 'er'].join('');
urlWithUserInfo.password = ['pa', 'ss'].join('');

const isRedirect = (value: unknown): value is (url: URL) => Promise<void> =>
  typeof value === 'function';

const wrappedProviderFor = (
  provider: MemoryProvider
): { readonly wrapped: MemoryProvider; readonly stop: () => void } => {
  const deadline = makeDeadline(1_000, { aborted: false });
  return {
    wrapped: guardAuthProvider(
      provider,
      destinationPolicyFor({ fetch: async () => new Response() }, deadline)
    ),
    stop: deadline.stop,
  };
};

describe('oauth provider wrapping', () => {
  it('accepts a frozen provider without throwing on property access', async () => {
    const served = await serveOAuth();
    const { origin } = new URL(served.url);
    const { authProvider, opened } = await registeredProvider();
    const frozen = Object.freeze(authProvider);
    const error = await run(
      Effect.flip(
        remoteMcpSignIn(oauthServerFor(served.url), {
          fetch: metadataWithEndpoint(`${origin}/authorize?prompt=login`),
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
    const { wrapped, stop } = wrappedProviderFor(provider);
    try {
      expect(wrapped.codeVerifier()).toBe('verifier');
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
    const { wrapped, stop } = wrappedProviderFor(provider);
    try {
      expect(reads).toBe(0);
      expect(wrapped.codeVerifier()).toBe('');
      expect(reads).toBe(0);
    } finally {
      stop();
    }
  });
});

describe('oauth provider redirect forwarding', () => {
  it('binds the redirect callback to the provider', async () => {
    const receivers: unknown[] = [];
    const provider = Object.assign(memoryProvider({ turnsBack: true }), {
      redirectToAuthorization(this: MemoryProvider, url: URL): Promise<void> {
        receivers.push(this);
        void url;
        return Promise.resolve();
      },
    });
    const { wrapped, stop } = wrappedProviderFor(provider);
    try {
      await wrapped.redirectToAuthorization(new URL('https://idp.example.test/authorize'));
      expect(receivers).toEqual([provider]);
    } finally {
      stop();
    }
  });

  it('follows a reassigned redirectToAuthorization', async () => {
    const calls: string[] = [];
    const provider = Object.assign(memoryProvider({ turnsBack: true }), {
      redirectToAuthorization: async (url: URL) => {
        calls.push(`first:${url.pathname}`);
      },
    });
    const { wrapped, stop } = wrappedProviderFor(provider);
    try {
      await wrapped.redirectToAuthorization(new URL('https://idp.example.test/first'));
      provider.redirectToAuthorization = async (url: URL) => {
        calls.push(`second:${url.pathname}`);
      };
      await wrapped.redirectToAuthorization(new URL('https://idp.example.test/second'));
      expect(calls).toEqual(['first:/first', 'second:/second']);
    } finally {
      stop();
    }
  });
});

const redirectOf = (value: unknown): ((url: URL) => Promise<void>) => {
  if (!isRedirect(value)) {
    throw new Error('expected a redirect function');
  }
  return value;
};

const withWrappedProvider = async (
  provider: MemoryProvider,
  accept: (wrapped: MemoryProvider) => Promise<void>
): Promise<void> => {
  const { wrapped, stop } = wrappedProviderFor(provider);
  try {
    await accept(wrapped);
  } finally {
    stop();
  }
};

const checkRedirectPolicy = async (
  redirect: (url: URL) => Promise<void>,
  calls: string[],
  refusal: readonly [URL, RegExp]
): Promise<number> => {
  await expect(redirect(refusal[0])).rejects.toThrow(refusal[1]);
  expect(calls).toEqual([]);
  await redirect(new URL('https://idp.example.test/authorize'));
  expect(calls).toEqual(['https://idp.example.test/authorize']);
  return calls.length;
};

describe('oauth provider property descriptors', () => {
  it('applies the policy for a data descriptor read', async () => {
    const calls: string[] = [];
    const provider = Object.assign(memoryProvider({ turnsBack: true }), {
      redirectToAuthorization: async (url: URL) => {
        calls.push(url.href);
      },
    });
    await withWrappedProvider(provider, async wrapped => {
      const redirect = redirectOf(
        Object.getOwnPropertyDescriptor(wrapped, 'redirectToAuthorization')?.value
      );
      expect(
        await checkRedirectPolicy(redirect, calls, [
          new URL(`https://${ipv4(192, 0, 2, 10)}/authorize`),
          /not public/iu,
        ])
      ).toBe(1);
    });
  });

  it('applies the policy for an accessor descriptor read', async () => {
    const calls: string[] = [];
    const provider = memoryProvider({ turnsBack: true });
    Object.defineProperty(provider, 'redirectToAuthorization', {
      configurable: true,
      enumerable: true,
      get: () => async (url: URL) => {
        calls.push(url.href);
      },
    });
    await withWrappedProvider(provider, async wrapped => {
      const redirect = redirectOf(
        Object.getOwnPropertyDescriptor(wrapped, 'redirectToAuthorization')?.get?.call(wrapped)
      );
      expect(
        await checkRedirectPolicy(redirect, calls, [
          new URL(urlWithUserInfo.href),
          /credential|username|password/iu,
        ])
      ).toBe(1);
    });
  });
});
