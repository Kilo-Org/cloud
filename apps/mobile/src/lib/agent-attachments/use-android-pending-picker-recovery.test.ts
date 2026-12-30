import { createElement } from 'react';
import { act, TestRenderer } from '@/test/renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setTelemetrySink, type TelemetryEvent } from '@/lib/telemetry/error-sink';

import { type AttachmentSurface } from './picker-launch-context';
import {
  _resetAndroidPendingPickerRecoveryForTests,
  useAndroidPendingPickerRecovery,
} from './use-android-pending-picker-recovery';

const mocks = vi.hoisted(() => ({
  userId: undefined as string | undefined,
  readPickerLaunchContext: vi.fn(),
  clearPickerLaunchContext: vi.fn(),
  consumeAndroidPendingPickerResult: vi.fn(),
  discardAndroidPendingPickerResult: vi.fn(),
  normalizeImageAsset: vi.fn(),
  addCandidates: vi.fn(),
  addAppStateListener: vi.fn(),
  removeAppStateListener: vi.fn(),
}));

vi.mock('@/lib/hooks/use-current-user-id', () => ({
  useCurrentUserId: () => ({ userId: mocks.userId }),
}));

vi.mock('@/lib/agent-attachments/picker-launch-context', () => ({
  // The hook reads the shared TTL from this module; the mock has to carry it or
  // the expiry branch compares against undefined.
  PICKER_LAUNCH_CONTEXT_TTL_MS: 10 * 60 * 1000,
  readPickerLaunchContext: mocks.readPickerLaunchContext,
  clearPickerLaunchContext: mocks.clearPickerLaunchContext,
}));

vi.mock('@/lib/agent-attachments/pending-picker-result', () => ({
  consumeAndroidPendingPickerResult: mocks.consumeAndroidPendingPickerResult,
  discardAndroidPendingPickerResult: mocks.discardAndroidPendingPickerResult,
}));

vi.mock('@/components/agents/attachment-picker', () => ({
  normalizeImageAsset: mocks.normalizeImageAsset,
}));

let appStateListener: ((state: string) => void) | undefined = undefined;
vi.mock('react-native', () => ({
  AppState: {
    // eslint-disable-next-line prefer-await-to-callbacks -- addEventListener is inherently callback-based
    addEventListener: (event: string, cb: (state: string) => void) => {
      mocks.addAppStateListener(event, cb);
      if (event === 'change') {
        appStateListener = cb;
      }
      return { remove: mocks.removeAppStateListener };
    },
  },
}));

type LaunchContext = {
  userId: string;
  surface: AttachmentSurface;
  sessionId: string | null;
  organizationId: string | null;
  launchedAt: number;
};

function makeContext(overrides: Partial<LaunchContext> = {}) {
  return {
    userId: 'user-1',
    surface: 'agent-new' as const,
    sessionId: null as string | null,
    organizationId: null as string | null,
    launchedAt: Date.now(),
    ...overrides,
  };
}

function Harness({
  surface,
  organizationId,
  addCandidates = mocks.addCandidates,
}: {
  surface: AttachmentSurface;
  organizationId?: string | null;
  addCandidates?: typeof mocks.addCandidates;
}) {
  useAndroidPendingPickerRecovery({
    surface,
    sessionId: null,
    // @ts-expect-error organizationId is required so callers cannot fall back to personal scope
    organizationId,
    addCandidates,
  });
  return null;
}

const mountedRenderers: TestRenderer.ReactTestRenderer[] = [];

function trackRenderer(renderer: TestRenderer.ReactTestRenderer): TestRenderer.ReactTestRenderer {
  mountedRenderers.push(renderer);
  return renderer;
}

async function unmountRenderer(renderer: TestRenderer.ReactTestRenderer): Promise<void> {
  const index = mountedRenderers.indexOf(renderer);
  if (index !== -1) {
    mountedRenderers.splice(index, 1);
  }
  await act(async () => {
    renderer.unmount();
    await settle();
  });
}

async function mount(
  surface: AttachmentSurface = 'agent-new',
  organizationId: string | null = null
): Promise<TestRenderer.ReactTestRenderer> {
  const ref: { current: TestRenderer.ReactTestRenderer | undefined } = { current: undefined };
  await act(async () => {
    ref.current = TestRenderer.create(createElement(Harness, { surface, organizationId }));
    await settle();
  });
  const renderer = ref.current;
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  return trackRenderer(renderer);
}

async function settle(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

function expectNoPickerAction(): void {
  expect(mocks.discardAndroidPendingPickerResult).not.toHaveBeenCalled();
  expect(mocks.clearPickerLaunchContext).not.toHaveBeenCalled();
  expect(mocks.consumeAndroidPendingPickerResult).not.toHaveBeenCalled();
  expect(mocks.addCandidates).not.toHaveBeenCalled();
}

beforeEach(() => {
  _resetAndroidPendingPickerRecoveryForTests();
  vi.clearAllMocks();
  setTelemetrySink(null);
  appStateListener = undefined;
  mocks.userId = undefined;
  mocks.normalizeImageAsset.mockImplementation((asset: { uri: string }) => ({
    name: 'photo.jpg',
    uri: asset.uri,
  }));
});

afterEach(async () => {
  await act(async () => {
    for (const renderer of mountedRenderers.splice(0)) {
      renderer.unmount();
    }
    await settle();
  });
  _resetAndroidPendingPickerRecoveryForTests();
});

describe('useAndroidPendingPickerRecovery', () => {
  it('does NOT clear or consume when the current user id is still unknown', async () => {
    mocks.userId = undefined;
    mocks.readPickerLaunchContext.mockResolvedValue(makeContext());

    await mount();

    expectNoPickerAction();
  });

  it('does NOT discard or clear on a non-expired wrong-account mismatch', async () => {
    mocks.userId = 'user-2';
    mocks.readPickerLaunchContext.mockResolvedValue(makeContext({ userId: 'user-1' }));

    await mount();

    expectNoPickerAction();
  });

  it('does NOT discard or clear on a non-expired wrong-surface mismatch', async () => {
    mocks.userId = 'user-1';
    mocks.readPickerLaunchContext.mockResolvedValue(makeContext({ surface: 'agent-chat' }));

    await mount();

    expectNoPickerAction();
  });

  it('does NOT discard or clear on a non-expired organization mismatch', async () => {
    mocks.userId = 'user-1';
    mocks.readPickerLaunchContext.mockResolvedValue(makeContext({ organizationId: 'org-1' }));

    await mount('agent-new', 'org-2');

    expectNoPickerAction();
  });

  it('does NOT discard or clear when an organization-scoped context meets a personal composer', async () => {
    mocks.userId = 'user-1';
    mocks.readPickerLaunchContext.mockResolvedValue(makeContext({ organizationId: 'org-1' }));

    await mount('agent-new', null);

    expectNoPickerAction();
  });

  it('does NOT discard or clear when a personal context meets an organization composer', async () => {
    mocks.userId = 'user-1';
    mocks.readPickerLaunchContext.mockResolvedValue(makeContext({ organizationId: null }));

    await mount('agent-new', 'org-1');

    expectNoPickerAction();
  });

  it('does NOT match a personal context when organizationId is omitted at runtime', async () => {
    mocks.userId = 'user-1';
    mocks.readPickerLaunchContext.mockResolvedValue(makeContext({ organizationId: null }));

    await act(async () => {
      trackRenderer(TestRenderer.create(createElement(Harness, { surface: 'agent-new' })));
      await settle();
    });

    expectNoPickerAction();
  });

  it('consumes a context matching the current organization', async () => {
    mocks.userId = 'user-1';
    mocks.readPickerLaunchContext.mockResolvedValue(makeContext({ organizationId: 'org-1' }));
    mocks.consumeAndroidPendingPickerResult.mockResolvedValue([{ uri: 'file:///photo.jpg' }]);

    await mount('agent-new', 'org-1');

    expect(mocks.consumeAndroidPendingPickerResult).toHaveBeenCalledTimes(1);
    expect(mocks.clearPickerLaunchContext).toHaveBeenCalledTimes(1);
    expect(mocks.addCandidates).toHaveBeenCalledWith([
      { name: 'photo.jpg', uri: 'file:///photo.jpg' },
    ]);
  });

  it('consumes a context stored before the organization field on a personal composer', async () => {
    mocks.userId = 'user-1';
    mocks.readPickerLaunchContext.mockResolvedValue({
      userId: 'user-1',
      surface: 'agent-new',
      sessionId: null,
      launchedAt: Date.now(),
    });
    mocks.consumeAndroidPendingPickerResult.mockResolvedValue([{ uri: 'file:///photo.jpg' }]);

    await mount('agent-new', null);

    expect(mocks.consumeAndroidPendingPickerResult).toHaveBeenCalledTimes(1);
    expect(mocks.clearPickerLaunchContext).toHaveBeenCalledTimes(1);
    expect(mocks.addCandidates).toHaveBeenCalledWith([
      { name: 'photo.jpg', uri: 'file:///photo.jpg' },
    ]);
  });

  it('does NOT attach a consumed result after the organization changes mid-recovery', async () => {
    mocks.userId = 'user-1';
    mocks.readPickerLaunchContext.mockResolvedValue(makeContext({ organizationId: 'org-1' }));
    let resolveConsume: (assets: { uri: string }[]) => void = () => undefined;
    mocks.consumeAndroidPendingPickerResult.mockReturnValue(
      new Promise<{ uri: string }[]>(resolve => {
        resolveConsume = resolve;
      })
    );

    const renderer = await mount('agent-new', 'org-1');
    await act(async () => {
      renderer.update(createElement(Harness, { surface: 'agent-new', organizationId: 'org-2' }));
      await settle();
    });
    await act(async () => {
      resolveConsume([{ uri: 'file:///photo.jpg' }]);
      await settle();
    });

    expect(mocks.addCandidates).not.toHaveBeenCalled();
    expect(mocks.clearPickerLaunchContext).toHaveBeenCalledTimes(1);
  });

  it('re-runs recovery when the current organization changes', async () => {
    mocks.userId = 'user-1';
    mocks.readPickerLaunchContext.mockResolvedValue(makeContext({ organizationId: 'org-1' }));
    mocks.consumeAndroidPendingPickerResult.mockResolvedValue([{ uri: 'file:///photo.jpg' }]);

    const renderer = await mount('agent-new', 'org-2');
    expect(mocks.consumeAndroidPendingPickerResult).not.toHaveBeenCalled();
    expect(mocks.clearPickerLaunchContext).not.toHaveBeenCalled();

    await act(async () => {
      renderer.update(createElement(Harness, { surface: 'agent-new', organizationId: 'org-1' }));
      await settle();
    });

    expect(mocks.consumeAndroidPendingPickerResult).toHaveBeenCalledTimes(1);
    expect(mocks.clearPickerLaunchContext).toHaveBeenCalledTimes(1);
    expect(mocks.addCandidates).toHaveBeenCalledWith([
      { name: 'photo.jpg', uri: 'file:///photo.jpg' },
    ]);
  });

  it('consumes a stored agent-picture context on the matching picture surface', async () => {
    mocks.userId = 'user-1';
    mocks.readPickerLaunchContext.mockResolvedValue(makeContext({ surface: 'agent-picture' }));
    mocks.consumeAndroidPendingPickerResult.mockResolvedValue([{ uri: 'file:///photo.jpg' }]);

    await mount('agent-picture');

    expect(mocks.consumeAndroidPendingPickerResult).toHaveBeenCalledTimes(1);
    expect(mocks.clearPickerLaunchContext).toHaveBeenCalledTimes(1);
    expect(mocks.addCandidates).toHaveBeenCalledWith([
      { name: 'photo.jpg', uri: 'file:///photo.jpg' },
    ]);
    expect(mocks.discardAndroidPendingPickerResult).not.toHaveBeenCalled();
  });

  it('leaves a stored agent-picture context for the matching composer', async () => {
    mocks.userId = 'user-1';
    mocks.readPickerLaunchContext.mockResolvedValue(makeContext({ surface: 'agent-picture' }));

    await mount('agent-new');

    expect(mocks.consumeAndroidPendingPickerResult).not.toHaveBeenCalled();
    expect(mocks.clearPickerLaunchContext).not.toHaveBeenCalled();
    expect(mocks.discardAndroidPendingPickerResult).not.toHaveBeenCalled();
    expect(mocks.addCandidates).not.toHaveBeenCalled();
  });

  it('discards and clears on an expired context', async () => {
    mocks.userId = 'user-1';
    mocks.readPickerLaunchContext.mockResolvedValue(
      makeContext({ launchedAt: Date.now() - 11 * 60 * 1000 })
    );

    await mount();

    expect(mocks.discardAndroidPendingPickerResult).toHaveBeenCalledTimes(1);
    expect(mocks.clearPickerLaunchContext).toHaveBeenCalledTimes(1);
    expect(mocks.consumeAndroidPendingPickerResult).not.toHaveBeenCalled();
  });

  it('consumes exactly once on a match and never re-adds the same asset', async () => {
    mocks.userId = 'user-1';
    mocks.readPickerLaunchContext.mockResolvedValue(makeContext());
    mocks.consumeAndroidPendingPickerResult.mockResolvedValue([{ uri: 'file:///photo.jpg' }]);

    await mount();

    expect(mocks.consumeAndroidPendingPickerResult).toHaveBeenCalledTimes(1);
    expect(mocks.clearPickerLaunchContext).toHaveBeenCalledTimes(1);
    expect(mocks.addCandidates).toHaveBeenCalledTimes(1);
    expect(mocks.addCandidates).toHaveBeenCalledWith([
      { name: 'photo.jpg', uri: 'file:///photo.jpg' },
    ]);
    expect(mocks.discardAndroidPendingPickerResult).not.toHaveBeenCalled();

    // A later AppState activation finds no stored context (cleared above), so
    // the pending result is never consumed or added a second time.
    mocks.readPickerLaunchContext.mockResolvedValue(null);
    await act(async () => {
      appStateListener?.('active');
      await settle();
    });

    expect(mocks.consumeAndroidPendingPickerResult).toHaveBeenCalledTimes(1);
    expect(mocks.addCandidates).toHaveBeenCalledTimes(1);
  });

  it('shares one AppState listener across mounted composers and removes it with the last one', async () => {
    mocks.userId = 'user-1';
    mocks.readPickerLaunchContext.mockResolvedValue(null);

    const first = await mount('agent-new', 'org-1');
    const second = await mount('agent-chat', 'org-1');
    expect(mocks.addAppStateListener).toHaveBeenCalledTimes(1);
    expect(mocks.removeAppStateListener).not.toHaveBeenCalled();

    await unmountRenderer(first);
    expect(mocks.removeAppStateListener).not.toHaveBeenCalled();

    await unmountRenderer(second);
    expect(mocks.removeAppStateListener).toHaveBeenCalledTimes(1);
  });

  it('consumes a pending result once when two matching composers mount together', async () => {
    mocks.userId = 'user-1';
    mocks.readPickerLaunchContext.mockResolvedValue(makeContext());
    mocks.consumeAndroidPendingPickerResult.mockResolvedValue([{ uri: 'file:///photo.jpg' }]);

    await act(async () => {
      trackRenderer(
        TestRenderer.create(createElement(Harness, { surface: 'agent-new', organizationId: null }))
      );
      trackRenderer(
        TestRenderer.create(createElement(Harness, { surface: 'agent-new', organizationId: null }))
      );
      await settle();
    });

    expect(mocks.readPickerLaunchContext).toHaveBeenCalledTimes(1);
    expect(mocks.consumeAndroidPendingPickerResult).toHaveBeenCalledTimes(1);
    expect(mocks.clearPickerLaunchContext).toHaveBeenCalledTimes(1);
    expect(mocks.addCandidates).toHaveBeenCalledTimes(1);
  });

  it('lets a matching composer recover while another composer has a different scope', async () => {
    const nonMatchingAdd = vi.fn();
    const matchingAdd = vi.fn();
    mocks.userId = 'user-1';
    mocks.readPickerLaunchContext.mockResolvedValue(makeContext({ surface: 'agent-picture' }));
    mocks.consumeAndroidPendingPickerResult.mockResolvedValue([{ uri: 'file:///photo.jpg' }]);

    await act(async () => {
      trackRenderer(
        TestRenderer.create(
          createElement(Harness, {
            surface: 'agent-new',
            organizationId: null,
            addCandidates: nonMatchingAdd,
          })
        )
      );
      trackRenderer(
        TestRenderer.create(
          createElement(Harness, {
            surface: 'agent-picture',
            organizationId: null,
            addCandidates: matchingAdd,
          })
        )
      );
      await settle();
    });

    expect(mocks.readPickerLaunchContext).toHaveBeenCalledTimes(1);
    expect(mocks.consumeAndroidPendingPickerResult).toHaveBeenCalledTimes(1);
    expect(mocks.clearPickerLaunchContext).toHaveBeenCalledTimes(1);
    expect(nonMatchingAdd).not.toHaveBeenCalled();
    expect(matchingAdd).toHaveBeenCalledExactlyOnceWith([
      { name: 'photo.jpg', uri: 'file:///photo.jpg' },
    ]);
  });

  it('delivers a consumed result to a matching composer that mounts during consume', async () => {
    mocks.userId = 'user-1';
    mocks.readPickerLaunchContext.mockResolvedValue(makeContext());
    let resolveConsume: (assets: { uri: string }[]) => void = () => undefined;
    mocks.consumeAndroidPendingPickerResult.mockReturnValue(
      new Promise<{ uri: string }[]>(resolve => {
        resolveConsume = resolve;
      })
    );

    const first = await mount();
    await unmountRenderer(first);
    const lateAdd = vi.fn();
    await act(async () => {
      trackRenderer(
        TestRenderer.create(
          createElement(Harness, {
            surface: 'agent-new',
            organizationId: null,
            addCandidates: lateAdd,
          })
        )
      );
      await settle();
    });
    await act(async () => {
      resolveConsume([{ uri: 'file:///photo.jpg' }]);
      await settle();
    });

    expect(lateAdd).toHaveBeenCalledExactlyOnceWith([
      { name: 'photo.jpg', uri: 'file:///photo.jpg' },
    ]);
    expect(mocks.clearPickerLaunchContext).toHaveBeenCalledTimes(1);
  });

  it('runs a follow-up sweep for a composer that mounts while a failing recovery is in flight', async () => {
    mocks.userId = 'user-1';
    mocks.readPickerLaunchContext.mockResolvedValueOnce(makeContext()).mockResolvedValue(null);
    mocks.consumeAndroidPendingPickerResult.mockResolvedValue([{ uri: 'file:///photo.jpg' }]);
    const clearGate = Promise.withResolvers<undefined>();
    mocks.clearPickerLaunchContext.mockReturnValueOnce(clearGate.promise);

    const first = await mount();
    expect(mocks.readPickerLaunchContext).toHaveBeenCalledTimes(1);
    expect(mocks.clearPickerLaunchContext).toHaveBeenCalledTimes(1);
    await act(async () => {
      trackRenderer(
        TestRenderer.create(createElement(Harness, { surface: 'agent-chat', organizationId: null }))
      );
      await settle();
    });
    await act(async () => {
      clearGate.reject(new Error('keychain unavailable'));
      await settle();
    });

    expect(mocks.readPickerLaunchContext).toHaveBeenCalledTimes(2);
    await unmountRenderer(first);
  });

  it('does not deliver a consumed result after the matching composer unmounts mid-recovery', async () => {
    mocks.userId = 'user-1';
    mocks.readPickerLaunchContext.mockResolvedValue(makeContext());
    let resolveConsume: (assets: { uri: string }[]) => void = () => undefined;
    mocks.consumeAndroidPendingPickerResult.mockReturnValue(
      new Promise<{ uri: string }[]>(resolve => {
        resolveConsume = resolve;
      })
    );

    const renderer = await mount();
    await unmountRenderer(renderer);
    await act(async () => {
      resolveConsume([{ uri: 'file:///photo.jpg' }]);
      await settle();
    });

    expect(mocks.addCandidates).not.toHaveBeenCalled();
    expect(mocks.clearPickerLaunchContext).toHaveBeenCalledTimes(1);
  });

  it('leaves the context untouched and retries after a null launch-context read', async () => {
    mocks.userId = 'user-1';
    mocks.readPickerLaunchContext.mockResolvedValueOnce(null).mockResolvedValue(makeContext());
    mocks.consumeAndroidPendingPickerResult.mockResolvedValue([{ uri: 'file:///photo.jpg' }]);

    await mount();
    expect(mocks.consumeAndroidPendingPickerResult).not.toHaveBeenCalled();
    expect(mocks.clearPickerLaunchContext).not.toHaveBeenCalled();

    await act(async () => {
      appStateListener?.('active');
      await settle();
    });
    expect(mocks.consumeAndroidPendingPickerResult).toHaveBeenCalledTimes(1);
    expect(mocks.clearPickerLaunchContext).toHaveBeenCalledTimes(1);
    expect(mocks.addCandidates).toHaveBeenCalledTimes(1);
  });

  it('runs a queued follow-up sweep after a null launch-context read', async () => {
    mocks.userId = 'user-1';
    const firstRead = Promise.withResolvers<null>();
    mocks.readPickerLaunchContext
      .mockReturnValueOnce(firstRead.promise)
      .mockResolvedValue(makeContext());
    mocks.consumeAndroidPendingPickerResult.mockResolvedValue([{ uri: 'file:///photo.jpg' }]);

    const first = await mount();
    expect(mocks.readPickerLaunchContext).toHaveBeenCalledTimes(1);
    await act(async () => {
      trackRenderer(
        TestRenderer.create(createElement(Harness, { surface: 'agent-new', organizationId: null }))
      );
      await settle();
    });
    await act(async () => {
      firstRead.resolve(null);
      await settle();
    });

    expect(mocks.readPickerLaunchContext).toHaveBeenCalledTimes(2);
    expect(mocks.consumeAndroidPendingPickerResult).toHaveBeenCalledTimes(1);
    expect(mocks.clearPickerLaunchContext).toHaveBeenCalledTimes(1);
    expect(mocks.addCandidates).toHaveBeenCalledTimes(1);
    await unmountRenderer(first);
  });

  it('retries after a failed launch-context read without consuming', async () => {
    const events: TelemetryEvent[] = [];
    setTelemetrySink(event => {
      events.push(event);
    });
    mocks.userId = 'user-1';
    mocks.readPickerLaunchContext
      .mockRejectedValueOnce(new Error('keychain unavailable'))
      .mockResolvedValue(makeContext());
    mocks.consumeAndroidPendingPickerResult.mockResolvedValue([{ uri: 'file:///photo.jpg' }]);

    await mount();
    expect(events).toHaveLength(1);
    expect(mocks.consumeAndroidPendingPickerResult).not.toHaveBeenCalled();
    expect(mocks.clearPickerLaunchContext).not.toHaveBeenCalled();

    await act(async () => {
      appStateListener?.('active');
      await settle();
    });
    expect(mocks.consumeAndroidPendingPickerResult).toHaveBeenCalledTimes(1);
    expect(mocks.clearPickerLaunchContext).toHaveBeenCalledTimes(1);
    expect(mocks.addCandidates).toHaveBeenCalledTimes(1);
  });

  it('discards an expired result once when multiple composers are mounted', async () => {
    mocks.userId = 'user-1';
    mocks.readPickerLaunchContext.mockResolvedValue(
      makeContext({ launchedAt: Date.now() - 11 * 60 * 1000 })
    );

    await act(async () => {
      trackRenderer(
        TestRenderer.create(createElement(Harness, { surface: 'agent-new', organizationId: null }))
      );
      trackRenderer(
        TestRenderer.create(createElement(Harness, { surface: 'agent-new', organizationId: null }))
      );
      await settle();
    });

    expect(mocks.discardAndroidPendingPickerResult).toHaveBeenCalledTimes(1);
    expect(mocks.clearPickerLaunchContext).toHaveBeenCalledTimes(1);
    expect(mocks.consumeAndroidPendingPickerResult).not.toHaveBeenCalled();
  });

  it('contains a failed clear, reports it once, and retries it on the next active edge', async () => {
    const events: TelemetryEvent[] = [];
    setTelemetrySink(event => {
      events.push(event);
    });
    mocks.userId = 'user-1';
    mocks.readPickerLaunchContext.mockResolvedValue(makeContext());
    mocks.consumeAndroidPendingPickerResult.mockResolvedValue([{ uri: 'file:///photo.jpg' }]);
    mocks.clearPickerLaunchContext.mockRejectedValueOnce(new Error('keychain unavailable'));

    await mount();

    // The rejection is contained instead of escaping the discarded promise,
    // and it is reported once on the recovery operation.
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      level: 'warning',
      tags: { 'error.subsystem': 'agent_attachments', 'error.operation': 'picker_recovery' },
    });

    // The picked asset reached the composer before the clear failed, so the
    // failed clear costs the stored context and nothing else.
    expect(mocks.addCandidates).toHaveBeenCalledExactlyOnceWith([
      { name: 'photo.jpg', uri: 'file:///photo.jpg' },
    ]);

    // The stored context was never cleared, so the next app-active edge runs
    // the recovery again and the clear lands.
    mocks.readPickerLaunchContext.mockResolvedValue(makeContext());
    mocks.consumeAndroidPendingPickerResult.mockResolvedValue([]);
    await act(async () => {
      appStateListener?.('active');
      await settle();
    });

    expect(mocks.clearPickerLaunchContext).toHaveBeenCalledTimes(2);
    expect(events).toHaveLength(1);
    // The result was consumed on the first pass, so the retry attaches
    // nothing a second time.
    expect(mocks.addCandidates).toHaveBeenCalledTimes(1);
  });
});
