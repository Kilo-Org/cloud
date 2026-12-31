/* @vitest-environment jsdom */
/* eslint-disable consistent-type-imports, import/max-dependencies, jsx-no-new-object-as-prop, max-expects, max-lines, max-params, no-useless-undefined, react/globals, require-await, sort-keys, vitest/no-hooks, vitest/prefer-import-in-mock, vitest/prefer-lowercase-title, vitest/require-top-level-describe, jest/no-untyped-mock-factory -- view test fixture records mount lifecycles across mode switches */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react';
import { getDefaultStore } from 'jotai';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AccountCredential } from '@/src/shared/account-credential';
import { getOrganizationsQueryKey } from '@/src/shared/side-panel-query-options';
import type { SidePanelMode } from '@/src/shared/side-panel-mode';
import { UTS_TARGETS } from '@/src/shared/uts-target';
import {
  clearPerConversationAtoms,
  conversationHistoryActionsAtom,
  conversationStoreAtom,
  streamingAssistantTextAtomFamily,
} from './agent-chat-atoms';
import { SignedInView } from './auth-views';
import type { OrgGrantState } from './use-org-grant';
import type { ReactNode } from 'react';

interface OrganizationOption {
  id: string;
  name: string;
}

const state = vi.hoisted(() => ({
  agentsModeMounts: 0,
  agentsModeUnmounts: 0,
  chatMounts: 0,
  chatVisible: [] as boolean[],
  fetchedTokens: [] as string[],
  fetchOrganizations: (): Promise<OrganizationOption[]> => Promise.resolve([]),
  headerRenders: 0,
  loadMode: (): Promise<SidePanelMode> => Promise.resolve('browser'),
  orgGrantCalls: [] as (string | null)[],
  orgGrantState: 'ready' as OrgGrantState,
  pendingMemoryMounts: 0,
  pendingWorkflowMounts: 0,
  providerMounts: [] as (string | null)[],
  providerUnmounts: 0,
  savedModes: [] as SidePanelMode[],
  storageRead: (_key: string): Promise<unknown> => Promise.resolve(undefined),
  storageWritten: [] as { key: string; value: string }[],
}));

const selectedOrganizationStorageKey = 'local:kiloSelectedOrganizationId';

vi.mock('#imports', () => ({
  storage: {
    getItem: (key: string) => {
      if (key === selectedOrganizationStorageKey) {
        return state.storageRead(key);
      }
      return Promise.resolve(undefined);
    },
    removeItem: () => Promise.resolve(),
    setItem: (key: string, value: string) => {
      state.storageWritten.push({ key, value });
      return Promise.resolve();
    },
  },
}));

vi.mock('@/src/shared/kilo-api-client', async importOriginal => {
  const actual = await importOriginal<typeof import('@/src/shared/kilo-api-client')>();
  return {
    ...actual,
    fetchKiloOrganizations: (options: { token: string }) => {
      state.fetchedTokens.push(options.token);
      return state.fetchOrganizations();
    },
  };
});

vi.mock('@/src/shared/side-panel-mode', () => ({
  DEFAULT_SIDE_PANEL_MODE: 'browser',
  loadSidePanelMode: () => state.loadMode(),
  saveSidePanelMode: (_storage: unknown, mode: SidePanelMode) => {
    state.savedModes.push(mode);
    return Promise.resolve();
  },
}));

vi.mock('./use-org-grant', async () => {
  const { useEffect: useEffectMock } = await import('react');
  return {
    useOrgGrant: (
      _target: unknown,
      _accountId: string,
      _personalGrantId: string,
      organizationId: string | null,
      active = true
    ) => {
      useEffectMock(() => {
        if (active && organizationId !== null) {
          state.orgGrantCalls.push(organizationId);
        }
      }, [active, organizationId]);
      return { grant: null, onAuthorize: () => {}, state: state.orgGrantState };
    },
  };
});

vi.mock('./auth-shell', () => ({
  Shell: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  ShellHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  SignedInHeaderActions: ({
    beforeSettings,
    organizationOptions,
    onOrganizationChange,
    selectedOrganizationId,
  }: {
    beforeSettings?: ReactNode;
    organizationOptions: OrganizationOption[];
    onOrganizationChange: (id: string) => void;
    selectedOrganizationId: string;
  }) => {
    state.headerRenders += 1;

    return (
      <div>
        {beforeSettings}
        <span data-testid="selected-organization">{selectedOrganizationId}</span>
        {organizationOptions.map(option => (
          <button
            data-testid={`select-${option.id}`}
            key={option.id}
            onClick={() => {
              onOrganizationChange(option.id);
            }}
            type="button"
          >
            {option.name}
          </button>
        ))}
      </div>
    );
  },
}));

vi.mock('./agent-chat-panel', async () => {
  const { useEffect: useEffectMock } = await import('react');
  return {
    AgentChatPanel: ({ isVisible }: { isVisible: boolean }) => {
      useEffectMock(() => {
        state.chatMounts += 1;
      }, []);
      state.chatVisible.push(isVisible);
      return <div data-testid="agent-chat-panel" />;
    },
  };
});

vi.mock('./agents-provider', async () => {
  const { useEffect: useEffectMock } = await import('react');
  return {
    ExtensionAgentsProvider: ({
      children,
      organizationId,
    }: {
      children?: ReactNode;
      organizationId: string | null;
    }) => {
      useEffectMock(() => {
        state.providerMounts.push(organizationId);
        return () => {
          state.providerUnmounts += 1;
        };
      }, [organizationId]);
      return <div data-testid="agents-provider">{children}</div>;
    },
  };
});

vi.mock('./agents-mode', async () => {
  const { useEffect: useEffectMock } = await import('react');
  return {
    AgentsMode: () => {
      useEffectMock(() => {
        state.agentsModeMounts += 1;
        return () => {
          state.agentsModeUnmounts += 1;
        };
      }, []);
      return <div data-testid="agents-mode" />;
    },
  };
});

vi.mock('./agents-mode-switch', () => ({
  AgentsModeSwitch: ({
    onModeChange,
  }: {
    mode: SidePanelMode;
    onModeChange: (mode: SidePanelMode) => void;
  }) => (
    <div>
      <button
        data-testid="mode-agents"
        onClick={() => {
          onModeChange('agents');
        }}
        type="button"
      >
        Agents
      </button>
      <button
        data-testid="mode-browser"
        onClick={() => {
          onModeChange('browser');
        }}
        type="button"
      >
        Browser
      </button>
    </div>
  ),
}));

vi.mock('./pending-memory-save-card', async () => {
  const { useEffect: useEffectMock } = await import('react');
  return {
    PendingMemorySaveCard: () => {
      useEffectMock(() => {
        state.pendingMemoryMounts += 1;
      }, []);
      return null;
    },
  };
});

vi.mock('./pending-workflow-save-card', async () => {
  const { useEffect: useEffectMock } = await import('react');
  return {
    PendingWorkflowSaveCard: () => {
      useEffectMock(() => {
        state.pendingWorkflowMounts += 1;
      }, []);
      return null;
    },
  };
});

const credential: AccountCredential = {
  apiBaseUrl: 'https://app.kilo.test',
  identity: 'account-1',
  tokenFor: () => Promise.resolve('org-token'),
};

const renderSignedInView = (client?: QueryClient) =>
  render(
    <QueryClientProvider
      client={client ?? new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <SignedInView
        auth={{ email: 'user@example.com', identity: 'account-grant' }}
        credential={credential}
        grant={{ grantId: 'grant-1', subject: 'subject-1' }}
        onSignOut={() => {}}
        target={UTS_TARGETS.production}
      />
    </QueryClientProvider>
  );

const flush = async (): Promise<void> => {
  await act(async () => {
    await Promise.resolve();
  });
};

beforeEach(() => {
  state.agentsModeMounts = 0;
  state.agentsModeUnmounts = 0;
  state.chatMounts = 0;
  state.chatVisible = [];
  state.fetchedTokens = [];
  state.fetchOrganizations = () => Promise.resolve([]);
  state.headerRenders = 0;
  state.loadMode = () => Promise.resolve('browser');
  state.orgGrantCalls = [];
  state.orgGrantState = 'ready';
  state.pendingMemoryMounts = 0;
  state.pendingWorkflowMounts = 0;
  state.providerMounts = [];
  state.providerUnmounts = 0;
  state.savedModes = [];
  state.storageRead = () => Promise.resolve(undefined);
  state.storageWritten = [];
  clearPerConversationAtoms();
  getDefaultStore().set(conversationHistoryActionsAtom, {
    onDeleteConversation: () => {},
    onOpenConversation: () => {},
  });
});

describe('SignedInView Agents panel mounting', () => {
  it('does not mount the Agents subtree or check org grants while in Browser mode, including organization switches', async () => {
    state.storageRead = () => Promise.resolve('org-1');
    state.fetchOrganizations = () =>
      Promise.resolve([
        { id: 'org-1', name: 'Acme' },
        { id: 'org-2', name: 'Globex' },
      ]);

    renderSignedInView();

    await waitFor(() => {
      expect(screen.queryByTestId('agent-chat-panel')).not.toBeNull();
      expect(state.fetchedTokens).toStrictEqual(['org-token']);
    });
    await waitFor(() => {
      expect(screen.queryByTestId('select-org-2')).not.toBeNull();
    });
    await flush();

    expect(state.providerMounts).toStrictEqual([]);
    expect(state.agentsModeMounts).toBe(0);
    expect(state.orgGrantCalls).toStrictEqual([]);
    expect(state.storageWritten).toStrictEqual([]);
    expect(screen.queryByTestId('agents-provider')).toBeNull();

    await act(async () => {
      screen.getByTestId('select-org-2').click();
    });
    await flush();

    expect(state.storageWritten).toStrictEqual([
      { key: selectedOrganizationStorageKey, value: 'org-2' },
    ]);
    expect(screen.getByTestId('selected-organization').textContent).toBe('org-2');
    expect(state.providerMounts).toStrictEqual([]);
    expect(state.agentsModeMounts).toBe(0);
    expect(state.orgGrantCalls).toStrictEqual([]);
  });

  it('does not mount mode-dependent subtrees until persisted mode hydration resolves to Agents', async () => {
    const modeHydration = Promise.withResolvers<SidePanelMode>();
    state.loadMode = () => modeHydration.promise;
    state.storageRead = () => Promise.resolve('org-1');
    state.fetchOrganizations = () => Promise.resolve([{ id: 'org-1', name: 'Acme' }]);

    renderSignedInView();

    await waitFor(() => {
      expect(screen.getByTestId('selected-organization').textContent).toBe('org-1');
    });
    await flush();

    expect(state.chatMounts).toBe(0);
    expect(screen.queryByTestId('agent-chat-panel')).toBeNull();
    expect(screen.queryByTestId('agents-provider')).toBeNull();
    expect(state.agentsModeMounts).toBe(0);
    expect(state.orgGrantCalls).toStrictEqual([]);
    expect(state.pendingMemoryMounts).toBe(0);
    expect(state.pendingWorkflowMounts).toBe(0);
    expect(screen.queryByRole('button', { name: 'History' })).toBeNull();

    await act(async () => {
      modeHydration.resolve('agents');
      await modeHydration.promise;
    });

    await waitFor(() => {
      expect(state.providerMounts).toStrictEqual(['org-1']);
      expect(state.agentsModeMounts).toBe(1);
      expect(state.chatMounts).toBe(1);
    });
    expect(state.chatVisible).toContain(false);
    expect(state.chatVisible).not.toContain(true);
    expect(state.pendingMemoryMounts).toBe(0);
    expect(state.pendingWorkflowMounts).toBe(0);
    expect(screen.queryByRole('button', { name: 'History' })).toBeNull();
  });

  it('does not render the History header slot until persisted mode hydration resolves to Browser', async () => {
    const modeHydration = Promise.withResolvers<SidePanelMode>();
    state.loadMode = () => modeHydration.promise;

    renderSignedInView();
    await flush();

    expect(screen.queryByRole('button', { name: 'History' })).toBeNull();
    expect(screen.queryByTestId('agent-chat-panel')).toBeNull();

    await act(async () => {
      modeHydration.resolve('browser');
      await modeHydration.promise;
    });

    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'History' })).not.toBeNull();
      expect(screen.queryByTestId('agent-chat-panel')).not.toBeNull();
    });
    expect(state.chatVisible).toContain(true);
    expect(state.chatVisible).not.toContain(false);
  });

  it('preserves an explicit mode selection made before persisted mode hydration resolves', async () => {
    const modeHydration = Promise.withResolvers<SidePanelMode>();
    state.loadMode = () => modeHydration.promise;

    renderSignedInView();
    await flush();

    await act(async () => {
      screen.getByTestId('mode-agents').click();
    });

    await waitFor(() => {
      expect(state.providerMounts).toStrictEqual([null]);
      expect(state.agentsModeMounts).toBe(1);
      expect(state.chatMounts).toBe(1);
    });
    expect(state.chatVisible).toContain(false);
    expect(state.chatVisible).not.toContain(true);

    await act(async () => {
      modeHydration.resolve('browser');
      await modeHydration.promise;
    });
    await flush();

    expect(state.agentsModeMounts).toBe(1);
    expect(state.providerMounts).toStrictEqual([null]);
    expect(state.chatVisible).toContain(false);
    expect(state.chatVisible).not.toContain(true);
    expect(state.savedModes).toStrictEqual(['agents']);
    expect(screen.queryByTestId('agents-mode')).not.toBeNull();
    expect(screen.queryByRole('button', { name: 'History' })).toBeNull();
  });

  it('waits for organization hydration before mounting a persisted Agents mode', async () => {
    const stored = Promise.withResolvers<unknown>();
    state.loadMode = () => Promise.resolve('agents');
    state.storageRead = () => stored.promise;
    state.fetchOrganizations = () => Promise.resolve([{ id: 'org-1', name: 'Acme' }]);

    renderSignedInView();
    await flush();

    expect(state.providerMounts).toStrictEqual([]);
    expect(state.agentsModeMounts).toBe(0);
    expect(state.orgGrantCalls).toStrictEqual([]);

    stored.resolve('org-1');
    await act(async () => {
      await stored.promise;
    });

    await waitFor(() => {
      expect(state.providerMounts).toStrictEqual(['org-1']);
      expect(state.agentsModeMounts).toBe(1);
    });
    expect(state.orgGrantCalls).toStrictEqual(['org-1']);
    expect(screen.queryByTestId('agents-mode')).not.toBeNull();
  });

  it('preserves the organization authorization prompt when the org grant is not ready', async () => {
    state.loadMode = () => Promise.resolve('agents');
    state.storageRead = () => Promise.resolve('org-1');
    state.orgGrantState = 'missing';
    state.fetchOrganizations = () => Promise.resolve([{ id: 'org-1', name: 'Acme' }]);

    renderSignedInView();

    await waitFor(() => {
      expect(screen.queryByText('Organization repositories need access')).not.toBeNull();
    });
    expect(screen.queryByText('Authorize organization')).not.toBeNull();
    expect(state.orgGrantCalls).toStrictEqual(['org-1']);
    expect(state.providerMounts).toStrictEqual([]);
    expect(screen.queryByTestId('agents-provider')).toBeNull();
  });

  it('unmounts the Agents subtree when switching back to Browser mode while keeping the chat panel mounted', async () => {
    state.loadMode = () => Promise.resolve('agents');
    state.storageRead = () => Promise.resolve(undefined);
    state.fetchOrganizations = () => Promise.resolve([]);

    renderSignedInView();

    await waitFor(() => {
      expect(state.agentsModeMounts).toBe(1);
      expect(state.providerMounts).toStrictEqual([null]);
    });
    const chatMountsBeforeSwitch = state.chatMounts;

    await act(async () => {
      screen.getByTestId('mode-browser').click();
    });
    await flush();

    expect(state.providerUnmounts).toBe(1);
    expect(state.agentsModeUnmounts).toBe(1);
    expect(screen.queryByTestId('agents-provider')).toBeNull();
    expect(screen.queryByTestId('agents-mode')).toBeNull();
    expect(state.chatMounts).toBe(chatMountsBeforeSwitch);
    expect(screen.queryByTestId('agent-chat-panel')).not.toBeNull();
    expect(state.chatVisible.at(-1)).toBe(true);
  });

  it('renders the History header slot without re-rendering on conversation store updates', async () => {
    const store = getDefaultStore();
    store.set(conversationHistoryActionsAtom, {
      onDeleteConversation: () => {},
      onOpenConversation: () => {},
    });
    const modeHydration = Promise.withResolvers<SidePanelMode>();
    const storageHydration = Promise.withResolvers<unknown>();
    state.loadMode = () => modeHydration.promise;
    state.storageRead = () => storageHydration.promise;
    const queryClient = new QueryClient({
      defaultOptions: { queries: { gcTime: Infinity, retry: false, staleTime: Infinity } },
    });
    queryClient.setQueryData(getOrganizationsQueryKey('account-grant'), [
      { id: 'org-1', name: 'Acme' },
    ]);

    const view = renderSignedInView(queryClient);
    await act(async () => {
      storageHydration.resolve('org-1');
      modeHydration.resolve('browser');
      await Promise.all([storageHydration.promise, modeHydration.promise]);
    });

    await waitFor(() => {
      expect(screen.getByTestId('selected-organization').textContent).toBe('org-1');
      expect(screen.queryByTestId('agent-chat-panel')).not.toBeNull();
      expect(screen.queryByRole('button', { name: 'History' })).not.toBeNull();
    });
    expect(state.fetchedTokens).toStrictEqual([]);
    // Drain any pending notification timer before capturing the render baseline.
    await act(async () => {
      // eslint-disable-next-line promise/avoid-new -- flush notification timers before capture
      await new Promise<void>(resolve => {
        setTimeout(resolve, 0);
      });
    });
    const historyButton = screen.getByRole('button', { name: 'History' });
    const { headerRenders } = state;
    const chatRenders = state.chatVisible.length;

    await act(async () => {
      store.set(conversationStoreAtom, {
        activeConversationId: 'conversation-1',
        conversations: [
          {
            events: [{ id: 'user-1', role: 'user', text: 'hi', type: 'message' }],
            id: 'conversation-1',
            title: 'History Conversation',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
        ],
        openConversationIds: ['conversation-1'],
      });
      store.set(streamingAssistantTextAtomFamily('conversation-1'), {
        eventId: 'assistant-1',
        text: 'delta',
      });
    });

    expect({
      chatRenders: state.chatVisible.length,
      headerRenders: state.headerRenders,
      sameHistoryButton: screen.getByRole('button', { name: 'History' }) === historyButton,
    }).toStrictEqual({
      chatRenders,
      headerRenders,
      sameHistoryButton: true,
    });
    view.unmount();
  });
});
