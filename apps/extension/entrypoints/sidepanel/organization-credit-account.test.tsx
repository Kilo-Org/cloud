/* @vitest-environment jsdom */
/* eslint-disable consistent-type-imports, init-declarations, jsx-no-new-object-as-prop, max-expects, max-lines, no-useless-undefined, react/globals, sort-keys, vitest/no-hooks, vitest/prefer-import-in-mock, vitest/require-top-level-describe, jest/no-untyped-mock-factory -- module mocks share mutable fixture state across the hook and view tests */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AccountCredential } from '@/src/shared/account-credential';
import { UTS_TARGETS } from '@/src/shared/uts-target';
import { SignedInView } from './auth-views';
import { useOrganizationCreditAccount } from './organization-credit-account';
import type { ReactNode } from 'react';

interface OrganizationOption {
  id: string;
  name: string;
}

const state = vi.hoisted(() => ({
  chatMounts: [] as (string | undefined)[],
  fetchedTokens: [] as string[],
  fetchOrganizations: (): Promise<OrganizationOption[]> => Promise.resolve([]),
  headerStates: [] as { optionCount: number; selectedOrganizationId: string }[],
  orgGrantCalls: 0,
  providerMounts: [] as (string | null)[],
  sidePanelMode: 'browser' as 'agents' | 'browser',
  storageKeysRead: [] as string[],
  storageRead: (_key: string): Promise<unknown> => Promise.resolve(undefined),
  storageRemoved: [] as string[],
  storageWritten: [] as { key: string; value: string }[],
}));

const selectedOrganizationStorageKey = 'local:kiloSelectedOrganizationId';

vi.mock('#imports', () => ({
  storage: {
    getItem: (key: string) => {
      state.storageKeysRead.push(key);
      return state.storageRead(key);
    },
    removeItem: (key: string) => {
      state.storageRemoved.push(key);
      return Promise.resolve();
    },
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
  loadSidePanelMode: () => Promise.resolve(state.sidePanelMode),
  saveSidePanelMode: () => Promise.resolve(),
}));

vi.mock('./use-org-grant', () => ({
  useOrgGrant: () => {
    state.orgGrantCalls += 1;
    return { grant: null, onAuthorize: () => {}, state: 'ready' };
  },
}));

vi.mock('./auth-shell', () => ({
  Shell: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  ShellHeader: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  SignedInHeaderActions: ({
    organizationOptions,
    selectedOrganizationId,
  }: {
    organizationOptions: OrganizationOption[];
    selectedOrganizationId: string;
  }) => {
    state.headerStates.push({
      optionCount: organizationOptions.length,
      selectedOrganizationId,
    });
    return null;
  },
}));

vi.mock('./agent-chat-panel', async () => {
  const { useEffect } = await import('react');
  return {
    AgentChatPanel: ({ organizationId }: { organizationId?: string }) => {
      useEffect(() => {
        state.chatMounts.push(organizationId);
      }, [organizationId]);
      return <div data-testid="agent-chat-panel" />;
    },
  };
});

vi.mock('./agents-provider', async () => {
  const { useEffect } = await import('react');
  return {
    ExtensionAgentsProvider: ({
      children,
      organizationId,
    }: {
      children?: ReactNode;
      organizationId: string | null;
    }) => {
      useEffect(() => {
        state.providerMounts.push(organizationId);
      }, [organizationId]);
      return <div data-testid="agents-provider">{children}</div>;
    },
  };
});

vi.mock('./agents-mode', () => ({
  AgentsMode: () => <div data-testid="agents-mode" />,
}));

vi.mock('./agents-mode-switch', () => ({
  AgentsModeSwitch: ({
    mode,
    onModeChange,
  }: {
    mode: 'agents' | 'browser';
    onModeChange: (mode: 'agents' | 'browser') => void;
  }) => (
    <div>
      <button
        data-testid="switch-browser"
        disabled={mode === 'browser'}
        onClick={() => {
          onModeChange('browser');
        }}
        type="button"
      />
      <button
        data-testid="switch-agents"
        disabled={mode === 'agents'}
        onClick={() => {
          onModeChange('agents');
        }}
        type="button"
      />
    </div>
  ),
}));

vi.mock('./pending-memory-save-card', () => ({
  PendingMemorySaveCard: () => null,
}));

vi.mock('./pending-workflow-save-card', () => ({
  PendingWorkflowSaveCard: () => null,
}));

const credential: AccountCredential = {
  apiBaseUrl: 'https://app.kilo.test',
  identity: 'account-1',
  tokenFor: () => Promise.resolve('org-token'),
};

let hookResult: ReturnType<typeof useOrganizationCreditAccount> | undefined;

const HookProbe = () => {
  hookResult = useOrganizationCreditAccount(credential, 'token-1');
  return null;
};

const createQueryClient = (): QueryClient =>
  new QueryClient({ defaultOptions: { queries: { gcTime: Infinity, retry: false } } });

const renderOrganizationHook = (): QueryClient => {
  hookResult = undefined;
  const queryClient = createQueryClient();
  render(
    <QueryClientProvider client={queryClient}>
      <HookProbe />
    </QueryClientProvider>
  );
  return queryClient;
};

const renderSignedInView = (): void => {
  render(
    <QueryClientProvider client={createQueryClient()}>
      <SignedInView
        auth={{ email: 'user@example.com', identity: 'account-grant' }}
        credential={credential}
        grant={{ grantId: 'grant-1', subject: 'subject-1' }}
        onSignOut={() => {}}
        target={UTS_TARGETS.production}
      />
    </QueryClientProvider>
  );
};

beforeEach(() => {
  state.chatMounts = [];
  state.fetchedTokens = [];
  state.fetchOrganizations = () => Promise.resolve([]);
  state.headerStates = [];
  state.orgGrantCalls = 0;
  state.providerMounts = [];
  state.sidePanelMode = 'browser';
  state.storageKeysRead = [];
  state.storageRead = () => Promise.resolve(undefined);
  state.storageRemoved = [];
  state.storageWritten = [];
  hookResult = undefined;
});

describe('organization credit account hook', () => {
  it('hydrates the stored organization in parallel with the organizations query and reads storage once', async () => {
    const stored = Promise.withResolvers<unknown>();
    const organizations = Promise.withResolvers<OrganizationOption[]>();
    state.storageRead = () => stored.promise;
    state.fetchOrganizations = () => organizations.promise;

    renderOrganizationHook();

    await waitFor(() => {
      expect(state.storageKeysRead).toStrictEqual([selectedOrganizationStorageKey]);
      expect(state.fetchedTokens).toStrictEqual(['org-token']);
    });

    stored.resolve('org-1');

    await waitFor(() => {
      expect(hookResult?.isHydrated).toBe(true);
    });
    expect(hookResult?.selectedOrganizationId).toBe('org-1');
    expect(hookResult?.organizationOptions).toStrictEqual([]);

    organizations.resolve([{ id: 'org-1', name: 'Acme' }]);

    await waitFor(() => {
      expect(hookResult?.organizationOptions).toStrictEqual([{ id: 'org-1', name: 'Acme' }]);
    });
    expect(hookResult?.selectedOrganizationId).toBe('org-1');
    expect(state.storageKeysRead).toStrictEqual([selectedOrganizationStorageKey]);
    expect(state.storageRemoved).toStrictEqual([]);
  });

  it('clears a stale persisted organization and removes it from storage once organizations resolve', async () => {
    const stored = Promise.withResolvers<unknown>();
    const organizations = Promise.withResolvers<OrganizationOption[]>();
    state.storageRead = () => stored.promise;
    state.fetchOrganizations = () => organizations.promise;

    renderOrganizationHook();

    await waitFor(() => {
      expect(state.storageKeysRead).toStrictEqual([selectedOrganizationStorageKey]);
    });
    stored.resolve('stale-org');

    await waitFor(() => {
      expect(hookResult?.isHydrated).toBe(true);
    });
    expect(hookResult?.selectedOrganizationId).toBe('stale-org');

    organizations.resolve([{ id: 'org-1', name: 'Acme' }]);

    await waitFor(() => {
      expect(hookResult?.selectedOrganizationId).toBe('');
    });
    expect(state.storageRemoved).toStrictEqual([selectedOrganizationStorageKey]);
    expect(state.storageKeysRead).toStrictEqual([selectedOrganizationStorageKey]);
  });

  it('reconciles after hydration when organizations resolve before storage', async () => {
    const stored = Promise.withResolvers<unknown>();
    const organizations = Promise.withResolvers<OrganizationOption[]>();
    state.storageRead = () => stored.promise;
    state.fetchOrganizations = () => organizations.promise;

    renderOrganizationHook();

    await waitFor(() => {
      expect(state.fetchedTokens).toStrictEqual(['org-token']);
      expect(state.storageKeysRead).toStrictEqual([selectedOrganizationStorageKey]);
    });

    organizations.resolve([{ id: 'org-1', name: 'Acme' }]);

    await waitFor(() => {
      expect(hookResult?.organizationOptions).toStrictEqual([{ id: 'org-1', name: 'Acme' }]);
    });
    expect(hookResult?.isHydrated).toBe(false);
    expect(hookResult?.selectedOrganizationId).toBe('');

    stored.resolve('stale-org');

    await waitFor(() => {
      expect(hookResult?.isHydrated).toBe(true);
      expect(hookResult?.selectedOrganizationId).toBe('');
    });
    expect(state.storageRemoved).toStrictEqual([selectedOrganizationStorageKey]);
  });

  it('keeps an explicit selection made while storage hydration is still in flight', async () => {
    const stored = Promise.withResolvers<unknown>();
    const organizations = Promise.withResolvers<OrganizationOption[]>();
    state.storageRead = () => stored.promise;
    state.fetchOrganizations = () => organizations.promise;

    renderOrganizationHook();

    await waitFor(() => {
      expect(state.storageKeysRead).toStrictEqual([selectedOrganizationStorageKey]);
    });

    act(() => {
      hookResult?.selectOrganization('org-2');
    });

    expect(hookResult?.isHydrated).toBe(true);
    expect(hookResult?.selectedOrganizationId).toBe('org-2');
    expect(state.storageWritten).toStrictEqual([
      { key: selectedOrganizationStorageKey, value: 'org-2' },
    ]);

    stored.resolve('org-1');
    await act(async () => {
      await stored.promise;
    });
    expect(hookResult?.selectedOrganizationId).toBe('org-2');

    organizations.resolve([
      { id: 'org-1', name: 'One' },
      { id: 'org-2', name: 'Two' },
    ]);

    await waitFor(() => {
      expect(hookResult?.organizationOptions).toHaveLength(2);
    });
    expect(hookResult?.selectedOrganizationId).toBe('org-2');
    expect(state.storageRemoved).toStrictEqual([]);
  });

  it('keeps an explicit selection made while organizations are still in flight', async () => {
    const organizations = Promise.withResolvers<OrganizationOption[]>();
    state.storageRead = () => Promise.resolve('org-1');
    state.fetchOrganizations = () => organizations.promise;

    renderOrganizationHook();

    await waitFor(() => {
      expect(hookResult?.isHydrated).toBe(true);
    });
    expect(hookResult?.selectedOrganizationId).toBe('org-1');

    act(() => {
      hookResult?.selectOrganization('org-2');
    });

    organizations.resolve([
      { id: 'org-1', name: 'One' },
      { id: 'org-2', name: 'Two' },
    ]);

    await waitFor(() => {
      expect(hookResult?.organizationOptions).toHaveLength(2);
    });
    expect(hookResult?.selectedOrganizationId).toBe('org-2');
    expect(state.storageRemoved).toStrictEqual([]);
  });

  it('falls back to personal selection when reading storage rejects without removing persisted data', async () => {
    const organizations = Promise.withResolvers<OrganizationOption[]>();
    state.storageRead = () => Promise.reject(new Error('storage unavailable'));
    state.fetchOrganizations = () => organizations.promise;

    renderOrganizationHook();

    await waitFor(() => {
      expect(hookResult?.isHydrated).toBe(true);
    });
    expect(hookResult?.selectedOrganizationId).toBe('');
    expect(hookResult?.organizationOptions).toStrictEqual([]);
    expect(state.storageKeysRead).toStrictEqual([selectedOrganizationStorageKey]);
    organizations.resolve([{ id: 'org-1', name: 'Acme' }]);
    await waitFor(() => {
      expect(hookResult?.organizationOptions).toStrictEqual([{ id: 'org-1', name: 'Acme' }]);
    });
    expect(hookResult?.selectedOrganizationId).toBe('');
    expect(state.storageRemoved).toStrictEqual([]);
  });

  it('falls back to personal selection when the organizations query fails without removing persisted data', async () => {
    const stored = Promise.withResolvers<unknown>();
    const organizations = Promise.withResolvers<OrganizationOption[]>();
    state.storageRead = () => stored.promise;
    state.fetchOrganizations = () => organizations.promise;

    renderOrganizationHook();

    organizations.reject(new Error('organizations unavailable'));
    await waitFor(() => {
      expect(state.fetchedTokens).toStrictEqual(['org-token']);
    });
    stored.resolve('stale-org');

    await waitFor(() => {
      expect(hookResult?.isHydrated).toBe(true);
    });
    expect(hookResult?.selectedOrganizationId).toBe('');
    expect(hookResult?.organizationOptions).toStrictEqual([]);
    expect(state.storageRemoved).toStrictEqual([]);
  });

  it('keeps the persisted organization when a failed organizations query later succeeds', async () => {
    const stored = Promise.withResolvers<unknown>();
    state.storageRead = () => stored.promise;
    state.fetchOrganizations = () => Promise.reject(new Error('organizations unavailable'));

    const queryClient = renderOrganizationHook();

    await waitFor(() => {
      expect(state.fetchedTokens).toStrictEqual(['org-token']);
    });
    stored.resolve('org-1');

    await waitFor(() => {
      expect(hookResult?.isHydrated).toBe(true);
      expect(hookResult?.selectedOrganizationId).toBe('');
    });

    state.fetchOrganizations = () => Promise.resolve([{ id: 'org-1', name: 'Acme' }]);
    await act(async () => {
      await queryClient.refetchQueries();
    });

    await waitFor(() => {
      expect(hookResult?.organizationOptions).toStrictEqual([{ id: 'org-1', name: 'Acme' }]);
    });
    expect(hookResult?.selectedOrganizationId).toBe('org-1');
    expect(state.storageRemoved).toStrictEqual([]);
  });
});

describe('signed-in view organization hydration', () => {
  it('does not mount agents or check grants in browser mode until switching to agents mode', async () => {
    renderSignedInView();

    await waitFor(() => {
      expect(state.chatMounts).toStrictEqual([undefined]);
    });
    expect(state.providerMounts).toStrictEqual([]);
    expect(state.orgGrantCalls).toBe(0);
    expect(screen.queryByTestId('agents-mode')).toBeNull();
    expect(screen.queryByTestId('agents-provider')).toBeNull();

    act(() => {
      screen.getByTestId('switch-agents').click();
    });

    await waitFor(() => {
      expect(state.providerMounts).toStrictEqual([null]);
      expect(state.orgGrantCalls).toBe(1);
    });
    expect(screen.getByTestId('agents-mode')).not.toBeNull();

    act(() => {
      screen.getByTestId('switch-browser').click();
    });

    await waitFor(() => {
      expect(screen.queryByTestId('agents-mode')).toBeNull();
    });
    expect(screen.queryByTestId('agents-provider')).toBeNull();
    expect(state.providerMounts).toStrictEqual([null]);
  });

  it('waits for hydration after switching to agents mode and mounts only the persisted organization', async () => {
    const stored = Promise.withResolvers<unknown>();
    const organizations = Promise.withResolvers<OrganizationOption[]>();
    state.storageRead = () => stored.promise;
    state.fetchOrganizations = () => organizations.promise;

    renderSignedInView();

    expect(state.storageKeysRead).toStrictEqual([selectedOrganizationStorageKey]);
    expect(state.chatMounts).toStrictEqual([]);
    expect(state.providerMounts).toStrictEqual([]);
    expect(state.orgGrantCalls).toBe(0);
    expect(screen.queryByTestId('agent-chat-panel')).toBeNull();

    act(() => {
      screen.getByTestId('switch-agents').click();
    });
    expect(state.providerMounts).toStrictEqual([]);
    expect(state.orgGrantCalls).toBe(0);

    stored.resolve('org-1');
    await act(async () => {
      await stored.promise;
    });

    await waitFor(() => {
      expect(state.chatMounts).toStrictEqual(['org-1']);
      expect(state.providerMounts).toStrictEqual(['org-1']);
      expect(state.orgGrantCalls).toBe(1);
    });

    organizations.resolve([{ id: 'org-1', name: 'Acme' }]);

    await waitFor(() => {
      expect(state.headerStates.at(-1)).toStrictEqual({
        optionCount: 1,
        selectedOrganizationId: 'org-1',
      });
    });
    expect(state.chatMounts).toStrictEqual(['org-1']);
    expect(state.providerMounts).toStrictEqual(['org-1']);
  });

  it('waits for organization hydration before mounting a persisted agents mode', async () => {
    const stored = Promise.withResolvers<unknown>();
    const organizations = Promise.withResolvers<OrganizationOption[]>();
    state.sidePanelMode = 'agents';
    state.storageRead = () => stored.promise;
    state.fetchOrganizations = () => organizations.promise;

    renderSignedInView();

    await waitFor(() => {
      expect(screen.getByTestId('switch-agents')).toHaveProperty('disabled', true);
    });
    expect(state.providerMounts).toStrictEqual([]);
    expect(state.orgGrantCalls).toBe(0);

    stored.resolve('org-1');
    await act(async () => {
      await stored.promise;
    });

    await waitFor(() => {
      expect(state.providerMounts).toStrictEqual(['org-1']);
      expect(state.orgGrantCalls).toBe(1);
    });
    organizations.resolve([{ id: 'org-1', name: 'Acme' }]);
  });

  it('does not pass a persisted organization to children when the organizations query fails', async () => {
    const stored = Promise.withResolvers<unknown>();
    const organizations = Promise.withResolvers<OrganizationOption[]>();
    state.storageRead = () => stored.promise;
    state.fetchOrganizations = () => organizations.promise;

    renderSignedInView();

    act(() => {
      screen.getByTestId('switch-agents').click();
    });

    organizations.reject(new Error('organizations unavailable'));
    await waitFor(() => {
      expect(state.fetchedTokens).toStrictEqual(['org-token']);
    });
    stored.resolve('stale-org');
    await act(async () => {
      await stored.promise;
    });

    await waitFor(() => {
      expect(state.chatMounts).toStrictEqual([undefined]);
      expect(state.providerMounts).toStrictEqual([null]);
    });
    expect(state.headerStates.at(-1)?.selectedOrganizationId).toBe('');
    expect(state.storageRemoved).toStrictEqual([]);
  });
});
