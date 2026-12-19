/* @vitest-environment jsdom */
/* eslint-disable consistent-type-imports, init-declarations, jsx-no-new-object-as-prop, max-expects, max-lines, no-useless-undefined, react/globals, sort-keys, vitest/no-hooks, vitest/prefer-import-in-mock, vitest/require-top-level-describe, jest/no-untyped-mock-factory -- module mocks share mutable fixture state across the hook and view tests */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react';
import { StrictMode } from 'react';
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
  providerMounts: [] as (string | null)[],
  storageKeysRead: [] as string[],
  storageRead: (_key: string): Promise<unknown> => Promise.resolve(undefined),
  storageRemove: (_key: string): Promise<void> => Promise.resolve(),
  storageRemoved: [] as string[],
  storageSet: (_key: string, _value: string): Promise<void> => Promise.resolve(),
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
      return state.storageRemove(key);
    },
    setItem: (key: string, value: string) => {
      state.storageWritten.push({ key, value });
      return state.storageSet(key, value);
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
  loadSidePanelMode: () => Promise.resolve('browser'),
  saveSidePanelMode: () => Promise.resolve(),
}));

vi.mock('./use-org-grant', () => ({
  useOrgGrant: () => ({ grant: null, onAuthorize: () => {}, state: 'ready' }),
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
  AgentsModeSwitch: () => null,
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

const renderStrictOrganizationHook = (): { queryClient: QueryClient; unmount: () => void } => {
  hookResult = undefined;
  const queryClient = createQueryClient();
  const { unmount } = render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <HookProbe />
      </QueryClientProvider>
    </StrictMode>
  );
  return { queryClient, unmount };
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
  state.providerMounts = [];
  state.storageKeysRead = [];
  state.storageRead = () => Promise.resolve(undefined);
  state.storageRemove = () => Promise.resolve();
  state.storageRemoved = [];
  state.storageSet = () => Promise.resolve();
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

  it('shares one pending storage read across a StrictMode replay and reads fresh storage on remount', async () => {
    const stored = Promise.withResolvers<unknown>();
    const organizations = Promise.withResolvers<OrganizationOption[]>();
    state.storageRead = () => stored.promise;
    state.fetchOrganizations = () => organizations.promise;

    const { unmount } = renderStrictOrganizationHook();

    await waitFor(() => {
      expect(state.fetchedTokens.length).toBeGreaterThan(0);
      expect(state.storageKeysRead).toStrictEqual([selectedOrganizationStorageKey]);
    });

    stored.resolve('stale-org');
    await waitFor(() => {
      expect(hookResult?.isHydrated).toBe(true);
    });
    expect(hookResult?.selectedOrganizationId).toBe('stale-org');
    expect(state.storageKeysRead).toStrictEqual([selectedOrganizationStorageKey]);

    organizations.resolve([{ id: 'org-1', name: 'Acme' }]);
    await waitFor(() => {
      expect(hookResult?.selectedOrganizationId).toBe('');
    });
    expect(state.storageRemoved).toStrictEqual([selectedOrganizationStorageKey]);

    unmount();

    const nextStored = Promise.withResolvers<unknown>();
    state.storageRead = () => nextStored.promise;
    state.fetchOrganizations = () => Promise.resolve([{ id: 'org-1', name: 'Acme' }]);
    renderStrictOrganizationHook();

    await waitFor(() => {
      expect(state.storageKeysRead).toStrictEqual([
        selectedOrganizationStorageKey,
        selectedOrganizationStorageKey,
      ]);
    });

    nextStored.resolve('org-1');
    await waitFor(() => {
      expect(hookResult?.isHydrated).toBe(true);
    });
    expect(hookResult?.selectedOrganizationId).toBe('org-1');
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

  it('ignores rejected storage writes and removals while updating selection', async () => {
    const unhandledRejections: unknown[] = [];
    const onUnhandledRejection = (reason: unknown): void => {
      unhandledRejections.push(reason);
    };
    process.on('unhandledRejection', onUnhandledRejection);

    try {
      state.fetchOrganizations = () => Promise.resolve([{ id: 'org-1', name: 'Acme' }]);
      state.storageRead = () => Promise.resolve('org-1');
      state.storageSet = () => Promise.reject(new Error('storage write failed'));
      state.storageRemove = () => Promise.reject(new Error('storage remove failed'));

      renderOrganizationHook();
      await waitFor(() => {
        expect(hookResult?.isHydrated).toBe(true);
      });

      act(() => {
        hookResult?.selectOrganization('org-2');
      });
      expect(hookResult?.selectedOrganizationId).toBe('org-2');

      act(() => {
        hookResult?.selectOrganization('');
      });
      expect(hookResult?.selectedOrganizationId).toBe('');

      // eslint-disable-next-line promise/avoid-new -- flush the macrotask queue so any unhandled rejection is reported
      await new Promise(resolve => {
        setTimeout(resolve, 0);
      });
      expect(unhandledRejections).toStrictEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandledRejection);
    }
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
  it('waits for hydration and mounts only the persisted organization without a personal mount', async () => {
    const stored = Promise.withResolvers<unknown>();
    const organizations = Promise.withResolvers<OrganizationOption[]>();
    state.storageRead = () => stored.promise;
    state.fetchOrganizations = () => organizations.promise;

    renderSignedInView();

    expect(state.storageKeysRead).toStrictEqual([selectedOrganizationStorageKey]);
    expect(state.chatMounts).toStrictEqual([]);
    expect(state.providerMounts).toStrictEqual([]);
    expect(screen.queryByTestId('agent-chat-panel')).toBeNull();

    stored.resolve('org-1');
    await act(async () => {
      await stored.promise;
    });

    await waitFor(() => {
      expect(state.chatMounts).toStrictEqual(['org-1']);
    });
    expect(state.providerMounts).toStrictEqual([]);

    organizations.resolve([{ id: 'org-1', name: 'Acme' }]);

    await waitFor(() => {
      expect(state.headerStates.at(-1)).toStrictEqual({
        optionCount: 1,
        selectedOrganizationId: 'org-1',
      });
    });
    expect(state.chatMounts).toStrictEqual(['org-1']);
    expect(state.providerMounts).toStrictEqual([]);
  });

  it('does not pass a persisted organization to children when the organizations query fails', async () => {
    const stored = Promise.withResolvers<unknown>();
    const organizations = Promise.withResolvers<OrganizationOption[]>();
    state.storageRead = () => stored.promise;
    state.fetchOrganizations = () => organizations.promise;

    renderSignedInView();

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
    });
    expect(state.providerMounts).toStrictEqual([]);
    expect(state.headerStates.at(-1)?.selectedOrganizationId).toBe('');
    expect(state.storageRemoved).toStrictEqual([]);
  });
});
