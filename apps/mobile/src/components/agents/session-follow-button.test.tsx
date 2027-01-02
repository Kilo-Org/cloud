import { createElement } from 'react';
import { act, type ReactTestRenderer, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { i18n } from '@/i18n';
import { SessionFollowButton } from './session-follow-button';

const mocks = vi.hoisted(() => ({
  announceForAccessibility: vi.fn(),
  toastError: vi.fn(),
  followSession: vi.fn(() => 'refused' as const),
}));

vi.mock('react-native', () => ({
  AccessibilityInfo: { announceForAccessibility: mocks.announceForAccessibility },
  Platform: { OS: 'ios' },
}));

vi.mock('sonner-native', () => {
  const callable = vi.fn();
  Object.assign(callable, { error: mocks.toastError });
  return { toast: callable };
});

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => undefined },
  useTranslation: () => ({ t: i18n.t.bind(i18n) }),
}));

vi.mock('@tanstack/react-query', () => ({
  useQuery: () => ({
    data: {
      sessions: [
        {
          id: 'session-1',
          title: 'Migrate the billing webhooks',
          status: 'busy',
          statusUpdatedAt: '2026-10-12T09:48:00.000Z',
        },
      ],
    },
  }),
}));

vi.mock('@/components/ui/icon-button', () => ({ IconButton: 'IconButton' }));
vi.mock('@/components/ui/icons', () => ({ Bell: 'Bell', BellOff: 'BellOff' }));
vi.mock('@/lib/hooks/use-theme-colors', () => ({
  useThemeColors: () => ({ foreground: '#14130f' }),
}));
vi.mock('@/lib/trpc', () => ({
  useTRPC: () => ({
    activeSessions: {
      list: { queryOptions: (input: unknown) => ({ queryKey: ['activeSessions', input] }) },
    },
  }),
}));
vi.mock('@/lib/organization-context', () => ({
  useOrganization: () => ({ organizationId: 'org-1' }),
}));
vi.mock('@/lib/hooks/use-current-user-id', () => ({
  useCurrentUserId: () => ({ userId: 'user-1' }),
}));
vi.mock('@/lib/hooks/use-live-activity-preference', () => ({
  useLiveActivityPreference: () => ({ liveActivityEnabled: true }),
}));
vi.mock('@/lib/glanceable/live-activity-switch', () => ({
  getNotificationPermissionGranted: () => true,
  subscribeNotificationPermissionGranted: () => () => undefined,
}));
vi.mock('@/lib/glanceable/session-follow', () => ({
  dismissFinishedSessionCard: vi.fn(),
  followSession: mocks.followSession,
  getSessionFollowsRevision: () => 0,
  isSessionFollowed: () => false,
  subscribeSessionFollows: () => () => undefined,
  unfollowSession: vi.fn(),
}));
vi.mock('@/lib/active-sessions-live', () => ({
  buildActiveSessionsTrayInput: () => ({}),
}));
vi.mock('@/glanceable-ios/system-switch', () => ({
  liveActivitiesAllowedBySystem: () => true,
}));

function mount(): ReactTestRenderer {
  const holder: { current?: ReactTestRenderer } = {};
  act(() => {
    holder.current = TestRenderer.create(
      createElement(SessionFollowButton, { sessionId: 'session-1' })
    );
  });
  if (!holder.current) {
    throw new Error('the follow button did not mount');
  }
  return holder.current;
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.clearAllMocks();
});

describe('SessionFollowButton refusal', () => {
  it('announces the refusal message to screen readers in addition to the toast', () => {
    const renderer = mount();
    const expectedMessage = i18n.t('glanceable.followFailed');

    act(() => {
      (renderer.root.findByType('IconButton' as never).props.onPress as () => void)();
    });

    expect(mocks.toastError).toHaveBeenCalledWith(expectedMessage, undefined);
    expect(mocks.announceForAccessibility).toHaveBeenCalledWith(expectedMessage);
  });
});
