import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { RemoteMcpError } from '@kilocode/harness-sdk/plugins/remote-mcp';

import {
  setBreadcrumbSink,
  setTelemetrySink,
  type TelemetryBreadcrumb,
  type TelemetryEvent,
} from '@/lib/telemetry/error-sink';
import { resetNetworkErrorReports } from '@/lib/telemetry/network-errors';

import { remoteMcpFetch } from './remote-mcp-fetch';
import { place, server, stateOf, tool } from './remote-mcp.test-helpers';
import {
  discovery,
  emitServers,
  ensureRemoteMcp,
  flush,
  forgetRemoteMcp,
  oauthProvider,
  remoteMcpState,
  remoteServerToolNames,
  remoteServerTools,
  resetWorld,
  subscribeRemoteMcp,
  whenReleased,
  world,
} from './remote-mcp.world.test-helpers';

const { expoFetchMock } = vi.hoisted(() => ({
  expoFetchMock: vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(),
}));
vi.mock('expo/fetch', () => ({ fetch: expoFetchMock }));

let events: TelemetryEvent[] = [];
let breadcrumbs: TelemetryBreadcrumb[] = [];

beforeEach(() => {
  resetWorld();
  expoFetchMock.mockReset();
  events = [];
  breadcrumbs = [];
  resetNetworkErrorReports();
  setTelemetrySink(event => {
    events.push(event);
  });
  setBreadcrumbSink(breadcrumb => {
    breadcrumbs.push(breadcrumb);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  setTelemetrySink(null);
  setBreadcrumbSink(null);
  resetNetworkErrorReports();
});

/** The stored remote MCP servers, discovered for the tools they offer. */
describe('the discovered state', () => {
  it('discovers an enabled server and exposes the tools it offers', async () => {
    const alpha = server({ id: 'alpha' });
    world.servers = [alpha];

    await ensureRemoteMcp(place);

    expect(remoteMcpState()).toEqual([
      stateOf(alpha, { status: 'ready', toolCount: 1, retryable: false }),
    ]);
    expect(remoteServerToolNames()).toEqual(['mcp_alpha_read']);
    expect(world.calls[0]?.deps.discoverTimeoutMs).toBe(4000);
  });

  it('shows a running discovery as connecting before it answers', async () => {
    const alpha = server({ id: 'alpha' });
    world.servers = [alpha];

    const running = ensureRemoteMcp(place);
    expect(remoteMcpState()).toEqual([
      stateOf(alpha, { status: 'connecting', toolCount: 0, retryable: false }),
    ]);

    await running;
    expect(remoteMcpState()).toEqual([
      stateOf(alpha, { status: 'ready', toolCount: 1, retryable: false }),
    ]);
  });

  it('gives a person’s Retry the longer deadline', async () => {
    const alpha = server({ id: 'alpha' });
    world.servers = [alpha];

    await ensureRemoteMcp(place, { retry: true });

    expect(world.calls[0]?.deps.discoverTimeoutMs).toBe(15_000);
  });

  it('asks a person’s Retry again after an automatic pass settles', async () => {
    const alpha = server({ id: 'alpha' });
    const beta = server({ id: 'beta' });
    world.servers = [alpha, beta];
    const gate: { open?: () => void } = {};
    const held = new Promise<void>(resolve => {
      gate.open = resolve;
    });
    let call = 0;
    discovery.answer = () => {
      call += 1;
      if (call === 1) {
        return Effect.fail(
          new RemoteMcpError({ serverId: 'alpha', kind: 'unreachable', cause: 'gone' })
        );
      }
      if (call === 2) {
        return whenReleased(held, [tool('mcp_beta_read')]);
      }
      return Effect.succeed([tool('mcp_alpha_read')]);
    };

    const automatic = ensureRemoteMcp(place);
    // The retry is tapped while the automatic pass is still running: alpha has
    // already failed and beta is the reason the pass has not settled.
    const retry = ensureRemoteMcp(place, { retry: true });
    gate.open?.();
    await Promise.all([automatic, retry]);

    const alphaCalls = world.calls.filter(entry => entry.server.id === 'alpha');
    expect(alphaCalls).toHaveLength(2);
    // The retry asked with its own deadline, not the automatic pass's.
    expect(alphaCalls[1]?.deps.discoverTimeoutMs).toBe(15_000);
  });

  it('asks again even when the running pass was itself a retry', async () => {
    const alpha = server({ id: 'alpha' });
    const beta = server({ id: 'beta' });
    world.servers = [alpha, beta];
    const gate: { open?: () => void } = {};
    const held = new Promise<void>(resolve => {
      gate.open = resolve;
    });
    let call = 0;
    discovery.answer = () => {
      call += 1;
      if (call === 1) {
        return Effect.fail(
          new RemoteMcpError({ serverId: 'alpha', kind: 'unreachable', cause: 'gone' })
        );
      }
      if (call === 2) {
        return whenReleased(held, [tool('mcp_beta_read')]);
      }
      return Effect.succeed([tool('mcp_alpha_read')]);
    };

    const first = ensureRemoteMcp(place, { retry: true });
    const second = ensureRemoteMcp(place, { retry: true });
    gate.open?.();
    await Promise.all([first, second]);

    expect(world.calls.filter(entry => entry.server.id === 'alpha')).toHaveLength(2);
  });

  it('joins one pass for an automatic ask', async () => {
    const alpha = server({ id: 'alpha' });
    world.servers = [alpha];
    const gate: { open?: () => void } = {};
    const held = new Promise<void>(resolve => {
      gate.open = resolve;
    });
    discovery.answer = () => whenReleased(held, [tool('mcp_alpha_read')]);

    const first = ensureRemoteMcp(place);
    const second = ensureRemoteMcp(place);
    gate.open?.();
    await Promise.all([first, second]);

    expect(world.calls).toHaveLength(1);
  });

  it('joins a discovery requested by a listener re-entering on publication', async () => {
    const alpha = server({ id: 'alpha' });
    world.servers = [alpha];
    const gate = Promise.withResolvers<undefined>();
    let calls = 0;
    discovery.answer = () => {
      calls += 1;
      return calls === 1
        ? whenReleased(gate.promise, [tool('mcp_alpha_read')])
        : Effect.succeed([tool('mcp_alpha_read')]);
    };
    const reentered: Promise<unknown>[] = [];
    let reenter = true;
    const unsubscribe = subscribeRemoteMcp(() => {
      if (!reenter || remoteMcpState()[0]?.status !== 'connecting') {
        return;
      }
      reenter = false;
      reentered.push(ensureRemoteMcp(place, { serverId: 'alpha' }));
    });

    const first = ensureRemoteMcp(place);
    await flush();
    expect(reentered).toHaveLength(1);

    gate.resolve(undefined);
    await Promise.all([first, ...reentered]);
    unsubscribe();

    expect(world.calls).toHaveLength(1);
    expect(remoteServerToolNames()).toEqual(['mcp_alpha_read']);
  });

  it('sends the stored token for a bearer server and none for an open one', async () => {
    const open = server({ id: 'alpha' });
    const bearer = server({ id: 'beta', auth: { type: 'bearer', token: 'secret' } });
    world.servers = [open, bearer];

    await ensureRemoteMcp(place);

    const byId = new Map(world.calls.map(call => [call.server.id, call.deps]));
    expect(byId.get('alpha')?.token).toBeUndefined();
    const readToken = byId.get('beta')?.token;
    expect(readToken).toBeDefined();
    if (readToken !== undefined) {
      expect(await Effect.runPromise(readToken())).toBe('secret');
    }
  });

  it('reads the stored token at call time, never the one captured at discovery', async () => {
    world.servers = [server({ id: 'beta', auth: { type: 'bearer', token: 'old' } })];
    await ensureRemoteMcp(place);

    const readToken = world.calls[0]?.deps.token;
    expect(readToken).toBeDefined();
    expect(world.calls).toHaveLength(1);

    world.servers = [server({ id: 'beta', auth: { type: 'bearer', token: 'new' } })];
    if (readToken !== undefined) {
      expect(await Effect.runPromise(readToken())).toBe('new');
    }
    await ensureRemoteMcp(place);
    expect(world.calls).toHaveLength(1);
  });

  it('asks the person to sign in when an OAuth server refuses, and offers no Retry', async () => {
    const oauth = server({ id: 'gamma', auth: { type: 'oauth' } });
    world.servers = [oauth];
    discovery.answer = () =>
      Effect.fail(
        new RemoteMcpError({ serverId: 'gamma', kind: 'unauthorized', cause: 'sign in' })
      );

    await ensureRemoteMcp(place);

    expect(world.calls[0]?.deps.authProvider).toBe(oauthProvider);
    expect(world.calls[0]?.deps.token).toBeUndefined();
    expect(remoteMcpState()).toEqual([
      stateOf(oauth, { status: 'signIn', toolCount: 0, retryable: false }),
    ]);
  });

  it('asks again when the account changes, never serving the old answer', async () => {
    const alpha = server({ id: 'alpha' });
    world.servers = [alpha];
    await ensureRemoteMcp(place);

    world.epoch += 1;
    await ensureRemoteMcp(place);

    expect(world.calls).toHaveLength(2);
  });

  it('never lets a superseded config’s discovery publish over the newer one', async () => {
    /* The first server's discovery is held open, so the config can change while
       it is still out. */
    const gate: { open?: () => void } = {};
    const held = new Promise<void>(resolve => {
      gate.open = resolve;
    });
    let call = 0;
    discovery.answer = () => {
      call += 1;
      if (call > 1) {
        return Effect.succeed([tool('mcp_alpha_write')]);
      }
      return whenReleased(held, [tool('mcp_alpha_read')]);
    };

    world.servers = [server({ id: 'alpha', url: 'https://old.example/mcp' })];
    const superseded = ensureRemoteMcp(place);

    /* The person edits the server while the old discovery is still out. */
    world.servers = [server({ id: 'alpha', url: 'https://new.example/mcp' })];
    await ensureRemoteMcp(place, { retry: true });

    /* The old discovery answers late; it must not replace the new server's tools. */
    gate.open?.();
    await superseded;

    expect(remoteServerToolNames()).toEqual(['mcp_alpha_write']);
  });

  it('drops a disabled server’s cached tools when the list changes', async () => {
    const alpha = server({ id: 'alpha' });
    world.servers = [alpha];
    await ensureRemoteMcp(place);
    expect(remoteServerTools()).toHaveLength(1);

    const disabled = server({ id: 'alpha', enabled: false });
    world.servers = [disabled];
    emitServers();

    expect(remoteServerTools()).toEqual([]);
    expect(remoteMcpState()).toEqual([
      stateOf(disabled, { status: 'idle', toolCount: 0, retryable: false }),
    ]);
  });

  it('publishes a call that could not reach the server as that server’s failure', async () => {
    const alpha = server({ id: 'alpha' });
    world.servers = [alpha];
    await ensureRemoteMcp(place);

    const fail = world.calls.at(-1)?.deps.onCallFailure;
    expect(fail).toBeDefined();
    fail?.(new RemoteMcpError({ serverId: 'alpha', kind: 'unreachable', cause: 'gone' }));

    expect(remoteMcpState()).toEqual([
      stateOf(alpha, { status: 'failed', toolCount: 0, retryable: true }),
    ]);
    expect(remoteServerTools()).toEqual([]);
  });

  it('asks a failed server again rather than serving the failure', async () => {
    const alpha = server({ id: 'alpha' });
    world.servers = [alpha];
    await ensureRemoteMcp(place);
    world.calls
      .at(-1)
      ?.deps.onCallFailure?.(
        new RemoteMcpError({ serverId: 'alpha', kind: 'unreachable', cause: 'gone' })
      );
    expect(remoteMcpState()).toEqual([
      stateOf(alpha, { status: 'failed', toolCount: 0, retryable: true }),
    ]);

    await ensureRemoteMcp(place, { retry: true });

    expect(remoteMcpState()).toEqual([
      stateOf(alpha, { status: 'ready', toolCount: 1, retryable: false }),
    ]);
    expect(world.calls).toHaveLength(2);
  });

  it('asks a server that answered with no tools again on Retry, never serving the empty list', async () => {
    const alpha = server({ id: 'alpha' });
    world.servers = [alpha];
    discovery.answer = () => Effect.succeed([]);

    await ensureRemoteMcp(place);
    expect(remoteMcpState()).toEqual([
      stateOf(alpha, { status: 'ready', toolCount: 0, retryable: true }),
    ]);

    discovery.answer = () => Effect.succeed([tool('mcp_alpha_read')]);
    await ensureRemoteMcp(place, { retry: true });

    expect(world.calls).toHaveLength(2);
    expect(remoteMcpState()).toEqual([
      stateOf(alpha, { status: 'ready', toolCount: 1, retryable: false }),
    ]);
    expect(remoteServerToolNames()).toEqual(['mcp_alpha_read']);
  });

  it('waits for the stored list after a cold start rather than discovering an empty one', async () => {
    const alpha = server({ id: 'alpha' });
    world.loaded = false;

    const running = ensureRemoteMcp(place);
    await Promise.resolve();
    world.servers = [alpha];
    world.loaded = true;
    world.load?.();
    await running;

    expect(world.calls).toHaveLength(1);
    expect(remoteServerToolNames()).toEqual(['mcp_alpha_read']);
  });

  it('connects to nothing on an automatic ask made while confirmed offline, and offers a Retry', async () => {
    const alpha = server({ id: 'alpha' });
    world.servers = [alpha];
    world.connectivity = 'offline';

    await ensureRemoteMcp(place);

    expect(world.calls).toHaveLength(0);
    expect(remoteMcpState()).toEqual([
      stateOf(alpha, { status: 'failed', toolCount: 0, retryable: true }),
    ]);

    await ensureRemoteMcp(place, { retry: true });

    expect(world.calls).toHaveLength(1);
    expect(remoteServerToolNames()).toEqual(['mcp_alpha_read']);
  });

  it('still connects while connectivity is unknown, as at boot', async () => {
    world.servers = [server({ id: 'alpha' })];
    world.connectivity = 'unknown';

    await ensureRemoteMcp(place);

    expect(world.calls).toHaveLength(1);
    expect(remoteServerToolNames()).toEqual(['mcp_alpha_read']);
  });

  it('forgetRemoteMcp empties the state', async () => {
    const alpha = server({ id: 'alpha' });
    world.servers = [alpha];
    await ensureRemoteMcp(place);
    expect(remoteMcpState()).toEqual([
      stateOf(alpha, { status: 'ready', toolCount: 1, retryable: false }),
    ]);

    forgetRemoteMcp();

    expect(remoteMcpState()).toEqual([
      stateOf(alpha, { status: 'idle', toolCount: 0, retryable: false }),
    ]);
    expect(remoteServerTools()).toEqual([]);
    expect(remoteServerToolNames()).toEqual([]);
  });
});

describe('the outbound remote MCP fetch', () => {
  it('routes through the Expo fetch with manual redirects and no cookies, returning 3xx responses untouched', async () => {
    const alpha = server({ id: 'alpha', url: 'https://alpha.example.test/mcp' });
    world.servers = [alpha];
    await ensureRemoteMcp(place);
    const call = world.calls[0];
    if (call === undefined) {
      throw new Error('expected a discovery call');
    }

    const globalFetchMock = vi.fn().mockResolvedValue(
      new Response(null, {
        status: 302,
        headers: { location: 'https://example.test/next' },
      })
    );
    vi.stubGlobal('fetch', globalFetchMock);
    expoFetchMock.mockResolvedValue(
      new Response(null, {
        status: 302,
        headers: { location: 'https://example.test/next' },
      })
    );

    const response = await call.deps.fetch('https://alpha.example.test/mcp', {
      method: 'POST',
      headers: { accept: 'application/json' },
      body: '{}',
      redirect: 'follow',
      credentials: 'include',
    });

    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('https://example.test/next');
    expect(globalFetchMock).not.toHaveBeenCalled();
    expect(expoFetchMock).toHaveBeenCalledTimes(1);
    expect(expoFetchMock).toHaveBeenCalledWith(
      'https://alpha.example.test/mcp',
      expect.objectContaining({
        method: 'POST',
        headers: { accept: 'application/json' },
        body: '{}',
        redirect: 'manual',
        credentials: 'omit',
      })
    );
  });

  it('preserves legitimate requests through the Expo fetch', async () => {
    const alpha = server({ id: 'alpha', url: 'https://alpha.example.test/mcp' });
    world.servers = [alpha];
    await ensureRemoteMcp(place);
    const call = world.calls[0];
    if (call === undefined) {
      throw new Error('expected a discovery call');
    }

    const globalFetchMock = vi.fn();
    vi.stubGlobal('fetch', globalFetchMock);
    expoFetchMock.mockResolvedValue(Response.json({ ok: true }));

    const response = await call.deps.fetch('https://alpha.example.test/mcp', {
      method: 'POST',
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(globalFetchMock).not.toHaveBeenCalled();
    expect(expoFetchMock).toHaveBeenCalledWith(
      'https://alpha.example.test/mcp',
      expect.objectContaining({ method: 'POST', redirect: 'manual', credentials: 'omit' })
    );
  });

  it('extracts a Request input rather than stringifying it', async () => {
    const alpha = server({ id: 'alpha', url: 'https://alpha.example.test/mcp' });
    world.servers = [alpha];
    await ensureRemoteMcp(place);

    const globalFetchMock = vi.fn();
    vi.stubGlobal('fetch', globalFetchMock);
    expoFetchMock.mockResolvedValue(new Response(null, { status: 204 }));
    const controller = new AbortController();
    const request = new Request('https://alpha.example.test/mcp', {
      method: 'POST',
      headers: { accept: 'application/json' },
      body: '{"jsonrpc":"2.0"}',
      signal: controller.signal,
    });

    const response = await remoteMcpFetch(request, { redirect: 'follow' });

    expect(response.status).toBe(204);
    expect(globalFetchMock).not.toHaveBeenCalled();
    expect(expoFetchMock).toHaveBeenCalledWith(
      'https://alpha.example.test/mcp',
      expect.objectContaining({
        method: 'POST',
        headers: request.headers,
        signal: request.signal,
        redirect: 'manual',
        credentials: 'omit',
      })
    );
    const forwarded = expoFetchMock.mock.calls[0]?.[1]?.body;
    expect(forwarded).toBeInstanceOf(ArrayBuffer);
    expect(new TextDecoder().decode(forwarded as ArrayBuffer)).toBe('{"jsonrpc":"2.0"}');
  });

  it('omits the body for a body-less Request and for GET or HEAD overrides', async () => {
    expoFetchMock.mockResolvedValue(new Response(null, { status: 204 }));

    await remoteMcpFetch(new Request('https://alpha.example.test/mcp', { method: 'POST' }));
    expect(expoFetchMock.mock.calls[0]?.[1]?.body).toBeUndefined();

    const post = () =>
      new Request('https://alpha.example.test/mcp', {
        method: 'POST',
        body: '{"jsonrpc":"2.0"}',
      });

    const skipped = post();
    await remoteMcpFetch(skipped, { method: 'GET' });
    expect(expoFetchMock.mock.calls[1]?.[1]).toEqual(
      expect.objectContaining({ method: 'GET', body: undefined })
    );
    expect(skipped.bodyUsed).toBe(false);

    const skippedHead = post();
    await remoteMcpFetch(skippedHead, { method: 'Head' });
    expect(expoFetchMock.mock.calls[2]?.[1]).toEqual(
      expect.objectContaining({ method: 'Head', body: undefined })
    );
    expect(skippedHead.bodyUsed).toBe(false);
  });

  it('lets init.body, including null, override the Request body', async () => {
    expoFetchMock.mockResolvedValue(new Response(null, { status: 204 }));
    const post = () =>
      new Request('https://alpha.example.test/mcp', {
        method: 'POST',
        body: '{"from":"request"}',
      });

    await remoteMcpFetch(post(), { body: '{"from":"init"}' });
    expect(expoFetchMock.mock.calls[0]?.[1]?.body).toBe('{"from":"init"}');

    await remoteMcpFetch(post(), { body: null });
    expect(expoFetchMock.mock.calls[1]?.[1]?.body).toBeNull();
  });

  it('keeps init body, headers, and signal ahead of the Request values', async () => {
    expoFetchMock.mockResolvedValue(new Response(null, { status: 204 }));
    const requestSignal = new AbortController();
    const initSignal = new AbortController();
    const request = new Request('https://alpha.example.test/mcp', {
      method: 'POST',
      headers: { accept: 'application/json', 'x-origin': 'request' },
      body: '{"from":"request"}',
      signal: requestSignal.signal,
    });

    await remoteMcpFetch(request, {
      body: '{"from":"init"}',
      headers: { accept: 'text/event-stream', 'x-origin': 'init' },
      signal: initSignal.signal,
    });

    expect(request.bodyUsed).toBe(false);
    expect(expoFetchMock).toHaveBeenCalledWith(
      'https://alpha.example.test/mcp',
      expect.objectContaining({
        method: 'POST',
        headers: { accept: 'text/event-stream', 'x-origin': 'init' },
        body: '{"from":"init"}',
        signal: initSignal.signal,
      })
    );
  });

  it('normalizes a URL input to its href', async () => {
    expoFetchMock.mockResolvedValue(new Response(null, { status: 204 }));

    await remoteMcpFetch(new URL('https://alpha.example.test/mcp?x=1'), { method: 'GET' });

    expect(expoFetchMock).toHaveBeenCalledWith(
      'https://alpha.example.test/mcp?x=1',
      expect.objectContaining({ method: 'GET' })
    );
  });

  it('rejects an already-consumed Request instead of forwarding it without its body', async () => {
    expoFetchMock.mockResolvedValue(new Response(null, { status: 204 }));
    const request = new Request('https://alpha.example.test/mcp', {
      method: 'POST',
      body: '{"jsonrpc":"2.0"}',
    });
    await request.text();
    expect(request.bodyUsed).toBe(true);

    await expect(remoteMcpFetch(request)).rejects.toThrow(TypeError);
    expect(expoFetchMock).not.toHaveBeenCalled();
  });

  it('keeps marked third-party 4xx answers as breadcrumbs and reports 5xx answers', async () => {
    const alpha = server({ id: 'alpha', url: 'https://alpha.example.test/mcp' });
    world.servers = [alpha];
    await ensureRemoteMcp(place);
    const call = world.calls[0];
    if (call === undefined) {
      throw new Error('expected a discovery call');
    }

    expoFetchMock.mockResolvedValue(new Response('', { status: 405 }));
    await call.deps.fetch('https://alpha.example.test/mcp', { method: 'POST' });
    expect(events).toEqual([]);
    expect(breadcrumbs).toHaveLength(1);
    expect(breadcrumbs[0]?.data).toMatchObject({ 'error.source': 'fetch' });

    expoFetchMock.mockResolvedValue(new Response('', { status: 500 }));
    await call.deps.fetch('https://alpha.example.test/mcp', { method: 'POST' });
    expect(events).toHaveLength(1);
    expect(events[0]?.tags).toMatchObject({ 'error.source': 'fetch' });
    expect(breadcrumbs).toHaveLength(1);
  });
});

describe('the published identities', () => {
  it.each([
    ['scoped', { serverId: 'alpha' }],
    ['unscoped', {}],
  ])(
    'returns the published snapshot when a stale answer is dropped in the %s pass',
    async (_, request) => {
      const alpha = server({ id: 'alpha' });
      world.servers = [alpha];
      await ensureRemoteMcp(place);
      expect(remoteServerTools()).toHaveLength(1);

      const disabled = server({ id: 'alpha', enabled: false });
      world.servers = [disabled];
      const states = await ensureRemoteMcp(place, request);

      expect(states).toEqual([
        stateOf(disabled, { status: 'idle', toolCount: 0, retryable: false }),
      ]);
      expect(states).toBe(remoteMcpState());
    }
  );

  it('suppresses listener notifications and reuses identities on duplicate publishes', async () => {
    const alpha = server({ id: 'alpha' });
    world.servers = [alpha];
    await ensureRemoteMcp(place);
    const states = remoteMcpState();
    const tools = remoteServerTools();
    const names = remoteServerToolNames();
    let notifications = 0;
    const unsubscribe = subscribeRemoteMcp(() => {
      notifications += 1;
    });

    emitServers();
    emitServers();

    expect(notifications).toBe(0);
    expect(remoteMcpState()).toBe(states);
    expect(remoteServerTools()).toBe(tools);
    expect(remoteServerToolNames()).toBe(names);
    unsubscribe();
  });

  it('keeps identities and stays silent for a token-only server edit', async () => {
    world.servers = [server({ id: 'alpha', auth: { type: 'bearer', token: 'old' } })];
    await ensureRemoteMcp(place);
    const states = remoteMcpState();
    const tools = remoteServerTools();
    const names = remoteServerToolNames();
    let notifications = 0;
    const unsubscribe = subscribeRemoteMcp(() => {
      notifications += 1;
    });

    world.servers = [server({ id: 'alpha', auth: { type: 'bearer', token: 'new' } })];
    emitServers();

    expect(notifications).toBe(0);
    expect(remoteMcpState()).toBe(states);
    expect(remoteServerTools()).toBe(tools);
    expect(remoteServerToolNames()).toBe(names);
    unsubscribe();
  });

  it('notifies once and replaces only the changed publication parts', async () => {
    const alpha = server({ id: 'alpha' });
    world.servers = [alpha];
    await ensureRemoteMcp(place);
    const states = remoteMcpState();
    const tools = remoteServerTools();
    let notifications = 0;
    const unsubscribe = subscribeRemoteMcp(() => {
      notifications += 1;
    });

    world.servers = [{ ...alpha, name: 'Renamed' }];
    emitServers();

    expect(notifications).toBe(1);
    expect(remoteMcpState()).not.toBe(states);
    expect(remoteMcpState()[0]?.name).toBe('Renamed');
    expect(remoteServerTools()).toBe(tools);

    notifications = 0;
    world.servers = [{ ...alpha, name: 'Renamed', enabled: false }];
    emitServers();

    expect(notifications).toBe(1);
    expect(remoteServerTools()).toEqual([]);
    unsubscribe();
  });

  it('does not notify for a reset that leaves the published state unchanged', async () => {
    const alpha = server({ id: 'alpha' });
    world.servers = [alpha];
    await ensureRemoteMcp(place);
    forgetRemoteMcp();
    const states = remoteMcpState();
    const tools = remoteServerTools();
    let notifications = 0;
    const unsubscribe = subscribeRemoteMcp(() => {
      notifications += 1;
    });

    forgetRemoteMcp();

    expect(notifications).toBe(0);
    expect(remoteMcpState()).toBe(states);
    expect(remoteServerTools()).toBe(tools);
    unsubscribe();
  });
});
