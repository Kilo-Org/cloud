import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  _resetWidgetUtsSupportForTests,
  appUtsTokenProof,
  widgetUtsSupported,
} from './uts-widget-key';

const native = vi.hoisted(() => ({ module: null as Record<string, unknown> | null }));
const probe = vi.hoisted(() => vi.fn());

vi.mock('expo', () => ({ requireOptionalNativeModule: () => native.module }));

const NATIVE_KEY = 'native:development:0b6f3c2e-8d4a-4f1b-9c7e-2a5d6e8f0b1c';

const entryPoints = {
  createUtsWidgetKey: vi.fn(),
  utsWidgetKeySupport: probe,
  appUtsTokenProof: vi.fn<(key: string, nonce: string | null) => Promise<string>>(),
  deleteUtsWidgetKey: vi.fn(),
  prepareUtsWidgetGrant: vi.fn(),
};

beforeEach(() => {
  native.module = entryPoints;
  probe.mockReset();
});

afterEach(() => {
  vi.unstubAllEnvs();
  _resetWidgetUtsSupportForTests();
  native.module = null;
});

describe('widgetUtsSupported', () => {
  it('follows the platform probe instead of waiting for an environment opt-in', async () => {
    probe.mockResolvedValue(true);
    vi.stubEnv('EXPO_PUBLIC_MOBILE_UTS_HOME_WIDGET', 'false');
    await expect(widgetUtsSupported('development')).resolves.toBe(true);
    expect(probe).toHaveBeenCalledExactlyOnceWith('development');
  });

  it('reports unsupported when the platform cannot create the widget key', async () => {
    probe.mockResolvedValue(false);
    await expect(widgetUtsSupported('development')).resolves.toBe(false);
  });

  it('reports unsupported when the probe fails or an entry point is missing', async () => {
    probe.mockRejectedValue(new Error('keystore unavailable'));
    await expect(widgetUtsSupported('development')).resolves.toBe(false);

    _resetWidgetUtsSupportForTests();
    native.module = { ...entryPoints, prepareUtsWidgetGrant: undefined };
    await expect(widgetUtsSupported('development')).resolves.toBe(false);

    _resetWidgetUtsSupportForTests();
    native.module = null;
    await expect(widgetUtsSupported('development')).resolves.toBe(false);
  });

  it('passes null when no server nonce exists and forwards the nonce when present', async () => {
    entryPoints.appUtsTokenProof.mockResolvedValue('proof');

    await appUtsTokenProof(NATIVE_KEY, 'development');
    await appUtsTokenProof(NATIVE_KEY, 'development', 'nonce-1');

    expect(entryPoints.appUtsTokenProof.mock.calls).toStrictEqual([
      [NATIVE_KEY, null],
      [NATIVE_KEY, 'nonce-1'],
    ]);
  });

  it('probes once per environment', async () => {
    probe.mockResolvedValue(true);
    await widgetUtsSupported('development');
    await widgetUtsSupported('development');
    expect(probe).toHaveBeenCalledTimes(1);
    await widgetUtsSupported('production');
    expect(probe).toHaveBeenCalledTimes(2);
  });
});
