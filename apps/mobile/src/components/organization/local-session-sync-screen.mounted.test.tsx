import { createElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { LocalSessionSyncScreen } from '@/components/organization/local-session-sync-screen';
import { i18n } from '@/i18n';
import { act, type ReactTestInstance, type ReactTestRenderer } from '@/test/renderer';
import { renderWithProviders } from '@/test/render-with-providers';

type BoundaryFixture = {
  organizationId: string | null;
  role: string | undefined;
  org: { organizationName: string; isTrialExpiredForEnforcement: boolean } | null;
  isResolving: boolean;
};

type MembershipFixture = {
  data: { settings: { localSessionSync: unknown } } | undefined;
  isPending: boolean;
  isError: boolean;
  isFetching: boolean;
  refetch: ReturnType<typeof vi.fn>;
};

const boundary: BoundaryFixture = vi.hoisted(() => ({
  organizationId: 'org-1',
  role: 'owner',
  org: {
    organizationName: 'Acme',
    isTrialExpiredForEnforcement: false,
  },
  isResolving: false,
}));

const membership: MembershipFixture = vi.hoisted(() => ({
  data: { settings: { localSessionSync: 'allow' } },
  isPending: false,
  isError: false,
  isFetching: false,
  refetch: vi.fn(),
}));

const saveMutation = vi.hoisted(() => ({ mutateAsync: vi.fn() }));

vi.mock('expo-router', () => ({ useRouter: () => ({ back: vi.fn() }) }));
vi.mock('react-native', () => ({
  Platform: { OS: 'ios' },
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  Switch: 'Switch',
  View: 'View',
  useColorScheme: () => 'light',
}));
vi.mock('@/components/organization/organization-boundary', () => ({
  OrganizationBoundary: 'OrganizationBoundary',
}));
vi.mock('@/components/query-error', () => ({ QueryError: 'QueryError' }));
vi.mock('@/components/screen-header', () => ({ ScreenHeader: 'ScreenHeader' }));
vi.mock('@/components/tab-screen', () => ({ TabScreenScrollView: 'ScrollView' }));
vi.mock('@/components/empty-state', () => ({ EmptyState: 'EmptyState' }));
vi.mock('@/components/ui/accessible-status', () => ({ AccessibleStatus: 'AccessibleStatus' }));
vi.mock('@/components/ui/button', () => ({ Button: 'Button' }));
vi.mock('@/components/ui/card', () => ({ Card: 'Card' }));
vi.mock('@/components/ui/icons', () => ({ Cloud: 'Cloud' }));
vi.mock('@/components/ui/preference-row', () => ({ PreferenceRow: 'PreferenceRow' }));
vi.mock('@/components/ui/row-group', () => ({ RowGroup: 'RowGroup' }));
vi.mock('@/components/ui/row-skeleton', () => ({ RowSkeleton: 'RowSkeleton' }));
vi.mock('@/components/ui/text', () => ({ Text: 'Text' }));
vi.mock('@/lib/hooks/use-organization-queries', () => ({
  useOrgBoundary: () => boundary,
  useOrgWithMembers: () => membership,
}));
vi.mock('@/lib/hooks/use-org-settings-queries', () => ({
  useSaveOrgLocalSessionSync: () => saveMutation,
}));

beforeEach(() => {
  boundary.organizationId = 'org-1';
  boundary.role = 'owner';
  boundary.org = { organizationName: 'Acme', isTrialExpiredForEnforcement: false };
  boundary.isResolving = false;
  membership.data = { settings: { localSessionSync: 'allow' } };
  membership.isPending = false;
  membership.isError = false;
  membership.isFetching = false;
  membership.refetch.mockReset();
  saveMutation.mutateAsync.mockReset();
  saveMutation.mutateAsync.mockResolvedValue({ localSessionSync: 'deny' });
});

function mount() {
  return renderWithProviders(createElement(LocalSessionSyncScreen));
}

function preferenceRow(renderer: ReactTestRenderer) {
  return renderer.root.find(node => String(node.type) === 'PreferenceRow');
}

function statusMessages(renderer: ReactTestRenderer): string[] {
  return renderer.root
    .findAll(node => String(node.type) === 'AccessibleStatus')
    .map(node => node.props.message)
    .filter((message): message is string => typeof message === 'string');
}

function buttons(renderer: ReactTestRenderer) {
  return renderer.root.findAll(node => String(node.type) === 'Button');
}

function buttonLabel(button: ReactTestInstance) {
  return button.findAll(node => String(node.type) === 'Text')[0]?.props.children;
}

describe('LocalSessionSyncScreen', () => {
  it('shows a PreferenceRow-shaped skeleton while the membership read is pending', async () => {
    membership.data = undefined;
    membership.isPending = true;
    const { renderer, unmount } = await mount();

    const skeleton = renderer.root.find(node => String(node.type) === 'RowSkeleton');
    expect(skeleton.props.trailing).toBe('switch');
    expect(skeleton.props.subtitle).toBe(true);
    expect(skeleton.props.rowFrame).toBe(true);
    expect(renderer.root.findAll(node => String(node.type) === 'PreferenceRow')).toEqual([]);
    unmount();
  });

  it('renders a retryable QueryError when the membership read fails', async () => {
    membership.data = undefined;
    membership.isError = true;
    const { renderer, unmount } = await mount();

    const error = renderer.root.find(node => String(node.type) === 'QueryError');
    expect(error.props.message).toBe(i18n.t('organizationLocalSessionSync.loadError'));
    (error.props.onRetry as () => void)();
    expect(membership.refetch).toHaveBeenCalledOnce();
    unmount();
  });

  it('renders an unavailable EmptyState when the settled payload has no settings', async () => {
    membership.data = undefined;
    const { renderer, unmount } = await mount();

    const empty = renderer.root.find(node => String(node.type) === 'EmptyState');
    expect(empty.props.title).toBe(i18n.t('organizationLocalSessionSync.unavailableTitle'));
    expect(empty.props.description).toBe(i18n.t('organizationLocalSessionSync.unavailable'));
    unmount();
  });

  it('keeps a missing organization on the shared boundary', async () => {
    boundary.organizationId = null;
    boundary.org = null;
    const { renderer, unmount } = await mount();

    const boundaryNode = renderer.root.find(node => String(node.type) === 'OrganizationBoundary');
    expect(boundaryNode.props.title).toBe(i18n.t('organizationLocalSessionSync.title'));
    unmount();
  });

  it('saves a toggled policy for an owner and reports the attempt inline', async () => {
    let resolveSave: ((value: unknown) => void) | undefined = undefined;
    saveMutation.mutateAsync.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          resolveSave = resolve;
        })
    );
    const { renderer, unmount } = await mount();

    const row = preferenceRow(renderer);
    expect(row.props.value).toBe(true);
    expect(row.props.disabled).toBe(false);

    await act(async () => {
      (row.props.onValueChange as (value: boolean) => void)(false);
      await Promise.resolve();
    });
    expect(saveMutation.mutateAsync).toHaveBeenCalledWith({
      organizationId: 'org-1',
      localSessionSync: 'deny',
    });
    expect(statusMessages(renderer)).toContain(i18n.t('organizationGuardrails.statusSaving'));

    await act(async () => {
      resolveSave?.({ localSessionSync: 'deny' });
      await Promise.resolve();
    });
    expect(statusMessages(renderer)).toContain(i18n.t('organizationGuardrails.statusSaved'));
    unmount();
  });

  it('shows a denied policy as an off switch and writes allow when toggled on', async () => {
    membership.data = { settings: { localSessionSync: 'deny' } };
    const { renderer, unmount } = await mount();

    const row = preferenceRow(renderer);
    expect(row.props.value).toBe(false);
    await act(async () => {
      (row.props.onValueChange as (value: boolean) => void)(true);
      await Promise.resolve();
    });
    expect(saveMutation.mutateAsync).toHaveBeenCalledWith({
      organizationId: 'org-1',
      localSessionSync: 'allow',
    });
    unmount();
  });

  it('keeps the localized inline failure when a save is rejected', async () => {
    let rejectSave: ((error: unknown) => void) | undefined = undefined;
    saveMutation.mutateAsync.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectSave = reject;
        })
    );
    const { renderer, unmount } = await mount();

    await act(async () => {
      (preferenceRow(renderer).props.onValueChange as (value: boolean) => void)(false);
      await Promise.resolve();
    });
    await act(async () => {
      rejectSave?.(new Error('network unavailable'));
      await Promise.resolve();
    });

    expect(statusMessages(renderer)).toContain(i18n.t('organizationGuardrails.statusFailed'));
    expect(statusMessages(renderer)).not.toContain('network unavailable');
    unmount();
  });

  it('shows read-only copy without mutation controls for a member', async () => {
    boundary.role = 'member';
    const { renderer, unmount } = await mount();

    expect(preferenceRow(renderer).props.disabled).toBe(true);
    expect(statusMessages(renderer)).toContain(
      i18n.t('organizationLocalSessionSync.readOnlyStatus')
    );
    expect(buttons(renderer)).toEqual([]);
    unmount();
  });

  it('offers repair actions for an editable admin when the stored value is unreadable', async () => {
    membership.data = { settings: { localSessionSync: null } };
    const { renderer, unmount } = await mount();

    const row = preferenceRow(renderer);
    expect(row.props.value).toBe(false);
    expect(row.props.disabled).toBe(true);
    expect(statusMessages(renderer)).toContain(
      i18n.t('organizationLocalSessionSync.unreadableEditable')
    );
    const controls = buttons(renderer);
    expect(controls.map(button => buttonLabel(button))).toEqual([
      i18n.t('organizationLocalSessionSync.repairKeepOff'),
      i18n.t('organizationLocalSessionSync.repairAllow'),
    ]);
    const keepOff = controls[0];
    const allow = controls[1];
    if (!keepOff || !allow) {
      throw new Error('expected both repair buttons');
    }

    await act(async () => {
      (keepOff.props.onPress as () => void)();
      await Promise.resolve();
    });
    expect(saveMutation.mutateAsync).toHaveBeenLastCalledWith({
      organizationId: 'org-1',
      localSessionSync: 'deny',
    });
    await act(async () => {
      (allow.props.onPress as () => void)();
      await Promise.resolve();
    });
    expect(saveMutation.mutateAsync).toHaveBeenLastCalledWith({
      organizationId: 'org-1',
      localSessionSync: 'allow',
    });
    unmount();
  });

  it('hides repair actions and instructions for a read-only member with an unreadable value', async () => {
    boundary.role = 'member';
    membership.data = { settings: { localSessionSync: null } };
    const { renderer, unmount } = await mount();

    expect(preferenceRow(renderer).props.disabled).toBe(true);
    expect(buttons(renderer)).toEqual([]);
    const messages = statusMessages(renderer);
    expect(messages).toContain(i18n.t('organizationLocalSessionSync.unreadableReadonly'));
    expect(messages).not.toContain(i18n.t('organizationLocalSessionSync.unreadableEditable'));
    unmount();
  });

  it('disables the switch and shows read-only plan copy for a trial-locked admin', async () => {
    boundary.org = { organizationName: 'Acme', isTrialExpiredForEnforcement: true };
    membership.data = { settings: { localSessionSync: 'allow' } };
    const { renderer, unmount } = await mount();

    expect(preferenceRow(renderer).props.disabled).toBe(true);
    expect(statusMessages(renderer)).toContain(i18n.t('organization.hub.planEnded'));
    expect(buttons(renderer)).toEqual([]);
    unmount();
  });

  it('points a trial-locked admin at a subscription instead of hidden repair controls', async () => {
    boundary.org = { organizationName: 'Acme', isTrialExpiredForEnforcement: true };
    membership.data = { settings: { localSessionSync: null } };
    const { renderer, unmount } = await mount();

    expect(preferenceRow(renderer).props.disabled).toBe(true);
    expect(buttons(renderer)).toEqual([]);
    const messages = statusMessages(renderer);
    expect(messages).toContain(i18n.t('organizationLocalSessionSync.unreadableTrialLocked'));
    expect(messages).not.toContain(i18n.t('organizationLocalSessionSync.unreadableEditable'));
    unmount();
  });
});
