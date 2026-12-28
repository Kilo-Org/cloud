/**
 * A legacy KiloClaw Chat trigger's screen offers no Cloud Agent form.
 *
 * The screen's form posts mode, model, profile and body-schema changes, which a
 * KiloClaw trigger does not have; the web editor keeps a summary for one instead.
 * A viewer who may write it sees the saved values and where the trigger is
 * managed, and the Cloud Agent panel never mounts.
 */

import { createElement, type ElementType } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import '@/i18n';
import { act, type ReactTestRenderer } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

import { TriggerDetailScreen } from './trigger-detail-screen';

const dismissTo = vi.fn();

const state = vi.hoisted(() => {
  const baseDetail = () => ({
    triggerId: 'claw-trigger',
    namespace: 'user/user-1',
    userId: 'user-1',
    orgId: null as string | null,
    createdAt: '2026-01-01T00:00:00.000Z',
    isActive: true,
    targetType: 'kiloclaw_chat' as 'kiloclaw_chat' | 'cloud_agent' | 'cloud_agent_chat',
    cloudAgentSessionId: null as string | null,
    kiloclawInstanceId: '00000000-0000-4000-8000-000000000001' as string | null,
    executionUserId: null as string | null,
    githubRepo: null as string | null,
    mode: null as string | null,
    model: null as string | null,
    promptTemplate: 'Ask me anything',
    webhookAuthConfigured: false,
    activationMode: 'webhook' as const,
    inboundUrl: 'https://Inbound.example/claw-trigger',
    canEdit: true,
    canEditReason: null as 'role' | 'creator_run' | null,
    canRun: true,
  });
  return {
    pending: false,
    boundaryResolving: false,
    detail: baseDetail(),
    calls: {
      cloudTrigger: [] as unknown[][],
      deliveries: [] as unknown[][],
      models: [] as unknown[][],
      profiles: [] as unknown[][],
    },
    reset() {
      this.pending = false;
      this.boundaryResolving = false;
      this.detail = baseDetail();
      this.calls.cloudTrigger = [];
      this.calls.deliveries = [];
      this.calls.models = [];
      this.calls.profiles = [];
    },
  };
});

vi.mock('react-native', () => ({ View: 'View' }));
vi.mock('expo-router', () => ({ useRouter: () => ({ push: vi.fn(), dismissTo }) }));
vi.mock('@/lib/hooks/use-organization-queries', () => ({
  // An organization-scoped mount resolves the boundary, so the screen renders
  // its content (and the header with it) instead of the boundary fallback.
  useOrgBoundary: (organizationId?: string) => ({
    organizationId: organizationId ?? null,
    role: null,
    org: organizationId === undefined || state.boundaryResolving ? null : { id: organizationId },
    isResolving: state.boundaryResolving,
  }),
}));
vi.mock('@/lib/cloud-triggers/use-cloud-triggers', () => ({
  useCloudTrigger: (...args: unknown[]) => {
    state.calls.cloudTrigger.push(args);
    return {
      isPending: state.pending,
      isError: false,
      isFetching: false,
      data: state.pending ? undefined : state.detail,
      refetch: vi.fn(),
    };
  },
  useTriggerDeliveries: (...args: unknown[]) => {
    state.calls.deliveries.push(args);
    return { isPending: true, isError: false, data: undefined, refetch: vi.fn() };
  },
}));
vi.mock('@/lib/cloud-triggers/use-trigger-options', () => ({
  useTriggerProfiles: (...args: unknown[]) => {
    state.calls.profiles.push(args);
    return { profiles: [], isLoading: false, isError: false, refetch: vi.fn() };
  },
}));
vi.mock('@/lib/hooks/use-available-models', () => ({
  // The screen reads the model catalogue for the read-only rows; a mount here
  // needs no catalogue, so the list stays empty.
  useAvailableModels: (...args: unknown[]) => {
    state.calls.models.push(args);
    return {
      models: [],
      isLoading: false,
      isError: false,
      isFetching: false,
      isFetched: true,
      hasDeliveredData: true,
      error: null,
      refetch: vi.fn(),
    };
  },
}));
vi.mock('@/components/organization/organization-boundary', () => ({
  OrganizationBoundary: 'OrganizationBoundary',
}));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/screen-header', async () => {
  const { createElement: h } = await import('react');
  return {
    ScreenHeader: (props: Record<string, unknown>) => h('ScreenHeader', props),
  };
});
vi.mock('@/components/tab-screen', () => ({ TabScreenScrollView: 'ScrollView' }));
vi.mock('@/components/ui/kv-row', () => ({ KvRow: 'KvRow' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('./trigger-edit-panel', () => ({ TriggerEditPanel: 'TriggerEditPanel' }));
vi.mock('./trigger-deliveries', () => ({ TriggerDeliveries: 'TriggerDeliveries' }));
vi.mock('./trigger-url-card', () => ({ TriggerUrlCard: 'TriggerUrlCard' }));

const EDIT_PANEL = 'TriggerEditPanel' as ElementType;
const TEXT = 'Text' as ElementType;

let renderer: ReactTestRenderer | undefined = undefined;

const DEFAULT_DETAIL_PROPS = { triggerId: 'x' };

async function mount(
  props: { triggerId: string; organizationId?: string } = DEFAULT_DETAIL_PROPS
): Promise<ReactTestRenderer['root']> {
  const view = await renderWithProviders(createElement(TriggerDetailScreen, props));
  renderer = view.renderer;
  return view.renderer.root;
}

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
  state.reset();
});

describe('TriggerDetailScreen target type', () => {
  it('shows a KiloClaw Chat trigger as a summary without the Cloud Agent form', async () => {
    const root = await mount();

    expect(root.findAll(node => Object.is(node.type, EDIT_PANEL))).toHaveLength(0);
    const texts = root.findAll(node => Object.is(node.type, TEXT));
    expect(texts.map(node => node.props.children)).toContain('Manage on the web');
  });

  it('starts the child queries in parallel while the detail fetch is pending', async () => {
    state.pending = true;

    await mount({ triggerId: 'x', organizationId: 'org-1' });

    expect(state.calls.cloudTrigger).toEqual([['x', 'org-1', true]]);
    expect(state.calls.deliveries).toEqual([['x', 'org-1', true]]);
    expect(state.calls.models).toEqual([['org-1', 'shared_services', { enabled: true }]]);
    // The profile scope comes from the detail payload, so it stays disabled
    // until the detail answers.
    expect(state.calls.profiles).toEqual([[undefined, false]]);
  });

  it('keeps the child queries disabled while the organization boundary resolves', async () => {
    state.boundaryResolving = true;
    state.detail = {
      ...state.detail,
      targetType: 'cloud_agent',
      kiloclawInstanceId: null,
    };

    const root = await mount({ triggerId: 'x', organizationId: 'org-1' });

    expect(root.findAll(node => String(node.type) === 'OrganizationBoundary')).toHaveLength(1);
    expect(state.calls.cloudTrigger).toEqual([['x', 'org-1', false]]);
    expect(state.calls.deliveries).toEqual([['x', 'org-1', false]]);
    expect(state.calls.models).toEqual([['org-1', 'shared_services', { enabled: false }]]);
    expect(state.calls.profiles).toEqual([['org-1', false]]);
  });

  it('prewarms the organization profiles for an editable Cloud Agent trigger', async () => {
    state.detail = {
      ...state.detail,
      targetType: 'cloud_agent',
      kiloclawInstanceId: null,
    };

    await mount({ triggerId: 'x', organizationId: 'org-1' });

    expect(state.calls.profiles).toEqual([['org-1', true]]);
  });

  it('prewarms the caller profiles for an editable trigger that runs as its creator', async () => {
    state.detail = {
      ...state.detail,
      targetType: 'cloud_agent',
      kiloclawInstanceId: null,
      executionUserId: 'user-1',
    };

    await mount({ triggerId: 'x', organizationId: 'org-1' });

    expect(state.calls.profiles).toEqual([[undefined, true]]);
  });

  it('does not prewarm profiles for a read-only Cloud Agent trigger', async () => {
    state.detail = {
      ...state.detail,
      targetType: 'cloud_agent',
      kiloclawInstanceId: null,
      canEdit: false,
      canEditReason: 'role',
    };

    await mount({ triggerId: 'x', organizationId: 'org-1' });

    expect(state.calls.profiles).toEqual([[undefined, false]]);
  });

  it('opens the edit panel for an editable existing-chat trigger', async () => {
    state.detail = {
      ...state.detail,
      targetType: 'cloud_agent_chat',
      cloudAgentSessionId: 'workspace_00000000-0000-4000-8000-000000000001',
      kiloclawInstanceId: null,
      githubRepo: null,
    };

    const root = await mount({ triggerId: 'x', organizationId: 'org-1' });

    expect(root.findAll(node => Object.is(node.type, EDIT_PANEL))).toHaveLength(1);
    expect(state.calls.profiles).toEqual([['org-1', true]]);
  });

  it('shows the chat id instead of a repository for a read-only existing-chat trigger', async () => {
    state.detail = {
      ...state.detail,
      targetType: 'cloud_agent_chat',
      cloudAgentSessionId: 'workspace_00000000-0000-4000-8000-000000000001',
      kiloclawInstanceId: null,
      githubRepo: null,
      canEdit: false,
      canEditReason: 'role',
    };

    const root = await mount({ triggerId: 'x', organizationId: 'org-1' });

    expect(root.findAll(node => Object.is(node.type, EDIT_PANEL))).toHaveLength(0);
    const kvRows = root.findAll(node => Object.is(node.type, 'KvRow'));
    expect(kvRows.some(node => node.props.label === 'Cloud Agent chat ID')).toBe(true);
    expect(
      kvRows.some(node => node.props.value === 'workspace_00000000-0000-4000-8000-000000000001')
    ).toBe(true);
  });

  it('sends the header Back control to the scoped triggers list', async () => {
    const root = await mount({ triggerId: 'x', organizationId: 'org-1' });

    const header = root.findByProps({ title: 'x' }).props as {
      onBack: () => void;
    };
    act(() => {
      header.onBack();
    });

    expect(dismissTo).toHaveBeenCalledWith('/(app)/(tabs)/(3_profile)/triggers?org=org-1');
  });
});
