import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import { bounded, makeDeadline } from './http.js';
import { remoteMcpClient, remoteMcpSignIn, remoteMcpTools } from './index.js';
import { callOf, only, run } from './remote-mcp-fixture.js';
import { memoryProvider, oauthServerFor, serveOAuth } from './remote-mcp-oauth-fixture.js';

const redirectResponse = (location: string): Response =>
  new Response('', { status: 302, headers: { location } });

const redirectingFetch =
  (seen: (string | undefined)[]) =>
  async (_url: string | URL, init?: { readonly redirect?: string }): Promise<Response> => {
    seen.push(init?.redirect);
    if (init?.redirect === 'error') {
      throw new TypeError('fetch failed: redirect');
    }
    return redirectResponse('https://elsewhere.test/');
  };

describe('signing in to an OAuth server', () => {
  it('is asked for before a person has signed in', async () => {
    const served = await serveOAuth();
    const error = await run(
      Effect.flip(
        remoteMcpClient(oauthServerFor(served.url), { fetch, authProvider: memoryProvider() }).tools
      )
    );
    expect(error.kind).toBe('unauthorized');
  });

  it('lists and calls tools once a person signs in', async () => {
    const served = await serveOAuth();
    const server = oauthServerFor(served.url);
    const authProvider = memoryProvider();
    await run(remoteMcpSignIn(server, { fetch, authProvider }));
    const offered = await run(remoteMcpTools(server, { fetch, authProvider }));
    const answered = await run(
      only(offered).run(callOf('mcp_work_read-file', '{"path":"/tmp/signed-in"}'))
    );
    expect(answered).toBe('read /tmp/signed-in');
  });

  it('fails when the person turned back', async () => {
    const served = await serveOAuth();
    const error = await run(
      Effect.flip(
        remoteMcpSignIn(oauthServerFor(served.url), {
          fetch,
          authProvider: memoryProvider({ turnsBack: true }),
        })
      )
    );
    expect(error.kind).toBe('unauthorized');
  });
});

describe('blocking outbound redirects', () => {
  it('asks fetch to reject redirects and overrides a caller asking to follow them', async () => {
    const seen: (string | undefined)[] = [];
    const host = {
      fetch: async (_url: string | URL, init?: { readonly redirect?: string }) => {
        seen.push(init?.redirect);
        return new Response('{}', { status: 200 });
      },
    };
    const deadline = makeDeadline(1_000, { aborted: false });
    try {
      await bounded(host, deadline)('https://example.test/mcp', { redirect: 'follow' });
    } finally {
      deadline.stop();
    }
    expect(seen).toEqual(['error']);
  });

  it('rejects a 3xx reply and an opaque redirect', async () => {
    const deadline = makeDeadline(1_000, { aborted: false });
    try {
      const redirecting = { fetch: async () => redirectResponse('https://elsewhere.test/') };
      await expect(bounded(redirecting, deadline)('https://example.test/mcp')).rejects.toThrow(
        /redirect/iu
      );
      const opaque = new Response('', { status: 200 });
      Object.defineProperty(opaque, 'type', { value: 'opaqueredirect' });
      await expect(
        bounded({ fetch: async () => opaque }, deadline)('https://example.test/mcp')
      ).rejects.toThrow(/redirect/iu);
    } finally {
      deadline.stop();
    }
  });

  it('rejects a reply a fetch followed to another URL', async () => {
    const deadline = makeDeadline(1_000, { aborted: false });
    try {
      const followed = new Response('{}', { status: 200 });
      Object.defineProperty(followed, 'url', { value: 'https://elsewhere.test/mcp' });
      await expect(
        bounded({ fetch: async () => followed }, deadline)('https://example.test/mcp')
      ).rejects.toThrow(/redirect/iu);
      const marked = new Response('{}', { status: 200 });
      Object.defineProperty(marked, 'redirected', { value: true });
      await expect(
        bounded({ fetch: async () => marked }, deadline)('https://example.test/mcp')
      ).rejects.toThrow(/redirect/iu);
    } finally {
      deadline.stop();
    }
  });

  it('accepts a reply whose URL is the requested one', async () => {
    const deadline = makeDeadline(1_000, { aborted: false });
    try {
      const same = new Response('{}', { status: 200 });
      Object.defineProperty(same, 'url', {
        value: 'https://example.test/mcp#section',
      });
      const answered = await bounded(
        { fetch: async () => same },
        deadline
      )(new URL('https://example.test/mcp'));
      expect(answered).toBe(same);
    } finally {
      deadline.stop();
    }
  });

  it('cancels the body of a reply it rejects', async () => {
    const deadline = makeDeadline(1_000, { aborted: false });
    try {
      let cancelled = false;
      const response = {
        status: 302,
        type: 'default',
        url: '',
        redirected: false,
        body: {
          cancel: () => {
            cancelled = true;
            return Promise.resolve();
          },
        },
      } as unknown as Response;
      await expect(
        bounded({ fetch: async () => response }, deadline)('https://example.test/mcp')
      ).rejects.toThrow(/redirect/iu);
      expect(cancelled).toBe(true);
    } finally {
      deadline.stop();
    }
  });
});

describe('blocking OAuth redirects', () => {
  it('does not follow redirects while discovering the authorization server', async () => {
    const served = await serveOAuth();
    const seen: (string | undefined)[] = [];
    const error = await run(
      Effect.flip(
        remoteMcpSignIn(oauthServerFor(served.url), {
          fetch: redirectingFetch(seen),
          authProvider: memoryProvider(),
        })
      )
    );
    expect(error.kind).toBe('unreachable');
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every(redirect => redirect === 'error')).toBe(true);
  });
});

describe('an OAuth token the server stopped accepting', () => {
  it('is refreshed with no person involved', async () => {
    const served = await serveOAuth();
    const server = oauthServerFor(served.url);
    const authProvider = memoryProvider();
    await run(remoteMcpSignIn(server, { fetch, authProvider }));
    const first = authProvider.saved()?.access_token;
    served.revokeAccess();
    const tools = await run(remoteMcpClient(server, { fetch, authProvider }).tools);
    expect(tools.map(tool => tool.name)).toEqual(['read-file']);
    expect(authProvider.saved()?.access_token).not.toBe(first);
  });

  it('asks for a sign-in again once the refresh is refused, and works after it', async () => {
    const served = await serveOAuth();
    const server = oauthServerFor(served.url);
    const authProvider = memoryProvider();
    await run(remoteMcpSignIn(server, { fetch, authProvider }));
    served.revokeAll();
    const refused = await run(Effect.flip(remoteMcpClient(server, { fetch, authProvider }).tools));
    expect(refused.kind).toBe('unauthorized');
    await run(remoteMcpSignIn(server, { fetch, authProvider }));
    const tools = await run(remoteMcpClient(server, { fetch, authProvider }).tools);
    expect(tools.map(tool => tool.name)).toEqual(['read-file']);
  });
});
