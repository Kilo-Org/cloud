import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// eslint-disable-next-line import/no-nodejs-modules -- vitest-only seam: the app's lazy require reaches the native module through Node's module loader
import Module from 'node:module';

import {
  invalidateLiveActivitiesSystemSwitchCache,
  LIVE_ACTIVITIES_SYSTEM_SWITCH_TTL_MS,
  liveActivitiesAllowedBySystem,
} from './system-switch';

type LoadFn = (request: string, parent: unknown, isMain: boolean) => unknown;
const moduleLoader = Module as unknown as { _load: LoadFn };

const platform = vi.hoisted(() => ({ OS: 'ios' as string }));

vi.mock('react-native', () => ({ Platform: platform }));

const originalModuleLoad = moduleLoader._load;

function installNativeModule(moduleFactory: () => unknown) {
  const requireMock = vi.fn((_id: string) => moduleFactory());
  moduleLoader._load = function loadNativeModule(request, parent, isMain) {
    if (request === 'expo-widgets') {
      return requireMock(request);
    }
    return originalModuleLoad.call(this, request, parent, isMain);
  };
  return requireMock;
}

describe('liveActivitiesAllowedBySystem', () => {
  beforeEach(() => {
    platform.OS = 'ios';
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    invalidateLiveActivitiesSystemSwitchCache();
  });

  afterEach(() => {
    invalidateLiveActivitiesSystemSwitchCache();
    moduleLoader._load = originalModuleLoad;
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it('returns false on non-iOS without loading or reading the native switch', () => {
    platform.OS = 'android';
    const reader = vi.fn(() => true);
    const requireMock = installNativeModule(() => ({ areLiveActivitiesEnabled: reader }));

    expect(liveActivitiesAllowedBySystem()).toBe(false);
    expect(liveActivitiesAllowedBySystem()).toBe(false);
    expect(requireMock).not.toHaveBeenCalled();
    expect(reader).not.toHaveBeenCalled();

    // The non-iOS answer was not cached: once on iOS, the first read is fresh.
    platform.OS = 'ios';
    expect(liveActivitiesAllowedBySystem()).toBe(true);
    expect(requireMock).toHaveBeenCalledTimes(1);
    expect(reader).toHaveBeenCalledTimes(1);
  });

  it('reuses one cached reading inside the TTL without re-requiring or re-reading', () => {
    const reader = vi.fn(() => true);
    const requireMock = installNativeModule(() => ({ areLiveActivitiesEnabled: reader }));

    expect(liveActivitiesAllowedBySystem()).toBe(true);
    vi.advanceTimersByTime(LIVE_ACTIVITIES_SYSTEM_SWITCH_TTL_MS - 1);
    expect(liveActivitiesAllowedBySystem()).toBe(true);
    expect(liveActivitiesAllowedBySystem()).toBe(true);

    expect(requireMock).toHaveBeenCalledTimes(1);
    expect(reader).toHaveBeenCalledTimes(1);
  });

  it('caches a false reading too', () => {
    const reader = vi.fn(() => false);
    const requireMock = installNativeModule(() => ({ areLiveActivitiesEnabled: reader }));

    expect(liveActivitiesAllowedBySystem()).toBe(false);
    expect(liveActivitiesAllowedBySystem()).toBe(false);
    expect(requireMock).toHaveBeenCalledTimes(1);
    expect(reader).toHaveBeenCalledTimes(1);
  });

  it('re-reads the native switch once the TTL expires', () => {
    const reader = vi.fn(() => true);
    const requireMock = installNativeModule(() => ({ areLiveActivitiesEnabled: reader }));

    expect(liveActivitiesAllowedBySystem()).toBe(true);
    reader.mockReturnValue(false);
    vi.advanceTimersByTime(LIVE_ACTIVITIES_SYSTEM_SWITCH_TTL_MS);

    expect(liveActivitiesAllowedBySystem()).toBe(false);
    expect(requireMock).toHaveBeenCalledTimes(2);
    expect(reader).toHaveBeenCalledTimes(2);
  });

  it('re-reads the native switch when the clock rolls backward', () => {
    const reader = vi.fn(() => true);
    const requireMock = installNativeModule(() => ({ areLiveActivitiesEnabled: reader }));

    expect(liveActivitiesAllowedBySystem()).toBe(true);
    reader.mockReturnValue(false);
    vi.setSystemTime(new Date('2025-12-31T23:59:59.000Z'));

    expect(liveActivitiesAllowedBySystem()).toBe(false);
    expect(requireMock).toHaveBeenCalledTimes(2);
    expect(reader).toHaveBeenCalledTimes(2);
  });

  it('re-reads the native switch after explicit invalidation', () => {
    const reader = vi.fn(() => true);
    const requireMock = installNativeModule(() => ({ areLiveActivitiesEnabled: reader }));

    expect(liveActivitiesAllowedBySystem()).toBe(true);
    reader.mockReturnValue(false);
    invalidateLiveActivitiesSystemSwitchCache();

    expect(liveActivitiesAllowedBySystem()).toBe(false);
    expect(requireMock).toHaveBeenCalledTimes(2);
    expect(reader).toHaveBeenCalledTimes(2);
  });

  it('keeps a single entry so a newer reading replaces the previous value', () => {
    const reader = vi.fn(() => true);
    installNativeModule(() => ({ areLiveActivitiesEnabled: reader }));

    expect(liveActivitiesAllowedBySystem()).toBe(true);
    reader.mockReturnValue(false);
    invalidateLiveActivitiesSystemSwitchCache();
    expect(liveActivitiesAllowedBySystem()).toBe(false);
    expect(liveActivitiesAllowedBySystem()).toBe(false);
    // Immediately after the false read, a direct cache hit must not see the
    // older true entry: there is only one slot.
    expect(reader).toHaveBeenCalledTimes(2);
  });

  it('falls back to true when the native module cannot be loaded', () => {
    const requireMock = installNativeModule(() => {
      throw new Error('missing native module');
    });

    expect(liveActivitiesAllowedBySystem()).toBe(true);
    expect(requireMock).toHaveBeenCalledTimes(1);
  });

  it('falls back to true when the native function is missing', () => {
    const requireMock = installNativeModule(() => ({}));

    expect(liveActivitiesAllowedBySystem()).toBe(true);
    expect(requireMock).toHaveBeenCalledTimes(1);
  });

  it('falls back to true when the native function throws', () => {
    const reader = vi.fn(() => {
      throw new Error('native failure');
    });
    installNativeModule(() => ({ areLiveActivitiesEnabled: reader }));

    expect(liveActivitiesAllowedBySystem()).toBe(true);
    expect(reader).toHaveBeenCalledTimes(1);
  });
});
