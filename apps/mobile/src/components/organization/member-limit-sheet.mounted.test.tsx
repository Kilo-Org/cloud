/* eslint-disable max-lines -- the surface, role-gate and validation cases share the sheet's mounted harness. */
import { createElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { formatNumber } from '@/lib/format';
import { ORGANIZATION_TRIAL_EXPIRED_MESSAGE } from '@/lib/server-error-copy';
import { act, type TestRenderer } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';
import { InviteMemberSheet } from './invite-member-sheet';
import { MemberLimitSheet } from './member-limit-sheet';
import {
  type OrganizationBoundaryFixture,
  resetOrganizationBoundary,
} from './member-limit-sheet.mounted.test-helpers';

const boundary = vi.hoisted((): OrganizationBoundaryFixture => ({
  organizationId: null,
  role: 'owner',
  org: null,
  isResolving: false,
}));
const query = vi.hoisted(() => ({
  data: undefined as
    | {
        members: {
          id: string;
          status: string;
          name?: string | null;
          email?: string | null;
          dailyUsageLimitUsd?: number | null;
          monthlyUsageLimitUsd?: number | null;
        }[];
        require_seats?: boolean;
        settings: { enable_usage_limits?: boolean; include_byok_in_usage_limits?: boolean };
      }
    | undefined,
  isLoading: false,
  isPending: false,
  isPaused: false,
  isError: false,
  isFetching: false,
  refetch: vi.fn(),
}));
vi.mock('expo-router', () => ({
  useRouter: () => ({ back: vi.fn() }),
  // The invite sheet's dismissal reads this through `usePopOnce`; this suite
  // never drives Android Back, so a focused route with no events is enough.
  useNavigation: () => ({ isFocused: () => true, addListener: () => () => undefined }),
  // None of these surfaces needs a focus effect to run, and the invite sheet
  // resets its form on every focus after mount, so running one per render
  // would loop.
  useFocusEffect: () => undefined,
}));
vi.mock('expo-haptics', () => ({ selectionAsync: vi.fn() }));
vi.mock('react-native', () => ({
  View: 'View',
  ScrollView: 'ScrollView',
  Pressable: 'Pressable',
  // The invite sheet's autofocus rule reads the window height.
  useWindowDimensions: () => ({ width: 390, height: 844 }),
  BackHandler: { addEventListener: () => ({ remove: () => undefined }) },
}));
vi.mock('@/components/centered-state', () => ({ CenteredState: 'CenteredState' }));
vi.mock('@/components/organization/organization-boundary', () => ({
  OrganizationBoundary: 'OrganizationBoundary',
}));
vi.mock('@/components/organization/member-row', () => ({ roleLabel: String }));
vi.mock('@/components/organization/invited-member-row-state', () => ({
  getInviteSuccessMessage: () => '',
}));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
// The real clearance reads the tab bar and the keyboard, neither of which this
// suite models: the surface still renders its body as the ScrollView host.
vi.mock('@/components/tab-screen', () => ({ SheetScrollView: 'ScrollView' }));
vi.mock('@/components/empty-state', () => ({
  EmptyState: 'EmptyState',
  StateAction: 'StateAction',
}));
vi.mock('@/components/ui/accessible-status', () => ({ AccessibleStatus: 'AccessibleStatus' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/form-field', () => ({ FormField: 'FormField' }));
vi.mock('@/components/ui/radio-group', () => ({
  RadioGroup: 'RadioGroup',
  radioItemA11y: () => ({}),
}));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/sheet-header', () => ({ SheetHeader: 'SheetHeader' }));
vi.mock('@/components/ui/dialog', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn(), dialog: null }),
}));
vi.mock('@/components/ui/icons', () => ({
  ArrowLeft: 'ArrowLeft',
  Check: 'Check',
  Lock: 'Lock',
}));
vi.mock('@/lib/a11y/announcing-toast', () => ({ announcingToast: { success: vi.fn() } }));
vi.mock('@/lib/analytics/posthog', () => ({
  captureEvent: vi.fn(),
  ORGANIZATION_MEMBER_INVITED_EVENT: 'invited',
}));
vi.mock('@/lib/hooks/use-theme-colors', () => ({ useThemeColors: () => ({}) }));
vi.mock('@/lib/hooks/use-organization-queries', () => ({
  useOrgBoundary: () => boundary,
  useOrgWithMembers: () => query,
  isActiveOrgMember: (member: { status: string }) => member.status === 'active',
  isMoneyRole: (role: string) => role === 'owner' || role === 'admin' || role === 'billing_manager',
}));
const mutations = vi.hoisted(() => {
  const updateMember = {
    mutate: vi.fn(),
    isError: false,
    isPending: false,
    error: null as Error | null,
  };
  return {
    updateMember,
    current: {
      invite: { isPending: false, isError: false, mutate: vi.fn(), reset: vi.fn() },
      updateMember,
    },
  };
});
const updateMember = mutations.updateMember;
vi.mock('@/lib/hooks/use-organization-mutations', () => ({
  useOrganizationMutations: () => mutations.current,
}));
vi.mock('@/lib/hooks/use-current-user-id', () => ({
  useCurrentUserId: () => ({ email: 'test@example.com' }),
}));

beforeEach(() => {
  resetOrganizationBoundary(boundary);
  query.data = undefined;
  query.isLoading = false;
  query.isPending = false;
  query.isPaused = false;
  query.isError = false;
  query.refetch.mockClear();
  updateMember.mutate.mockClear();
  updateMember.isError = false;
  updateMember.isPending = false;
  updateMember.error = null;
});

const sheets = [
  { name: 'member limit', element: createElement(MemberLimitSheet, { memberId: 'member-1' }) },
];

describe('organization sheet surfaces', () => {
  it.each(sheets)('lifts the $name error outside the form scroller', async ({ element }) => {
    query.isError = true;
    const { renderer, unmount } = await renderWithProviders(element);
    expect(renderer.root.findAll(node => String(node.type) === 'ScrollView')).toHaveLength(0);
    const error = renderer.root.find(node => String(node.type) === 'QueryError');
    const props = error.props as { placement?: string; onRetry: () => void };
    expect(props.placement).not.toBe('top');
    props.onRetry();
    expect(query.refetch).toHaveBeenCalledOnce();
    expect(renderer.toJSON()).toHaveLength(2);
    unmount();
  });

  it('centers a missing member without nesting the state in a scroller', async () => {
    query.data = { members: [], settings: {} };
    const { renderer, unmount } = await renderWithProviders(
      createElement(MemberLimitSheet, { memberId: 'missing' })
    );
    expect(renderer.root.findAll(node => String(node.type) === 'CenteredState')).toHaveLength(1);
    expect(renderer.root.findAll(node => String(node.type) === 'ScrollView')).toHaveLength(0);
    unmount();
  });

  it.each([...sheets, { name: 'invite', element: createElement(InviteMemberSheet) }])(
    'keeps the $name context boundary outside a scroller',
    async ({ element }) => {
      boundary.organizationId = null;
      boundary.org = null;
      const { renderer, unmount } = await renderWithProviders(element);
      expect(
        renderer.root.findAll(node => String(node.type) === 'OrganizationBoundary')
      ).toHaveLength(1);
      expect(renderer.root.findAll(node => String(node.type) === 'ScrollView')).toHaveLength(0);
      unmount();
    }
  );

  it('keeps Cancel usable on an empty invite, so the sheet can be left', async () => {
    const { renderer, unmount } = await renderWithProviders(createElement(InviteMemberSheet));
    const header = renderer.root.find(node => String(node.type) === 'SheetHeader');
    // The stub keeps the component's own props untyped; only these two are read.
    const headerProps = header.props as { disabled?: boolean; doneDisabled?: boolean };
    // The route no longer dismisses by a swipe, so an empty form must still be
    // closeable through Cancel.
    expect(headerProps.disabled).toBe(false);
    expect(headerProps.doneDisabled).toBe(true);
    unmount();
  });

  it.each([...sheets, { name: 'invite', element: createElement(InviteMemberSheet) }])(
    'keeps $name permission denial under the sheet header',
    async ({ element }) => {
      boundary.role = 'member';
      const { renderer, unmount } = await renderWithProviders(element);
      const header = renderer.root.find(node => String(node.type) === 'SheetHeader');
      // The denial keeps the sheet's title and close control, so the state
      // carries no way out of its own.
      expect(propsOf(header).variant).toBe('close');
      const emptyState = renderer.root.find(node => String(node.type) === 'EmptyState');
      expect(propsOf(emptyState).action).toBeUndefined();
      expect(renderer.root.findAll(node => String(node.type) === 'ScrollView')).toHaveLength(0);
      unmount();
    }
  );
});

describe('MemberLimitSheet role gate', () => {
  function deniedEmptyState(renderer: TestRenderer.ReactTestRenderer): Record<string, unknown> {
    // `PermissionDenied` is not mocked here, so its description reaches the
    // stubbed `EmptyState` as a prop.
    return propsOf(renderer.root.find(node => String(node.type) === 'EmptyState'));
  }

  it('opens the limit form for an admin, who manages members like the web card', async () => {
    boundary.role = 'admin';
    const { renderer, unmount } = await mountLimitForm(1200);

    expect(renderer.root.findAll(node => String(node.type) === 'FormField')).toHaveLength(1);
    expect(renderer.root.findAll(node => String(node.type) === 'Button').length).toBeGreaterThan(0);
    expect(renderer.root.findAll(node => String(node.type) === 'EmptyState')).toHaveLength(0);
    unmount();
  });

  it.each([{ role: 'member' }, { role: 'billing_manager' }])(
    'denies a $role with the shared role copy',
    async ({ role }) => {
      boundary.role = role;
      const { renderer, unmount } = await mountLimitForm(1200);

      expect(deniedEmptyState(renderer).description).toBe(
        i18n.t('organization.memberLimit.permissionDenied')
      );
      expect(renderer.root.findAll(node => String(node.type) === 'FormField')).toHaveLength(0);
      unmount();
    }
  );
});

async function mountLimitForm(
  dailyUsageLimitUsd: number | null,
  {
    period = 'daily',
    monthlyUsageLimitUsd,
    requireSeats = true,
    enabled = true,
    includeByok = false,
  }: {
    period?: 'daily' | 'monthly';
    monthlyUsageLimitUsd?: number | null;
    requireSeats?: boolean;
    enabled?: boolean;
    includeByok?: boolean;
  } = {}
) {
  query.data = {
    members: [
      {
        id: 'member-1',
        status: 'active',
        name: 'Dana Member',
        email: 'dana@example.com',
        dailyUsageLimitUsd,
        monthlyUsageLimitUsd,
      },
    ],
    require_seats: requireSeats,
    settings: { enable_usage_limits: enabled, include_byok_in_usage_limits: includeByok },
  };
  const mounted = await renderWithProviders(
    createElement(MemberLimitSheet, { memberId: 'member-1', period })
  );
  return mounted;
}

function propsOf(instance: TestRenderer.ReactTestInstance): Record<string, unknown> {
  /* eslint-disable typescript-eslint/no-unsafe-member-access -- renderer props are an index signature */
  return instance.props as Record<string, unknown>;
  /* eslint-enable typescript-eslint/no-unsafe-member-access */
}

function formField(renderer: TestRenderer.ReactTestRenderer): Record<string, unknown> {
  return propsOf(renderer.root.find(node => String(node.type) === 'FormField'));
}

function saveButton(renderer: TestRenderer.ReactTestRenderer): Record<string, unknown> {
  // Save moved into the shared header, so the control's unavailable state is
  // the header's own `doneDisabled`.
  const header = renderer.root.find(node => String(node.type) === 'SheetHeader');
  return { disabled: propsOf(header).doneDisabled, onPress: propsOf(header).onDone };
}

const rangeMessage = i18n.t('organization.memberLimit.rangeError', {
  max: formatNumber(2000, i18n.language),
});
const blankWithoutLimitMessage = i18n.t('organization.memberLimit.blankWithoutLimitError', {
  max: formatNumber(2000, i18n.language),
});

describe('MemberLimitSheet error copy', () => {
  function accessibleStatusMessages(renderer: TestRenderer.ReactTestRenderer): (string | null)[] {
    return renderer.root
      .findAll(node => String(node.type) === 'AccessibleStatus')
      .map(node => propsOf(node).message as string | null);
  }

  /** The labels of the steps painted under a refusal line, in screen order. */
  function stepLabels(renderer: TestRenderer.ReactTestRenderer): string[] {
    return renderer.root
      .findAll(node => String(node.type) === 'Pressable')
      .map(node => propsOf(node).accessibilityLabel as string | undefined)
      .filter((label): label is string => typeof label === 'string');
  }

  const trialRefusal = () =>
    Object.assign(new Error(ORGANIZATION_TRIAL_EXPIRED_MESSAGE), {
      data: { code: 'FORBIDDEN', message: ORGANIZATION_TRIAL_EXPIRED_MESSAGE },
    });

  it('explains a lapsed organization plan instead of echoing the server sentence', async () => {
    updateMember.isError = true;
    updateMember.error = trialRefusal();
    const { renderer, unmount } = await mountLimitForm(1200);

    const messages = accessibleStatusMessages(renderer);
    // An owner may change the plan, so the copy offers the step and the sheet
    // paints it under the line.
    expect(messages).toContain(i18n.t('common.organizationTrialEndedBilling'));
    expect(messages).not.toContain(i18n.t('common.organizationTrialEnded'));
    expect(messages).not.toContain(ORGANIZATION_TRIAL_EXPIRED_MESSAGE);
    expect(stepLabels(renderer)).toEqual([i18n.t('organization.hub.manageBilling')]);
    unmount();
  });

  it('never shows an unexplained server sentence', async () => {
    updateMember.isError = true;
    updateMember.error = Object.assign(new Error('Failed to update user role'), {
      data: { code: 'NOT_FOUND', message: 'Failed to update user role' },
    });
    const { renderer, unmount } = await mountLimitForm(1200);

    const messages = accessibleStatusMessages(renderer);
    expect(messages).toContain(i18n.t('common.couldNotSaveSetting'));
    expect(messages).not.toContain('Failed to update user role');
    // A failure that is not the plan refusal offers no step.
    expect(stepLabels(renderer)).toEqual([]);
    unmount();
  });
});

describe('MemberLimitSheet pending membership read', () => {
  // A pending (not fetching yet, no data) read with no cached payload must
  // reach the skeleton, not the member-not-found state: the sheet had no
  // answer yet.
  it('shows the skeleton, not member-not-found, while the read is pending and unfetched', async () => {
    query.isPending = true;
    query.isLoading = false;
    query.data = undefined;

    const { renderer, unmount } = await renderWithProviders(
      createElement(MemberLimitSheet, { memberId: 'member-1' })
    );

    expect(renderer.root.findAll(node => String(node.type) === 'Skeleton').length).toBeGreaterThan(
      0
    );
    expect(renderer.root.findAll(node => String(node.type) === 'CenteredState')).toHaveLength(0);
    expect(renderer.root.findAll(node => String(node.type) === 'QueryError')).toHaveLength(0);
    unmount();
  });
});

describe('MemberLimitSheet validation', () => {
  it('preserves a legacy sub-cent amount in the editor and explains why it cannot be saved', async () => {
    const { renderer, unmount } = await mountLimitForm(12.000001, { monthlyUsageLimitUsd: 50 });

    expect(formField(renderer).defaultValue).toBe('12.000001');
    expect(formField(renderer).error).toBe(i18n.t('organization.memberLimit.centPrecisionError'));
    expect(saveButton(renderer).disabled).toBe(true);
    expect(updateMember.mutate).not.toHaveBeenCalled();
    unmount();
  });

  it('shows the range error on an above-maximum amount and keeps save disabled', async () => {
    const { renderer, unmount } = await mountLimitForm(1200);

    expect(formField(renderer).error).toBeUndefined();
    expect(saveButton(renderer).disabled).toBe(false);

    act(() => {
      (formField(renderer).onChangeText as (value: string) => void)('2500');
    });

    expect(formField(renderer).error).toBe(rangeMessage);
    expect(saveButton(renderer).disabled).toBe(true);
    unmount();
  });

  it('clears the error and re-enables save once the amount is back in range', async () => {
    const { renderer, unmount } = await mountLimitForm(1200);

    act(() => {
      (formField(renderer).onChangeText as (value: string) => void)('2500');
    });
    act(() => {
      (formField(renderer).onChangeText as (value: string) => void)('900');
    });

    expect(formField(renderer).error).toBeUndefined();
    expect(saveButton(renderer).disabled).toBe(false);
    unmount();
  });

  it('enables save for an amount typed with Arabic-Indic digits under the Arabic UI', async () => {
    await i18n.changeLanguage('ar');
    try {
      const { renderer, unmount } = await mountLimitForm(1200);

      act(() => {
        (formField(renderer).onChangeText as (value: string) => void)('٢٥');
      });

      expect(formField(renderer).error).toBeUndefined();
      expect(saveButton(renderer).disabled).toBe(false);
      unmount();
    } finally {
      await i18n.changeLanguage('en');
    }
  });

  it('explains a blank field on a member with no limit only after interaction', async () => {
    const { renderer, unmount } = await mountLimitForm(null);

    expect(formField(renderer).error).toBeUndefined();
    expect(saveButton(renderer).disabled).toBe(true);

    act(() => {
      (formField(renderer).onBlur as () => void)();
    });

    expect(formField(renderer).error).toBe(blankWithoutLimitMessage);
    expect(saveButton(renderer).disabled).toBe(true);
    unmount();
  });
});

describe('MemberLimitSheet monthly guardrail', () => {
  it('saves a monthly amount in cents without modifying the daily limit', async () => {
    const { renderer, unmount } = await mountLimitForm(1200, {
      period: 'monthly',
      monthlyUsageLimitUsd: 12_500.25,
    });
    expect(formField(renderer).label).toBe(i18n.t('organization.memberLimit.monthlyLimitLabel'));
    expect(formField(renderer).defaultValue).toBe('12500.25');

    act(() => {
      (formField(renderer).onChangeText as (value: string) => void)('99999.99');
    });
    expect(saveButton(renderer).disabled).toBe(false);
    act(() => {
      (saveButton(renderer).onPress as () => void)();
    });
    expect(updateMember.mutate).toHaveBeenCalledExactlyOnceWith(
      { memberId: 'member-1', monthlyUsageLimitUsd: 99_999.99 },
      expect.objectContaining({ onSuccess: expect.any(Function) })
    );
    unmount();
  });

  it('removes only the selected monthly limit', async () => {
    const { renderer, unmount } = await mountLimitForm(1200, {
      period: 'monthly',
      monthlyUsageLimitUsd: 0,
    });
    const remove = renderer.root.find(node => String(node.type) === 'Button');
    act(() => {
      (propsOf(remove).onPress as () => void)();
    });
    expect(updateMember.mutate).toHaveBeenCalledExactlyOnceWith(
      { memberId: 'member-1', monthlyUsageLimitUsd: null },
      expect.objectContaining({ onSuccess: expect.any(Function) })
    );
    unmount();
  });

  it.each([{ requireSeats: false }, { enabled: false }])(
    'withholds the monthly editor on a deep link when unavailable (%j)',
    async options => {
      const { renderer, unmount } = await mountLimitForm(1200, { period: 'monthly', ...options });
      expect(renderer.root.findAll(node => String(node.type) === 'FormField')).toHaveLength(0);
      expect(updateMember.mutate).not.toHaveBeenCalled();
      unmount();
    }
  );

  it.each([false, true])('describes BYOK counting only when enabled (%s)', async includeByok => {
    const { renderer, unmount } = await mountLimitForm(1200, { period: 'monthly', includeByok });
    const texts = renderer.root
      .findAll(node => String(node.type) === 'Text')
      .map(node => propsOf(node));
    expect(texts.map(text => text.children)).toContain(
      i18n.t('organization.memberLimit.guardrailDescription')
    );
    expect(
      texts.some(
        text => text.children === i18n.t('organization.memberLimit.trackedByokDescription')
      )
    ).toBe(includeByok);
    unmount();
  });
});
