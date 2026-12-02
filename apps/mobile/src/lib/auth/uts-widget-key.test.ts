import { afterEach, describe, expect, it, vi } from 'vitest';

import { widgetUtsSupported } from './uts-widget-key';

const native = vi.hoisted(() => ({ module: null as Record<string, unknown> | null }));

vi.mock('expo', () => ({ requireOptionalNativeModule: () => native.module }));

const entryPoints = {
  createUtsWidgetKey: vi.fn(),
  appUtsTokenProof: vi.fn(),
  deleteUtsWidgetKey: vi.fn(),
  prepareUtsWidgetGrant: vi.fn(),
};

afterEach(() => {
  vi.unstubAllEnvs();
  native.module = null;
});

describe('widgetUtsSupported', () => {
  it('ships with the native module instead of waiting for an environment opt-in', () => {
    // The widget's UTS path ships with the app; a build flag that keeps it off
    // would leave the merged code dormant.
    native.module = entryPoints;
    vi.stubEnv('EXPO_PUBLIC_MOBILE_UTS_HOME_WIDGET', 'false');
    expect(widgetUtsSupported()).toBe(true);
  });

  it('stands down when a native entry point is missing', () => {
    native.module = { ...entryPoints, prepareUtsWidgetGrant: undefined };
    expect(widgetUtsSupported()).toBe(false);
    native.module = null;
    expect(widgetUtsSupported()).toBe(false);
  });
});
