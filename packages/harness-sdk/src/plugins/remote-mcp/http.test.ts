import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import { bounded, makeDeadline } from './http.js';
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
  readonly opened: () => number;
}> => {
  let opened = 0;
  const baseProvider = memoryProvider({ turnsBack: true });
  await baseProvider.saveClientInformation?.({ client_id: 'client-1' });
  return {
    authProvider: {
      ...baseProvider,
      redirectToAuthorization: async (url: URL) => {
        opened += 1;
        await baseProvider.redirectToAuthorization(url);
      },
    },
    opened: () => opened,
  };
};

const caughtFrom = async (failing: () => Promise<Response>): Promise<unknown> => {
  const deadline = makeDeadline(1_000, { aborted: false });
  try {
    await bounded({ fetch: failing }, deadline)('https://example.test/mcp');
    return undefined;
  } catch (error) {
    return error;
  } finally {
    deadline.stop();
  }
};

describe('request URL schemes', () => {
  it('rejects non-HTTP URLs and invalid URLs before calling fetch', async () => {
    const deadline = makeDeadline(1_000, { aborted: false });
    try {
      let called = 0;
      const host = {
        fetch: async () => {
          called += 1;
          return new Response('{}', { status: 200 });
        },
      };
      await expect(bounded(host, deadline)('data:application/json,{"ok":true}')).rejects.toThrow(
        /http or https/iu
      );
      await expect(bounded(host, deadline)('file:///tmp/mcp.json')).rejects.toThrow(
        /http or https/iu
      );
      await expect(bounded(host, deadline)('not-a-url')).rejects.toThrow(/invalid/iu);
      expect(called).toBe(0);
    } finally {
      deadline.stop();
    }
  });

  it('rejects data URLs even when passed the runtime fetch', async () => {
    const deadline = makeDeadline(1_000, { aborted: false });
    try {
      await expect(
        bounded({ fetch }, deadline)('data:application/json,{"ok":true}')
      ).rejects.toThrow(/http or https/iu);
    } finally {
      deadline.stop();
    }
  });
});

describe('errors thrown by fetch', () => {
  it('keeps a generic TypeError rejection unchanged', async () => {
    const networkRejection = new TypeError('Failed to fetch');
    const caught = await caughtFrom(async () => {
      throw networkRejection;
    });
    expect(caught).toBe(networkRejection);
  });

  it('still reports a redirect when reading the response body throws', async () => {
    const response = new Response('{}', { status: 302 });
    Object.defineProperty(response, 'body', {
      get: () => {
        throw new Error('body getter unavailable');
      },
    });
    const caught = await caughtFrom(async () => response);
    expect(String(caught)).toMatch(/redirect/iu);
  });
});

describe('discovery redirect with an existing OAuth client registration', () => {
  it('aborts sign-in instead of opening the authorization URL', async () => {
    const served = await serveOAuth();
    const seen: (string | undefined)[] = [];
    const { authProvider, opened } = await registeredProvider();
    const error = await run(
      Effect.flip(
        remoteMcpSignIn(oauthServerFor(served.url), {
          fetch: async (_url, init) => {
            seen.push(init?.redirect);
            return new Response('', {
              status: 302,
              headers: { location: 'https://elsewhere.test/' },
            });
          },
          authProvider,
        })
      )
    );
    expect(error.kind).toBe('unreachable');
    expect(opened()).toBe(0);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every(redirect => redirect === 'manual')).toBe(true);
  });

  it('omits ambient credentials on every sign-in request', async () => {
    const served = await serveOAuth();
    const seen: (string | undefined)[] = [];
    const { authProvider } = await registeredProvider();
    await run(
      Effect.flip(
        remoteMcpSignIn(oauthServerFor(served.url), {
          fetch: async (_url, init) => {
            seen.push(init?.credentials);
            return new Response('', {
              status: 302,
              headers: { location: 'https://elsewhere.test/' },
            });
          },
          authProvider,
        })
      )
    );
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every(credentials => credentials === 'omit')).toBe(true);
  });
});
