/* eslint-disable typescript-eslint/no-deprecated -- the DOM-free `test-renderer` mounts React trees under vitest (see src/test/renderer.ts) */
import { type ToolDefinition } from '@kilocode/harness-sdk';
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { act } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

import { type RemoteMcpServerState } from './remote-mcp-state';
import { useOfferedTools } from './use-offered-tools';

const h = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  const states: readonly RemoteMcpServerState[] = [
    {
      id: 'alpha',
      name: 'Alpha',
      url: 'https://alpha.example.com/mcp',
      enabled: true,
      status: 'ready',
      toolCount: 1,
      retryable: false,
    },
  ];
  const tool = (name: string): ToolDefinition => ({
    name,
    description: `Runs ${name}`,
    parameters: { type: 'object', properties: {} },
  });
  return {
    listeners,
    states,
    tools: [tool('mcp_alpha_one')] as readonly ToolDefinition[],
    kiloState: { status: 'ready', tools: [] } as const,
    tool,
    emit: () => {
      for (const listener of listeners) {
        listener();
      }
    },
  };
});

vi.mock('./remote-mcp', () => ({
  remoteMcpState: () => h.states,
  remoteServerTools: () => h.tools,
  subscribeRemoteMcp: (listener: () => void) => {
    h.listeners.add(listener);
    return () => {
      h.listeners.delete(listener);
    };
  },
}));
vi.mock('./remote-mcp-store', () => ({
  listRemoteMcpServers: () => [],
  subscribeRemoteMcpServers: () => () => undefined,
}));
vi.mock('./settings-tools-switch', () => ({
  isSettingsToolsEnabled: () => true,
  subscribeSettingsToolsEnabled: () => () => undefined,
}));
vi.mock('./kilo-mcp', () => ({
  kiloMcpState: () => h.kiloState,
  watchKiloMcp: () => () => undefined,
}));
vi.mock('./tools', () => ({
  chatToolsWithMcp: () => h.tools.map(definition => ({ definition })),
}));

type OfferedHook = ReturnType<typeof useOfferedTools>;

function mountOffered(latest: { value: OfferedHook | null }, organizationId?: string) {
  function Harness() {
    latest.value = useOfferedTools(organizationId);
    return null;
  }
  return renderWithProviders(createElement(Harness));
}

describe('offered tools follow the published remote tools snapshot', () => {
  beforeEach(() => {
    h.tools = [h.tool('mcp_alpha_one')];
  });

  afterEach(() => {
    h.listeners.clear();
  });

  it('refreshes when only the published tools change and the server state stays identical', async () => {
    const latest: { value: OfferedHook | null } = { value: null };
    const { unmount } = await mountOffered(latest, 'org');
    expect(latest.value?.map(tool => tool.name)).toEqual(['mcp_alpha_one']);

    act(() => {
      h.tools = [h.tool('mcp_alpha_two')];
      h.emit();
    });

    expect(latest.value?.map(tool => tool.name)).toEqual(['mcp_alpha_two']);
    unmount();
  });
});
