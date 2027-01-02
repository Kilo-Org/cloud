import { describe, expect, it } from 'vitest';

import {
  discoveryOf,
  type RemoteMcpDiscovery,
  type RemoteMcpPublicationInputs,
  remoteServerStates,
  remoteServerToolsFor,
  remoteServerViewsFor,
  updateRemoteMcpPublication,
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

describe('the publication memoization', () => {
  const inputsOf = (
    servers: ReturnType<typeof server>[],
    discovered: ReadonlyMap<string, RemoteMcpDiscovery>,
    {
      attempts = new Map<string, unknown>(),
      revision = 0,
    }: { attempts?: ReadonlyMap<string, unknown>; revision?: number } = {}
  ): RemoteMcpPublicationInputs => ({ servers, discovered, attempts, revision });

  it('reuses snapshot, tool, name and view identities when nothing changed', () => {
    const alpha = server({ id: 'alpha' });
    const discovered = new Map<string, RemoteMcpDiscovery>([
      [
        'alpha',
        discoveryOf('alpha', [viewTool('mcp_alpha_chart', 'chart', 'ui://alpha/chart.html')]),
      ],
    ]);
    const inputs = inputsOf([alpha], discovered);
    const first = updateRemoteMcpPublication(undefined, inputs);

    expect(first.changed).toBe(true);
    const second = updateRemoteMcpPublication(first.snapshot, inputs);

    expect(second.changed).toBe(false);
    expect(second.snapshot).toBe(first.snapshot);
    expect(second.snapshot.states).toBe(first.snapshot.states);
    expect(second.snapshot.tools).toBe(first.snapshot.tools);
    expect(second.snapshot.toolNames).toBe(first.snapshot.toolNames);
    expect(second.snapshot.views).toBe(first.snapshot.views);
  });

  it('reuses publication identities for a token-only edit of the stored list', () => {
    const alpha = server({ id: 'alpha', auth: { type: 'bearer', token: 'old' } });
    const discovered = new Map<string, RemoteMcpDiscovery>([
      ['alpha', discoveryOf('alpha', [tool('mcp_alpha_read')])],
    ]);
    const attempts = new Map<string, unknown>();
    const first = updateRemoteMcpPublication(
      undefined,
      inputsOf([alpha], discovered, { attempts, revision: 0 })
    );
    const edited = server({ id: 'alpha', auth: { type: 'bearer', token: 'new' } });
    const second = updateRemoteMcpPublication(
      first.snapshot,
      inputsOf([edited], discovered, { attempts, revision: 0 })
    );

    expect(second.changed).toBe(false);
    expect(second.snapshot.states).toBe(first.snapshot.states);
    expect(second.snapshot.tools).toBe(first.snapshot.tools);
    expect(second.snapshot.toolNames).toBe(first.snapshot.toolNames);
    expect(second.snapshot.views).toBe(first.snapshot.views);
  });

  it('publishes a changed server field, order, addition or removal', () => {
    const alpha = server({ id: 'alpha' });
    const beta = server({ id: 'beta' });
    const discovered = new Map<string, RemoteMcpDiscovery>([
      ['alpha', discoveryOf('alpha', [tool('mcp_alpha_read')])],
      ['beta', discoveryOf('beta', [tool('mcp_beta_read')])],
    ]);
    const attempts = new Map<string, unknown>();
    let current = updateRemoteMcpPublication(
      undefined,
      inputsOf([alpha, beta], discovered, { attempts, revision: 0 })
    );

    const renamed = updateRemoteMcpPublication(
      current.snapshot,
      inputsOf([{ ...alpha, name: 'Renamed' }, beta], discovered, { attempts, revision: 0 })
    );
    expect(renamed.changed).toBe(true);
    expect(renamed.snapshot.states[0]?.name).toBe('Renamed');
    expect(renamed.snapshot.tools).toBe(current.snapshot.tools);

    current = renamed;
    const reordered = updateRemoteMcpPublication(
      current.snapshot,
      inputsOf([beta, { ...alpha, name: 'Renamed' }], discovered, { attempts, revision: 0 })
    );
    expect(reordered.changed).toBe(true);
    expect(reordered.snapshot.toolNames).toEqual(['mcp_beta_read', 'mcp_alpha_read']);

    current = reordered;
    const removed = updateRemoteMcpPublication(
      current.snapshot,
      inputsOf([beta], discovered, { attempts, revision: 0 })
    );
    expect(removed.changed).toBe(true);
    expect(removed.snapshot.states.map(state => state.id)).toEqual(['beta']);
    expect(removed.snapshot.toolNames).toEqual(['mcp_beta_read']);
  });

  it('shows connecting during an attempt and returns to idle when it ends', () => {
    const alpha = server({ id: 'alpha' });
    const discovered = new Map<string, RemoteMcpDiscovery>();
    const attempts = new Map<string, unknown>();
    const first = updateRemoteMcpPublication(
      undefined,
      inputsOf([alpha], discovered, { attempts, revision: 0 })
    );
    expect(first.snapshot.states[0]?.status).toBe('idle');

    attempts.set('alpha', { generation: 0, config: 'x' });
    const connecting = updateRemoteMcpPublication(
      first.snapshot,
      inputsOf([alpha], discovered, { attempts, revision: 1 })
    );
    expect(connecting.changed).toBe(true);
    expect(connecting.snapshot.states[0]?.status).toBe('connecting');

    attempts.delete('alpha');
    const idle = updateRemoteMcpPublication(
      connecting.snapshot,
      inputsOf([alpha], discovered, { attempts, revision: 2 })
    );
    expect(idle.changed).toBe(true);
    expect(idle.snapshot.states[0]?.status).toBe('idle');
  });

  it('updates tools, names and views only when the discovery changes', () => {
    const alpha = server({ id: 'alpha' });
    const attempts = new Map<string, unknown>();
    const empty = new Map<string, RemoteMcpDiscovery>();
    const idle = updateRemoteMcpPublication(
      undefined,
      inputsOf([alpha], empty, { attempts, revision: 0 })
    );

    const ready = new Map<string, RemoteMcpDiscovery>([
      [
        'alpha',
        discoveryOf('alpha', [viewTool('mcp_alpha_chart', 'chart', 'ui://alpha/chart.html')]),
      ],
    ]);
    const discovered = updateRemoteMcpPublication(
      idle.snapshot,
      inputsOf([alpha], ready, { attempts, revision: 1 })
    );
    expect(discovered.changed).toBe(true);
    expect(discovered.snapshot.toolNames).toEqual(['mcp_alpha_chart']);
    expect(discovered.snapshot.views.get('mcp_alpha_chart')?.serverId).toBe('alpha');
    expect(discovered.snapshot.states[0]).toEqual(
      stateOf(alpha, { status: 'ready', toolCount: 1, retryable: false })
    );
  });
});
