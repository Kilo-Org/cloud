import { createElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { act, TestRenderer } from '@/test/renderer';

const unlock = vi.hoisted(() => ({
  status: 'preference-loading' as 'locked' | 'preference-loading' | 'unlocked',
  enabled: false,
  useAppUnlock: () => ({ status: unlock.status, enabled: unlock.enabled }),
}));

const calls = vi.hoisted(() => ({
  BACKGROUND_LOCK_MS: 300_000,
  setAppLockStatus: vi.fn<(status: 'locked' | 'preference-loading' | 'unlocked') => void>(),
  setArtifactsProviderLock: vi.fn<(enabled: boolean, intervalMs: number) => void>(),
  setArtifactsProviderUnlocked: vi.fn<(unlocked: boolean) => void>(),
}));

vi.mock('@/lib/app-unlock-context', () => ({
  useAppUnlock: unlock.useAppUnlock,
  BACKGROUND_LOCK_MS: calls.BACKGROUND_LOCK_MS,
}));

vi.mock('@/lib/app-lock-state', () => ({
  setAppLockStatus: calls.setAppLockStatus,
}));

vi.mock('@/lib/artifacts/artifact-provider-native', () => ({
  setArtifactsProviderLock: calls.setArtifactsProviderLock,
  setArtifactsProviderUnlocked: calls.setArtifactsProviderUnlocked,
}));

async function mountPublisher(): Promise<TestRenderer.ReactTestRenderer> {
  const { AppLockStatusPublisher } = await import('@/components/app-lock-status-publisher');
  let renderer: TestRenderer.ReactTestRenderer | undefined = undefined;
  act(() => {
    renderer = TestRenderer.create(createElement(AppLockStatusPublisher));
  });
  // eslint-disable-next-line no-unnecessary-condition -- assigned inside act.
  if (!renderer) {
    throw new Error('renderer was not created');
  }
  return renderer;
}

async function rerender(renderer: TestRenderer.ReactTestRenderer): Promise<void> {
  const { AppLockStatusPublisher } = await import('@/components/app-lock-status-publisher');
  act(() => {
    renderer.update(createElement(AppLockStatusPublisher));
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  unlock.status = 'preference-loading';
  unlock.enabled = false;
});

describe('AppLockStatusPublisher and the artifacts File Provider lock', () => {
  it('waits for the preference read before writing the lock terms', async () => {
    const renderer = await mountPublisher();

    // A cold start publishes hidden visibility immediately, but leaves the
    // persisted switch and interval untouched until the preference resolves.
    expect(calls.setAppLockStatus).toHaveBeenLastCalledWith('preference-loading');
    expect(calls.setArtifactsProviderUnlocked).toHaveBeenLastCalledWith(false);
    expect(calls.setArtifactsProviderLock).not.toHaveBeenCalled();

    unlock.status = 'locked';
    unlock.enabled = true;
    await rerender(renderer);

    expect(calls.setAppLockStatus).toHaveBeenLastCalledWith('locked');
    expect(calls.setArtifactsProviderUnlocked).toHaveBeenLastCalledWith(false);
    expect(calls.setArtifactsProviderLock).toHaveBeenLastCalledWith(true, 300_000);
  });

  it('pushes visibility on every status change and the resolved lock terms', async () => {
    unlock.status = 'locked';
    unlock.enabled = true;
    const renderer = await mountPublisher();

    expect(calls.setArtifactsProviderUnlocked).toHaveBeenLastCalledWith(false);
    expect(calls.setArtifactsProviderLock).toHaveBeenLastCalledWith(true, 300_000);

    unlock.status = 'unlocked';
    await rerender(renderer);

    expect(calls.setAppLockStatus).toHaveBeenLastCalledWith('unlocked');
    expect(calls.setArtifactsProviderUnlocked).toHaveBeenLastCalledWith(true);
    expect(calls.setArtifactsProviderLock).toHaveBeenLastCalledWith(true, 300_000);

    unlock.enabled = false;
    await rerender(renderer);

    expect(calls.setArtifactsProviderUnlocked).toHaveBeenLastCalledWith(true);
    expect(calls.setArtifactsProviderLock).toHaveBeenLastCalledWith(false, 300_000);
  });
});
