import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { act, TestRenderer } from '@/test/renderer';

import { useOfferedTools } from './use-offered-tools';

const publication = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const states = [] as const;
  const tool = (name: string, description: string) => ({
    name,
    description,
    parameters: { type: 'object', properties: {} },
  });
  const current = {
    tools: [tool('mcp_alpha_old', 'Old definition')],
  };
  return {
    listeners,
    states,
    current,
    tool,
    publishToolsOnlyDefinitions(next: ReturnType<typeof tool>) {
      current.tools = [next];
      for (const listener of listeners) {
        listener();
      }
    },
  };
});

vi.mock('./remote-mcp', () => ({
  remoteMcpState: () => publication.states,
  remoteServerTools: () => publication.current.tools,
  subscribeRemoteMcp: (listener: () => void) => {
    publication.listeners.add(listener);
    return () => {
      publication.listeners.delete(listener);
    };
  },
}));
vi.mock('./remote-mcp-store', () => ({
  listRemoteMcpServers: () => [],
  subscribeRemoteMcpServers: () => () => undefined,
}));
vi.mock('./kilo-mcp', () => {
  const idle = { status: 'idle' };
  return {
    kiloMcpState: () => idle,
    watchKiloMcp: () => () => undefined,
  };
});
vi.mock('./settings-tools-switch', () => ({
  isSettingsToolsEnabled: () => true,
  subscribeSettingsToolsEnabled: () => () => undefined,
}));
vi.mock('./tools', () => ({
  chatToolsWithMcp: () =>
    publication.current.tools.map(definition => ({
      definition,
      run: () => undefined,
    })),
}));

type Offered = ReturnType<typeof useOfferedTools>;

function Probe({ onRender }: { onRender: (offered: Offered) => void }) {
  const offered = useOfferedTools('org-1');
  onRender(offered);
  return createElement('Text', null, offered.map(tool => tool.name).join(','));
}

const renderers: TestRenderer.ReactTestRenderer[] = [];

afterEach(() => {
  act(() => {
    for (const renderer of renderers.splice(0)) {
      renderer.unmount();
    }
  });
  publication.listeners.clear();
  publication.current.tools = [publication.tool('mcp_alpha_old', 'Old definition')];
});

describe('useOfferedTools', () => {
  it('re-renders with updated remote tool definitions when only the tools snapshot changes', () => {
    const renders: Offered[] = [];
    const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
    act(() => {
      ref.current = TestRenderer.create(
        createElement(Probe, {
          onRender: offered => {
            renders.push(offered);
          },
        })
      );
    });
    const renderer = ref.current;
    if (!renderer) {
      throw new Error('hook did not mount');
    }
    renderers.push(renderer);

    expect(renders.at(-1)?.map(tool => tool.name)).toEqual(['mcp_alpha_old']);
    expect(renders.at(-1)?.[0]?.description).toBe('Old definition');

    act(() => {
      publication.publishToolsOnlyDefinitions(publication.tool('mcp_alpha_new', 'New definition'));
    });

    expect(publication.states).toHaveLength(0);
    expect(renders.at(-1)?.map(tool => tool.name)).toEqual(['mcp_alpha_new']);
    expect(renders.at(-1)?.[0]?.description).toBe('New definition');
  });
});
