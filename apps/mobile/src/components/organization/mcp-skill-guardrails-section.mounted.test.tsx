/* eslint-disable max-lines -- One mounted suite covers the section's loading/error/empty/happy states, its confirmation paths and its mutation payloads. */
import { createElement, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { McpSkillGuardrailsSection } from '@/components/organization/mcp-skill-guardrails-section';
import { i18n } from '@/i18n';
import { type OrgMcpGuardrail, type OrgMcpGuardrails } from '@/lib/organization/mcp-guardrails';
import { act, type ReactTestInstance } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

type ConfirmRequest = {
  title: string;
  message: string;
  confirmLabel: string;
  onConfirm: () => void;
};

const h = vi.hoisted(() => ({
  confirm: vi.fn<(request: ConfirmRequest) => void>(),
  query: {
    data: null as OrgMcpGuardrails | null,
    isError: false,
    isFetching: false,
    isPending: false,
    refetch: vi.fn<() => void>(),
  },
  removeGuardrail: {
    isPending: false,
    mutate: vi.fn<(input: { organizationId: string; guardrailId: string }) => void>(),
    variables: undefined as { guardrailId?: string } | undefined,
  },
  router: { push: vi.fn<(href: string) => void>() },
  setEnforcement: {
    isPending: false,
    mutate: vi.fn<(input: Record<string, unknown>) => void>(),
    variables: undefined as
      | { type: 'mcp'; enforcement: string }
      | { type: 'skill'; enabled: boolean; scanBeforeUse: boolean }
      | undefined,
  },
}));

vi.mock('expo-router', () => ({ useRouter: () => h.router }));
vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('@/lib/hooks/use-org-mcp-guardrails-queries', () => ({
  useOrgMcpGuardrails: () => h.query,
  useSetOrgMcpGuardrailEnforcement: () => h.setEnforcement,
  useDeleteOrgMcpGuardrail: () => h.removeGuardrail,
}));
vi.mock('@/components/ui/dialog', () => ({
  useConfirmDialog: () => ({ confirm: h.confirm, dialog: null }),
}));
vi.mock('@/components/organization/settings-form-sections', () => ({
  SettingsSection: 'SettingsSection',
}));
vi.mock('@/components/ui/preference-row', () => ({ PreferenceRow: 'PreferenceRow' }));
vi.mock('@/components/ui/row-frame', () => ({ RowFrame: 'RowFrame' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/configure-row', () => ({ ConfigureRow: 'ConfigureRow' }));
vi.mock('@/components/ui/search-field', () => ({ SearchField: 'SearchField' }));
vi.mock('@/components/ui/section', () => ({ Section: 'Section' }));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/section-header-skeleton', () => ({
  SectionHeaderSkeleton: 'SectionHeaderSkeleton',
}));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/icons', () => ({
  History: 'History',
  Plug: 'Plug',
  SearchX: 'SearchX',
}));
vi.mock('@/components/ui/text', () => ({
  Text: (props: { children?: ReactNode }) => createElement('Text', props, props.children),
}));
vi.mock('@/components/empty-state', () => ({ EmptyState: 'EmptyState' }));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));

const REMOTE_GUARDRAIL: OrgMcpGuardrail = {
  id: 'g-1',
  type: 'mcp',
  identityKey: 'remote:https://mcp.example.com/sse',
  name: 'Example Remote MCP',
  description: 'Design system tools.',
  status: 'enabled',
  source: { registry: 'custom', id: null },
  config: { kind: 'remote', url: 'https://mcp.example.com/sse' },
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

const GITHUB_GUARDRAIL: OrgMcpGuardrail = {
  id: 'g-2',
  type: 'mcp',
  identityKey: 'npm:@modelcontextprotocol/server-github',
  name: 'GitHub MCP',
  description: 'Repository tools.',
  status: 'enabled',
  source: { registry: 'kilo_marketplace', id: 'kilo-github' },
  config: {
    kind: 'package',
    ecosystem: 'npm',
    identifier: '@modelcontextprotocol/server-github',
    version_spec: '^1.0.0',
    min_version: '1.0.0',
  },
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

function payload(overrides: Partial<OrgMcpGuardrails> = {}): OrgMcpGuardrails {
  return {
    enforcement: {
      mcp: 'enforce',
      skill: { enabled: true, scanBeforeUse: true },
    },
    guardrails: [REMOTE_GUARDRAIL, GITHUB_GUARDRAIL],
    ...overrides,
  };
}

function hosts(root: ReactTestInstance, type: string): ReactTestInstance[] {
  return root.findAll(node => String(node.type) === type);
}

function hostByTitle(root: ReactTestInstance, type: string, title: string): ReactTestInstance {
  const node = hosts(root, type).find(candidate => candidate.props.title === title);
  if (node === undefined) {
    throw new Error(`no ${type} titled ${title}`);
  }
  return node;
}

function lastConfirm(): ConfirmRequest {
  const request = h.confirm.mock.calls.at(-1)?.[0];
  if (request === undefined) {
    throw new Error('no confirmation was requested');
  }
  return request;
}

const unmounts: (() => void)[] = [];

async function mount(): Promise<ReactTestInstance> {
  const { renderer, unmount } = await renderWithProviders(
    createElement(McpSkillGuardrailsSection, { organizationId: 'org-1' })
  );
  unmounts.push(unmount);
  return renderer.root;
}

beforeEach(() => {
  h.confirm.mockReset();
  h.query.data = payload();
  h.query.isError = false;
  h.query.isFetching = false;
  h.query.isPending = false;
  h.query.refetch.mockReset();
  h.removeGuardrail.isPending = false;
  h.removeGuardrail.mutate.mockReset();
  h.removeGuardrail.variables = undefined;
  h.router.push.mockReset();
  h.setEnforcement.isPending = false;
  h.setEnforcement.mutate.mockReset();
  h.setEnforcement.variables = undefined;
});

afterEach(() => {
  for (const unmount of unmounts.splice(0)) {
    unmount();
  }
});

describe('McpSkillGuardrailsSection states', () => {
  it('shows row skeletons while the guardrail configuration loads', async () => {
    h.query.isPending = true;
    h.query.data = null;

    const root = await mount();

    expect(hosts(root, 'RowSkeleton').length).toBeGreaterThan(0);
    expect(hosts(root, 'PreferenceRow')).toEqual([]);
  });

  it('shows a retryable QueryError when the read fails', async () => {
    h.query.isError = true;
    h.query.data = null;
    h.query.isFetching = true;

    const root = await mount();
    const error = hosts(root, 'QueryError')[0];
    if (error === undefined) {
      throw new Error('no QueryError rendered');
    }

    expect(error.props.message).toBe(i18n.t('organizationGuardrails.mcpLoadError'));
    expect(error.props.isRetrying).toBe(true);
    act(() => {
      (error.props.onRetry as () => void)();
    });
    expect(h.query.refetch).toHaveBeenCalledTimes(1);
  });
});

describe('McpSkillGuardrailsSection controls', () => {
  it('asks before turning audit mode off with no allowed servers, then enforces', async () => {
    h.query.data = payload({
      enforcement: { mcp: 'shadow', skill: { enabled: false, scanBeforeUse: true } },
      guardrails: [],
    });

    const root = await mount();
    const audit = hostByTitle(root, 'PreferenceRow', i18n.t('organizationGuardrails.mcpAuditMode'));

    expect(audit.props.value).toBe(true);
    expect(hosts(root, 'SearchField')).toEqual([]);
    const empty = hosts(root, 'EmptyState')[0];
    expect(empty?.props.title).toBe(i18n.t('organizationGuardrails.mcpServersEmptyAuditTitle'));

    act(() => {
      (audit.props.onValueChange as (next: boolean) => void)(false);
    });
    expect(h.setEnforcement.mutate).not.toHaveBeenCalled();
    const request = lastConfirm();
    expect(request.title).toBe(i18n.t('organizationGuardrails.mcpBlockAllTitle'));
    expect(request.confirmLabel).toBe(i18n.t('organizationGuardrails.mcpBlockAllConfirm'));

    act(() => {
      request.onConfirm();
    });
    expect(h.setEnforcement.mutate).toHaveBeenCalledWith({
      enforcement: 'enforce',
      organizationId: 'org-1',
      type: 'mcp',
    });
  });

  it('filters servers, confirms removal and opens the connection audit', async () => {
    const root = await mount();

    expect(hosts(root, 'RowFrame')).toHaveLength(2);
    const search = hosts(root, 'SearchField')[0];
    if (search === undefined) {
      throw new Error('no SearchField rendered');
    }
    act(() => {
      (search.props.onChangeText as (text: string) => void)('github');
    });
    const rows = hosts(root, 'RowFrame');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.props.title).toBe('GitHub MCP');

    const trailing = rows[0]?.props.trailing as { onPress?: () => void } | undefined;
    act(() => {
      trailing?.onPress?.();
    });
    const request = lastConfirm();
    expect(request.title).toBe(
      i18n.t('organizationGuardrails.removeMcpTitle', { name: 'GitHub MCP' })
    );
    act(() => {
      request.onConfirm();
    });
    expect(h.removeGuardrail.mutate).toHaveBeenCalledWith({
      guardrailId: 'g-2',
      organizationId: 'org-1',
    });

    const auditLink = hostByTitle(
      root,
      'ConfigureRow',
      i18n.t('organizationGuardrails.mcpConnections.title')
    );
    act(() => {
      (auditLink.props.onPress as () => void)();
    });
    expect(h.router.push).toHaveBeenCalledWith(
      '/(app)/(tabs)/(3_profile)/organization/mcp-connections'
    );
  });

  it('writes MCP enforcement and skill toggles through the shared mutation', async () => {
    const root = await mount();

    const audit = hostByTitle(root, 'PreferenceRow', i18n.t('organizationGuardrails.mcpAuditMode'));
    act(() => {
      (audit.props.onValueChange as (next: boolean) => void)(true);
    });
    expect(h.confirm).not.toHaveBeenCalled();
    expect(h.setEnforcement.mutate).toHaveBeenLastCalledWith({
      enforcement: 'shadow',
      organizationId: 'org-1',
      type: 'mcp',
    });

    const skillSection = hostByTitle(
      root,
      'SettingsSection',
      i18n.t('organizationGuardrails.skillTitle')
    );
    act(() => {
      (skillSection.props.onEnabledChange as (next: boolean) => void)(false);
    });
    expect(h.setEnforcement.mutate).toHaveBeenLastCalledWith({
      enabled: false,
      organizationId: 'org-1',
      scanBeforeUse: true,
      type: 'skill',
    });

    const scan = hostByTitle(
      root,
      'PreferenceRow',
      i18n.t('organizationGuardrails.skillScanTitle')
    );
    act(() => {
      (scan.props.onValueChange as (next: boolean) => void)(false);
    });
    expect(h.setEnforcement.mutate).toHaveBeenLastCalledWith({
      enabled: true,
      organizationId: 'org-1',
      scanBeforeUse: false,
      type: 'skill',
    });
  });
});
