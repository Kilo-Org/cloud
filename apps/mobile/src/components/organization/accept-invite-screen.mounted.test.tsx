import { QueryClientProvider } from '@tanstack/react-query';
import { createElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { act } from '@/test/renderer';
import { createTestQueryClient, renderWithProviders, waitFor } from '@/test/render-with-providers';

import { i18n } from '@/i18n';
import { PROFILE_TAB_HREF } from '@/lib/profile-navigation';

import { AcceptInviteScreen } from './accept-invite-screen';

const mocks = vi.hoisted(() => ({
  mutateAsync: vi.fn<(token: string) => Promise<unknown>>(),
  replace: vi.fn<(href: unknown) => void>(),
  setOrganizationId: vi.fn<(organizationId: string | null) => void>(),
  signOut: vi.fn<() => Promise<void>>(),
  events: [] as string[],
}));

vi.mock('@/components/screen-header', async () => {
  const { createElement: h } = await import('react');
  return { ScreenHeader: (props: { title?: string }) => h('ScreenHeader', props) };
});

vi.mock('@/components/empty-state', async () => {
  const { createElement: h } = await import('react');
  return {
    StateAction: 'StateAction',
    EmptyState: (props: { title?: string; description?: string; action?: unknown }) =>
      h('EmptyState', props, props.action as never),
  };
});

vi.mock('@/components/ui/directional-icons', () => ({
  DirectionalArrowLeft: 'DirectionalArrowLeft',
}));

vi.mock('@/components/ui/icons', () => ({
  AlertCircle: 'AlertCircle',
  Building2: 'Building2',
  Check: 'Check',
  CheckCircle2: 'CheckCircle2',
  CircleX: 'CircleX',
  Clock: 'Clock',
  LogOut: 'LogOut',
  RotateCcw: 'RotateCcw',
  ShieldAlert: 'ShieldAlert',
  UserPlus: 'UserPlus',
  X: 'X',
}));

vi.mock('react-native', () => ({ View: 'View' }));

vi.mock('@/lib/hooks/use-accept-organization-invite', () => ({
  useAcceptOrganizationInvite: () => ({ mutateAsync: mocks.mutateAsync }),
}));

vi.mock('@/lib/auth/auth-context', () => ({
  useAuth: () => ({ signOut: mocks.signOut }),
}));

vi.mock('@/lib/organization-context', () => ({
  useOrganization: () => ({ setOrganizationId: mocks.setOrganizationId }),
}));

vi.mock('@/lib/navigation/stack-safe-replace', () => ({
  useStackSafeReplace: () => ({ replace: mocks.replace }),
}));

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    organizations: {
      list: { queryKey: () => ['organizations.list'] },
    },
  }),
}));

function actionWithLabel(
  renderer: Awaited<ReturnType<typeof renderWithProviders>>['renderer'],
  label: string
) {
  const action = renderer.root
    .findAllByType('StateAction')
    .find(node => node.props.label === label);
  if (!action) {
    throw new Error(`StateAction ${label} was not rendered`);
  }
  return action;
}

async function mount(token = 'invite-token') {
  const queryClient = createTestQueryClient();
  const invalidate = vi.spyOn(queryClient, 'invalidateQueries').mockImplementation(() => {
    mocks.events.push('invalidate');
    return Promise.resolve();
  });
  const rendered = await renderWithProviders(createElement(AcceptInviteScreen, { token }), {
    queryClient,
  });
  return { ...rendered, invalidate };
}

beforeEach(() => {
  mocks.mutateAsync.mockReset();
  mocks.replace.mockReset();
  mocks.setOrganizationId.mockReset();
  mocks.signOut.mockReset().mockResolvedValue(undefined);
  mocks.events.length = 0;
  mocks.setOrganizationId.mockImplementation(() => {
    mocks.events.push('select');
  });
  mocks.replace.mockImplementation(() => {
    mocks.events.push('replace');
  });
});

describe('AcceptInviteScreen', () => {
  it('confirms the invitation before sending the token', async () => {
    const { renderer, unmount } = await mount();

    expect(renderer.root.findByType('ScreenHeader').props.title).toBe(
      i18n.t('organization.acceptInvite.title')
    );
    const state = renderer.root.findByType('EmptyState');
    expect(state.props.title).toBe(i18n.t('organization.acceptInvite.title'));
    expect(state.props.description).toBe(i18n.t('organization.acceptInvite.description'));
    const accept = actionWithLabel(renderer, i18n.t('organization.acceptInvite.accept'));
    expect(accept.props.label).toBe(i18n.t('organization.acceptInvite.accept'));
    expect(mocks.mutateAsync).not.toHaveBeenCalled();
    unmount();
  });

  it('shows accepting, then invalidates, selects and opens the joined organization', async () => {
    const deferred = Promise.withResolvers<unknown>();
    mocks.mutateAsync.mockReturnValue(deferred.promise);
    const { renderer, unmount } = await mount();

    const accept = actionWithLabel(renderer, i18n.t('organization.acceptInvite.accept'));
    act(() => {
      (accept.props.onPress as () => void)();
    });

    expect(mocks.mutateAsync).toHaveBeenCalledWith('invite-token');
    expect(renderer.root.findByType('EmptyState').props.title).toBe(
      i18n.t('organization.acceptInvite.accepting')
    );
    expect(actionWithLabel(renderer, i18n.t('common.notNow'))).toBeDefined();

    deferred.resolve({ kind: 'accepted', organizationId: 'org-joined' });
    await waitFor(() => mocks.replace.mock.calls.length > 0);

    expect(renderer.root.findByType('EmptyState').props.title).toBe(
      i18n.t('organization.acceptInvite.acceptedTitle')
    );
    expect(
      actionWithLabel(renderer, i18n.t('organization.acceptInvite.openOrganization'))
    ).toBeDefined();
    expect(mocks.events).toEqual(['invalidate', 'select', 'replace']);
    expect(mocks.setOrganizationId).toHaveBeenCalledWith('org-joined');
    expect(mocks.replace).toHaveBeenCalledWith('/(app)/(tabs)/(3_profile)/organization/org-joined');
    unmount();
  });

  it('offers sign-out recovery when the organization requires SSO', async () => {
    mocks.mutateAsync.mockResolvedValue({ kind: 'sso_required' });
    const { renderer, unmount } = await mount();

    const accept = actionWithLabel(renderer, i18n.t('organization.acceptInvite.accept'));
    act(() => {
      (accept.props.onPress as () => void)();
    });
    await waitFor(
      () =>
        renderer.root.findByType('EmptyState').props.title ===
        i18n.t('organization.acceptInvite.ssoTitle')
    );

    expect(renderer.root.findByType('EmptyState').props.description).toBe(
      i18n.t('organization.acceptInvite.ssoDescription')
    );
    const signOut = actionWithLabel(renderer, i18n.t('common.signOut'));
    act(() => {
      (signOut.props.onPress as () => void)();
    });
    expect(mocks.signOut).toHaveBeenCalledTimes(1);
    unmount();
  });

  it('explains an expired invitation with an exit to profile', async () => {
    mocks.mutateAsync.mockResolvedValue({
      kind: 'invalid',
      reason: 'Invitation has expired',
    });
    const { renderer, unmount } = await mount();

    const accept = actionWithLabel(renderer, i18n.t('organization.acceptInvite.accept'));
    act(() => {
      (accept.props.onPress as () => void)();
    });
    await waitFor(
      () =>
        renderer.root.findByType('EmptyState').props.title ===
        i18n.t('organization.acceptInvite.invalidTitle')
    );

    expect(renderer.root.findByType('EmptyState').props.description).toBe(
      i18n.t('organization.members.inviteExpired')
    );
    const leave = actionWithLabel(renderer, i18n.t('organization.boundary.backToProfile'));
    act(() => {
      (leave.props.onPress as () => void)();
    });
    expect(mocks.replace).toHaveBeenCalledWith(PROFILE_TAB_HREF);
    unmount();
  });

  it('retries a failed acceptance from the error state', async () => {
    mocks.mutateAsync.mockResolvedValueOnce({ kind: 'error' });
    mocks.mutateAsync.mockResolvedValueOnce({ kind: 'sso_required' });
    const { renderer, unmount } = await mount();

    const accept = actionWithLabel(renderer, i18n.t('organization.acceptInvite.accept'));
    act(() => {
      (accept.props.onPress as () => void)();
    });
    await waitFor(
      () =>
        renderer.root.findByType('EmptyState').props.title ===
        i18n.t('organization.acceptInvite.errorTitle')
    );

    expect(renderer.root.findByType('EmptyState').props.description).toBe(
      i18n.t('organization.boundary.loadErrorMessage')
    );
    const retry = actionWithLabel(renderer, i18n.t('common.retry'));
    act(() => {
      (retry.props.onPress as () => void)();
    });
    expect(mocks.mutateAsync).toHaveBeenCalledTimes(2);
    await waitFor(
      () =>
        renderer.root.findByType('EmptyState').props.title ===
        i18n.t('organization.acceptInvite.ssoTitle')
    );
    unmount();
  });

  it('resets to confirm and ignores the previous token when the token changes', async () => {
    const first = Promise.withResolvers<unknown>();
    const second = Promise.withResolvers<unknown>();
    mocks.mutateAsync.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const { renderer, queryClient, unmount } = await mount('first-token');

    const accept = actionWithLabel(renderer, i18n.t('organization.acceptInvite.accept'));
    act(() => {
      (accept.props.onPress as () => void)();
    });
    expect(mocks.mutateAsync).toHaveBeenCalledWith('first-token');

    act(() => {
      renderer.update(
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(AcceptInviteScreen, { token: 'second-token' })
        )
      );
    });
    expect(renderer.root.findByType('EmptyState').props.title).toBe(
      i18n.t('organization.acceptInvite.title')
    );

    first.resolve({ kind: 'accepted', organizationId: 'org-stale' });
    await waitFor(() => mocks.mutateAsync.mock.calls.length > 0);
    await act(async () => {
      await Promise.resolve();
    });
    expect(renderer.root.findByType('EmptyState').props.title).toBe(
      i18n.t('organization.acceptInvite.title')
    );
    expect(mocks.replace).not.toHaveBeenCalled();

    const secondAccept = actionWithLabel(renderer, i18n.t('organization.acceptInvite.accept'));
    act(() => {
      (secondAccept.props.onPress as () => void)();
    });
    expect(mocks.mutateAsync).toHaveBeenLastCalledWith('second-token');
    second.resolve({ kind: 'accepted', organizationId: 'org-second' });
    await waitFor(() => mocks.replace.mock.calls.length > 0);
    expect(mocks.setOrganizationId).toHaveBeenCalledWith('org-second');
    expect(mocks.replace).toHaveBeenCalledWith('/(app)/(tabs)/(3_profile)/organization/org-second');
    unmount();
  });

  it('starts invalid without a token and keeps a way out', async () => {
    const { renderer, unmount } = await mount('');

    expect(renderer.root.findByType('EmptyState').props.title).toBe(
      i18n.t('organization.acceptInvite.invalidTitle')
    );
    expect(renderer.root.findByType('EmptyState').props.description).toBe(
      i18n.t('organization.acceptInvite.invalidDescription')
    );
    const leave = actionWithLabel(renderer, i18n.t('organization.boundary.backToProfile'));
    act(() => {
      (leave.props.onPress as () => void)();
    });
    expect(mocks.replace).toHaveBeenCalledWith(PROFILE_TAB_HREF);
    expect(mocks.mutateAsync).not.toHaveBeenCalled();
    unmount();
  });
});
