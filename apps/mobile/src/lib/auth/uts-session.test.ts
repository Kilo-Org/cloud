import { beforeEach, describe, expect, it, vi } from 'vitest';

import { bumpAuthEpoch, currentAuthEpoch } from './auth-epoch';
import { setSignOutTeardownActive } from './auth-transition-state';
import { AGENT_HISTORY_SCOPE, ORGANIZATIONS_SCOPE, PROFILE_SCOPE } from './uts-config';
import { MobileUtsError } from './uts-error';
import type * as protocol from './uts-protocol';
import {
  mobileAccessToken,
  type MobileUtsSession,
  persistMobileGrant,
  publishMobileGrant,
  restoreMobileGrant,
  retireMobileGrant,
  setMobileGrantRefusedHandler,
} from './uts-session';

const deps = vi.hoisted(() => ({
  store: new Map<string, string>(),
  requestUtsTokens: vi.fn(),
  revokeMobileGrant: vi.fn(),
  deleteWidgetSigner: vi.fn<(key: string) => Promise<void>>(),
}));
vi.mock('@/lib/config', () => ({ WEB_BASE_URL: 'http://localhost:3000' }));
vi.mock('expo-secure-store', () => ({ WHEN_UNLOCKED_THIS_DEVICE_ONLY: 'protected' }));
vi.mock('expo/fetch', () => ({ fetch: vi.fn() }));
vi.mock('expo-crypto', () => ({}));
vi.mock('./uts-widget-key', () => ({ deleteUtsWidgetKey: deps.deleteWidgetSigner }));
vi.mock('./secure-store-value', () => ({
  writeStoredValue: vi.fn(async (key: string, value: string) => {
    await Promise.resolve();
    deps.store.set(key, value);
  }),
  deleteStoredValue: vi.fn(async (key: string) => {
    await Promise.resolve();
    deps.store.delete(key);
  }),
}));
vi.mock('./secure-store-read', () => ({
  readStoredValueWithRetry: vi.fn(async (key: string) => {
    await Promise.resolve();
    return deps.store.get(key) ?? null;
  }),
}));
vi.mock('./uts-protocol', async importOriginal => ({
  ...(await importOriginal<typeof protocol>()),
  requestUtsTokens: deps.requestUtsTokens,
  revokeMobileGrant: deps.revokeMobileGrant,
}));

const subject = { userId: 'owned-fixture', grantId: '00000000-0000-8000-8000-000000000001' };
const refreshToken = `kilo_rt_${'A'.repeat(65)}`;
const key = 'a'.repeat(64);
const origin = 'http://localhost:3000';
const grantKey = 'mobile.uts.credentials.v1.development';

const STAGES = {
  development: { webBaseUrl: 'http://localhost:3000', issuer: 'http://localhost:8800' },
  staging: { webBaseUrl: 'https://staging-app.kilo.ai', issuer: 'https://uts-staging.kiloapps.io' },
  production: { webBaseUrl: 'https://app.kilo.ai', issuer: 'https://uts.kiloapps.io' },
} as const;

function issued(scope: string, environment: keyof typeof STAGES = 'development') {
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    sub: subject.userId,
    sid: subject.grantId,
    env: environment,
    iss: STAGES[environment].issuer,
    client_id: 'kilo-mobile',
    aud: 'kilo-api',
    scope,
    jti: '00000000-0000-4000-8000-000000000002',
    iat: now,
    exp: now + 600,
  };
  return {
    issued_tokens: [
      {
        access_token: `header.${btoa(JSON.stringify(claims))}.signature`,
        audience: 'kilo-api',
        scope,
        expires_in: 600,
      },
    ],
  };
}

function newSession(): MobileUtsSession {
  return { key, refreshToken, subject, tokens: new Map() };
}

beforeEach(() => {
  vi.stubGlobal('__DEV__', true);
  bumpAuthEpoch();
  setSignOutTeardownActive(false);
  deps.store.clear();
  deps.requestUtsTokens.mockReset();
  deps.revokeMobileGrant.mockReset().mockResolvedValue(undefined);
  deps.deleteWidgetSigner.mockReset().mockResolvedValue(undefined);
});

describe('mobile UTS grant ownership', () => {
  it('persists only the private refresh grant and reopens it with scoped DPoP renewal', async () => {
    deps.requestUtsTokens.mockResolvedValue(issued(PROFILE_SCOPE));
    await persistMobileGrant(newSession(), new AbortController().signal);
    expect([...deps.store.keys()]).toEqual([grantKey]);
    const restored = await restoreMobileGrant(currentAuthEpoch(), () => true);
    expect(restored).toMatchObject({ kind: 'grant', session: { subject } });
    const form = new URLSearchParams({
      scope: PROFILE_SCOPE,
      resource: 'urn:kilo:service:kilo-api',
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
    });
    expect(deps.requestUtsTokens).toHaveBeenCalledExactlyOnceWith(key, form);
  });

  it('only renews the selected resource and shares concurrent renewals of that scope', async () => {
    const epoch = currentAuthEpoch();
    publishMobileGrant(newSession(), epoch);
    deps.requestUtsTokens.mockResolvedValue(issued(ORGANIZATIONS_SCOPE));
    await expect(
      mobileAccessToken(ORGANIZATIONS_SCOPE, 'https://app.kilo.ai', epoch)
    ).rejects.toThrow();
    await expect(mobileAccessToken('ungranted:read', origin, epoch)).rejects.toThrow();
    expect(deps.requestUtsTokens).not.toHaveBeenCalled();
    const [left, right] = await Promise.all([
      mobileAccessToken(ORGANIZATIONS_SCOPE, origin, epoch),
      mobileAccessToken(ORGANIZATIONS_SCOPE, origin, epoch),
    ]);
    expect(left).toBe(right);
    expect(deps.requestUtsTokens).toHaveBeenCalledTimes(1);
  });

  it('does not publish a renewal that crosses a sign-out or account switch', async () => {
    const epoch = currentAuthEpoch();
    const response = Promise.withResolvers<unknown>();
    publishMobileGrant(newSession(), epoch);
    deps.requestUtsTokens.mockReturnValue(response.promise);
    const pending = mobileAccessToken(PROFILE_SCOPE, origin, epoch);
    bumpAuthEpoch();
    publishMobileGrant(newSession(), currentAuthEpoch());
    response.resolve(issued(PROFILE_SCOPE));
    await expect(pending).rejects.toMatchObject({ code: 'superseded' });
  });

  it('only ends the current owner when UTS refuses the refresh grant', async () => {
    const epoch = currentAuthEpoch();
    const refused = vi.fn<(epoch: number) => Promise<void>>().mockResolvedValue(undefined);
    const remove = setMobileGrantRefusedHandler(refused);
    publishMobileGrant(newSession(), epoch);
    deps.requestUtsTokens.mockRejectedValueOnce(new MobileUtsError('temporarily_unavailable'));
    await expect(mobileAccessToken(PROFILE_SCOPE, origin, epoch)).rejects.toThrow();
    expect(refused).not.toHaveBeenCalled();
    deps.requestUtsTokens.mockRejectedValueOnce(new MobileUtsError('invalid_grant'));
    await expect(mobileAccessToken(PROFILE_SCOPE, origin, epoch)).rejects.toThrow();
    expect(refused).toHaveBeenCalledExactlyOnceWith(epoch, refreshToken);
    remove();
  });

  it('does not let a refused restore clear a replacement owner at the same epoch', async () => {
    const epoch = currentAuthEpoch();
    const original = newSession();
    await persistMobileGrant(original, new AbortController().signal);
    publishMobileGrant(original, epoch);
    const requested = Promise.withResolvers<undefined>();
    const response = Promise.withResolvers<unknown>();
    deps.requestUtsTokens.mockImplementationOnce(async () => {
      requested.resolve(undefined);
      const body = await response.promise;
      return body;
    });
    const restoring = restoreMobileGrant(epoch, () => true);
    await requested.promise;
    const replacement = { ...newSession(), refreshToken: `kilo_rt_${'B'.repeat(65)}` };
    replacement.tokens.set(PROFILE_SCOPE, { value: 'replacement', expiresAt: Date.now() + 60_000 });
    publishMobileGrant(replacement, epoch);
    response.reject(new MobileUtsError('invalid_grant'));
    await expect(restoring).rejects.toMatchObject({ code: 'invalid_grant' });
    await expect(mobileAccessToken(PROFILE_SCOPE, origin, epoch)).resolves.toBe('replacement');
  });

  it('persists an issuer refusal even when the UI restore was superseded', async () => {
    const epoch = currentAuthEpoch();
    await persistMobileGrant(newSession(), new AbortController().signal);
    deps.requestUtsTokens.mockRejectedValueOnce(new MobileUtsError('invalid_grant'));
    await expect(restoreMobileGrant(epoch, () => false)).rejects.toMatchObject({
      code: 'invalid_grant',
    });
    deps.requestUtsTokens
      .mockClear()
      .mockRejectedValueOnce(new MobileUtsError('network_unavailable'));
    await expect(restoreMobileGrant(epoch, () => true)).resolves.toEqual({ kind: 'retired' });
    expect(deps.requestUtsTokens).not.toHaveBeenCalled();
  });

  it('never restores a locally retired grant and completes pending revoke before storing another', async () => {
    const session = newSession();
    await persistMobileGrant(session, new AbortController().signal);
    publishMobileGrant(session, currentAuthEpoch());
    deps.revokeMobileGrant.mockRejectedValueOnce(new Error('offline'));
    await retireMobileGrant();
    await expect(restoreMobileGrant(currentAuthEpoch(), () => true)).resolves.toEqual({
      kind: 'retired',
    });
    expect(deps.requestUtsTokens).not.toHaveBeenCalled();
    expect(deps.store.get(grantKey)).not.toContain(key);
    await persistMobileGrant(
      { ...session, refreshToken: `kilo_rt_${'B'.repeat(65)}` },
      new AbortController().signal
    );
    expect(deps.revokeMobileGrant.mock.calls).toEqual([[refreshToken], [refreshToken]]);
    expect(deps.store.get(grantKey)).not.toContain(refreshToken);
  });

  it('clears the native widget signer after sign-out even if the first detach fails', async () => {
    const epoch = currentAuthEpoch();
    const nativeKey = 'native:development:00000000-0000-4000-8000-000000000000';
    const session = { ...newSession(), key: nativeKey };
    await persistMobileGrant(session, new AbortController().signal);
    publishMobileGrant(session, epoch);
    deps.deleteWidgetSigner.mockRejectedValueOnce(new Error('locked'));

    await retireMobileGrant();
    expect(deps.revokeMobileGrant).toHaveBeenCalledWith(session.refreshToken);
    expect(deps.deleteWidgetSigner).toHaveBeenCalledExactlyOnceWith(nativeKey);

    await expect(restoreMobileGrant(epoch, () => true)).resolves.toEqual({ kind: 'retired' });
    expect(deps.deleteWidgetSigner).toHaveBeenCalledTimes(2);
    expect(deps.deleteWidgetSigner).toHaveBeenLastCalledWith(nativeKey);
    expect(deps.requestUtsTokens).not.toHaveBeenCalled();
  });

  it('keeps the old profile grant usable until history requires a new sign-in', async () => {
    const epoch = currentAuthEpoch();
    const refused = vi.fn<(epoch: number) => Promise<void>>().mockResolvedValue(undefined);
    const remove = setMobileGrantRefusedHandler(refused);
    publishMobileGrant(newSession(), epoch);
    deps.requestUtsTokens.mockResolvedValueOnce(issued(PROFILE_SCOPE));
    await expect(mobileAccessToken(PROFILE_SCOPE, origin, epoch)).resolves.toEqual(
      expect.any(String)
    );
    expect(refused).not.toHaveBeenCalled();
    deps.requestUtsTokens.mockRejectedValueOnce(new MobileUtsError('invalid_scope'));
    await expect(mobileAccessToken(AGENT_HISTORY_SCOPE, origin, epoch)).rejects.toMatchObject({
      code: 'invalid_scope',
    });
    expect(refused).toHaveBeenCalledExactlyOnceWith(epoch, refreshToken);
    // The owner is gone, so the exchange arm refuses rather than reusing a token.
    await expect(mobileAccessToken(PROFILE_SCOPE, origin, epoch)).rejects.toMatchObject({
      code: 'resource_not_available',
    });
    remove();
  });

  it.each(['staging', 'production'] as const)(
    'restores a %s grant from its environment storage key with URN resources',
    async environment => {
      vi.resetModules();
      // The config is build-time input, so each environment loads its own module graph. The
      // token response is staged here: token validation by environment is covered above.
      vi.doMock('@/lib/config', () => ({ WEB_BASE_URL: STAGES[environment].webBaseUrl }));
      vi.doMock('./uts-protocol', async importOriginal => ({
        ...(await importOriginal<typeof protocol>()),
        requestUtsTokens: deps.requestUtsTokens,
        revokeMobileGrant: deps.revokeMobileGrant,
        readScopedTokens: () => ({
          subject,
          tokens: new Map([
            [PROFILE_SCOPE, { value: 'scoped-token', expiresAt: Date.now() + 60_000 }],
          ]),
        }),
      }));
      deps.store.set(
        `mobile.uts.credentials.v1.${environment}`,
        JSON.stringify({ kind: 'grant', key, refreshToken })
      );
      deps.requestUtsTokens.mockResolvedValue(issued(PROFILE_SCOPE, environment));
      const fresh = await import('./uts-session');
      const restored = await fresh.restoreMobileGrant(0, () => true);
      expect(restored).toMatchObject({ kind: 'grant', session: { subject } });
      expect(restored.kind === 'grant' && restored.session.tokens.get(PROFILE_SCOPE)?.value).toBe(
        'scoped-token'
      );
      expect(deps.requestUtsTokens).toHaveBeenCalledExactlyOnceWith(
        key,
        new URLSearchParams({
          scope: PROFILE_SCOPE,
          resource: 'urn:kilo:service:kilo-api',
          grant_type: 'refresh_token',
          refresh_token: refreshToken,
        })
      );
      vi.doUnmock('./uts-protocol');
      vi.doUnmock('@/lib/config');
      vi.resetModules();
    }
  );
});
