import { KILO_API_HOME_WIDGET_SCOPE } from '@kilocode/uts-contracts';
import { beforeEach, expect, it, vi } from 'vitest';

import { authorizeMobile } from './uts-login';

const deps = vi.hoisted(() => ({
  supported: vi.fn<() => Promise<boolean>>(),
  open: vi.fn<(url: string) => Promise<null>>(),
  deleteKey: vi.fn<(key: string) => Promise<void>>(),
}));
const nativeKey = 'native:development:00000000-0000-4000-8000-000000000002';
vi.mock('react-native', () => ({ Platform: { OS: 'ios' } }));
vi.mock('./admission', () => ({ hasAttestationCapability: () => true }));
vi.mock('./uts-attestation', () => ({}));
vi.mock('./uts-browser', () => ({ openMobileUtsBrowser: deps.open }));
vi.mock('./uts-config', () => ({
  MOBILE_UTS_REDIRECT: 'kiloapp://uts-callback',
  mobileUtsConfig: () => ({
    environment: 'development',
    issuer: 'http://127.0.0.1:8800',
    scopes: ['kilo-api:profile:read'],
  }),
}));
vi.mock('./uts-dpop', () => ({
  createDpopKey: () => Promise.resolve('a'.repeat(64)),
  dpopThumbprint: () => Promise.resolve('software-thumbprint'),
  randomOAuthValue: () => Promise.resolve('fixture-random'),
  sha256Base64url: () => Promise.resolve('fixture-challenge'),
}));
vi.mock('expo/fetch', () => ({ fetch: vi.fn() }));
vi.mock('./uts-widget-key', () => ({
  widgetUtsSupported: deps.supported,
  deleteUtsWidgetKey: deps.deleteKey,
  createUtsWidgetKey: () => Promise.resolve({ key: nativeKey, thumbprint: 'native-thumbprint' }),
}));

beforeEach(() => {
  vi.resetAllMocks();
  deps.open.mockResolvedValue(null);
  deps.deleteKey.mockResolvedValue(undefined);
});

it('requests widget consent bound to the native key and removes the key on cancellation', async () => {
  deps.supported.mockResolvedValue(true);
  await expect(
    authorizeMobile(new AbortController().signal, { requireWidget: true })
  ).resolves.toBeNull();
  const url = deps.open.mock.calls[0]?.[0];
  expect(url).toBeDefined();
  const { searchParams } = new URL(url ?? 'http://127.0.0.1:8800');
  expect(searchParams.get('scope')?.split(' ')).toContain(KILO_API_HOME_WIDGET_SCOPE);
  expect(searchParams.get('dpop_jkt')).toBe('native-thumbprint');
  expect(deps.deleteKey).toHaveBeenCalledExactlyOnceWith(nativeKey);
});

it('refuses widget reauthorization before opening the browser when there is no native signer', async () => {
  deps.supported.mockResolvedValue(false);
  await expect(
    authorizeMobile(new AbortController().signal, { requireWidget: true })
  ).rejects.toMatchObject({ code: 'widget_signer_unavailable' });
  expect(deps.open).not.toHaveBeenCalled();
});
