import { beforeEach, describe, expect, it, vi } from 'vitest';

const native = vi.hoisted(() => ({
  requireOptionalNativeModule: vi.fn(),
}));

vi.mock('expo', () => ({ requireOptionalNativeModule: native.requireOptionalNativeModule }));

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
});

describe('artifact provider native bridge', () => {
  it('reads ArtifactsProvider and no-ops when the module is absent', async () => {
    native.requireOptionalNativeModule.mockReturnValue(null);
    const bridge = await import('@/lib/artifacts/artifact-provider-native');

    expect(native.requireOptionalNativeModule).toHaveBeenCalledWith('ArtifactsProvider');
    expect(() => {
      bridge.notifyArtifactsChanged();
    }).not.toThrow();
    expect(() => {
      bridge.registerArtifactsProviderDomain();
    }).not.toThrow();
    expect(() => {
      bridge.setArtifactsProviderLock(true, 300_000);
      bridge.setArtifactsProviderVisible(false);
      bridge.setArtifactsProviderFenced(true);
    }).not.toThrow();
    expect(bridge.isArtifactsProviderFenced()).toBe(false);
  });

  it('delegates to the module and tolerates a platform without the iOS domain entry point', async () => {
    const notifyArtifactsChanged = vi.fn<() => void>();
    native.requireOptionalNativeModule.mockReturnValue({ notifyArtifactsChanged });
    const bridge = await import('@/lib/artifacts/artifact-provider-native');

    bridge.notifyArtifactsChanged();

    expect(notifyArtifactsChanged).toHaveBeenCalledOnce();
    // The Android module ships no domain entry point: registering must no-op.
    expect(() => {
      bridge.registerArtifactsProviderDomain();
    }).not.toThrow();
  });

  it('forwards the Android lock terms and visibility to the module', async () => {
    const setArtifactsProviderLock = vi.fn<(enabled: boolean, intervalMs: number) => void>();
    const setArtifactsProviderVisible = vi.fn<(visible: boolean) => void>();
    const setArtifactsProviderFenced = vi.fn<(fenced: boolean) => void>();
    const isArtifactsProviderFenced = vi.fn<() => boolean>().mockReturnValue(true);
    native.requireOptionalNativeModule.mockReturnValue({
      notifyArtifactsChanged: vi.fn<() => void>(),
      setArtifactsProviderLock,
      setArtifactsProviderVisible,
      setArtifactsProviderFenced,
      isArtifactsProviderFenced,
    });
    const bridge = await import('@/lib/artifacts/artifact-provider-native');

    bridge.setArtifactsProviderLock(true, 300_000);
    bridge.setArtifactsProviderVisible(true);
    bridge.setArtifactsProviderFenced(true);
    expect(bridge.isArtifactsProviderFenced()).toBe(true);

    expect(setArtifactsProviderLock).toHaveBeenCalledExactlyOnceWith(true, 300_000);
    expect(setArtifactsProviderVisible).toHaveBeenCalledExactlyOnceWith(true);
    expect(setArtifactsProviderFenced).toHaveBeenCalledExactlyOnceWith(true);
    expect(isArtifactsProviderFenced).toHaveBeenCalledOnce();
  });

  it('tolerates an older module without the Android lock entry points', async () => {
    // The iOS module and dev clients built before the lock shipped lack both
    // entry points; calling them must stay a no-op instead of throwing.
    native.requireOptionalNativeModule.mockReturnValue({
      notifyArtifactsChanged: vi.fn<() => void>(),
    });
    const bridge = await import('@/lib/artifacts/artifact-provider-native');

    expect(() => {
      bridge.setArtifactsProviderLock(false, 300_000);
      bridge.setArtifactsProviderVisible(false);
      bridge.setArtifactsProviderFenced(true);
    }).not.toThrow();
    expect(bridge.isArtifactsProviderFenced()).toBe(false);
  });

  it('registers the iOS File Provider domain when the module provides it', async () => {
    const registerArtifactsProviderDomain = vi.fn<() => void>();
    native.requireOptionalNativeModule.mockReturnValue({
      notifyArtifactsChanged: vi.fn<() => void>(),
      registerArtifactsProviderDomain,
    });
    const bridge = await import('@/lib/artifacts/artifact-provider-native');

    bridge.registerArtifactsProviderDomain();

    expect(registerArtifactsProviderDomain).toHaveBeenCalledOnce();
  });
});
