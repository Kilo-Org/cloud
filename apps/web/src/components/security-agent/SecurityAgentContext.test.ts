import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { createRequire } from 'node:module';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  canViewSecurityAgentAuditReport,
  getSecurityAgentActiveCommandState,
  getSecurityAgentCommandGitHubError,
  getSecurityAgentCommandStatusBatches,
  getUnprocessedTerminalSecurityAgentCommands,
  mergeSecurityAgentActiveCommands,
  refetchConfigOnConflictError,
  SecurityAgentProvider,
  selectSecurityAgentRouteQueryScope,
  shouldPollSecurityAgentCommandStatuses,
  shouldRunSecurityAgentCommandSuccessCallback,
  useSecurityAgent,
  type SecurityAgentCommand,
} from './SecurityAgentContext';
import { getSecurityAgentHelpContent, getSecurityAgentNavItems } from './SecurityAgentLayout';
import {
  SECURITY_AGENT_ROUTES,
  getSecurityAgentRoutePath,
  matchSecurityAgentRoute,
  matchSecurityAgentRouteRemainder,
  type SecurityAgentRouteKey,
} from './security-agent-setup-state';
import {
  buildSecurityConfigSavePayload,
  buildSecurityConfigFormState,
  type SecurityConfigSavePayload,
} from './security-config-types';

(globalThis as typeof globalThis & { React: typeof React }).React = React;

function createTrpcProcedure(path: string[]): unknown {
  return new Proxy(
    {},
    {
      get(_target, property) {
        if (property === 'queryKey') return (input?: unknown) => [...path, input];
        if (property === 'queryOptions') {
          return (input?: unknown) => ({ queryKey: [...path, input] });
        }
        if (property === 'mutationOptions') {
          return (options?: Record<string, unknown>) => ({ ...options, mutationKey: path });
        }
        return createTrpcProcedure([...path, String(property)]);
      },
    }
  );
}

const mockTrpc = createTrpcProcedure([]);
let mockPathname: string | null = '/organizations/org-1/security-agent/findings';
let mockPermissionData: Record<string, unknown> | undefined = {
  hasIntegration: true,
  hasPermissions: true,
  integrationId: 'integration-1',
};
let mockConfigData: Record<string, unknown> | undefined = {
  hasConfig: true,
  isEnabled: true,
};
let mockActiveCommands: SecurityAgentCommand[] = [];
let mockPolledCommands: SecurityAgentCommand[] = [];
let mockRepositoriesLoading = false;
const mockRefetch = jest.fn(async () => undefined);
const mockUseQuery = jest.fn(
  (options: { queryKey?: unknown[]; enabled?: boolean; refetchInterval?: unknown }) => {
    const queryKey = options.queryKey ?? [];
    const stringParts = queryKey.filter((part): part is string => typeof part === 'string');
    const procedureName = stringParts[stringParts.length - 1];
    return {
      data:
        procedureName === 'listActiveCommands'
          ? mockActiveCommands.map(activeCommand => ({ ...activeCommand }))
          : procedureName === 'getPermissionStatus'
            ? mockPermissionData
            : procedureName === 'getConfig'
              ? mockConfigData
              : undefined,
      error: null,
      isLoading: procedureName === 'getRepositories' ? mockRepositoriesLoading : false,
      isFetching: false,
      refetch: mockRefetch,
      options,
    };
  }
);

type MockQueriesOptions = {
  queries: Array<{ queryKey?: unknown[]; refetchInterval?: unknown }>;
  combine?: (results: Array<{ data?: SecurityAgentCommand[] }>) => unknown;
};
const mockUseQueries = jest.fn((options: MockQueriesOptions) => {
  const results: Array<{ data?: SecurityAgentCommand[] }> = options.queries.map(() => ({
    data: mockPolledCommands.length > 0 ? mockPolledCommands : undefined,
  }));
  return options.combine ? options.combine(results) : results;
});
const mockMutationResult = { mutate: jest.fn(), isPending: false };
const mockMutationOptions: Array<{ path: string[]; options: Record<string, unknown> }> = [];
const mockQueryClient = {
  invalidateQueries: jest.fn(async (_filters?: { queryKey?: unknown }) => undefined),
};

jest.mock('next/navigation', () => ({
  usePathname: () => mockPathname,
}));

jest.mock('sonner', () => ({
  toast: { success: jest.fn(), error: jest.fn(), info: jest.fn(), warning: jest.fn() },
}));

jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => mockTrpc,
}));

jest.mock('@tanstack/react-query', () => ({
  useQuery: (options: { queryKey?: unknown[] }) => mockUseQuery(options),
  useMutation: (options: Record<string, unknown>) => {
    const mutationKey = options.mutationKey;
    if (Array.isArray(mutationKey)) {
      mockMutationOptions.push({ path: mutationKey.map(String), options });
    }
    return mockMutationResult;
  },
  useQueries: (options: MockQueriesOptions) => mockUseQueries(options),
  useQueryClient: () => mockQueryClient,
}));

function command(overrides: Partial<SecurityAgentCommand>): SecurityAgentCommand {
  return {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    commandType: 'sync',
    findingId: null,
    status: 'accepted',
    resultCode: null,
    lastErrorRedacted: null,
    ...overrides,
  };
}

describe('Security Agent help content', () => {
  const personalBasePath = '/security-agent';
  const organizationBasePath = '/organizations/org-1/security-agent';

  it.each([
    [personalBasePath, 'Dashboard help', '#use-the-dashboard'],
    [`${personalBasePath}/findings`, 'Findings help', '#browse-findings'],
    [`${personalBasePath}/audit-report`, 'Audit report help', '#audit-reports'],
    [`${personalBasePath}/config`, 'Settings help', '#configure-security-agent'],
  ])('matches personal route %s to its page help', (pathname, title, docsAnchor) => {
    const content = getSecurityAgentHelpContent(pathname, personalBasePath);

    expect(content.title).toBe(title);
    expect(content.docsUrl).toContain(docsAnchor);
  });

  it.each([
    [organizationBasePath, 'Dashboard help'],
    [`${organizationBasePath}/findings`, 'Findings help'],
    [`${organizationBasePath}/audit-report`, 'Audit report help'],
    [`${organizationBasePath}/config`, 'Settings help'],
  ])('matches organization route %s to its page help', (pathname, title) => {
    expect(getSecurityAgentHelpContent(pathname, organizationBasePath).title).toBe(title);
  });

  it('uses overview help outside known Security Agent routes', () => {
    expect(getSecurityAgentHelpContent('/security-agent/unknown', personalBasePath).title).toBe(
      'Security Agent help'
    );
    expect(getSecurityAgentHelpContent('/another-page', personalBasePath).title).toBe(
      'Security Agent help'
    );
  });

  it('keeps the route table, paths, help, navigation, and query scope aligned', () => {
    const basePath = '/security-agent';
    const expected: Record<
      SecurityAgentRouteKey,
      {
        segment: string;
        helpTitle: string;
        queryScope: { shouldQueryRepositories: boolean; shouldQueryActiveCommands: boolean };
      }
    > = {
      dashboard: {
        segment: '',
        helpTitle: 'Dashboard help',
        queryScope: { shouldQueryRepositories: true, shouldQueryActiveCommands: true },
      },
      findings: {
        segment: 'findings',
        helpTitle: 'Findings help',
        queryScope: { shouldQueryRepositories: true, shouldQueryActiveCommands: true },
      },
      auditReport: {
        segment: 'audit-report',
        helpTitle: 'Audit report help',
        queryScope: { shouldQueryRepositories: false, shouldQueryActiveCommands: false },
      },
      config: {
        segment: 'config',
        helpTitle: 'Settings help',
        queryScope: { shouldQueryRepositories: true, shouldQueryActiveCommands: false },
      },
    };
    const routeKeys = Object.keys(expected) as SecurityAgentRouteKey[];
    expect(Object.keys(SECURITY_AGENT_ROUTES).sort()).toEqual([...routeKeys].sort());

    for (const route of routeKeys) {
      const { segment, helpTitle, queryScope } = expected[route];
      const path = segment === '' ? basePath : `${basePath}/${segment}`;

      expect(SECURITY_AGENT_ROUTES[route].segment).toBe(segment);
      expect(getSecurityAgentRoutePath(basePath, route)).toBe(path);
      expect(matchSecurityAgentRoute(path, basePath)).toBe(route);
      expect(getSecurityAgentHelpContent(path, basePath).title).toBe(helpTitle);
      expect(
        getSecurityAgentNavItems({ basePath, showSetupOnly: false, isEnabled: true }).some(
          item => item.href === path
        )
      ).toBe(true);
      expect(
        selectSecurityAgentRouteQueryScope({
          isOrg: false,
          organizationId: undefined,
          hasIntegration: true,
          isLoadingPermission: false,
          isLoadingConfig: false,
          permissionError: null,
          configError: null,
          isEnabled: true,
          hasConfig: true,
          pathname: path,
        })
      ).toEqual(queryScope);
    }
  });

  it('matches only exact route segments and avoids prototype keys', () => {
    const basePath = '/security-agent';

    expect(matchSecurityAgentRoute(basePath, basePath)).toBe('dashboard');
    expect(matchSecurityAgentRoute(`${basePath}/`, basePath)).toBe('dashboard');
    expect(matchSecurityAgentRouteRemainder([])).toBe('dashboard');
    expect(matchSecurityAgentRouteRemainder([''])).toBe('dashboard');
    expect(matchSecurityAgentRoute(`${basePath}/findings/finding-1`, basePath)).toBe('findings');
    expect(matchSecurityAgentRoute(`${basePath}/audit-report/2026`, basePath)).toBe('auditReport');
    expect(matchSecurityAgentRoute(`${basePath}/config/repositories`, basePath)).toBe('config');
    expect(matchSecurityAgentRoute(`${basePath}/dashboard`, basePath)).toBeNull();
    expect(matchSecurityAgentRoute(`${basePath}-other/config`, basePath)).toBeNull();
    expect(matchSecurityAgentRoute(`${basePath}/findings-extra`, basePath)).toBeNull();
    expect(matchSecurityAgentRoute(`${basePath}//findings`, basePath)).toBeNull();
    expect(matchSecurityAgentRoute(`${basePath}/unknown`, basePath)).toBeNull();
    expect(matchSecurityAgentRoute(`${basePath}/toString`, basePath)).toBeNull();
    expect(matchSecurityAgentRouteRemainder(['toString'])).toBeNull();
    expect(matchSecurityAgentRouteRemainder(['', 'findings'])).toBeNull();
  });
});

describe('Security Agent navigation', () => {
  const basePath = '/security-agent';

  it('keeps historical reports available and annotated during setup', () => {
    const items = getSecurityAgentNavItems({ basePath, showSetupOnly: true, isEnabled: undefined });
    expect(items.map(item => item.label)).toEqual(['Audit report', 'Settings']);
    expect(items[0]).toEqual(
      expect.objectContaining({
        label: 'Audit report',
        href: '/security-agent/audit-report',
        annotation: 'Setup required',
      })
    );
  });

  it('annotates the organization Audit report tab during setup', () => {
    const items = getSecurityAgentNavItems({
      basePath: '/organizations/org-1/security-agent',
      showSetupOnly: true,
      isEnabled: undefined,
    });
    expect(items[0]).toEqual(
      expect.objectContaining({
        label: 'Audit report',
        href: '/organizations/org-1/security-agent/audit-report',
        annotation: 'Setup required',
      })
    );
  });

  it('keeps setup-only navigation without the annotation during query errors', () => {
    const enabledItems = getSecurityAgentNavItems({
      basePath,
      showSetupOnly: true,
      showSetupAnnotation: false,
      isEnabled: true,
    });
    expect(enabledItems.map(item => item.label)).toEqual(['Audit report', 'Settings']);
    expect(enabledItems.every(item => item.annotation === undefined)).toBe(true);

    const disabledItems = getSecurityAgentNavItems({
      basePath,
      showSetupOnly: true,
      showSetupAnnotation: false,
      isEnabled: false,
    });
    expect(disabledItems.map(item => item.label)).toEqual(['Audit report', 'Settings']);
    expect(disabledItems.every(item => item.annotation === undefined)).toBe(true);
  });

  it('preserves configured navigation without setup annotations', () => {
    const enabledItems = getSecurityAgentNavItems({
      basePath,
      showSetupOnly: false,
      isEnabled: true,
    });
    expect(enabledItems.map(item => item.label)).toEqual([
      'Dashboard',
      'Findings',
      'Audit report',
      'Settings',
    ]);
    expect(enabledItems.every(item => item.annotation === undefined)).toBe(true);

    const disabledItems = getSecurityAgentNavItems({
      basePath,
      showSetupOnly: false,
      isEnabled: false,
    });
    expect(disabledItems.map(item => item.label)).toEqual([
      'Dashboard',
      'Audit report',
      'Settings',
    ]);
    expect(disabledItems.every(item => item.annotation === undefined)).toBe(true);
  });

  it('hides the audit report from organization members without billing access', () => {
    expect(
      getSecurityAgentNavItems({
        basePath,
        showSetupOnly: false,
        isEnabled: true,
        canViewAuditReport: false,
      }).map(item => item.label)
    ).toEqual(['Dashboard', 'Findings', 'Settings']);
    expect(
      getSecurityAgentNavItems({
        basePath,
        showSetupOnly: true,
        isEnabled: true,
        canViewAuditReport: false,
      }).map(item => item.label)
    ).toEqual(['Settings']);
  });
});

describe('Security Agent audit report role gating', () => {
  it('allows owners, admins, and billing managers in organizations', () => {
    expect(canViewSecurityAgentAuditReport(true, 'owner')).toBe(true);
    expect(canViewSecurityAgentAuditReport(true, 'admin')).toBe(true);
    expect(canViewSecurityAgentAuditReport(true, 'billing_manager')).toBe(true);
  });

  it('denies ordinary organization members and unknown roles', () => {
    expect(canViewSecurityAgentAuditReport(true, 'member')).toBe(false);
    expect(canViewSecurityAgentAuditReport(true, undefined)).toBe(false);
  });

  it('allows personal Security Agent owners', () => {
    expect(canViewSecurityAgentAuditReport(false, undefined)).toBe(true);
  });
});

describe('SecurityAgentContext command helpers', () => {
  it('batches, deduplicates, and sorts polled command ids', () => {
    expect(getSecurityAgentCommandStatusBatches([])).toEqual([]);
    expect(getSecurityAgentCommandStatusBatches(['b', 'a', 'b'])).toEqual([['a', 'b']]);

    const ids = Array.from(
      { length: 250 },
      (_, index) => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`
    );
    const batches = getSecurityAgentCommandStatusBatches([...ids].reverse());
    expect(batches).toHaveLength(3);
    expect(batches.map(batch => batch.length)).toEqual([100, 100, 50]);
    expect(batches.flat()).toEqual(ids);
    expect(new Set(batches.flat()).size).toBe(250);
  });

  it('continues polling a batch while any command is active', () => {
    expect(shouldPollSecurityAgentCommandStatuses(undefined)).toBe(false);
    expect(shouldPollSecurityAgentCommandStatuses([])).toBe(false);
    expect(
      shouldPollSecurityAgentCommandStatuses([
        command({ id: 'succeeded', status: 'succeeded' }),
        command({ id: 'no-op', status: 'no_op' }),
      ])
    ).toBe(false);
    expect(
      shouldPollSecurityAgentCommandStatuses([
        command({ id: 'succeeded', status: 'succeeded' }),
        command({ id: 'accepted', status: 'accepted' }),
      ])
    ).toBe(true);
    expect(
      shouldPollSecurityAgentCommandStatuses([command({ id: 'running', status: 'running' })])
    ).toBe(true);
  });

  it('recovers active commands after reload and dedupes polled state', () => {
    const recovered = command({
      id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      commandType: 'sync',
      status: 'accepted',
    });
    const refreshed = command({
      id: recovered.id,
      commandType: 'sync',
      status: 'running',
    });
    const terminal = command({
      id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      commandType: 'dismiss_finding',
      status: 'succeeded',
    });

    expect(mergeSecurityAgentActiveCommands([recovered], [refreshed, terminal])).toEqual([
      refreshed,
    ]);
  });

  it('removes recovered commands after polling observes a terminal state', () => {
    const recovered = command({
      id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      commandType: 'start_analysis',
      findingId: 'finding-id',
      status: 'running',
    });
    const terminal = command({
      ...recovered,
      status: 'succeeded',
    });

    expect(mergeSecurityAgentActiveCommands([recovered], [terminal])).toEqual([]);
  });

  it('derives active-action disabling and optimistic analysis ids', () => {
    const state = getSecurityAgentActiveCommandState(
      [
        command({ id: 'sync-command', commandType: 'sync' }),
        command({ id: 'dismiss-command', commandType: 'dismiss_finding' }),
        command({
          id: 'analysis-command',
          commandType: 'start_analysis',
          findingId: 'finding-from-command',
        }),
      ],
      new Set(['optimistic-finding'])
    );

    expect(state.hasActiveSyncCommand).toBe(true);
    expect(state.hasActiveDismissCommand).toBe(true);
    expect([...state.startingAnalysisIds].sort()).toEqual([
      'finding-from-command',
      'optimistic-finding',
    ]);
  });

  it('settles each terminal command once', () => {
    const failed = command({
      id: 'failed-command',
      status: 'failed',
      resultCode: 'GITHUB_AUTH_INVALID',
    });
    const alreadyProcessed = command({
      id: 'processed-command',
      status: 'succeeded',
      resultCode: 'SYNC_COMPLETED',
    });
    const active = command({ id: 'active-command', status: 'running' });

    expect(
      getUnprocessedTerminalSecurityAgentCommands(
        [failed, alreadyProcessed, active, undefined],
        new Set([alreadyProcessed.id])
      )
    ).toEqual([failed]);
  });

  it('does not treat a failed sync as a successful freshness update', () => {
    expect(
      shouldRunSecurityAgentCommandSuccessCallback(
        command({ commandType: 'sync', status: 'failed', resultCode: 'GITHUB_TOKEN_UNAVAILABLE' })
      )
    ).toBe(false);
  });

  it('runs success callbacks only after successful terminal states', () => {
    expect(shouldRunSecurityAgentCommandSuccessCallback(command({ status: 'accepted' }))).toBe(
      false
    );
    expect(shouldRunSecurityAgentCommandSuccessCallback(command({ status: 'running' }))).toBe(
      false
    );
    expect(shouldRunSecurityAgentCommandSuccessCallback(command({ status: 'succeeded' }))).toBe(
      true
    );
    expect(shouldRunSecurityAgentCommandSuccessCallback(command({ status: 'no_op' }))).toBe(true);
  });

  it.each(['sync', 'dismiss_finding'] as const)(
    'surfaces GitHub token unavailability for failed %s commands',
    commandType => {
      expect(
        getSecurityAgentCommandGitHubError(
          command({ commandType, status: 'failed', resultCode: 'GITHUB_TOKEN_UNAVAILABLE' })
        )
      ).toBe('GitHub authorization needs attention. Re-authorize GitHub App, then retry.');
    }
  );

  it('does not surface an integration alert for unrelated failed commands', () => {
    expect(
      getSecurityAgentCommandGitHubError(
        command({ status: 'failed', resultCode: 'REPOSITORY_UNAVAILABLE' })
      )
    ).toBeUndefined();
  });

  it('does not prompt GitHub reauthorization for a denied token mint', () => {
    expect(
      getSecurityAgentCommandGitHubError(
        command({ status: 'failed', resultCode: 'GITHUB_TOKEN_DENIED' })
      )
    ).toBeUndefined();
  });
});

describe('refetchConfigOnConflictError', () => {
  it('refetches config on a stale-revision CONFLICT save error', () => {
    const refetch = jest.fn();
    const conflict = { data: { code: 'CONFLICT' } };

    expect(refetchConfigOnConflictError(conflict, refetch)).toBe(true);
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it('refetches config on a serialized shape.data CONFLICT save error', () => {
    const refetch = jest.fn();
    const conflict = { shape: { data: { code: 'CONFLICT' } } };

    expect(refetchConfigOnConflictError(conflict, refetch)).toBe(true);
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it('does not refetch on a non-CONFLICT save error', () => {
    const refetch = jest.fn();

    expect(refetchConfigOnConflictError(new Error('boom'), refetch)).toBe(false);
    expect(refetchConfigOnConflictError({ data: { code: 'BAD_REQUEST' } }, refetch)).toBe(false);
    expect(refetchConfigOnConflictError(undefined, refetch)).toBe(false);
    expect(refetch).not.toHaveBeenCalled();
  });
});

const routeQueryBaseInput = {
  isOrg: false,
  organizationId: undefined,
  hasIntegration: true,
  isLoadingPermission: false,
  isLoadingConfig: false,
  permissionError: null,
  configError: null,
  isEnabled: true,
  hasConfig: true,
};

function resetProviderQueryMocks() {
  mockPathname = '/organizations/org-1/security-agent/findings';
  mockPermissionData = {
    hasIntegration: true,
    hasPermissions: true,
    integrationId: 'integration-1',
  };
  mockConfigData = { hasConfig: true, isEnabled: true };
  mockActiveCommands = [];
  mockPolledCommands = [];
  mockRepositoriesLoading = false;
  mockQueryClient.invalidateQueries.mockClear();
  mockUseQuery.mockClear();
  mockUseQueries.mockClear();
  mockMutationOptions.length = 0;
}

function getLatestQueryOptions(procedureName: string) {
  const matching = mockUseQuery.mock.calls
    .map(
      ([options]) =>
        options as { queryKey?: unknown[]; enabled?: boolean; refetchInterval?: unknown }
    )
    .filter(options => options.queryKey?.includes(procedureName));
  return matching[matching.length - 1];
}

function renderProvider(organizationId: string | undefined) {
  renderToStaticMarkup(
    React.createElement(SecurityAgentProvider, {
      organizationId,
      organizationRole: 'owner',
      children: null,
    })
  );
}

function latestCommandQueries() {
  const lastCall = mockUseQueries.mock.calls[mockUseQueries.mock.calls.length - 1]?.[0];
  return lastCall?.queries ?? [];
}

describe('SecurityAgentProvider queries', () => {
  it('does not query orphaned repositories when mounted without the config page', () => {
    mockUseQuery.mockClear();

    renderToStaticMarkup(
      React.createElement(SecurityAgentProvider, {
        organizationId: 'org-1',
        organizationRole: 'owner',
        children: null,
      })
    );

    const queryKeys = mockUseQuery.mock.calls.map(
      ([options]) => (options as { queryKey?: unknown[] }).queryKey ?? []
    );
    expect(queryKeys.some(queryKey => queryKey.includes('getOrphanedRepositories'))).toBe(false);
    expect(queryKeys.some(queryKey => queryKey.includes('getPermissionStatus'))).toBe(true);
  });

  it.each<[string | null, boolean, boolean, boolean]>([
    ['/security-agent', true, true, true],
    ['/security-agent/', true, true, true],
    ['/security-agent/findings', true, true, true],
    ['/security-agent/findings/finding-1', true, true, true],
    ['/security-agent/config', false, true, false],
    ['/security-agent/config/repositories', true, true, false],
    ['/security-agent/audit-report', true, false, false],
    ['/security-agent//findings', true, false, false],
    ['/security-agent/findings-extra', true, false, false],
    ['/security-agent/toString', true, false, false],
    ['/security-agent/dashboard', true, false, false],
    ['/security-agent-other/config', true, false, false],
    ['/unrelated', true, false, false],
    [null, true, false, false],
  ])(
    'scopes route queries for pathname %s with enabled=%s',
    (pathname, isEnabled, shouldQueryRepositories, shouldQueryActiveCommands) => {
      expect(
        selectSecurityAgentRouteQueryScope({
          ...routeQueryBaseInput,
          isEnabled,
          pathname,
        })
      ).toEqual({ shouldQueryRepositories, shouldQueryActiveCommands });
    }
  );

  it('matches organization path segments case-insensitively and decodes encoded ids', () => {
    const organizationId = '00000000-0000-4000-8000-00000000000a';
    const base = {
      ...routeQueryBaseInput,
      isOrg: true,
      organizationId,
      isEnabled: true,
    };

    expect(
      selectSecurityAgentRouteQueryScope({
        ...base,
        pathname: '/organizations/00000000-0000-4000-8000-00000000000A/security-agent/config',
      })
    ).toEqual({ shouldQueryRepositories: true, shouldQueryActiveCommands: false });
    expect(
      selectSecurityAgentRouteQueryScope({
        ...base,
        pathname: '/organizations/00000000-0000-4000-8000-00000000000%41/security-agent/findings',
      })
    ).toEqual({ shouldQueryRepositories: true, shouldQueryActiveCommands: true });
  });

  it('scopes operational queries off when permission or config is not ready', () => {
    const findings = '/organizations/org-1/security-agent/findings';
    const base = {
      ...routeQueryBaseInput,
      isOrg: true,
      organizationId: 'org-1',
      pathname: findings,
    };

    expect(selectSecurityAgentRouteQueryScope({ ...base, organizationId: undefined })).toEqual({
      shouldQueryRepositories: false,
      shouldQueryActiveCommands: false,
    });
    expect(selectSecurityAgentRouteQueryScope({ ...base, hasIntegration: false })).toEqual({
      shouldQueryRepositories: false,
      shouldQueryActiveCommands: false,
    });
    expect(selectSecurityAgentRouteQueryScope({ ...base, isLoadingPermission: true })).toEqual({
      shouldQueryRepositories: false,
      shouldQueryActiveCommands: false,
    });
    expect(
      selectSecurityAgentRouteQueryScope({ ...base, permissionError: new Error('denied') })
    ).toEqual({ shouldQueryRepositories: false, shouldQueryActiveCommands: false });
    expect(selectSecurityAgentRouteQueryScope({ ...base, isLoadingConfig: true })).toEqual({
      shouldQueryRepositories: false,
      shouldQueryActiveCommands: false,
    });
    expect(
      selectSecurityAgentRouteQueryScope({ ...base, configError: new Error('failed') })
    ).toEqual({ shouldQueryRepositories: false, shouldQueryActiveCommands: false });
    expect(selectSecurityAgentRouteQueryScope({ ...base, isEnabled: false })).toEqual({
      shouldQueryRepositories: false,
      shouldQueryActiveCommands: false,
    });
    expect(selectSecurityAgentRouteQueryScope(base)).toEqual({
      shouldQueryRepositories: true,
      shouldQueryActiveCommands: true,
    });
  });

  it('disables repository and command queries on the audit report', () => {
    resetProviderQueryMocks();
    mockPathname = '/organizations/org-1/security-agent/audit-report';
    mockActiveCommands = [command({ id: 'recovered-command', status: 'accepted' })];

    renderProvider('org-1');

    expect(getLatestQueryOptions('getRepositories')?.enabled).toBe(false);
    expect(getLatestQueryOptions('listActiveCommands')?.enabled).toBe(false);
    expect(getLatestQueryOptions('listActiveCommands')?.refetchInterval).toBe(false);
    expect(latestCommandQueries()).toHaveLength(0);
  });

  it('loads repositories on config while suppressing active command polling', () => {
    resetProviderQueryMocks();
    mockPathname = '/organizations/org-1/security-agent/config';
    mockConfigData = { hasConfig: true, isEnabled: false };
    mockActiveCommands = [command({ id: 'recovered-command', status: 'running' })];

    renderProvider('org-1');

    expect(getLatestQueryOptions('getRepositories')?.enabled).toBe(true);
    expect(getLatestQueryOptions('listActiveCommands')?.enabled).toBe(false);
    expect(getLatestQueryOptions('listActiveCommands')?.refetchInterval).toBe(false);
    expect(latestCommandQueries()).toHaveLength(0);
  });

  it('disables repository and command queries on disabled operational routes', () => {
    resetProviderQueryMocks();
    mockPathname = '/organizations/org-1/security-agent/findings';
    mockConfigData = { hasConfig: true, isEnabled: false };
    mockActiveCommands = [command({ id: 'recovered-command', status: 'running' })];

    renderProvider('org-1');

    expect(getLatestQueryOptions('getRepositories')?.enabled).toBe(false);
    expect(getLatestQueryOptions('listActiveCommands')?.enabled).toBe(false);
    expect(getLatestQueryOptions('listActiveCommands')?.refetchInterval).toBe(false);
    expect(latestCommandQueries()).toHaveLength(0);
  });

  it('enables repository and command queries on enabled operational routes', () => {
    resetProviderQueryMocks();
    mockPathname = '/organizations/org-1/security-agent/findings';
    mockActiveCommands = [command({ id: 'recovered-command', status: 'running' })];

    renderProvider('org-1');

    expect(getLatestQueryOptions('getRepositories')?.enabled).toBe(true);
    expect(getLatestQueryOptions('listActiveCommands')?.enabled).toBe(true);
    expect(getLatestQueryOptions('listActiveCommands')?.refetchInterval).toBe(false);
    const queries = latestCommandQueries();
    expect(queries).toHaveLength(1);
    expect(queries[0].queryKey).toContain('getCommandStatuses');
    expect(JSON.stringify(queries[0].queryKey)).toContain('recovered-command');
  });
});

type LinkedomModule = {
  parseHTML: (
    html: string,
    options?: { location?: URL }
  ) => {
    window: Record<string, unknown> & {
      Event: typeof Event;
      MouseEvent: typeof MouseEvent;
      HTMLElement: typeof HTMLElement;
      Element: typeof Element;
      Node: typeof Node;
    };
    document: Document;
  };
};

function installDom() {
  const requireFromHere = createRequire(__filename);
  const requireFromNext = createRequire(requireFromHere.resolve('next/package.json'));
  const { window, document } = (requireFromNext('linkedom') as LinkedomModule).parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>',
    { location: new URL('https://example.test/') }
  );
  const globals = globalThis as typeof globalThis & Record<string, unknown>;
  const values = {
    React,
    window,
    document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
    Event: window.Event,
    MouseEvent: window.MouseEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(values).map(name => [name, globals[name]]));
  Object.assign(globals, values);
  const container = document.getElementById('root');
  if (!container) throw new Error('SecurityAgentContext test root missing');
  return {
    container: container as HTMLElement,
    cleanup: () => previous.forEach((value, name) => (globals[name] = value)),
  };
}

let consumerRenderCount = 0;
let latestContext: ReturnType<typeof useSecurityAgent> | undefined;

const Consumer = React.memo(function SecurityAgentContextConsumer() {
  consumerRenderCount += 1;
  latestContext = useSecurityAgent();
  return React.createElement('span', null, latestContext.startingAnalysisIds.size);
});

describe('SecurityAgentProvider context stability', () => {
  let root: Root | undefined;
  let cleanupDom: (() => void) | undefined;

  beforeEach(() => {
    resetProviderQueryMocks();
    mockRefetch.mockClear();
    consumerRenderCount = 0;
    latestContext = undefined;
    mockMutationResult.mutate.mockClear();
  });

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = undefined;
    cleanupDom?.();
    cleanupDom = undefined;
  });

  async function mountProvider(organizationId: string | undefined) {
    const dom = installDom();
    cleanupDom = dom.cleanup;
    root = createRoot(dom.container);
    const rerender = async () => {
      await act(async () => {
        root?.render(
          React.createElement(SecurityAgentProvider, {
            organizationId,
            organizationRole: 'owner',
            children: React.createElement(Consumer),
          })
        );
      });
    };
    await rerender();
    return rerender;
  }

  it('keeps context and startingAnalysisIds stable across command poll updates', async () => {
    mockActiveCommands = [command({ id: 'sync-command', commandType: 'sync', status: 'accepted' })];
    const rerender = await mountProvider('org-1');
    const firstContext = latestContext;

    expect(firstContext).toBeDefined();
    expect(consumerRenderCount).toBe(1);
    const firstQueriesCall = mockUseQueries.mock.calls[mockUseQueries.mock.calls.length - 1]?.[0];
    expect(firstQueriesCall).toBeDefined();
    const firstQueries = firstQueriesCall!.queries;
    expect(firstQueries).toHaveLength(1);
    const firstRefetchInterval = firstQueries[0].refetchInterval;
    const firstCombine = firstQueriesCall!.combine;

    mockActiveCommands = [command({ id: 'sync-command', commandType: 'sync', status: 'running' })];
    await rerender();

    expect(latestContext).toBe(firstContext);
    expect(latestContext?.startingAnalysisIds).toBe(firstContext?.startingAnalysisIds);
    expect(consumerRenderCount).toBe(1);
    const nextQueriesCall = mockUseQueries.mock.calls[mockUseQueries.mock.calls.length - 1]?.[0];
    expect(nextQueriesCall?.queries).toBe(firstQueries);
    expect(nextQueriesCall?.queries[0]?.refetchInterval).toBe(firstRefetchInterval);
    expect(nextQueriesCall?.combine).toBe(firstCombine);

    mockActiveCommands = [
      command({ id: 'sync-command', commandType: 'sync', status: 'running' }),
      command({
        id: 'analysis-command',
        commandType: 'start_analysis',
        findingId: 'finding-1',
        status: 'accepted',
      }),
    ];
    await rerender();

    expect(latestContext).not.toBe(firstContext);
    expect(latestContext?.startingAnalysisIds).not.toBe(firstContext?.startingAnalysisIds);
    expect([...(latestContext?.startingAnalysisIds ?? [])]).toEqual(['finding-1']);
    expect(consumerRenderCount).toBe(2);
  });

  it('keeps polling commands initiated on the config page', async () => {
    mockPathname = '/organizations/org-1/security-agent/config';
    mockConfigData = { hasConfig: true, isEnabled: false };
    mockActiveCommands = [command({ id: 'recovered-command', status: 'running' })];
    const rerender = await mountProvider('org-1');

    expect(latestCommandQueries()).toHaveLength(0);

    const setEnabledOptions = [...mockMutationOptions]
      .reverse()
      .find(
        entry => entry.path.includes('organizations') && entry.path.includes('setEnabled')
      )?.options;
    const saveConfigOptions = [...mockMutationOptions]
      .reverse()
      .find(
        entry => entry.path.includes('organizations') && entry.path.includes('saveConfig')
      )?.options;
    expect(setEnabledOptions).toBeDefined();
    expect(saveConfigOptions).toBeDefined();

    await act(async () => {
      await (setEnabledOptions!.onSuccess as (data: unknown) => Promise<void>)({
        initialSync: { commandId: 'initially-synced-command' },
      });
      await (saveConfigOptions!.onSuccess as (data: unknown) => Promise<void>)({
        existingRemediationCommandId: 'existing-remediation-command',
      });
    });
    await rerender();

    const queries = latestCommandQueries();
    expect(queries).toHaveLength(1);
    const query = queries[0];
    expect(query.queryKey).toContain('getCommandStatuses');
    const serializedQueryKey = JSON.stringify(query.queryKey);
    expect(serializedQueryKey).toContain('initially-synced-command');
    expect(serializedQueryKey).toContain('existing-remediation-command');
    expect(serializedQueryKey).not.toContain('recovered-command');
    expect(query.refetchInterval).not.toBe(false);
  });

  it('invalidates the active command list once per settlement batch', async () => {
    const firstCommandId = '11111111-1111-4111-8111-111111111111';
    const secondCommandId = '22222222-2222-4222-8222-222222222222';
    mockActiveCommands = [
      command({ id: firstCommandId, status: 'running' }),
      command({ id: secondCommandId, status: 'running' }),
    ];
    mockPolledCommands = [
      command({ id: firstCommandId, status: 'succeeded' }),
      command({ id: secondCommandId, status: 'failed' }),
    ];

    await mountProvider('org-1');

    const activeListInvalidations = mockQueryClient.invalidateQueries.mock.calls.filter(([arg]) =>
      JSON.stringify((arg as { queryKey?: unknown }).queryKey).includes('listActiveCommands')
    );
    expect(activeListInvalidations).toHaveLength(1);
  });

  it('does not invalidate active commands for local commands outside the recovered list', async () => {
    mockPathname = '/organizations/org-1/security-agent/findings';
    mockActiveCommands = [];
    const rerender = await mountProvider('org-1');
    mockQueryClient.invalidateQueries.mockClear();

    const syncOptions = [...mockMutationOptions]
      .reverse()
      .find(
        entry => entry.path.includes('organizations') && entry.path.includes('triggerSync')
      )?.options;
    expect(syncOptions).toBeDefined();
    mockPolledCommands = [
      command({ id: '33333333-3333-4333-8333-333333333333', status: 'succeeded' }),
    ];

    await act(async () => {
      (syncOptions!.onSuccess as (data: unknown) => void)({
        commandId: '33333333-3333-4333-8333-333333333333',
      });
    });
    await rerender();

    const activeListInvalidations = mockQueryClient.invalidateQueries.mock.calls.filter(([arg]) =>
      JSON.stringify((arg as { queryKey?: unknown }).queryKey).includes('listActiveCommands')
    );
    expect(activeListInvalidations).toHaveLength(0);
  });

  it('does not invalidate active commands for settlements while scoped off', async () => {
    mockPathname = '/organizations/org-1/security-agent/config';
    mockConfigData = { hasConfig: true, isEnabled: false };
    const rerender = await mountProvider('org-1');
    mockQueryClient.invalidateQueries.mockClear();

    const setEnabledOptions = [...mockMutationOptions]
      .reverse()
      .find(
        entry => entry.path.includes('organizations') && entry.path.includes('setEnabled')
      )?.options;
    expect(setEnabledOptions).toBeDefined();
    mockPolledCommands = [
      command({ id: '44444444-4444-4444-8444-444444444444', status: 'succeeded' }),
    ];

    await act(async () => {
      await (setEnabledOptions!.onSuccess as (data: unknown) => Promise<void>)({
        initialSync: { commandId: '44444444-4444-4444-8444-444444444444' },
      });
    });
    await rerender();

    const activeListInvalidations = mockQueryClient.invalidateQueries.mock.calls.filter(([arg]) =>
      JSON.stringify((arg as { queryKey?: unknown }).queryKey).includes('listActiveCommands')
    );
    expect(activeListInvalidations).toHaveLength(0);
  });

  it('retains settled command ids across route scoping until the active list drops them', async () => {
    const commandId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    mockPathname = '/organizations/org-1/security-agent/findings';
    mockActiveCommands = [command({ id: commandId, status: 'running' })];
    mockPolledCommands = [command({ id: commandId, status: 'succeeded' })];
    const rerender = await mountProvider('org-1');

    expect(mockQueryClient.invalidateQueries).toHaveBeenCalled();
    mockQueryClient.invalidateQueries.mockClear();

    mockPathname = '/organizations/org-1/security-agent/config';
    await rerender();
    mockPathname = '/organizations/org-1/security-agent/findings';
    await rerender();

    expect(mockQueryClient.invalidateQueries).not.toHaveBeenCalled();
  });

  it('exposes the repository query loading state while the config page loads', async () => {
    mockPathname = '/organizations/org-1/security-agent/config';
    mockRepositoriesLoading = true;
    await mountProvider('org-1');

    expect(latestContext?.isLoadingRepositories).toBe(true);
  });

  it('builds the organization saveConfig payload once with organizationId', async () => {
    const config = buildSecurityConfigSavePayload({
      ...buildSecurityConfigFormState(undefined),
      slaConfig: { critical: 11, high: 22, medium: 33, low: 44 },
      autoRemediationRequireApproval: false,
    });
    const onSuccess = jest.fn();
    const onError = jest.fn();
    await mountProvider('org-1');

    latestContext?.handleSaveConfig(config, { onSuccess, onError });

    expect(mockMutationResult.mutate).toHaveBeenCalledTimes(1);
    expect(mockMutationResult.mutate).toHaveBeenCalledWith(
      {
        organizationId: 'org-1',
        expectedRevision: null,
        slaCriticalDays: 11,
        slaHighDays: 22,
        slaMediumDays: 33,
        slaLowDays: 44,
        slaEnabled: config.slaEnabled,
        repositorySelectionMode: config.repositorySelectionMode,
        selectedRepositoryIds: config.selectedRepositoryIds,
        triageModelSlug: config.triageModelSlug,
        analysisModelSlug: config.analysisModelSlug,
        modelSlug: config.modelSlug,
        analysisMode: config.analysisMode,
        autoDismissEnabled: config.autoDismissEnabled,
        autoDismissConfidenceThreshold: config.autoDismissConfidenceThreshold,
        autoAnalysisEnabled: config.autoAnalysisEnabled,
        autoAnalysisMinSeverity: config.autoAnalysisMinSeverity,
        autoAnalysisIncludeExisting: config.autoAnalysisIncludeExisting,
        autoRemediationEnabled: config.autoRemediationEnabled,
        autoRemediationMinSeverity: config.autoRemediationMinSeverity,
        autoRemediationIncludeExisting: config.autoRemediationIncludeExisting,
        autoRemediationRequireApproval: false,
        remediationModelSlug: config.remediationModelSlug,
        slaNotificationsEnabled: config.slaNotificationsEnabled,
        slaNotificationMinSeverity: config.slaNotificationMinSeverity,
        slaNotificationWarningDays: config.slaNotificationWarningDays,
        newFindingNotificationsEnabled: config.newFindingNotificationsEnabled,
        newFindingNotificationMinSeverity: config.newFindingNotificationMinSeverity,
      },
      { onSuccess, onError }
    );
  });

  it('builds the personal saveConfig payload without an organizationId', async () => {
    const formState = buildSecurityConfigFormState(undefined);
    const config: SecurityConfigSavePayload = buildSecurityConfigSavePayload({
      ...formState,
      slaConfig: { critical: 5, high: 6, medium: 7, low: 8 },
    });
    const onSuccess = jest.fn();
    await mountProvider(undefined);

    latestContext?.handleSaveConfig(config, { onSuccess });

    expect(mockMutationResult.mutate).toHaveBeenCalledTimes(1);
    const [payload, options] = mockMutationResult.mutate.mock.calls[0] ?? [];
    expect(payload).toEqual({
      expectedRevision: null,
      slaCriticalDays: 5,
      slaHighDays: 6,
      slaMediumDays: 7,
      slaLowDays: 8,
      slaEnabled: config.slaEnabled,
      repositorySelectionMode: config.repositorySelectionMode,
      selectedRepositoryIds: config.selectedRepositoryIds,
      triageModelSlug: formState.triageModelSlug,
      analysisModelSlug: formState.analysisModelSlug,
      modelSlug: formState.analysisModelSlug,
      analysisMode: formState.analysisMode,
      autoDismissEnabled: formState.autoDismissEnabled,
      autoDismissConfidenceThreshold: formState.autoDismissConfidenceThreshold,
      autoAnalysisEnabled: formState.autoAnalysisEnabled,
      autoAnalysisMinSeverity: formState.autoAnalysisMinSeverity,
      autoAnalysisIncludeExisting: formState.autoAnalysisIncludeExisting,
      autoRemediationEnabled: formState.autoRemediationEnabled,
      autoRemediationMinSeverity: formState.autoRemediationMinSeverity,
      autoRemediationIncludeExisting: formState.autoRemediationIncludeExisting,
      autoRemediationRequireApproval: formState.autoRemediationRequireApproval,
      remediationModelSlug: formState.remediationModelSlug,
      slaNotificationsEnabled: formState.slaNotificationsEnabled,
      slaNotificationMinSeverity: formState.slaNotificationMinSeverity,
      slaNotificationWarningDays: formState.slaNotificationWarningDays,
      newFindingNotificationsEnabled: formState.newFindingNotificationsEnabled,
      newFindingNotificationMinSeverity: formState.newFindingNotificationMinSeverity,
    });
    expect(payload).not.toHaveProperty('organizationId');
    expect(options).toEqual({ onSuccess });
  });
});
