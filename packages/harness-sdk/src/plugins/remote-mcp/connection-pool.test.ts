import { describe, expect, it } from 'vitest';
import { remoteMcpClient, type RemoteMcpClientDeps } from './index.js';
import { chartApp, deps, run, serve, serverFor, token } from './remote-mcp-fixture.js';

/**
 * Sequential operations against one server share its initialized MCP session,
 * so the handshake is paid once instead of once per operation.
 */

type FetchInit = Parameters<RemoteMcpClientDeps['fetch']>[1];

const methodOf = (init: FetchInit): string | undefined => {
  const body = init?.body;
  if (typeof body !== 'string') {
    return undefined;
  }
  try {
    const held: unknown = JSON.parse(body);
    if (typeof held !== 'object' || held === null || !('method' in held)) {
      return undefined;
    }
    return typeof held.method === 'string' ? held.method : undefined;
  } catch {
    return undefined;
  }
};

describe('reusing a remote MCP session', () => {
  it('initializes once across sequential discovery, call, and resource operations', async () => {
    const served = await serve(chartApp);
    const methods: string[] = [];
    const base = deps();
    const client = remoteMcpClient(serverFor('work', served.url, token), {
      ...base,
      fetch: async (url, init) => {
        const method = methodOf(init);
        if (method !== undefined) {
          methods.push(method);
        }
        return base.fetch(url, init);
      },
    });
    await run(client.tools);
    await run(client.call('draw-chart', {}));
    await run(client.resource('ui://work/chart.html'));
    expect(methods.filter(method => method === 'initialize')).toHaveLength(1);
    expect(methods.filter(method => method === 'notifications/initialized')).toHaveLength(1);
    expect(methods).toHaveLength(5);
  });
});
