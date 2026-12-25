import { createElement, type ElementType } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import '@/i18n';
import { act, type ReactTestInstance, type ReactTestRenderer } from '@/test/renderer';
import { renderWithProviders, waitFor } from '@/test/render-with-providers';

import { AcceptInviteScreen } from './accept-invite-screen';

const mocks = vi.hoisted(() => ({
  epoch: 3,
  fetch: vi.fn<typeof fetch>(),
  accessToken: vi.fn<(scope: string, epoch?: number) => Promise<string>>(),
  setOrganizationId: vi.fn(),
  replace: vi.fn(),
  signOut: vi.fn<() => Promise<unknown>>(),
  notificationHaptic: vi.fn(),
  setPendingDeepLink: vi.fn(),
}));

vi.mock('expo-haptics', () => ({
  NotificationFeedbackType: { Success: 'success' },
}));

vi.mock('@/lib/auth/uts-api', () => ({
  kiloApiAccessToken: mocks.accessToken,
  kiloApiOrigin: () => 'https://app.kilo.ai',
}));

vi.mock('@/lib/auth/uts-config', () => ({
  ORGANIZATIONS_MEMBERS_WRITE_SCOPE: 'kilo-api:organizations.members.write',
}));

vi.mock('@/lib/auth/auth-epoch', () => ({
  currentAuthEpoch: () => mocks.epoch,
  isCurrentAuthEpoch: (epoch: number) => epoch === mocks.epoch,
}));

vi.mock('@/lib/auth/auth-context', () => ({
  useAuth: () => ({ signOut: mocks.signOut }),
}));

vi.mock('@/lib/deep-link-launch', () => ({
  setPendingDeepLink: mocks.setPendingDeepLink,
}));

vi.mock('@/lib/haptics', () => ({
  notificationHaptic: mocks.notificationHaptic,
}));

vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ mutedForeground: '#888888', good: '#24784A' }),
}));

vi.mock('@/lib/layout', () => ({ SCREEN_BODY_CLASS: 'screen-body' }));

vi.mock('@/lib/navigation/stack-safe-replace', () => ({
  useStackSafeReplace: () => ({ replace: mocks.replace }),
}));

vi.mock('@/lib/organization-context', () => ({
  useOrganization: () => ({ setOrganizationId: mocks.setOrganizationId }),
}));

vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    organizations: {
      list: { queryKey: () => ['organizations.list'] },
    },
  }),
}));

vi.mock('@/components/screen-header', async () => {
  const { createElement: h } = await import('react');
  return { ScreenHeader: (props: Record<string, unknown>) => h('ScreenHeader', props) };
});

vi.mock('@/components/empty-state', async () => {
  const { createElement: h } = await import('react');
  return {
    EmptyState: (props: Record<string, unknown>) => h('EmptyState', props, props.action as never),
    StateAction: (props: Record<string, unknown>) => h('StateAction', props),
  };
});

vi.mock('@/components/ui/activity-indicator', () => ({ ActivityIndicator: 'ActivityIndicator' }));
vi.mock('@/components/ui/card', async () => {
  const { createElement: h } = await import('react');
  return {
    Card: (props: { children?: unknown }) => h('Card', null, props.children as never),
  };
});
vi.mock('@/components/ui/skeleton', () => ({ Skeleton: 'Skeleton' }));
vi.mock('@/components/ui/text', async () => {
  const { createElement: h } = await import('react');
  return {
    Text: (props: Record<string, unknown> & { children?: unknown }) =>
      h('Text', props, props.children as never),
  };
});
vi.mock('@/components/ui/icons', () => ({
  AlertCircle: 'AlertCircle',
  CircleCheck: 'CircleCheck',
  CircleX: 'CircleX',
  LogOut: 'LogOut',
  Mail: 'Mail',
  RotateCcw: 'RotateCcw',
  ShieldCheck: 'ShieldCheck',
  UserPlus: 'UserPlus',
}));
vi.mock('@/components/ui/directional-icons', () => ({
  DirectionalArrowLeft: 'DirectionalArrowLeft',
}));
vi.mock('react-native', () => ({
  ScrollView: 'ScrollView',
  View: 'View',
  useColorScheme: () => 'light',
}));

const STATE_ACTION = 'StateAction' as ElementType;
const EMPTY_STATE = 'EmptyState' as ElementType;
const TEXT = 'Text' as ElementType;

function jsonResponse(body: unknown, status: number): Response {
  return Response.json(body, {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function stateAction(renderer: ReactTestRenderer): ReactTestInstance {
  return renderer.root.findByType(STATE_ACTION);
}

async function press(renderer: ReactTestRenderer): Promise<void> {
  await act(async () => {
    const onPress: unknown = stateAction(renderer).props.onPress;
    if (typeof onPress === 'function') {
      (onPress as () => void)();
    }
    await Promise.resolve();
  });
}

function texts(renderer: ReactTestRenderer): unknown[] {
  return renderer.root.findAllByType(TEXT).flatMap(node => node.props.children);
}

function mount() {
  return renderWithProviders(createElement(AcceptInviteScreen, { token: 'invite-token' }));
}

describe('AcceptInviteScreen', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.epoch = 3;
    mocks.accessToken.mockResolvedValue('mobile-access-token');
    mocks.signOut.mockResolvedValue(undefined);
    mocks.fetch.mockReset();
    vi.stubGlobal('fetch', mocks.fetch);
  });

  it('confirms before accepting and shows the accepting state while the request runs', async () => {
    const gate = Promise.withResolvers<Response>();
    mocks.fetch.mockReturnValue(gate.promise);
    const { renderer, unmount } = await mount();

    const confirm = renderer.root.findByType(EMPTY_STATE);
    expect(confirm.props.title).toBe('Join an organization on Kilo');
    expect(stateAction(renderer).props.label).toBe('Accept invitation');

    await press(renderer);
    expect(mocks.accessToken).toHaveBeenCalledWith('kilo-api:organizations.members.write', 3);
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(texts(renderer)).toContain('Accepting invitation…');

    gate.resolve(
      jsonResponse({ status: 'accepted', organizationId: 'org-1', organizationName: 'Acme' }, 200)
    );
    await act(async () => {
      await gate.promise;
    });
    unmount();
  });

  it('selects the joined organization, refreshes the list, and replaces to the organization', async () => {
    mocks.fetch.mockResolvedValue(
      jsonResponse({ status: 'accepted', organizationId: 'org-1', organizationName: 'Acme' }, 200)
    );
    const { renderer, queryClient, unmount } = await mount();
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');

    await press(renderer);
    await waitFor(() => mocks.replace.mock.calls.length > 0);

    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['organizations.list'] });
    expect(texts(renderer)).toContain('You joined the organization');
    expect(texts(renderer)).toContain('You now have access to Acme.');
    expect(mocks.setOrganizationId).toHaveBeenCalledWith('org-1');
    expect(mocks.notificationHaptic).toHaveBeenCalledWith('success');
    expect(mocks.replace).toHaveBeenCalledWith('/(app)/(tabs)/(3_profile)/organization/org-1');
    unmount();
  });

  it('shows the SSO-required state and re-stashes the invite only after sign-out settles', async () => {
    mocks.fetch.mockResolvedValue(
      jsonResponse({ status: 'sso_required', error: 'sso_required' }, 403)
    );
    const signOutGate = Promise.withResolvers<number>();
    mocks.signOut.mockReturnValue(signOutGate.promise);
    const { renderer, unmount } = await mount();

    await press(renderer);
    await waitFor(() => {
      const states = renderer.root.findAllByType(EMPTY_STATE);
      return states.length === 1 && states[0]?.props.title === 'Sign in with SSO to continue';
    });
    const state = renderer.root.findByType(EMPTY_STATE);
    expect(state.props.title).toBe('Sign in with SSO to continue');
    expect(stateAction(renderer).props.label).toBe('Sign out and continue with SSO');

    await press(renderer);
    expect(mocks.signOut).toHaveBeenCalledTimes(1);
    expect(mocks.setPendingDeepLink).not.toHaveBeenCalled();

    await act(async () => {
      signOutGate.resolve(0);
      await signOutGate.promise;
      await Promise.resolve();
    });
    expect(mocks.setPendingDeepLink).toHaveBeenCalledWith(
      '/(app)/accept-invite/invite-token',
      'universal-link'
    );
    unmount();
  });

  it('classifies an expired invitation as unavailable and offers the profile exit', async () => {
    mocks.fetch.mockResolvedValue(
      jsonResponse({ status: 'invalid', reason: 'expired', error: 'Invitation has expired' }, 410)
    );
    const { renderer, unmount } = await mount();

    await press(renderer);
    await waitFor(() => {
      const states = renderer.root.findAllByType(EMPTY_STATE);
      return states.length === 1 && states[0]?.props.title === 'Invitation unavailable';
    });

    const state = renderer.root.findByType(EMPTY_STATE);
    expect(state.props.title).toBe('Invitation unavailable');
    expect(state.props.description).toBe('This invitation has expired.');
    expect(stateAction(renderer).props.label).toBe('Back to profile');

    await press(renderer);
    expect(mocks.replace).toHaveBeenCalledTimes(1);
    unmount();
  });

  it('retries a retryable failure', async () => {
    mocks.fetch
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue(
        jsonResponse({ status: 'accepted', organizationId: 'org-1', organizationName: 'Acme' }, 200)
      );
    const { renderer, unmount } = await mount();

    await press(renderer);
    await waitFor(() => {
      const states = renderer.root.findAllByType(EMPTY_STATE);
      return states.length === 1 && states[0]?.props.title === "Couldn't accept invitation";
    });
    expect(renderer.root.findByType(EMPTY_STATE).props.title).toBe("Couldn't accept invitation");
    expect(stateAction(renderer).props.label).toBe('Retry');

    await press(renderer);
    await waitFor(() => mocks.replace.mock.calls.length > 0);
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
    unmount();
  });

  it('publishes nothing when the screen unmounts before the request settles', async () => {
    const gate = Promise.withResolvers<Response>();
    mocks.fetch.mockReturnValue(gate.promise);
    const { renderer, unmount } = await mount();
    await press(renderer);
    unmount();

    gate.resolve(
      jsonResponse({ status: 'accepted', organizationId: 'org-1', organizationName: 'Acme' }, 200)
    );
    await act(async () => {
      await gate.promise;
      await new Promise(resolve => {
        setTimeout(resolve, 0);
      });
    });

    expect(mocks.setOrganizationId).not.toHaveBeenCalled();
    expect(mocks.notificationHaptic).not.toHaveBeenCalled();
    expect(mocks.replace).not.toHaveBeenCalled();
  });

  it('publishes nothing when the auth epoch advances before the request settles', async () => {
    const gate = Promise.withResolvers<Response>();
    mocks.fetch.mockReturnValue(gate.promise);
    const { renderer, unmount } = await mount();
    await press(renderer);
    mocks.epoch = 4;

    gate.resolve(
      jsonResponse({ status: 'accepted', organizationId: 'org-1', organizationName: 'Acme' }, 200)
    );
    await act(async () => {
      await gate.promise;
      await new Promise(resolve => {
        setTimeout(resolve, 0);
      });
    });

    expect(mocks.setOrganizationId).not.toHaveBeenCalled();
    expect(mocks.notificationHaptic).not.toHaveBeenCalled();
    expect(mocks.replace).not.toHaveBeenCalled();
    unmount();
  });
});
