import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import { bounded, makeDeadline, type Deadline } from './http.js';
import { remoteMcpClient, remoteMcpSignIn, remoteMcpTools } from './index.js';
import { callOf, only, run } from './remote-mcp-fixture.js';
import { memoryProvider, oauthServerFor, serveOAuth } from './remote-mcp-oauth-fixture.js';

const redirectResponse = (location: string): Response =>
  new Response('', { status: 302, headers: { location } });

const redirectingFetch =
  (seen: (string | undefined)[]) =>
  async (_url: string | URL, init?: { readonly redirect?: string }): Promise<Response> => {
    seen.push(init?.redirect);
    return redirectResponse('https://elsewhere.test/');
  };

const rejectedByRedirect = async (deadline: Deadline, response: Response): Promise<boolean> => {
  try {
    await bounded({ fetch: async () => response }, deadline)('https://example.test/mcp');
    return false;
  } catch (error) {
    return /redirect/iu.test(String(error));
  }
};

const replyFrom = (url: string): Response => {
  const response = new Response('{}', { status: 200 });
  Object.defineProperty(response, 'url', { value: url });
  return response;
};

const redirectStatusOutcomes = async (deadline: Deadline): Promise<boolean[]> => {
  const opaque = new Response('', { status: 200 });
  Object.defineProperty(opaque, 'type', { value: 'opaqueredirect' });
  const statuses = [300, 301, 303, 307, 308];
  return Promise.all([
    rejectedByRedirect(deadline, redirectResponse('https://elsewhere.test/')),
    ...statuses.map(status => rejectedByRedirect(deadline, new Response('', { status }))),
    rejectedByRedirect(deadline, opaque),
  ]);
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

describe('outbound redirect replies', () => {
  it('asks fetch not to follow redirects and overrides a caller asking to follow them', async () => {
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
    expect(seen).toEqual(['manual']);
  });

  it('omits ambient credentials and overrides a caller asking to include them', async () => {
    const seen: (string | undefined)[] = [];
    const host = {
      fetch: async (_url: string | URL, init?: { readonly credentials?: string }) => {
        seen.push(init?.credentials);
        return new Response('{}', { status: 200 });
      },
    };
    const deadline = makeDeadline(1_000, { aborted: false });
    try {
      await bounded(host, deadline)('https://example.test/mcp', { credentials: 'include' });
    } finally {
      deadline.stop();
    }
    expect(seen).toEqual(['omit']);
  });

  it('rejects a 3xx reply and an opaque redirect', async () => {
    const deadline = makeDeadline(1_000, { aborted: false });
    try {
      const outcomes = await redirectStatusOutcomes(deadline);
      expect(outcomes).toEqual([true, true, true, true, true, true, true]);
    } finally {
      deadline.stop();
    }
  });
});

describe('redirects followed by a fetch', () => {
  it('rejects a reply whose final URL is another path or site', async () => {
    const deadline = makeDeadline(1_000, { aborted: false });
    try {
      const outcomes = await Promise.all([
        rejectedByRedirect(deadline, replyFrom('https://elsewhere.test/mcp')),
        rejectedByRedirect(deadline, replyFrom('https://example.test/other')),
        rejectedByRedirect(deadline, replyFrom('https://example.test/mcp?next=1')),
      ]);
      expect(outcomes).toEqual([true, true, true]);
    } finally {
      deadline.stop();
    }
  });

  it('rejects a reply marked as redirected', async () => {
    const deadline = makeDeadline(1_000, { aborted: false });
    try {
      const marked = new Response('{}', { status: 200 });
      Object.defineProperty(marked, 'redirected', { value: true });
      expect(await rejectedByRedirect(deadline, marked)).toBe(true);
    } finally {
      deadline.stop();
    }
  });
});

describe('replies that are not redirects', () => {
  it('accepts a 304 reply', async () => {
    const deadline = makeDeadline(1_000, { aborted: false });
    try {
      const notModified = new Response(undefined, { status: 304 });
      const answered = await bounded(
        { fetch: async () => notModified },
        deadline
      )('https://example.test/mcp');
      expect(answered).toBe(notModified);
    } finally {
      deadline.stop();
    }
  });

  it('accepts a reply whose URL is the requested one', async () => {
    const deadline = makeDeadline(1_000, { aborted: false });
    try {
      const same = replyFrom('https://example.test/mcp#section');
      const answered = await bounded(
        { fetch: async () => same },
        deadline
      )(new URL('https://example.test/mcp'));
      expect(answered.status).toBe(same.status);
    } finally {
      deadline.stop();
    }
  });

  it('accepts an error reply outside the redirect range', async () => {
    const deadline = makeDeadline(1_000, { aborted: false });
    try {
      const badRequest = new Response('{}', { status: 400 });
      const answered = await bounded(
        { fetch: async () => badRequest },
        deadline
      )('https://example.test/mcp');
      expect(answered.status).toBe(400);
      expect(await answered.text()).toBe('{}');
    } finally {
      deadline.stop();
    }
  });
});

describe('body of a rejected redirect reply', () => {
  it('cancels the body', async () => {
    const deadline = makeDeadline(1_000, { aborted: false });
    try {
      let cancelled = false;
      const body = new ReadableStream({
        cancel: () => {
          cancelled = true;
        },
      });
      const rejected = await rejectedByRedirect(deadline, new Response(body, { status: 302 }));
      expect(rejected).toBe(true);
      expect(cancelled).toBe(true);
    } finally {
      deadline.stop();
    }
  });
});

describe('unusable body of a rejected redirect reply', () => {
  it('still reports the redirect when cancelling fails', async () => {
    const deadline = makeDeadline(1_000, { aborted: false });
    try {
      let cancelled = false;
      const body = new ReadableStream({
        cancel: () => {
          cancelled = true;
          return Promise.reject(new Error('cancel failed'));
        },
      });
      const rejected = await rejectedByRedirect(deadline, new Response(body, { status: 302 }));
      expect(rejected).toBe(true);
      expect(cancelled).toBe(true);
    } finally {
      deadline.stop();
    }
  });

  it('still reports the redirect when cancelling throws', async () => {
    const deadline = makeDeadline(1_000, { aborted: false });
    try {
      const response = new Response('{}', { status: 302 });
      Object.defineProperty(response, 'body', {
        value: {
          cancel: () => {
            throw new Error('body is already closed');
          },
        },
      });
      expect(await rejectedByRedirect(deadline, response)).toBe(true);
    } finally {
      deadline.stop();
    }
  });
});

describe('redirect replies during OAuth sign-in', () => {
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
    expect(seen.every(redirect => redirect === 'manual')).toBe(true);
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
