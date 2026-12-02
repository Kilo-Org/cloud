import { buildOpaqueScopeKey } from '@kilocode/app-shared/glanceable-agents-snapshot';
import { KILO_API_HOME_WIDGET_SCOPE, UTS_ACCESS_TOKEN_TYPE_URN } from '@kilocode/uts-contracts';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { bumpAuthEpoch, currentAuthEpoch } from '@/lib/auth/auth-epoch';
import { publishMobileGrant } from '@/lib/auth/uts-session';
import {
  _resetHomeWidgetRefreshForTests,
  clearHomeWidgetRefresh,
  syncHomeWidgetRefresh,
} from './home-widget-refresh';

const mocks = vi.hoisted(() => ({
  configure: vi.fn<(json: string) => Promise<boolean>>(),
  prepare: vi.fn<() => Promise<'exchange' | 'reuse'>>(),
  clear: vi.fn<() => Promise<void>>(),
  getData: vi.fn<() => Promise<unknown>>(),
  fetch: vi.fn<typeof fetch>(),
}));

vi.mock('@sentry/react-native', () => ({ captureException: vi.fn() }));
vi.mock('react-native', () => ({}));

vi.mock('expo', () => ({
  requireOptionalNativeModule: () => ({
    configure: mocks.configure,
    prepareUtsWidgetGrant: mocks.prepare,
    clear: mocks.clear,
    getData: mocks.getData,
    getOperationEpoch: () => 0,
  }),
}));
vi.mock('expo/fetch', () => ({ fetch: mocks.fetch }));
vi.mock('expo-secure-store', () => ({ WHEN_UNLOCKED_THIS_DEVICE_ONLY: 'protected' }));
vi.mock('@/lib/auth/secure-store-read', () => ({
  readStoredValueWithRetry: vi.fn().mockResolvedValue(null),
}));
vi.mock('@/lib/auth/secure-store-value', () => ({}));
vi.mock('@/lib/auth/uts-widget-key', () => ({
  appUtsTokenProof: vi.fn().mockResolvedValue('fixture-proof'),
}));
vi.mock('@/lib/config', () => ({ WEB_BASE_URL: 'http://localhost:3000' }));
vi.mock('@/lib/telemetry/app-error-reporting', () => ({
  isAlreadyReportedNetworkError: () => false,
}));
vi.mock('../../../modules/home-widget-refresh/bridge', () => ({
  deferUnavailableKeychain: () => false,
  reportHomeWidgetRefreshError: vi.fn(),
}));
vi.mock('@/glanceable-android/live-update', () => ({}));
vi.mock('./scope', () => ({}));
vi.mock('./cleanup', () => ({
  getGlanceableOrgConfirmationEpoch: () => 0,
  getTerminalBlankEpoch: () => 0,
  isGlanceableOrgLost: () => false,
}));
vi.mock('./home-widget-copy', () => ({ getHomeWidgetCopy: () => ({ locale: 'en' }) }));
vi.mock('./home-widget-data', () => ({
  getLastHomeWidgetData: () => null,
  subscribeHomeWidgetData: vi.fn(),
}));

const scope = { userId: 'widget-owner', organizationId: null };
const key = 'native:development:00000000-0000-4000-8000-000000000000';
const parentRefresh = `kilo_rt_${'A'.repeat(65)}`;
const childGrantId = '00000000-0000-4000-8000-000000000001';
const childRefresh = `kilo_rt_AAAAAAAAQACAAAAAAAAAAQ${'B'.repeat(42)}A`;
const issuer = 'http://localhost:8800';

function issuedChild() {
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    iss: issuer,
    env: 'development',
    client_id: 'kilo-mobile',
    sub: scope.userId,
    sid: childGrantId,
    jti: '00000000-0000-4000-8000-000000000002',
    aud: 'kilo-api',
    scope: KILO_API_HOME_WIDGET_SCOPE,
    iat: now,
    exp: now + 600,
  };
  const token = `header.${btoa(JSON.stringify(claims))}.signature`;
  return {
    access_token: token,
    issued_token_type: UTS_ACCESS_TOKEN_TYPE_URN,
    token_type: 'Bearer',
    expires_in: 600,
    scope: KILO_API_HOME_WIDGET_SCOPE,
    issued_tokens: [
      {
        access_token: token,
        token_type: 'Bearer',
        expires_in: 600,
        audience: 'kilo-api',
        scope: KILO_API_HOME_WIDGET_SCOPE,
      },
    ],
    refresh_token: childRefresh,
    refresh_token_expires_in: 14 * 86_400,
  };
}

function configuredPayload(): string {
  const payload = mocks.configure.mock.calls.at(-1)?.[0];
  if (payload === undefined) {
    throw new Error('No native widget configuration was written');
  }
  return payload;
}

beforeEach(() => {
  vi.stubGlobal('__DEV__', true);
  _resetHomeWidgetRefreshForTests();
  bumpAuthEpoch();
  publishMobileGrant(
    {
      key,
      refreshToken: parentRefresh,
      subject: { userId: scope.userId, grantId: '00000000-0000-8000-8000-000000000000' },
      tokens: new Map(),
    },
    currentAuthEpoch()
  );
  mocks.configure.mockReset().mockResolvedValue(true);
  mocks.prepare.mockReset().mockResolvedValue('exchange');
  mocks.clear.mockReset().mockResolvedValue(undefined);
  mocks.getData.mockReset().mockResolvedValue(null);
  mocks.fetch.mockReset().mockImplementation(async () => {
    await Promise.resolve();
    return Response.json(issuedChild());
  });
});

describe('managed home widget provisioning', () => {
  it('provisions a fresh install before an active sessions snapshot exists', async () => {
    await syncHomeWidgetRefresh(scope, () => true);

    expect(mocks.fetch).toHaveBeenCalledExactlyOnceWith(
      `${issuer}/token`,
      expect.objectContaining({
        body: expect.stringContaining(`subject_token=${parentRefresh}`),
        headers: expect.objectContaining({ DPoP: 'fixture-proof' }),
      })
    );
    const payload = configuredPayload();
    const config: unknown = JSON.parse(payload);
    expect(config).toMatchObject({
      endpoint: 'http://localhost:3000/api/mobile/widgets',
      scopeKey: buildOpaqueScopeKey(scope),
      uts: { key, refreshToken: childRefresh, grantId: childGrantId },
      data: { snapshot: { status: 'waiting' } },
    });
    expect(config).not.toHaveProperty('token');
    expect(payload).not.toContain(parentRefresh);
  });

  it('exchanges a fresh child when an upgraded installation has no usable credential', async () => {
    mocks.prepare.mockResolvedValueOnce('reuse');
    await syncHomeWidgetRefresh(scope, () => true);
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(JSON.parse(configuredPayload())).toMatchObject({ uts: { key } });
    expect(configuredPayload()).not.toContain('refreshToken');

    // Native preparation reports exchange once the stored credential is expired.
    await syncHomeWidgetRefresh(scope, () => true);
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(configuredPayload())).toMatchObject({ uts: { refreshToken: childRefresh } });
  });

  it('cannot reinstall a child if sign-out clears the widget mid-exchange', async () => {
    const requested = Promise.withResolvers<undefined>();
    const response = Promise.withResolvers<Response>();
    mocks.fetch.mockImplementationOnce(async () => {
      requested.resolve(undefined);
      const result = await response.promise;
      return result;
    });
    const syncing = syncHomeWidgetRefresh(scope, () => true);
    await Promise.race([requested.promise, syncing]);
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    bumpAuthEpoch();
    await clearHomeWidgetRefresh();
    response.resolve(Response.json(issuedChild()));
    await syncing;

    expect(mocks.clear).toHaveBeenCalledTimes(1);
    expect(mocks.configure).not.toHaveBeenCalled();
    expect(mocks.fetch).toHaveBeenLastCalledWith(
      `${issuer}/revoke`,
      expect.objectContaining({ body: expect.stringContaining(`token=${childRefresh}`) })
    );
  });
});
