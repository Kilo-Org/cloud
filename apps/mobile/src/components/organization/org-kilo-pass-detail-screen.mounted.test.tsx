/* eslint-disable max-lines -- One mounted suite drives the screen's scope gating, four load states, and its three mutations through mocked tRPC hooks. */
import { createElement, type ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { OrgKiloPassDetailScreen } from '@/components/organization/org-kilo-pass-detail-screen';
import { type OrgKiloPassDetail } from '@/components/organization/org-kilo-pass-detail-model';
import { i18n } from '@/i18n';
import { isolateLtrBidiText } from '@/lib/bidi';
import { act, type ReactTestInstance, type ReactTestRenderer } from '@/test/renderer';
import { renderWithProviders, waitFor } from '@/test/render-with-providers';

const PARENT_ID = '00000000-0000-4000-8000-000000000001';
const CHILD_ID = '00000000-0000-4000-8000-000000000002';
const RUN_ID = '00000000-0000-4000-8000-000000000003';
const BASE_RUN: NonNullable<OrgKiloPassDetail['latestRun']> = {
  id: RUN_ID,
  state: 'succeeded',
  window: {
    startsAt: '2026-02-01 12:00:00+00',
    endsAt: '2026-02-28 12:00:00+00',
  },
  failureCode: null,
  attemptCount: 1,
};

const boundary = vi.hoisted(() => {
  const org: { parentOrganizationId: string | null | undefined } | null = {
    parentOrganizationId: null,
  };
  return {
    organizationId: '00000000-0000-4000-8000-000000000001' as string | null,
    role: 'owner' as string,
    org,
    isResolving: false,
    isListFresh: true,
  };
});

const parentLinkState = vi.hoisted(() => ({
  parentLink: null as string | null | undefined,
  membershipUnavailable: false,
  membershipIsFetching: false,
  membershipRefetch: vi.fn(),
  calls: [] as { organizationId: string | null; enabled: boolean }[],
}));

const detailState = vi.hoisted(() => ({
  isPending: false,
  isError: false,
  isFetching: false,
  data: undefined as unknown,
  refetch: vi.fn(),
  calls: [] as { organizationId: string | null; enabled: boolean }[],
}));

const mutationFns = vi.hoisted(() => ({
  cancel: vi.fn(),
  resume: vi.fn(),
  retryRun: vi.fn(),
}));

const confirmMock = vi.hoisted(() => vi.fn());
const alertMock = vi.hoisted(() => vi.fn());
const toastMock = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }));

vi.mock('react-native', () => ({
  Alert: { alert: (...args: unknown[]) => alertMock(...args) },
  View: 'View',
}));

vi.mock('@/lib/hooks/use-organization-queries', () => ({
  isMoneyRole: (role?: string) =>
    role === 'owner' || role === 'admin' || role === 'billing_manager',
  useOrgBoundary: () => ({
    organizationId: boundary.organizationId,
    role: boundary.role,
    org: boundary.org,
    isResolving: boundary.isResolving,
    isListFresh: boundary.isListFresh,
  }),
  useOrgParentLink: (
    organizationId: string | null,
    _listParentLink: string | null | undefined,
    enabled = true
  ) => {
    parentLinkState.calls.push({ organizationId, enabled });
    const parentLink = parentLinkState.membershipUnavailable
      ? undefined
      : parentLinkState.parentLink;
    return {
      parentLink,
      membership: {
        data: parentLink === undefined ? undefined : { parent_organization_id: parentLink },
        isFetching: parentLinkState.membershipIsFetching,
        refetch: parentLinkState.membershipRefetch,
      },
      membershipUnavailable: parentLinkState.membershipUnavailable,
    };
  },
  useOrgKiloPassDetail: (organizationId: string | null, enabled: boolean) => {
    detailState.calls.push({ organizationId, enabled });
    return detailState;
  },
}));

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    organizations: {
      kiloPass: {
        detail: {
          queryKey: (input: { organizationId: string }) => [
            'organizations',
            'kiloPass',
            'detail',
            input.organizationId,
          ],
        },
        summary: {
          queryKey: (input: { organizationId: string }) => [
            'organizations',
            'kiloPass',
            'summary',
            input.organizationId,
          ],
        },
        cancel: {
          mutationOptions: (options: Record<string, unknown> = {}) => ({
            ...options,
            mutationKey: ['cancel'],
            mutationFn: (input: { organizationId: string }) => mutationFns.cancel(input),
          }),
        },
        resume: {
          mutationOptions: (options: Record<string, unknown> = {}) => ({
            ...options,
            mutationKey: ['resume'],
            mutationFn: (input: { organizationId: string }) => mutationFns.resume(input),
          }),
        },
        retryRun: {
          mutationOptions: (options: Record<string, unknown> = {}) => ({
            ...options,
            mutationKey: ['retryRun'],
            mutationFn: (input: { organizationId: string; runId: string }) =>
              mutationFns.retryRun(input),
          }),
        },
      },
    },
  }),
}));

vi.mock('sonner-native', () => ({ toast: toastMock }));
vi.mock('@/components/ui/dialog', () => ({
  useConfirmDialog: () => ({ confirm: confirmMock, dialog: null }),
}));

vi.mock('@/components/organization/organization-boundary', () => ({
  OrganizationBoundary: 'OrganizationBoundary',
}));
vi.mock('@/components/organization/permission-denied', () => ({
  PermissionDenied: (props: { description?: string }) =>
    createElement('PermissionDenied', props, props.description),
}));
vi.mock('@/components/organization/billing-card-skeleton', () => ({
  BillingCardSkeleton: 'BillingCardSkeleton',
}));
vi.mock('@/components/screen-header', () => ({
  ScreenHeader: (props: { title?: string }) => createElement('ScreenHeader', props, props.title),
}));
vi.mock('@/components/tab-screen', () => ({ TabScreenScrollView: 'TabScreenScrollView' }));
vi.mock('@/components/empty-state', async () => {
  const { createElement: h } = await import('react');
  return {
    EmptyState: (props: { title?: string; description?: ReactNode; action?: ReactNode }) =>
      h('EmptyState', props, props.title, props.description, props.action),
    StateAction: (props: { label?: string; onPress?: () => void }) =>
      h('StateAction', props, props.label),
  };
});
vi.mock('@/components/ui/button', async () => {
  const { createElement: h } = await import('react');
  return {
    Button: (props: Record<string, unknown> & { children?: ReactNode }) =>
      h('Button', props, props.children),
  };
});
vi.mock('@/components/ui/card', () => ({ Card: 'Card' }));
vi.mock('@/components/ui/icons', () => ({
  AlertCircle: 'AlertCircle',
  AlertTriangle: 'AlertTriangle',
  Building2: 'Building2',
  RotateCcw: 'RotateCcw',
  Users: 'Users',
}));
vi.mock('@/components/ui/kv-row', async () => {
  const { createElement: h } = await import('react');
  return { KvRow: (props: Record<string, unknown>) => h('KvRow', props) };
});
vi.mock('@/components/ui/row-frame', async () => {
  const { createElement: h } = await import('react');
  return {
    RowFrame: (props: { title?: string; subtitle?: { text?: string } }) =>
      h('RowFrame', props, props.title, props.subtitle?.text),
  };
});
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/section', async () => {
  const { createElement: h } = await import('react');
  return {
    Section: (props: { label?: string; children?: ReactNode }) =>
      h('Section', props, props.label, props.children),
  };
});
vi.mock('@/components/ui/text', async () => {
  const { createElement: h } = await import('react');
  return {
    Text: (props: Record<string, unknown> & { children?: ReactNode }) =>
      h('Text', props, props.children),
  };
});
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ destructive: '#ff0000', warn: '#ffaa00', mutedForeground: '#666666' }),
}));
vi.mock('@/lib/organization-navigation', () => ({
  ORGANIZATION_HUB_PATH: '/(app)/(tabs)/(3_profile)/organization',
}));

function detail(overrides: Partial<OrgKiloPassDetail> = {}): OrgKiloPassDetail {
  return {
    state: 'active',
    commercialState: 'active',
    processingCondition: 'ready',
    tier: 'tier_49',
    cadence: 'monthly',
    terms: {
      tier: 'tier_49',
      tierName: 'Pro',
      pricePerPassUsd: 49,
      baseCreditsPerPassUsd: 49,
      bonusCreditsPerPassUsd: 19.6,
      unlockSpendPerPassUsd: 100,
      bonusMode: 'after_base',
    },
    paidSeatCount: 3,
    nextPaidSeatCount: 3,
    planVersion: 1,
    paidThrough: '2026-02-28 12:00:00+00',
    currentWindow: {
      startsAt: '2026-02-01 12:00:00+00',
      endsAt: '2026-02-28 12:00:00+00',
    },
    nextWindowStartsAt: '2026-03-01 12:00:00+00',
    latestRun: BASE_RUN,
    currentAllocations: [
      {
        organizationId: PARENT_ID,
        organizationName: 'Acme',
        passCount: 1,
        kind: 'parent',
        hasProratedCredits: false,
        baseCreditsMicrodollars: 49_000_000,
        qualifyingSpendMicrodollars: 0,
        unlockTargetMicrodollars: 100_000_000,
        bonusCreditsMicrodollars: 0,
        bonusState: 'locked',
      },
      {
        organizationId: CHILD_ID,
        organizationName: 'Acme West',
        passCount: 2,
        kind: 'child',
        hasProratedCredits: false,
        baseCreditsMicrodollars: 98_000_000,
        qualifyingSpendMicrodollars: 0,
        unlockTargetMicrodollars: 200_000_000,
        bonusCreditsMicrodollars: 0,
        bonusState: 'locked',
      },
    ],
    nextAllocations: [
      { organizationId: PARENT_ID, organizationName: 'Acme', passCount: 1, kind: 'parent' },
      { organizationId: CHILD_ID, organizationName: 'Acme West', passCount: 2, kind: 'child' },
    ],
    ...overrides,
  };
}

function resetState() {
  boundary.organizationId = PARENT_ID;
  boundary.role = 'owner';
  boundary.org = { parentOrganizationId: null };
  boundary.isResolving = false;
  boundary.isListFresh = true;
  parentLinkState.parentLink = null;
  parentLinkState.membershipUnavailable = false;
  parentLinkState.membershipIsFetching = false;
  parentLinkState.membershipRefetch.mockClear();
  parentLinkState.calls.length = 0;
  detailState.isPending = false;
  detailState.isError = false;
  detailState.isFetching = false;
  detailState.data = undefined;
  detailState.refetch.mockClear();
  detailState.calls.length = 0;
  mutationFns.cancel.mockReset();
  mutationFns.resume.mockReset();
  mutationFns.retryRun.mockReset();
  confirmMock.mockReset();
  alertMock.mockReset();
  toastMock.error.mockClear();
  toastMock.success.mockClear();
}

function nodesOfType(renderer: ReactTestRenderer, type: string): ReactTestInstance[] {
  return renderer.root.findAll(node => String(node.type) === type);
}

function buttonByTestId(
  renderer: ReactTestRenderer,
  testID: string
): ReactTestInstance | undefined {
  return nodesOfType(renderer, 'Button').find(node => node.props.testID === testID);
}

function kvValues(renderer: ReactTestRenderer): Record<string, unknown> {
  return Object.fromEntries(
    nodesOfType(renderer, 'KvRow').map(node => [String(node.props.label), node.props.value])
  );
}

beforeEach(() => {
  resetState();
});

describe('OrgKiloPassDetailScreen scope gating', () => {
  it('never fires the detail read for a child organization and shows the parent-only explanation', async () => {
    parentLinkState.parentLink = '00000000-0000-4000-8000-000000000009';
    const { renderer, unmount } = await renderWithProviders(createElement(OrgKiloPassDetailScreen));

    expect(detailState.calls.every(call => !call.enabled)).toBe(true);
    const empty = nodesOfType(renderer, 'EmptyState')[0];
    expect(empty?.props.title).toBe(i18n.t('organization.kiloPass.detail.parentOnlyTitle'));
    expect(empty?.props.description).toBe(
      i18n.t('organization.kiloPass.detail.parentOnlyDescription')
    );
    expect(buttonByTestId(renderer, 'org-kilo-pass-cancel')).toBeUndefined();
    expect(buttonByTestId(renderer, 'org-kilo-pass-resume')).toBeUndefined();
    expect(JSON.stringify(renderer.toJSON())).not.toMatch(/add kilo pass|checkout|setup|restart/i);
    unmount();
  });

  it('waits without firing the detail read while the parent link is unknown', async () => {
    boundary.isListFresh = false;
    parentLinkState.parentLink = undefined;
    const { renderer, unmount } = await renderWithProviders(createElement(OrgKiloPassDetailScreen));

    expect(detailState.calls.every(call => !call.enabled)).toBe(true);
    expect(nodesOfType(renderer, 'BillingCardSkeleton')).toHaveLength(1);
    expect(nodesOfType(renderer, 'EmptyState')).toHaveLength(0);
    unmount();
  });

  it('retries the membership read when an unknown parent link cannot be resolved', async () => {
    boundary.isListFresh = false;
    parentLinkState.parentLink = undefined;
    parentLinkState.membershipUnavailable = true;
    const { renderer, unmount } = await renderWithProviders(createElement(OrgKiloPassDetailScreen));

    expect(detailState.calls.every(call => !call.enabled)).toBe(true);
    const retry = nodesOfType(renderer, 'StateAction')[0];
    expect(retry?.props.label).toBe(i18n.t('common.retry'));
    await act(() => {
      (retry?.props.onPress as (() => void) | undefined)?.();
    });
    expect(parentLinkState.membershipRefetch).toHaveBeenCalledTimes(1);
    expect(detailState.refetch).not.toHaveBeenCalled();
    unmount();
  });

  it('denies non-billing roles without firing the detail read', async () => {
    boundary.role = 'member';
    const { renderer, unmount } = await renderWithProviders(createElement(OrgKiloPassDetailScreen));

    expect(detailState.calls.every(call => !call.enabled)).toBe(true);
    const denied = nodesOfType(renderer, 'PermissionDenied')[0];
    expect(denied?.props.description).toBe(i18n.t('organization.kiloPass.detail.permissionDenied'));
    unmount();
  });
});

describe('OrgKiloPassDetailScreen load states', () => {
  it('renders the loading skeleton while the detail read is pending', async () => {
    detailState.isPending = true;
    const { renderer, unmount } = await renderWithProviders(createElement(OrgKiloPassDetailScreen));

    expect(detailState.calls).toContainEqual({ organizationId: PARENT_ID, enabled: true });
    expect(nodesOfType(renderer, 'BillingCardSkeleton')).toHaveLength(1);
    unmount();
  });

  it('renders the error state with a retry that refetches the detail read', async () => {
    detailState.isError = true;
    const { renderer, unmount } = await renderWithProviders(createElement(OrgKiloPassDetailScreen));

    const empty = nodesOfType(renderer, 'EmptyState')[0];
    expect(empty?.props.title).toBe(i18n.t('organization.kiloPass.detail.loadError'));
    const retry = nodesOfType(renderer, 'StateAction')[0];
    await act(() => {
      (retry?.props.onPress as (() => void) | undefined)?.();
    });
    expect(detailState.refetch).toHaveBeenCalledTimes(1);
    unmount();
  });

  it('keeps stale detail data visible when a background refetch fails', async () => {
    detailState.isError = true;
    detailState.data = detail();
    const { renderer, unmount } = await renderWithProviders(createElement(OrgKiloPassDetailScreen));

    expect(nodesOfType(renderer, 'EmptyState')).toHaveLength(0);
    expect(kvValues(renderer)[i18n.t('organization.kiloPass.detail.tier')]).toBe('Pro');
    unmount();
  });

  it('renders agreed terms directly and exposes no purchase or external billing links', async () => {
    detailState.data = detail({
      tier: 'tier_19',
      terms: {
        ...detail().terms,
        tier: 'tier_19',
        tierName: 'Legacy Team',
        baseCreditsPerPassUsd: 37.5,
      },
    });
    const { renderer, unmount } = await renderWithProviders(createElement(OrgKiloPassDetailScreen));

    const values = kvValues(renderer);
    expect(values[i18n.t('organization.kiloPass.detail.tier')]).toBe('Legacy Team');
    expect(values[i18n.t('organization.kiloPass.detail.creditsPerPass')]).toBe(
      isolateLtrBidiText('$37.5')
    );
    expect(JSON.stringify(renderer.toJSON())).not.toMatch(
      /add kilo pass|checkout|setup|restart|manage on web|billing settings/i
    );
    unmount();
  });
});

describe('OrgKiloPassDetailScreen mutations', () => {
  it('offers retry for a failed processing condition and retries the failed run', async () => {
    detailState.data = detail({
      state: 'failed',
      processingCondition: 'failed',
      latestRun: {
        ...BASE_RUN,
        id: RUN_ID,
        state: 'failed',
        failureCode: 'provider_error',
        attemptCount: 2,
      },
    });
    const { renderer, queryClient, unmount } = await renderWithProviders(
      createElement(OrgKiloPassDetailScreen)
    );
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');

    const retry = buttonByTestId(renderer, 'org-kilo-pass-retry-run');
    expect(retry).toBeDefined();
    await act(async () => {
      (retry?.props.onPress as (() => void) | undefined)?.();
      await Promise.resolve();
    });

    expect(mutationFns.retryRun).toHaveBeenCalledWith({ organizationId: PARENT_ID, runId: RUN_ID });
    await waitFor(() => toastMock.success.mock.calls.length > 0);
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: ['organizations', 'kiloPass', 'detail', PARENT_ID],
    });
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: ['organizations', 'kiloPass', 'summary', PARENT_ID],
    });
    unmount();
  });

  it('does not offer retry when the failed condition has no retryable run', async () => {
    detailState.data = detail({
      state: 'failed',
      processingCondition: 'failed',
      latestRun: { ...BASE_RUN, state: 'succeeded' },
    });
    const { renderer, unmount } = await renderWithProviders(createElement(OrgKiloPassDetailScreen));

    expect(buttonByTestId(renderer, 'org-kilo-pass-retry-run')).toBeUndefined();
    expect(nodesOfType(renderer, 'RowFrame').length).toBeGreaterThan(0);
    unmount();
  });

  it('confirms cancel through the destructive dialog and invalidates detail and summary', async () => {
    detailState.data = detail();
    const { renderer, queryClient, unmount } = await renderWithProviders(
      createElement(OrgKiloPassDetailScreen)
    );
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    const cancel = buttonByTestId(renderer, 'org-kilo-pass-cancel');
    expect(cancel).toBeDefined();
    expect(alertMock).not.toHaveBeenCalled();

    await act(() => {
      (cancel?.props.onPress as (() => void) | undefined)?.();
    });
    expect(confirmMock).toHaveBeenCalledTimes(1);
    const request = confirmMock.mock.calls[0]?.[0] as
      | { title?: string; confirmLabel?: string; onConfirm?: () => void }
      | undefined;
    expect(request?.title).toBe(i18n.t('kiloPass.manage.cancel'));
    expect(request?.confirmLabel).toBe(i18n.t('kiloPass.manage.cancel'));

    await act(async () => {
      request?.onConfirm?.();
      await Promise.resolve();
    });
    expect(mutationFns.cancel).toHaveBeenCalledWith({ organizationId: PARENT_ID });
    await waitFor(() => toastMock.success.mock.calls.length > 0);
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: ['organizations', 'kiloPass', 'detail', PARENT_ID],
    });
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: ['organizations', 'kiloPass', 'summary', PARENT_ID],
    });
    unmount();
  });

  it('confirms resume through a non-destructive alert', async () => {
    detailState.data = detail({
      state: 'cancel_at_period_end',
      commercialState: 'cancel_at_period_end',
    });
    const { renderer, queryClient, unmount } = await renderWithProviders(
      createElement(OrgKiloPassDetailScreen)
    );
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    const resume = buttonByTestId(renderer, 'org-kilo-pass-resume');
    expect(resume).toBeDefined();

    await act(() => {
      (resume?.props.onPress as (() => void) | undefined)?.();
    });
    expect(alertMock).toHaveBeenCalledTimes(1);
    const buttons = alertMock.mock.calls[0]?.[2] as
      | { text?: string; onPress?: () => void }[]
      | undefined;
    expect(confirmMock).not.toHaveBeenCalled();
    await act(async () => {
      buttons?.[1]?.onPress?.();
      await Promise.resolve();
    });
    expect(mutationFns.resume).toHaveBeenCalledWith({ organizationId: PARENT_ID });
    await waitFor(() => toastMock.success.mock.calls.length > 0);
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: ['organizations', 'kiloPass', 'detail', PARENT_ID],
    });
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: ['organizations', 'kiloPass', 'summary', PARENT_ID],
    });
    unmount();
  });

  it('surfaces mutation failures as the server error message', async () => {
    detailState.data = detail();
    mutationFns.cancel.mockRejectedValueOnce(new Error('Scheduling failed'));
    const { renderer, unmount } = await renderWithProviders(createElement(OrgKiloPassDetailScreen));

    const cancel = buttonByTestId(renderer, 'org-kilo-pass-cancel');
    await act(() => {
      (cancel?.props.onPress as (() => void) | undefined)?.();
    });
    const request = confirmMock.mock.calls[0]?.[0] as { onConfirm?: () => void } | undefined;
    await act(async () => {
      request?.onConfirm?.();
      await Promise.resolve();
    });
    await waitFor(() => toastMock.error.mock.calls.length > 0);
    expect(toastMock.error).toHaveBeenCalledWith('Scheduling failed');
    unmount();
  });
});
