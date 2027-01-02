/* eslint-disable max-lines -- one suite keeps the view resolution, its document reader and open bridge against one fake store and SDK harness. */
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { type Tool } from '@kilocode/harness-sdk';
import {
  type RemoteMcpClientDeps,
  RemoteMcpError,
  type RemoteMcpResource,
  type RemoteMcpServer,
} from '@kilocode/harness-sdk/plugins/remote-mcp';

import { MAX_VIEW_BYTES } from './remote-mcp-app';
import { place, server, tool, viewTool } from './remote-mcp.test-helpers';
import { type StoredRemoteMcpServer } from './remote-mcp-store';

/**
 * The MCP Apps views a discovered tool can carry: what the transcript resolves
 * for one call, the document it reads, and the bridge it opens. The store is
 * faked so a server can be disabled and a discovery answered without a device.
 */

const world = vi.hoisted(() => ({
  servers: [] as StoredRemoteMcpServer[],
  calls: [] as { readonly server: RemoteMcpServer; readonly deps: RemoteMcpClientDeps }[],
  clients: [] as { readonly server: RemoteMcpServer; readonly deps: RemoteMcpClientDeps }[],
  apps: [] as {
    readonly server: RemoteMcpServer;
    readonly deps: RemoteMcpClientDeps;
    readonly options: { readonly tools: readonly string[] };
    readonly app: { readonly close: ReturnType<typeof vi.fn<() => Promise<void>>> };
  }[],
  listeners: [] as (() => void)[],
  mutationListeners: [] as (() => void)[],
  /** Never resolves: these tests answer the stored list as already read. */
  loaded: Promise.withResolvers<undefined>(),
}));

vi.mock('./remote-mcp-store', () => ({
  listRemoteMcpServers: () => world.servers,
  subscribeRemoteMcpServers: (listener: () => void) => {
    world.listeners.push(listener);
    return () => world.listeners.splice(world.listeners.indexOf(listener), 1);
  },
  subscribeRemoteMcpServerMutations: (listener: () => void) => {
    world.mutationListeners.push(listener);
    return () => world.mutationListeners.splice(world.mutationListeners.indexOf(listener), 1);
  },
  getRemoteMcpServersHasLoaded: () => true,
  whenRemoteMcpServersLoaded: async () => {
    await world.loaded.promise;
  },
}));

vi.mock('@/lib/auth/auth-epoch', () => ({ currentAuthEpoch: () => 0 }));
vi.mock('@/lib/hooks/use-offline-banner-state', () => ({
  getCommittedConnectivityStatus: () => 'online',
  connectionRefusesWrites: () => false,
}));
vi.mock('./remote-mcp-oauth-provider', () => ({ remoteMcpOAuthProvider: () => ({}) }));

/** The discovery and the resource read, each answering from a mutable function. */
const answers = vi.hoisted(() => ({
  /** What one server answers its discovery with, so two servers can differ. */
  tools: (_held: RemoteMcpServer) => Effect.succeed<readonly Tool[]>([]),
  resource: (_deps: RemoteMcpClientDeps): Effect.Effect<RemoteMcpResource, RemoteMcpError> =>
    Effect.succeed({
      uri: '',
      mimeType: undefined,
      text: undefined,
      blob: undefined,
      _meta: undefined,
    }),
}));

vi.mock('@kilocode/harness-sdk/plugins/remote-mcp', () => ({
  RemoteMcpError: class FakeRemoteMcpError extends Error {
    readonly kind: string;
    constructor(fields: { readonly kind: string; readonly cause: unknown }) {
      super(String(fields.cause));
      this.name = 'RemoteMcpError';
      this.kind = fields.kind;
    }
  },
  remoteMcpTools: (held: RemoteMcpServer, deps: RemoteMcpClientDeps) => {
    world.calls.push({ server: held, deps });
    return answers.tools(held);
  },
  remoteMcpClient: (held: RemoteMcpServer, deps: RemoteMcpClientDeps) => {
    world.clients.push({ server: held, deps });
    return { resource: () => answers.resource(deps) };
  },
  remoteMcpApp: (
    held: RemoteMcpServer,
    deps: RemoteMcpClientDeps,
    options: { tools: readonly string[] }
  ) => {
    const app = { close: vi.fn(() => Promise.resolve()) };
    world.apps.push({ server: held, deps, options, app });
    return { marker: 'the bridge', close: app.close };
  },
}));

// The module is loaded after its mocks exist, which a static import cannot
// guarantee: `vi.mock` is hoisted, and this module reads the store at load time.
const { ensureRemoteMcp, forgetRemoteMcp, openRemoteMcpApp, readRemoteMcpView } =
  await import('./remote-mcp');
const {
  MAX_VIEW_DOCUMENT_BYTES,
  MAX_VIEW_DOCUMENT_ENTRIES,
  VIEW_DOCUMENT_TTL_MS,
  forgetViewDocumentsFor,
} = await import('./remote-mcp-views');
const { mcpCallResultOf } = await import('./remote-mcp-call-results');
const { publishRemoteMcpViews, rememberRemoteMcpCallView, remoteServerView } =
  await import('./remote-mcp-surface');

const chart = viewTool('mcp_alpha_chart', 'chart', 'ui://alpha/chart.html');

function emit(listeners: readonly (() => void)[]): void {
  for (const listener of listeners) {
    listener();
  }
}

/** The same model tool name from another server, reading that server's document. */
const betaChart = viewTool('mcp_alpha_chart', 'chart', 'ui://beta/chart.html');

/** Each server answers with the tool that carries its own document. */
const chartFrom = (held: RemoteMcpServer) =>
  Effect.succeed([held.id === 'alpha' ? chart : betaChart]);

/** One enabled server whose tool carries the chart view. */
async function discoveredWithChart() {
  world.servers = [server({ id: 'alpha' })];
  answers.tools = () => Effect.succeed([chart]);
  await ensureRemoteMcp(place);
  const view = remoteServerView('mcp_alpha_chart');
  if (view === undefined) {
    throw new Error('the tool carries no view');
  }
  return view;
}

/** One resource document, for a read that is held open across a test. */
function chartResource(text: string): RemoteMcpResource {
  return {
    uri: 'ui://alpha/chart.html',
    mimeType: 'text/html;profile=mcp-app',
    text,
    blob: undefined,
    _meta: undefined,
  };
}

/** The document the resource answers with. */
function answering(text: string, meta: Readonly<Record<string, unknown>> | undefined) {
  answers.resource = () => Effect.succeed({ ...chartResource(text), _meta: meta });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

beforeEach(() => {
  world.servers = [];
  world.calls.length = 0;
  world.clients.length = 0;
  world.apps.length = 0;
  answers.tools = () => Effect.succeed([tool('mcp_alpha_read')]);
  answering('<html><head></head><body>chart</body></html>', undefined);
  forgetRemoteMcp();
});

describe('the view a tool carries', () => {
  it('is kept with the name the view calls the tool by', async () => {
    await discoveredWithChart();

    expect(remoteServerView('mcp_alpha_chart')).toEqual({
      serverId: 'alpha',
      serverToolName: 'chart',
      resourceUri: 'ui://alpha/chart.html',
    });
    expect(remoteServerView('mcp_alpha_read')).toBeUndefined();
  });

  it('is gone once the server that offers it is disabled', async () => {
    const alpha = server({ id: 'alpha' });
    world.servers = [alpha];
    answers.tools = () => Effect.succeed([chart]);
    await ensureRemoteMcp(place);
    expect(remoteServerView('mcp_alpha_chart')).toBeDefined();

    world.servers = [{ ...alpha, enabled: false }];
    emit(world.listeners);

    expect(remoteServerView('mcp_alpha_chart')).toBeUndefined();
  });

  it('is the first server’s when two servers offer the same tool', async () => {
    world.servers = [server({ id: 'alpha' }), server({ id: 'beta' })];
    answers.tools = chartFrom;
    await ensureRemoteMcp(place);

    expect(remoteServerView('mcp_alpha_chart')).toEqual({
      serverId: 'alpha',
      serverToolName: 'chart',
      resourceUri: 'ui://alpha/chart.html',
    });
  });

  it('is the second server’s once the server that owns the name is disabled', async () => {
    const alpha = server({ id: 'alpha' });
    const beta = server({ id: 'beta' });
    world.servers = [alpha, beta];
    answers.tools = chartFrom;
    await ensureRemoteMcp(place);

    world.servers = [{ ...alpha, enabled: false }, beta];
    emit(world.listeners);

    expect(remoteServerView('mcp_alpha_chart')).toEqual({
      serverId: 'beta',
      serverToolName: 'chart',
      resourceUri: 'ui://beta/chart.html',
    });
  });

  it('resolves a call only against the server and config it was recorded with', async () => {
    const alpha = server({ id: 'alpha' });
    const view = await discoveredWithChart();
    world.calls[0]?.deps.onCallResult?.({
      tool: 'chart',
      callId: 'call_1',
      content: [],
      structuredContent: undefined,
    });

    expect(remoteServerView('mcp_alpha_chart', 'call_1')).toEqual(view);
    expect(remoteServerView('mcp_alpha_chart', 'call_unrecorded')).toBeUndefined();

    world.servers = [{ ...alpha, url: 'https://moved.example/mcp' }];
    emit(world.listeners);
    await ensureRemoteMcp(place, { retry: true });

    expect(remoteServerView('mcp_alpha_chart')).toBeDefined();
    expect(remoteServerView('mcp_alpha_chart', 'call_1')).toBeUndefined();
  });

  it('does not resurrect a call when an edited server is changed back', async () => {
    const alpha = server({ id: 'alpha' });
    await discoveredWithChart();
    world.calls[0]?.deps.onCallResult?.({
      tool: 'chart',
      callId: 'call_1',
      content: [],
      structuredContent: undefined,
    });

    world.servers = [{ ...alpha, url: 'https://moved.example/mcp' }];
    emit(world.listeners);
    await ensureRemoteMcp(place, { retry: true });
    world.servers = [alpha];
    emit(world.listeners);
    await ensureRemoteMcp(place, { retry: true });

    expect(remoteServerView('mcp_alpha_chart')).toBeDefined();
    expect(remoteServerView('mcp_alpha_chart', 'call_1')).toBeUndefined();
  });

  it('does not attach a shadowing server’s view to an earlier call', async () => {
    const alpha = server({ id: 'alpha' });
    const beta = server({ id: 'beta' });
    world.servers = [alpha, beta];
    answers.tools = chartFrom;
    await ensureRemoteMcp(place);
    world.calls[0]?.deps.onCallResult?.({
      tool: 'chart',
      callId: 'call_1',
      content: [],
      structuredContent: undefined,
    });
    expect(remoteServerView('mcp_alpha_chart', 'call_1')?.serverId).toBe('alpha');

    world.servers = [{ ...alpha, enabled: false }, beta];
    emit(world.listeners);

    expect(remoteServerView('mcp_alpha_chart')?.serverId).toBe('beta');
    expect(remoteServerView('mcp_alpha_chart', 'call_1')).toBeUndefined();
  });

  it('resolves a recorded call only against the tool, server, resource and config it names', () => {
    const config = 'https://alpha.example/mcp\u001Fnone\u001F1';
    publishRemoteMcpViews(
      new Map([
        [
          'mcp_alpha_chart',
          { serverId: 'alpha', serverToolName: 'chart', resourceUri: 'ui://alpha/chart.html' },
        ],
      ]),
      new Map([['alpha', config]])
    );
    const provenance = {
      toolName: 'mcp_alpha_chart',
      serverId: 'alpha',
      serverToolName: 'chart',
      resourceUri: 'ui://alpha/chart.html',
      config,
    };
    rememberRemoteMcpCallView('call_match', provenance);
    rememberRemoteMcpCallView('call_tool', { ...provenance, toolName: 'mcp_alpha_other' });
    rememberRemoteMcpCallView('call_server_tool', { ...provenance, serverToolName: 'other' });
    rememberRemoteMcpCallView('call_server', { ...provenance, serverId: 'beta' });
    rememberRemoteMcpCallView('call_resource', {
      ...provenance,
      resourceUri: 'ui://alpha/other.html',
    });
    rememberRemoteMcpCallView('call_config', {
      ...provenance,
      config: 'https://moved.example/mcp\u001Fnone\u001F1',
    });

    expect(remoteServerView('mcp_alpha_chart', 'call_match')).toEqual({
      serverId: 'alpha',
      serverToolName: 'chart',
      resourceUri: 'ui://alpha/chart.html',
    });
    expect(remoteServerView('mcp_alpha_chart', 'call_tool')).toBeUndefined();
    expect(remoteServerView('mcp_alpha_chart', 'call_server_tool')).toBeUndefined();
    expect(remoteServerView('mcp_alpha_chart', 'call_server')).toBeUndefined();
    expect(remoteServerView('mcp_alpha_chart', 'call_resource')).toBeUndefined();
    expect(remoteServerView('mcp_alpha_chart', 'call_config')).toBeUndefined();
  });
});

describe('the document a view is drawn from', () => {
  it('is read with the policy the resource declared', async () => {
    answering('<html><head></head><body>chart</body></html>', {
      ui: { csp: { connectDomains: ['https://api.example'] } },
    });
    const view = await discoveredWithChart();

    const read = await readRemoteMcpView(view);

    expect(read.kind).toBe('ready');
    const html = read.kind === 'ready' ? read.html : '';
    expect(html).toContain('Content-Security-Policy');
    expect(html).toContain('connect-src https://api.example');
    expect(world.clients[0]?.deps.onCallFailure).toBeUndefined();
    expect(world.clients[0]?.deps.timeoutMs).toBe(15_000);
  });

  it('is empty when the resource holds no document', async () => {
    answering('   ', undefined);
    const view = await discoveredWithChart();

    expect(await readRemoteMcpView(view)).toEqual({ kind: 'empty' });
  });

  it('is unavailable when the read fails', async () => {
    answers.resource = () =>
      Effect.fail(new RemoteMcpError({ serverId: 'alpha', kind: 'unreachable', cause: 'gone' }));
    const view = await discoveredWithChart();

    expect(await readRemoteMcpView(view)).toEqual({ kind: 'unavailable' });
  });

  it('is unavailable when the read throws', async () => {
    answers.resource = () => {
      throw new Error('the client threw instead of failing');
    };
    const view = await discoveredWithChart();

    expect(await readRemoteMcpView(view)).toEqual({ kind: 'unavailable' });
  });

  it('is too large when the document is over the cap', async () => {
    answering('x'.repeat(MAX_VIEW_BYTES + 1), undefined);
    const view = await discoveredWithChart();

    expect(await readRemoteMcpView(view)).toEqual({ kind: 'tooLarge' });
  });

  it('counts bytes, not characters, against the cap', async () => {
    answering('я'.repeat(MAX_VIEW_BYTES / 2 + 1), undefined);
    const view = await discoveredWithChart();

    expect(await readRemoteMcpView(view)).toEqual({ kind: 'tooLarge' });
  });

  it('counts surrogate pairs as four bytes against the cap', async () => {
    answering('😀'.repeat(MAX_VIEW_BYTES / 4 + 1), undefined);
    const view = await discoveredWithChart();

    expect(await readRemoteMcpView(view)).toEqual({ kind: 'tooLarge' });
  });

  it('rejects an over-cap document without scanning it by length', async () => {
    answering('x'.repeat(MAX_VIEW_BYTES + 1), undefined);
    const view = await discoveredWithChart();
    const charCodeAt = vi.spyOn(String.prototype, 'charCodeAt');
    try {
      expect(await readRemoteMcpView(view)).toEqual({ kind: 'tooLarge' });
      expect(charCodeAt).not.toHaveBeenCalled();
    } finally {
      charCodeAt.mockRestore();
    }
  });

  it('scans an accepted document once before caching it', async () => {
    const html = `<html><head></head><body>${'x'.repeat(4000)}</body></html>`;
    answering(html, undefined);
    const view = await discoveredWithChart();
    const charCodeAt = vi.spyOn(String.prototype, 'charCodeAt');
    try {
      const read = await readRemoteMcpView(view);
      expect(read.kind).toBe('ready');
      // The raw HTML is scanned once, then the small inserted policy meta once;
      // counting the whole wrapped document again would exceed this bound.
      expect(charCodeAt.mock.calls.length).toBeGreaterThanOrEqual(html.length);
      expect(charCodeAt.mock.calls.length).toBeLessThan(html.length + 1024);
    } finally {
      charCodeAt.mockRestore();
    }
  });

  it('is drawn when the document is exactly at the cap', async () => {
    answering('x'.repeat(MAX_VIEW_BYTES), undefined);
    const view = await discoveredWithChart();

    const read = await readRemoteMcpView(view);
    expect(read.kind).toBe('ready');
    expect(read.kind === 'ready' ? read.html : '').toContain('Content-Security-Policy');
  });

  it('is read once for repeated reads of the same document', async () => {
    const view = await discoveredWithChart();

    const first = await readRemoteMcpView(view);
    const second = await readRemoteMcpView(view);

    expect(first.kind).toBe('ready');
    expect(second).toEqual(first);
    expect(world.clients).toHaveLength(1);
  });

  it('shares one remote read between concurrent callers', async () => {
    const view = await discoveredWithChart();
    const gate = Promise.withResolvers<RemoteMcpResource>();
    answers.resource = () => Effect.promise(() => gate.promise);

    const reads = Promise.all([readRemoteMcpView(view), readRemoteMcpView(view)]);
    expect(world.clients).toHaveLength(1);
    gate.resolve(chartResource('<html><head></head><body>shared</body></html>'));
    const [first, second] = await reads;

    expect(first.kind).toBe('ready');
    expect(second).toEqual(first);
    expect(world.clients).toHaveLength(1);
  });

  it('ends only the caller that aborted until the last one cancels the read', async () => {
    const view = await discoveredWithChart();
    const gate = Promise.withResolvers<RemoteMcpResource>();
    answers.resource = () => Effect.promise(() => gate.promise);
    const first = new AbortController();
    const second = new AbortController();

    const aborted = readRemoteMcpView(view, first.signal);
    const kept = readRemoteMcpView(view, second.signal);
    const shared = world.clients[0]?.deps.signal;
    first.abort();

    expect(await aborted).toEqual({ kind: 'unavailable' });
    expect(shared?.aborted).toBe(false);
    gate.resolve(chartResource('<html><head></head><body>kept</body></html>'));
    const read = await kept;
    expect(read.kind === 'ready' ? read.html : '').toContain('kept');
    expect(world.clients).toHaveLength(1);
  });

  it('cancels the remote read when the last caller aborts', async () => {
    const view = await discoveredWithChart();
    const gate = Promise.withResolvers<RemoteMcpResource>();
    answers.resource = () => Effect.promise(() => gate.promise);
    const controller = new AbortController();

    const read = readRemoteMcpView(view, controller.signal);
    const shared = world.clients[0]?.deps.signal;
    controller.abort();
    expect(await read).toEqual({ kind: 'unavailable' });
    expect(shared?.aborted).toBe(true);

    gate.resolve(chartResource('<html><head></head><body>aborted</body></html>'));
    await Promise.resolve();
    answering('<html><head></head><body>fresh</body></html>', undefined);
    const next = await readRemoteMcpView(view);
    expect(next.kind === 'ready' ? next.html : '').toContain('fresh');
    expect(world.clients).toHaveLength(2);
  });

  it('reads again after a failed document', async () => {
    const view = await discoveredWithChart();
    answers.resource = () =>
      Effect.fail(new RemoteMcpError({ serverId: 'alpha', kind: 'unreachable', cause: 'gone' }));

    expect(await readRemoteMcpView(view)).toEqual({ kind: 'unavailable' });
    answering('<html><head></head><body>recovered</body></html>', undefined);
    const next = await readRemoteMcpView(view);

    expect(next.kind === 'ready' ? next.html : '').toContain('recovered');
    expect(world.clients).toHaveLength(2);
  });

  it('is read again after the server is disabled and enabled again', async () => {
    const alpha = server({ id: 'alpha' });
    const view = await discoveredWithChart();
    await readRemoteMcpView(view);

    world.servers = [{ ...alpha, enabled: false }];
    emit(world.listeners);
    world.servers = [alpha];
    emit(world.listeners);
    await ensureRemoteMcp(place);
    const next = remoteServerView('mcp_alpha_chart');
    if (next === undefined) {
      throw new Error('the tool carries no view');
    }
    answering('<html><head></head><body>fresh</body></html>', undefined);
    const read = await readRemoteMcpView(next);

    expect(read.kind === 'ready' ? read.html : '').toContain('fresh');
    expect(world.clients).toHaveLength(2);
  });

  it('does not cache a read whose server changed while it was in flight', async () => {
    const alpha = server({ id: 'alpha' });
    const view = await discoveredWithChart();
    const gate = Promise.withResolvers<RemoteMcpResource>();
    answers.resource = () => Effect.promise(() => gate.promise);
    const stale = readRemoteMcpView(view);
    const shared = world.clients[0]?.deps.signal;

    world.servers = [{ ...alpha, enabled: false }];
    emit(world.listeners);
    expect(shared?.aborted).toBe(true);
    gate.resolve(chartResource('<html><head></head><body>stale</body></html>'));
    expect(await stale).toEqual({ kind: 'unavailable' });

    world.servers = [alpha];
    emit(world.listeners);
    await ensureRemoteMcp(place);
    const next = remoteServerView('mcp_alpha_chart');
    if (next === undefined) {
      throw new Error('the tool carries no view');
    }
    answering('<html><head></head><body>fresh</body></html>', undefined);
    const read = await readRemoteMcpView(next);

    expect(read.kind === 'ready' ? read.html : '').toContain('fresh');
    expect(read.kind === 'ready' ? read.html : '').not.toContain('stale');
    expect(world.clients).toHaveLength(2);
  });

  it('is read again after the connection is forgotten', async () => {
    const view = await discoveredWithChart();
    await readRemoteMcpView(view);
    forgetRemoteMcp();
    await ensureRemoteMcp(place);
    const next = remoteServerView('mcp_alpha_chart');
    if (next === undefined) {
      throw new Error('the tool carries no view');
    }

    await readRemoteMcpView(next);

    expect(world.clients).toHaveLength(2);
  });

  it('is read again after the account or place changes', async () => {
    const view = await discoveredWithChart();
    await readRemoteMcpView(view);
    await ensureRemoteMcp({ chatScope: 'user-2:personal', org: { kind: 'personal' } });
    const next = remoteServerView('mcp_alpha_chart');
    if (next === undefined) {
      throw new Error('the tool carries no view');
    }

    await readRemoteMcpView(next);

    expect(world.clients).toHaveLength(2);
  });

  it('drops one server’s cached documents without touching another server’s', async () => {
    const alphaChart = viewTool('mcp_alpha_chart', 'chart', 'ui://alpha/chart.html');
    const betaOnlyChart = viewTool('mcp_beta_chart', 'chart', 'ui://beta/chart.html');
    world.servers = [server({ id: 'alpha' }), server({ id: 'beta' })];
    answers.tools = held => Effect.succeed(held.id === 'alpha' ? [alphaChart] : [betaOnlyChart]);
    await ensureRemoteMcp(place);
    const alphaView = remoteServerView('mcp_alpha_chart');
    const betaView = remoteServerView('mcp_beta_chart');
    if (alphaView === undefined || betaView === undefined) {
      throw new Error('the tools carry no views');
    }
    await readRemoteMcpView(alphaView);
    await readRemoteMcpView(betaView);
    expect(world.clients).toHaveLength(2);

    forgetViewDocumentsFor('alpha');
    await readRemoteMcpView(alphaView);
    await readRemoteMcpView(betaView);

    expect(world.clients).toHaveLength(3);
  });

  it('expires a cached document after its ttl', async () => {
    const view = await discoveredWithChart();
    const now = vi.spyOn(performance, 'now').mockReturnValue(1_000);
    try {
      await readRemoteMcpView(view);
      now.mockReturnValue(1_000 + VIEW_DOCUMENT_TTL_MS);

      await readRemoteMcpView(view);
      expect(world.clients).toHaveLength(2);
    } finally {
      now.mockRestore();
    }
  });

  it('evicts the oldest cached document when the cache is full', async () => {
    const held = Array.from({ length: MAX_VIEW_DOCUMENT_ENTRIES + 1 }, (_, index) =>
      viewTool(`mcp_alpha_tool_${index}`, `tool_${index}`, `ui://alpha/${index}.html`)
    );
    world.servers = [server({ id: 'alpha' })];
    answers.tools = () => Effect.succeed(held);
    await ensureRemoteMcp(place);
    const viewAt = (index: number) => {
      const found = remoteServerView(`mcp_alpha_tool_${index}`);
      if (found === undefined) {
        throw new Error('the tool carries no view');
      }
      return found;
    };

    // The reads fill the cache in order, so the first entry is the one evicted.
    for (let index = 0; index < held.length; index += 1) {
      // eslint-disable-next-line no-await-in-loop -- order decides which entry is evicted.
      await readRemoteMcpView(viewAt(index));
    }
    expect(world.clients).toHaveLength(MAX_VIEW_DOCUMENT_ENTRIES + 1);

    await readRemoteMcpView(viewAt(0));
    expect(world.clients).toHaveLength(MAX_VIEW_DOCUMENT_ENTRIES + 2);
    await readRemoteMcpView(viewAt(held.length - 1));
    expect(world.clients).toHaveLength(MAX_VIEW_DOCUMENT_ENTRIES + 2);
  });

  it('evicts cached documents when the byte budget is spent', async () => {
    const text = 'x'.repeat(900_000);
    const count = Math.ceil(MAX_VIEW_DOCUMENT_BYTES / text.length) + 1;
    const held = Array.from({ length: count }, (_, index) =>
      viewTool(`mcp_alpha_tool_${index}`, `tool_${index}`, `ui://alpha/${index}.html`)
    );
    world.servers = [server({ id: 'alpha' })];
    answers.tools = () => Effect.succeed(held);
    answering(text, undefined);
    await ensureRemoteMcp(place);
    const viewAt = (index: number) => {
      const found = remoteServerView(`mcp_alpha_tool_${index}`);
      if (found === undefined) {
        throw new Error('the tool carries no view');
      }
      return found;
    };

    for (let index = 0; index < held.length; index += 1) {
      // eslint-disable-next-line no-await-in-loop -- order decides which entry is evicted.
      await readRemoteMcpView(viewAt(index));
    }
    expect(world.clients).toHaveLength(count);

    await readRemoteMcpView(viewAt(0));
    expect(world.clients).toHaveLength(count + 1);
  });

  it('counts the inserted policy bytes against the cache byte budget', async () => {
    const text = 'x'.repeat(MAX_VIEW_BYTES);
    const held = Array.from({ length: 4 }, (_, index) =>
      viewTool(`mcp_alpha_tool_${index}`, `tool_${index}`, `ui://alpha/${index}.html`)
    );
    world.servers = [server({ id: 'alpha' })];
    answers.tools = () => Effect.succeed(held);
    answering(text, undefined);
    await ensureRemoteMcp(place);
    const viewAt = (index: number) => {
      const found = remoteServerView(`mcp_alpha_tool_${index}`);
      if (found === undefined) {
        throw new Error('the tool carries no view');
      }
      return found;
    };

    for (let index = 0; index < held.length; index += 1) {
      // eslint-disable-next-line no-await-in-loop -- order decides which entry is evicted.
      await readRemoteMcpView(viewAt(index));
    }
    // Four raw documents are exactly the budget, but the inserted policy bytes
    // put the oldest entry over it, so reading it again fetches a fresh copy.
    expect(world.clients).toHaveLength(4);

    await readRemoteMcpView(viewAt(0));
    expect(world.clients).toHaveLength(5);
  });
});

describe('the bridge a view calls back through', () => {
  it('is opened with the names the server calls its tools by', async () => {
    const view = await discoveredWithChart();

    expect(openRemoteMcpApp(view, {})).toMatchObject({ marker: 'the bridge' });
    expect(world.apps[0]?.options.tools).toEqual(['chart']);
    expect(world.apps[0]?.deps.onCallFailure).toBeDefined();
  });

  it('is not opened for a server that is no longer there', async () => {
    const view = await discoveredWithChart();
    world.servers = [];

    expect(openRemoteMcpApp(view, {})).toBeUndefined();
  });

  it('closes its bridge and refuses calls once the server is disabled', async () => {
    const alpha = server({ id: 'alpha' });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}'));
    try {
      const view = await discoveredWithChart();
      openRemoteMcpApp(view, {});
      const opened = world.apps[0];
      if (opened === undefined) {
        throw new Error('the bridge was not opened');
      }
      world.servers = [{ ...alpha, enabled: false }];
      emit(world.listeners);

      await expect(
        opened.deps.fetch('https://alpha.example/mcp', { method: 'POST' })
      ).rejects.toMatchObject({ kind: 'unauthorized' });
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(opened.app.close).toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('closes all bridges when the connection is forgotten', async () => {
    const view = await discoveredWithChart();
    openRemoteMcpApp(view, {});
    const opened = world.apps[0];
    if (opened === undefined) {
      throw new Error('the bridge was not opened');
    }

    forgetRemoteMcp();

    expect(opened.app.close).toHaveBeenCalled();
  });

  it('closes its bridge when disable and enable coalesce before a write lands', async () => {
    const alpha = server({ id: 'alpha' });
    const view = await discoveredWithChart();
    openRemoteMcpApp(view, {});
    const opened = world.apps[0];
    if (opened === undefined) {
      throw new Error('the bridge was not opened');
    }

    world.servers = [{ ...alpha, enabled: false }];
    emit(world.mutationListeners);
    world.servers = [alpha];
    emit(world.mutationListeners);
    emit(world.listeners);

    expect(opened.app.close).toHaveBeenCalled();
    expect(remoteServerView('mcp_alpha_chart')).toBeUndefined();
    await expect(
      opened.deps.fetch('https://alpha.example/mcp', { method: 'POST' })
    ).rejects.toMatchObject({ kind: 'unauthorized' });
  });
});

describe('the whole answer of a call', () => {
  it('is kept for the row that draws it, and forgotten when the discovery is', async () => {
    world.servers = [server({ id: 'alpha' })];
    await ensureRemoteMcp(place);
    const answered = {
      tool: 'read',
      callId: 'call_1',
      content: [{ type: 'text' as const, text: 'chart drawn' }],
      structuredContent: { points: 3 },
    };

    world.calls[0]?.deps.onCallResult?.(answered);
    expect(mcpCallResultOf('call_1')).toEqual(answered);
    expect(mcpCallResultOf('call_2')).toBeUndefined();

    forgetRemoteMcp();
    expect(mcpCallResultOf('call_1')).toBeUndefined();
  });
});
