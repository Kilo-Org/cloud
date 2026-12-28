import { describe, expect, it } from 'vitest';

import {
  discoveryOf,
  type RemoteMcpDiscovery,
  remoteServerStates,
  remoteServerToolsFor,
  remoteServerViewsFor,
} from './remote-mcp-state';
import { server, stateOf, tool, viewTool } from './remote-mcp.test-helpers';

describe('the pure helpers', () => {
  it('merges an enabled server’s tools, named for the server', () => {
    const alpha = server({ id: 'alpha' });
    const discovered = new Map<string, RemoteMcpDiscovery>([
      ['alpha', discoveryOf('alpha', [tool('mcp_alpha_read'), tool('mcp_alpha_write')])],
    ]);

    expect(remoteServerToolsFor([alpha], discovered).map(entry => entry.definition.name)).toEqual([
      'mcp_alpha_read',
      'mcp_alpha_write',
    ]);
    expect(remoteServerStates([alpha], discovered)).toEqual([
      stateOf(alpha, { status: 'ready', toolCount: 2, retryable: false }),
    ]);
  });

  it('contributes nothing from a disabled server, whatever was cached', () => {
    const alpha = server({ id: 'alpha', enabled: false });
    const discovered = new Map<string, RemoteMcpDiscovery>([
      ['alpha', discoveryOf('alpha', [tool('mcp_alpha_read')])],
    ]);

    expect(remoteServerToolsFor([alpha], discovered)).toEqual([]);
    expect(remoteServerStates([alpha], discovered)).toEqual([
      stateOf(alpha, { status: 'idle', toolCount: 0, retryable: false }),
    ]);
  });

  it('keeps two servers’ tools distinct', () => {
    const alpha = server({ id: 'alpha' });
    const beta = server({ id: 'beta' });
    const discovered = new Map<string, RemoteMcpDiscovery>([
      ['alpha', discoveryOf('alpha', [tool('mcp_alpha_read')])],
      ['beta', discoveryOf('beta', [tool('mcp_beta_read')])],
    ]);

    expect(
      remoteServerToolsFor([alpha, beta], discovered).map(entry => entry.definition.name)
    ).toEqual(['mcp_alpha_read', 'mcp_beta_read']);
  });

  it('offers a name two servers share once, from the server stored first', () => {
    const alpha = server({ id: 'alpha' });
    const beta = server({ id: 'beta' });
    const fromAlpha = tool('mcp_shared_read', { serverToolName: 'read-alpha' });
    const fromBeta = tool('mcp_shared_read', { serverToolName: 'read-beta' });
    const discovered = new Map<string, RemoteMcpDiscovery>([
      ['alpha', discoveryOf('alpha', [fromAlpha])],
      ['beta', discoveryOf('beta', [fromBeta])],
    ]);

    const tools = remoteServerToolsFor([alpha, beta], discovered);

    expect(tools.map(entry => entry.definition.name)).toEqual(['mcp_shared_read']);
    expect(tools[0]).toBe(fromAlpha);
  });

  it('keeps the surviving tools in stored order and leaves a server’s other tools alone', () => {
    const alpha = server({ id: 'alpha' });
    const beta = server({ id: 'beta' });
    const discovered = new Map<string, RemoteMcpDiscovery>([
      ['alpha', discoveryOf('alpha', [tool('mcp_alpha_list'), tool('mcp_shared_read')])],
      ['beta', discoveryOf('beta', [tool('mcp_shared_read'), tool('mcp_beta_write')])],
    ]);

    expect(
      remoteServerToolsFor([alpha, beta], discovered).map(entry => entry.definition.name)
    ).toEqual(['mcp_alpha_list', 'mcp_shared_read', 'mcp_beta_write']);
  });

  it('leaves a failed discovery failed and offers none of its tools', () => {
    const alpha = server({ id: 'alpha' });
    const discovered = new Map<string, RemoteMcpDiscovery>([
      ['alpha', { ...discoveryOf('alpha', [tool('mcp_alpha_read')]), outcome: 'failed' }],
    ]);

    expect(remoteServerToolsFor([alpha], discovered)).toEqual([]);
    expect(remoteServerStates([alpha], discovered)).toEqual([
      stateOf(alpha, { status: 'failed', toolCount: 0, retryable: true }),
    ]);
  });

  it('offers no tools or views from a discovery that needs sign-in', () => {
    const alpha = server({ id: 'alpha' });
    const discovered = new Map<string, RemoteMcpDiscovery>([
      [
        'alpha',
        {
          ...discoveryOf('alpha', [
            tool('mcp_alpha_read'),
            viewTool('mcp_alpha_chart', 'chart', 'ui://alpha/chart.html'),
          ]),
          outcome: 'signIn',
        },
      ],
    ]);

    expect(remoteServerToolsFor([alpha], discovered)).toEqual([]);
    expect(remoteServerViewsFor([alpha], discovered).size).toBe(0);
    expect(remoteServerStates([alpha], discovered)).toEqual([
      stateOf(alpha, { status: 'signIn', toolCount: 0, retryable: false }),
    ]);
  });

  it('leaves a server that was never asked idle', () => {
    const alpha = server({ id: 'alpha' });

    expect(remoteServerStates([alpha], new Map())).toEqual([
      stateOf(alpha, { status: 'idle', toolCount: 0, retryable: false }),
    ]);
  });

  it('keeps a view only for the tools that carry one', () => {
    const alpha = server({ id: 'alpha' });
    const beta = server({ id: 'beta', enabled: false });
    const discovered = new Map<string, RemoteMcpDiscovery>([
      [
        'alpha',
        discoveryOf('alpha', [viewTool('mcp_alpha_chart', 'chart', 'ui://alpha/chart.html')]),
      ],
      ['beta', discoveryOf('beta', [viewTool('mcp_beta_chart', 'chart', 'ui://beta/chart.html')])],
    ]);

    expect([...remoteServerViewsFor([alpha, beta], discovered).keys()]).toEqual([
      'mcp_alpha_chart',
    ]);
  });

  it('publishes the view of the server whose tool the model is offered', () => {
    const alpha = server({ id: 'alpha' });
    const beta = server({ id: 'beta' });
    const discovered = new Map<string, RemoteMcpDiscovery>([
      [
        'alpha',
        discoveryOf('alpha', [viewTool('mcp_shared_chart', 'chart', 'ui://alpha/chart.html')]),
      ],
      [
        'beta',
        discoveryOf('beta', [viewTool('mcp_shared_chart', 'chart', 'ui://beta/chart.html')]),
      ],
    ]);

    expect([...remoteServerViewsFor([alpha, beta], discovered)]).toEqual([
      [
        'mcp_shared_chart',
        {
          serverId: 'alpha',
          serverToolName: 'chart',
          resourceUri: 'ui://alpha/chart.html',
        },
      ],
    ]);
  });

  it('publishes no view for a name whose surviving tool carries none', () => {
    const alpha = server({ id: 'alpha' });
    const beta = server({ id: 'beta' });
    const discovered = new Map<string, RemoteMcpDiscovery>([
      ['alpha', discoveryOf('alpha', [tool('mcp_shared_chart', { serverToolName: 'chart' })])],
      [
        'beta',
        discoveryOf('beta', [viewTool('mcp_shared_chart', 'chart', 'ui://beta/chart.html')]),
      ],
    ]);

    expect(remoteServerViewsFor([alpha, beta], discovered).size).toBe(0);
  });

  it('offers a Retry on a server that answered with no tools', () => {
    const alpha = server({ id: 'alpha' });
    const discovered = new Map<string, RemoteMcpDiscovery>([['alpha', discoveryOf('alpha', [])]]);

    expect(remoteServerStates([alpha], discovered)).toEqual([
      stateOf(alpha, { status: 'ready', toolCount: 0, retryable: true }),
    ]);
  });
});
