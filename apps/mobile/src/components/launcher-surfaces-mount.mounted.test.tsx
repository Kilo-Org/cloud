import { act, type ReactTestRenderer, TestRenderer } from '@/test/renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { noteLauncherSurfacesCleared } from '@/lib/launcher-surfaces-publish';
import { LiveSessionAttentionProvider } from '@/lib/live-session-attention-context';
import type * as SessionAttention from '@/lib/session-attention';

import { LauncherSurfacesMount } from './launcher-surfaces-mount';

// The native surface and every ambient hook the mount reads are stubbed: the
// assertions are about the publish/clear wiring and the memo's lifetime, not
// about the session query or the attention store (covered elsewhere).
const nativeMock = vi.hoisted(() => ({
  publishLauncherSurfaces: vi.fn<(payload: unknown) => void>(),
  clearLauncherSurfaces: vi.fn<() => void>(),
  consumePendingLaunchUrl: vi.fn<() => string | null>(() => null),
}));

const sessionsMock = vi.hoisted(() => ({
  activeSessions: [
    {
      id: 'ses_wait',
      status: 'question',
      statusUpdatedAt: undefined as string | undefined,
      title: 'Waiting',
      connectionId: 'c1',
    },
  ],
  isLoading: false,
  isError: false,
  hasAcceptedSuccess: true,
}));

const translate = vi.hoisted(() => (key: string) => key);

const attentionMock = vi.hoisted(() => ({
  batchCalls: 0,
  reconcileSessionAttention: vi.fn(),
}));

// The ack store's phase, as the mocked module hands it to the mount. A case
// drives it to `loading` and then settles it, which re-renders the mount.
const attentionHydration = vi.hoisted(() => ({
  current: 'ready' as 'loading' | 'ready' | 'failed',
}));

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: translate }) }));
// Stubbed like the other ambient helpers: the real module pulls in the i18n
// instance (and its catalog backend), which this DOM-free harness does not need.
vi.mock('@/lib/utils', () => ({ parseTimestamp: (value: string) => new Date(value) }));
vi.mock('@kilocode/app-shared/universal-links', () => ({ resolveIncomingUrl: () => null }));
vi.mock('@/lib/deep-link-launch', () => ({ setPendingDeepLink: vi.fn() }));
vi.mock('@/lib/native-launcher-surfaces', () => nativeMock);
vi.mock('@/lib/last-opened-session', () => ({
  getLastOpenedSession: () => null,
  getLastOpenedSessionSnapshotForUser: () => null,
  subscribeLastOpenedSession: () => () => undefined,
}));
vi.mock('@/lib/hooks/use-agent-sessions', () => ({
  useLiveAgentSessions: () => sessionsMock,
}));
vi.mock('@/lib/hooks/use-current-user-id', () => ({ useCurrentUserId: () => ({ userId: 'u1' }) }));
vi.mock('@/lib/organization-context', () => ({
  useOrganization: () => ({ organizationId: 'o1', isLoaded: true }),
}));
vi.mock('@/lib/session-attention', async importOriginal => ({
  ...(await importOriginal<typeof SessionAttention>()),
  batchSessionAttention: (run: () => void) => {
    attentionMock.batchCalls += 1;
    run();
  },
  isAttentionAcked: () => false,
  reconcileSessionAttention: attentionMock.reconcileSessionAttention,
  // The phase is a variable so a case can drive the hold: the mount reads it
  // through the hook, and settling re-renders it.
  shouldShowNeedsInput: (input: { hydration: 'loading' | 'ready' | 'failed' }) =>
    input.hydration !== 'loading',
  useSessionAttentionHydration: () => attentionHydration.current,
  useSessionAttentionRevision: () => 0,
}));

const expectedPayload = {
  newAgentUrl: 'kiloapp:///cloud/sessions/new',
  newAgentLabel: 'glanceable.newAgent',
  needsInputUrl: 'kiloapp:///cloud/sessions/ses_wait',
  needsInputLabel: 'glanceable.needsInput',
  openLastSessionUrl: null,
  openLastSessionLabel: 'launcher.openLastSession',
};

function tree() {
  return (
    <LiveSessionAttentionProvider>
      <LauncherSurfacesMount />
    </LiveSessionAttentionProvider>
  );
}

function mount(): ReactTestRenderer {
  const ref: { current?: ReactTestRenderer } = {};
  act(() => {
    ref.current = TestRenderer.create(tree());
  });
  if (!ref.current) {
    throw new Error('the launcher mount did not render');
  }
  return ref.current;
}

beforeEach(() => {
  nativeMock.publishLauncherSurfaces.mockClear();
  nativeMock.clearLauncherSurfaces.mockClear();
  attentionMock.batchCalls = 0;
  attentionMock.reconcileSessionAttention.mockClear();
  attentionHydration.current = 'ready';
  sessionsMock.isLoading = false;
  sessionsMock.isError = false;
  sessionsMock.hasAcceptedSuccess = true;
});

describe('LauncherSurfacesMount', () => {
  it('renders nothing and publishes the derived list', () => {
    const renderer = mount();

    expect(renderer.toJSON()).toBeNull();
    expect(nativeMock.publishLauncherSurfaces).toHaveBeenCalledOnce();
    expect(nativeMock.publishLauncherSurfaces).toHaveBeenCalledWith(expectedPayload);
    expect(attentionMock.batchCalls).toBe(1);
    expect(attentionMock.reconcileSessionAttention).toHaveBeenCalledWith(
      'ses_wait',
      'question',
      null
    );

    act(() => {
      renderer.unmount();
    });
  });

  it('reconciles each live session with its row status time', () => {
    const original = sessionsMock.activeSessions;
    const statusUpdatedAt = '2026-09-18T21:00:00.000Z';
    sessionsMock.activeSessions = [
      { id: 'ses_wait', status: 'question', statusUpdatedAt, title: 'Waiting', connectionId: 'c1' },
    ];
    try {
      const renderer = mount();

      expect(attentionMock.reconcileSessionAttention).toHaveBeenCalledWith(
        'ses_wait',
        'question',
        statusUpdatedAt
      );
      act(() => {
        renderer.unmount();
      });
    } finally {
      sessionsMock.activeSessions = original;
    }
  });

  it('does not rewrite the surface when a rerender derives the same list', () => {
    const renderer = mount();

    act(() => {
      renderer.update(tree());
    });

    expect(nativeMock.publishLauncherSurfaces).toHaveBeenCalledOnce();

    act(() => {
      renderer.unmount();
    });
  });

  it('writes the list back on the same mount after an account boundary clear', () => {
    const renderer = mount();
    expect(nativeMock.publishLauncherSurfaces).toHaveBeenCalledOnce();

    // The boundary clears the surface while this mount stays up; its publisher
    // writes the same derivation again.
    nativeMock.clearLauncherSurfaces();
    noteLauncherSurfacesCleared();

    act(() => {
      renderer.update(tree());
    });

    expect(nativeMock.publishLauncherSurfaces).toHaveBeenCalledTimes(2);
    expect(nativeMock.publishLauncherSurfaces.mock.calls[1]?.[0]).toEqual(expectedPayload);

    act(() => {
      renderer.unmount();
    });
  });

  it('writes the list back on the mount after the sign-out path cleared the surface', () => {
    const first = mount();
    expect(nativeMock.publishLauncherSurfaces).toHaveBeenCalledOnce();

    act(() => {
      first.unmount();
    });
    // The documented sign-out path drops the dynamic surfaces; the next mount
    // must rewrite them even though the derivation is identical.
    nativeMock.clearLauncherSurfaces();

    const second = mount();
    expect(nativeMock.publishLauncherSurfaces).toHaveBeenCalledTimes(2);
    expect(nativeMock.publishLauncherSurfaces.mock.calls[1]?.[0]).toEqual(expectedPayload);

    act(() => {
      second.unmount();
    });
  });

  it.each(['isLoading', 'isError', 'hasAcceptedSuccess'] as const)(
    'holds the published surface while %s blocks publication',
    flag => {
      sessionsMock[flag] = flag !== 'hasAcceptedSuccess';
      const renderer = mount();
      expect(nativeMock.publishLauncherSurfaces).not.toHaveBeenCalled();

      sessionsMock[flag] = flag === 'hasAcceptedSuccess';
      act(() => {
        renderer.update(tree());
      });
      expect(nativeMock.publishLauncherSurfaces).toHaveBeenCalledOnce();
      expect(nativeMock.publishLauncherSurfaces).toHaveBeenCalledWith(expectedPayload);

      act(() => {
        renderer.unmount();
      });
    }
  );

  it('publishes nothing while the ack store loads, then publishes once it settles', () => {
    // While the store loads it answers "not acked" for every raise, so the
    // derived list would drop a shortcut the person already answered. The last
    // published set has to survive, exactly as it does before the first
    // successful read.
    attentionHydration.current = 'loading';
    const renderer = mount();

    expect(renderer.toJSON()).toBeNull();
    expect(nativeMock.publishLauncherSurfaces).not.toHaveBeenCalled();

    attentionHydration.current = 'ready';
    act(() => {
      renderer.update(tree());
    });

    expect(nativeMock.publishLauncherSurfaces).toHaveBeenCalledOnce();
    expect(nativeMock.publishLauncherSurfaces).toHaveBeenCalledWith(expectedPayload);

    act(() => {
      renderer.unmount();
    });
  });
});
