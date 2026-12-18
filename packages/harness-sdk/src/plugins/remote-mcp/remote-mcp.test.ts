import { McpError } from '@modelcontextprotocol/sdk/types.js';
import { Duration, Effect, Option } from 'effect';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  remoteMcpClient,
  remoteMcpTools,
  type RemoteMcpClientDeps,
  type RemoteMcpError,
} from './index.js';
import { toolNamed } from '../../core/tool.js';
import {
  callableName,
  explain,
  mcpToolName,
  RemoteMcpError as RemoteMcpErrorClass,
  uiResourceUriOf,
} from './server.js';
import { defaultCallTimeoutMs } from './http.js';
import {
  callOf,
  chartApp,
  deps,
  noTools,
  only,
  readingFile,
  run,
  schema,
  serve,
  serverFor,
  token,
  type Seen,
} from './remote-mcp-fixture.js';

/**
 * The plugin against the server in `remote-mcp-fixture.ts`: discovery, the
 * credential it carries, a call, and what a server that says no leaves behind.
 * The fixture holds the protocol; these are the claims.
 */

const fixture: { url: string; seen: Seen } = { url: '', seen: { authorization: [] } };

describe('discovering a remote server', () => {
  beforeAll(async () => {
    const served = await serve(readingFile);
    fixture.url = served.url;
    fixture.seen = served.seen;
  });

  it('names each tool after its server', async () => {
    const offered = await run(remoteMcpTools(serverFor('work', fixture.url, token), deps()));
    const [first] = offered;
    expect(first?.definition.name).toBe('mcp_work_read-file');
    expect(first?.definition.parameters).toEqual(schema);
    expect(first?.definition.description).toBe('Reads one file.');
  });

  it('reads the credential source for every operation, as a bearer header', async () => {
    fixture.seen.authorization.length = 0;
    let minted = 0;
    const rotating: RemoteMcpClientDeps = {
      fetch,
      token: () => Effect.sync(() => `token-${String((minted += 1))}`),
    };
    await run(remoteMcpClient(serverFor('work', fixture.url, token), deps()).tools);
    await run(remoteMcpClient(serverFor('work', fixture.url, token), rotating).tools);
    await run(remoteMcpClient(serverFor('work', fixture.url, token), rotating).tools);
    expect(fixture.seen.authorization).toContain(`Bearer ${token}`);
    expect(fixture.seen.authorization).toContain('Bearer token-1');
    expect(fixture.seen.authorization).toContain('Bearer token-2');
  });

  it('answers a call with the server’s text', async () => {
    const offered = await run(remoteMcpTools(serverFor('work', fixture.url, token), deps()));
    const answered = await run(
      only(offered).run(callOf('mcp_work_read-file', '{"path":"/tmp/answer"}'))
    );
    expect(answered).toBe('read /tmp/answer');
  });
});

describe('naming tools across servers', () => {
  it('keeps names injective and plain ids unchanged', () => {
    const pairs: readonly (readonly [string, string])[] = [
      ['a', 'b_read'],
      ['a_b', 'read'],
      ['a', '_b'],
      ['a_', 'b'],
      ['', 'read'],
      ['_', 'read'],
    ];
    const name = (id: string, tool: string) => mcpToolName(serverFor(id, 'u', token), tool);
    const names = pairs.map(([id, tool]) => name(id, tool));
    expect(new Set(names).size).toBe(pairs.length);
    expect(names.every(value => callableName(value) && value.startsWith('mcp_'))).toBe(true);
    expect(name('work', 'read-file')).toBe('mcp_work_read-file');
    expect(name('work_notes', 'read')).toBe('mcp__10_work_notes_read');
    expect(name('', 'read')).toBe('mcp__0__read');
  });

  it('routes calls to the owning server', async () => {
    const first = await serve({
      list: [{ name: 'b_read', inputSchema: schema }],
      call: () => ({ content: [{ type: 'text', text: 'first' }] }),
    });
    const second = await serve({
      list: [{ name: 'read', inputSchema: schema }],
      call: () => ({ content: [{ type: 'text', text: 'second' }] }),
    });
    const a = serverFor('a', first.url, token);
    const b = serverFor('a_b', second.url, token);
    const tools = [
      ...(await run(remoteMcpTools(a, deps()))),
      ...(await run(remoteMcpTools(b, deps()))),
    ];
    const firstTool = Option.getOrThrow(toolNamed(tools, mcpToolName(a, 'b_read')));
    const secondTool = Option.getOrThrow(toolNamed(tools, mcpToolName(b, 'read')));
    expect(await run(firstTool.run(callOf(firstTool.definition.name, '{}')))).toBe('first');
    expect(await run(secondTool.run(callOf(secondTool.definition.name, '{}')))).toBe('second');
  });
});

describe('a remote server that says no', () => {
  it('is unauthorized when the server refuses the credential', async () => {
    const refused = await serve(noTools, 'refuse');
    const error = await run(
      Effect.flip(remoteMcpClient(serverFor('work', refused.url, ''), deps()).tools)
    );
    expect(error.kind).toBe('unauthorized');
    expect(error.serverId).toBe('work');
  });

  it.each([
    { bounded: 'the per-operation deadline', fields: { timeoutMs: 50 } },
    { bounded: 'the discovery deadline', fields: { discoverTimeoutMs: 50 } },
  ])('gives up on a server that stops answering, bounded by $bounded', async ({ fields }) => {
    const hanging = await serve(noTools, 'hang');
    const error = await run(
      Effect.flip(remoteMcpClient(serverFor('work', hanging.url, ''), deps(fields)).tools)
    );
    expect(error.kind).toBe('unreachable');
  });

  it('holds a credential that never arrives to the same deadline', async () => {
    const silent: RemoteMcpClientDeps = {
      ...deps({ discoverTimeoutMs: 50 }),
      token: () => Effect.never,
    };
    const error = await run(
      Effect.flip(remoteMcpClient(serverFor('work', fixture.url, token), silent).tools)
    );
    expect(error.kind).toBe('unreachable');
  });
});

describe('a call', () => {
  it('keeps its default deadline past the time it is waited on inline', async () => {
    const offered = await run(remoteMcpTools(serverFor('work', fixture.url, token), deps()));
    const inline = Duration.toMillis(Duration.fromInputUnsafe(only(offered).inlineFor ?? 0));
    expect(inline).toBeGreaterThan(0);
    expect(defaultCallTimeoutMs).toBeGreaterThan(inline);
  });

  it('outlives the discovery deadline and still answers', async () => {
    /* Discovery answers at once and the call sleeps 600 ms, past the 200 ms
       discovery deadline. The call keeps the harness's own bound, so the
       server's text is the answer rather than a failure at the chat-open one. */
    const slow = await serve(readingFile, 'answer', 600);
    const offered = await run(
      remoteMcpTools(serverFor('work', slow.url, token), deps({ discoverTimeoutMs: 200 }))
    );
    const answered = await run(
      only(offered).run(callOf('mcp_work_read-file', '{"path":"/tmp/slow"}'))
    );
    expect(answered).toBe('read /tmp/slow');
  });

  it('fails the tool, not the session, when the server refuses it', async () => {
    const refusing = await serve({
      list: [{ name: 'deny', inputSchema: { type: 'object', properties: {} } }],
      call: () => ({ content: [{ type: 'text', text: 'the file is not there' }], isError: true }),
    });
    const offered = await run(remoteMcpTools(serverFor('work', refusing.url, ''), deps()));
    const failed = await run(Effect.flip(only(offered).run(callOf('mcp_work_deny', '{}'))));
    expect(String(failed.cause)).toBe('the file is not there');
  });
});

describe('a tool with an MCP Apps view', () => {
  it('carries the server’s metadata through discovery, and reads the uri off it', async () => {
    const served = await serve(chartApp);
    const tools = await run(remoteMcpClient(serverFor('work', served.url, token), deps()).tools);
    expect(tools[0]?._meta).toEqual({ ui: { resourceUri: 'ui://work/chart.html' } });
    expect(uiResourceUriOf({ _meta: tools[0]?._meta })).toBe('ui://work/chart.html');
    const first = only(await run(remoteMcpTools(serverFor('work', served.url, token), deps())));
    expect(first.definition.name).toBe('mcp_work_draw-chart');
    expect(first.definition.parameters).toEqual(schema);
    expect(first.definition.description).toBe('Draws a chart.');
  });

  it('reads deprecated metadata, and no view where none is named', () => {
    expect(uiResourceUriOf({ _meta: { 'ui/resourceUri': 'ui://work/old.html' } })).toBe(
      'ui://work/old.html'
    );
    expect(uiResourceUriOf({ _meta: undefined })).toBeUndefined();
    expect(uiResourceUriOf({ _meta: {} })).toBeUndefined();
    expect(
      uiResourceUriOf({ _meta: { 'ui/resourceUri': 'https://work/chart.html' } })
    ).toBeUndefined();
  });
});

describe('reading a resource off a remote server', () => {
  it('answers the named view with the credential and fails when absent', async () => {
    const served = await serve(chartApp);
    served.seen.authorization.length = 0;
    const client = remoteMcpClient(serverFor('work', served.url, token), deps());
    const read = await run(client.resource('ui://work/chart.html'));
    expect(read).toEqual({
      uri: 'ui://work/chart.html',
      mimeType: 'text/html;profile=mcp-app',
      text: '<h1>chart</h1>',
      blob: undefined,
      _meta: { ui: { csp: { connectDomains: [], resourceDomains: [] }, permissions: {} } },
    });
    expect(served.seen.authorization).toContain(`Bearer ${token}`);
    const error = await run(Effect.flip(client.resource('ui://work/gone.html')));
    expect(error.kind).toBe('protocol');
    expect(error.serverId).toBe('work');
  });
});

describe('reporting a call that did not reach the server', () => {
  it('hands it to the surface, because a tool result never reaches a screen', async () => {
    const down = await serve(readingFile, 'refuse-call');
    const failures: RemoteMcpError[] = [];
    const offered = await run(
      remoteMcpTools(serverFor('work', down.url, token), {
        ...deps(),
        onCallFailure: error => failures.push(error),
      })
    );
    await run(Effect.flip(only(offered).run(callOf('mcp_work_read-file', '{"path":"/x"}'))));
    expect(failures.map(error => error.kind)).toEqual(['unreachable']);
    expect(failures[0]?.serverId).toBe('work');
  });

  it('hands over a credential the server refused on a call', async () => {
    /* Discovery answers, then the server refuses the call's credential. The
       failure is the connection's, so the surface hears about it; the model
       still gets the failed result. */
    const refused = await serve(readingFile, 'refuse-call-auth');
    const failures: RemoteMcpError[] = [];
    const offered = await run(
      remoteMcpTools(serverFor('work', refused.url, token), {
        ...deps(),
        onCallFailure: error => failures.push(error),
      })
    );
    const failed = await run(
      Effect.flip(only(offered).run(callOf('mcp_work_read-file', '{"path":"/y"}')))
    );
    expect(failures.map(error => error.kind)).toEqual(['unauthorized']);
    expect(String(failed.cause)).toContain('refused');
  });

  it('does not report a call the server itself refused', async () => {
    const refusing = await serve({
      list: [{ name: 'deny', inputSchema: { type: 'object', properties: {} } }],
      call: () => ({ content: [{ type: 'text', text: 'the file is not there' }], isError: true }),
    });
    const failures: RemoteMcpError[] = [];
    const offered = await run(
      remoteMcpTools(serverFor('work', refusing.url, ''), {
        ...deps(),
        onCallFailure: error => failures.push(error),
      })
    );
    await run(Effect.flip(only(offered).run(callOf('mcp_work_deny', '{}'))));
    expect(failures).toEqual([]);
  });
});

describe('explaining a remote failure to the model', () => {
  it('surfaces server messages and falls back for unknown causes', () => {
    const mcpError = new McpError(-32000, 'KiloClaw access requires an active subscription');
    const error = new RemoteMcpErrorClass({ serverId: 'kilo', kind: 'protocol', cause: mcpError });
    expect(explain(error)).toContain('KiloClaw access requires an active subscription');
    const unknown = new RemoteMcpErrorClass({
      serverId: 'kilo',
      kind: 'protocol',
      cause: new Error('internal zod parse failure'),
    });
    expect(explain(unknown)).toBe(
      'The remote server answered something the protocol does not allow.'
    );
  });
});
