/* eslint-disable max-lines -- one cohesive grant-ownership suite: restore, refusal, retirement and revocation share the same store mocks */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { chainSave } from '@/lib/hooks/save-chain';
import { bumpAuthEpoch, currentAuthEpoch } from './auth-epoch';
import { setSignOutActive } from './sign-out-state';
import {
  CLOUD_AGENT_SESSIONS_READ_SCOPE,
  EVENT_SCOPE,
  EXA_SCOPE,
  LATENCY_INGEST_SCOPE,
  MOBILE_STARTUP_SCOPES,
  mobileUtsConfig,
  ORGANIZATIONS_SCOPE,
  PROFILE_SCOPE,
} from './uts-config';
import { MobileUtsError } from './uts-error';
import type * as protocol from './uts-protocol';
import {
  isProtectedDataAvailable,
  ProtectedDataUnavailableError,
  setProtectedDataAvailable,
} from '@/lib/protected-data';
import {
  clearActiveMobileGrant,
  ensureMobileGrantRestored,
  hasStoredMobileGrant,
  mobileAccessToken,
  type MobileUtsSession,
  mobileUtsTicket,
  persistMobileGrant,
  publishMobileGrant,
  restoreMobileGrant,
  retireMobileGrant,
  setMobileGrantRefusedHandler,
  warmMobileGrantTokens,
} from './uts-session';

const deps = vi.hoisted(() => ({
  store: new Map<string, string>(),
  writeStoredValue: vi.fn<(key: string, value: string) => Promise<void>>(),
  deleteStoredValue: vi.fn<(key: string) => Promise<void>>(),
  readStoredValue: vi.fn<(key: string) => Promise<string | null>>(),
  readStoredValueWithRetry: vi.fn<(key: string) => Promise<string | null>>(),
  requestUtsTokens: vi.fn(),
  requestUtsTicket: vi.fn(),
  revokeMobileGrant: vi.fn(),
}));
const widgetKeyMock = vi.hoisted(() => ({ deleteUtsWidgetKey: vi.fn() }));
vi.mock('@/lib/config', () => ({ WEB_BASE_URL: 'http://localhost:3000' }));
vi.mock('./uts-widget-key', () => widgetKeyMock);
vi.mock('expo-secure-store', () => ({ WHEN_UNLOCKED_THIS_DEVICE_ONLY: 'protected' }));
vi.mock('expo/fetch', () => ({ fetch: vi.fn() }));
vi.mock('expo-crypto', () => ({}));
vi.mock('./secure-store-value', async () => {
  const { assertProtectedDataAvailable } = await import('@/lib/protected-data');
  deps.readStoredValue.mockImplementation(async (key: string) => {
    assertProtectedDataAvailable();
    await Promise.resolve();
    return deps.store.get(key) ?? null;
  });
  return {
    writeStoredValue: deps.writeStoredValue,
    deleteStoredValue: deps.deleteStoredValue,
    readStoredValue: deps.readStoredValue,
  };
});
vi.mock('./secure-store-read', async () => {
  const { assertProtectedDataAvailable } = await import('@/lib/protected-data');
  deps.readStoredValueWithRetry.mockImplementation(async (key: string) => {
    assertProtectedDataAvailable();
    await Promise.resolve();
    return deps.store.get(key) ?? null;
  });
  return { readStoredValueWithRetry: deps.readStoredValueWithRetry };
});
vi.mock('./uts-protocol', async importOriginal => ({
  ...(await importOriginal<typeof protocol>()),
  requestUtsTokens: deps.requestUtsTokens,
  requestUtsTicket: deps.requestUtsTicket,
  revokeMobileGrant: deps.revokeMobileGrant,
}));

const subject = { userId: 'owned-fixture', grantId: '00000000-0000-8000-8000-000000000001' };
const refreshToken = `kilo_rt_${'A'.repeat(65)}`;
const key = 'a'.repeat(64);
const origin = 'http://localhost:3000';
const grantKey = 'mobile.uts.credentials.v1.development';

const STAGES = {
  development: { webBaseUrl: 'http://localhost:3000', issuer: 'http://localhost:8800' },
  production: { webBaseUrl: 'https://app.kilo.ai', issuer: 'https://uts.kiloapps.io' },
} as const;

function issued(
  scopes: string | readonly string[],
  environment: keyof typeof STAGES = 'development',
  orgOrExtra?: string | { org?: string; extraClaims?: Record<string, unknown> }
) {
  const org = typeof orgOrExtra === 'string' ? orgOrExtra : orgOrExtra?.org;
  const extraClaims = typeof orgOrExtra === 'string' ? undefined : orgOrExtra?.extraClaims;
  const now = Math.floor(Date.now() / 1000);
  const list = typeof scopes === 'string' ? [scopes] : scopes;
  return {
    issued_tokens: list.map(scope => {
      const audience = scope.slice(0, scope.indexOf(':'));
      const claims = {
        sub: subject.userId,
        sid: subject.grantId,
        env: environment,
        iss: STAGES[environment].issuer,
        client_id: 'kilo-mobile',
        aud: audience,
        scope,
        ...(org === undefined ? {} : { org }),
        ...extraClaims,
        jti: '00000000-0000-4000-8000-000000000002',
        iat: now,
        exp: now + 600,
      };
      return {
        access_token: `header.${btoa(JSON.stringify(claims))}.signature`,
        audience,
        scope,
        expires_in: 600,
      };
    }),
  };
}

function newSession(): MobileUtsSession {
  return { key, refreshToken, subject, tokens: new Map() };
}

/** A session whose startup tokens are held, with the named ones missing so they renew. */
function startupSession(stale: readonly string[] = []): MobileUtsSession {
  const session = newSession();
  for (const startupScope of MOBILE_STARTUP_SCOPES) {
    session.tokens.set(startupScope, {
      value: `cached:${startupScope}`,
      expiresAt: Date.now() + 600_000,
    });
  }
  for (const staleScope of stale) {
    session.tokens.delete(staleScope);
  }
  return session;
}

/** The one-call form the startup scopes renew with, audiences in `MOBILE_STARTUP_SCOPES` order. */
function startupRenewalForm() {
  const form = new URLSearchParams({ scope: MOBILE_STARTUP_SCOPES.join(' ') });
  for (const audience of [
    'kilo-api',
    'session-sync',
    'event-service',
    'kilo-gateway',
    'latency-ingest',
  ]) {
    form.append('resource', `urn:kilo:service:${audience}`);
  }
  form.set('grant_type', 'refresh_token');
  form.set('refresh_token', refreshToken);
  return form;
}

/** The one-scope renewal form `tokenSelection` builds for a single scope. */
function singleScopeForm(scope: string) {
  const form = new URLSearchParams({ scope });
  form.append('resource', `urn:kilo:service:${scope.slice(0, scope.indexOf(':'))}`);
  form.set('grant_type', 'refresh_token');
  form.set('refresh_token', refreshToken);
  return form;
}

/**
 * Simulates a grant issued before `LATENCY_INGEST_SCOPE` existed: any request naming that
 * scope is refused `invalid_scope`; every other requested scope is minted.
 */
function mockGrantRefusingLatency() {
  deps.requestUtsTokens.mockImplementation((_key: string, form: URLSearchParams) => {
    const scopes = (form.get('scope') ?? '').split(' ');
    if (scopes.includes(LATENCY_INGEST_SCOPE)) {
      return Promise.reject(new MobileUtsError('invalid_scope'));
    }
    return Promise.resolve(issued(scopes));
  });
}

const scopeOrigins: Record<string, string> = {
  'kilo-api': origin,
  'session-sync': 'http://localhost:8817',
  'event-service': 'http://localhost:8809',
  'kilo-gateway': 'http://localhost:3010',
  'latency-ingest': 'http://localhost:8816',
};

function scopeOrigin(scope: string): string {
  const registered = scopeOrigins[scope.slice(0, scope.indexOf(':'))];
  if (registered === undefined) {
    throw new Error(`No test origin for ${scope}`);
  }
  return registered;
}

beforeEach(() => {
  vi.stubGlobal('__DEV__', true);
  bumpAuthEpoch();
  setSignOutActive(false);
  setProtectedDataAvailable(true);
  clearActiveMobileGrant();
  deps.store.clear();
  deps.writeStoredValue.mockReset().mockImplementation(async (storageKey, value) => {
    await Promise.resolve();
    deps.store.set(storageKey, value);
  });
  deps.deleteStoredValue.mockReset().mockImplementation(async storageKey => {
    await Promise.resolve();
    deps.store.delete(storageKey);
  });
  deps.readStoredValue.mockClear();
  deps.readStoredValueWithRetry.mockClear();
  deps.requestUtsTokens.mockReset();
  deps.requestUtsTicket.mockReset();
  deps.revokeMobileGrant.mockReset().mockResolvedValue(undefined);
  widgetKeyMock.deleteUtsWidgetKey.mockReset().mockResolvedValue(undefined);
});

describe('mobile UTS scope configuration', () => {
  it('requests the Event Service subscribe wire scope', () => {
    expect(EVENT_SCOPE).toBe('event-service:events.subscribe');
  });

  it('memoizes the resolved config and invalidates when the unattested flag changes', () => {
    vi.stubEnv('EXPO_PUBLIC_MOBILE_UTS_LOCAL_UNATTESTED', 'false');
    const first = mobileUtsConfig();
    expect(first.environment).toBe('development');
    expect(mobileUtsConfig()).toBe(first);

    vi.stubEnv('EXPO_PUBLIC_MOBILE_UTS_LOCAL_UNATTESTED', 'true');
    const unattested = mobileUtsConfig();
    expect(unattested).not.toBe(first);
    expect(unattested.unattestedLoopback).toBe(true);
    expect(mobileUtsConfig()).toBe(unattested);

    vi.stubEnv('EXPO_PUBLIC_MOBILE_UTS_LOCAL_UNATTESTED', 'false');
    expect(mobileUtsConfig()).not.toBe(unattested);
    vi.unstubAllEnvs();
  });
});

describe('mobile UTS grant ownership', () => {
  it('persists only the private refresh grant and reopens it with scoped DPoP renewal', async () => {
    deps.requestUtsTokens.mockResolvedValue(issued(MOBILE_STARTUP_SCOPES));
    await persistMobileGrant(newSession(), new AbortController().signal);
    expect([...deps.store.keys()]).toEqual([grantKey]);
    const restored = await restoreMobileGrant(currentAuthEpoch(), () => true);
    expect(restored?.subject).toEqual(subject);
    const form = new URLSearchParams({ scope: MOBILE_STARTUP_SCOPES.join(' ') });
    for (const audience of [
      'kilo-api',
      'session-sync',
      'event-service',
      'kilo-gateway',
      'latency-ingest',
    ]) {
      form.append('resource', `urn:kilo:service:${audience}`);
    }
    form.set('grant_type', 'refresh_token');
    form.set('refresh_token', refreshToken);
    expect(deps.requestUtsTokens).toHaveBeenCalledExactlyOnceWith(key, form);
    expect([...(restored?.tokens.keys() ?? [])]).toEqual([...MOBILE_STARTUP_SCOPES]);
  });

  it('restores a stored grant with one grant-record read when its grant id is already current', async () => {
    await persistMobileGrant(newSession(), new AbortController().signal);
    deps.requestUtsTokens.mockResolvedValue(issued(MOBILE_STARTUP_SCOPES));
    deps.readStoredValueWithRetry.mockClear();

    const restored = await restoreMobileGrant(currentAuthEpoch(), () => true);

    expect(restored?.subject).toEqual(subject);
    const grantReads = deps.readStoredValueWithRetry.mock.calls.filter(
      ([storageKey]) => storageKey === grantKey
    );
    expect(grantReads).toHaveLength(1);
  });

  it('mints the startup batch in one call and serves it from the cache', async () => {
    await persistMobileGrant(newSession(), new AbortController().signal);
    deps.requestUtsTokens.mockResolvedValue(issued(MOBILE_STARTUP_SCOPES));
    const epoch = currentAuthEpoch();
    const restored = await restoreMobileGrant(epoch, () => true);
    if (restored === null) {
      throw new Error('restore returned no session');
    }
    expect(deps.requestUtsTokens).toHaveBeenCalledTimes(1);
    expect([...restored.tokens.keys()]).toEqual([...MOBILE_STARTUP_SCOPES]);
    publishMobileGrant(restored, epoch);
    await expect(mobileAccessToken(ORGANIZATIONS_SCOPE, origin, epoch)).resolves.toEqual(
      expect.any(String)
    );
    expect(deps.requestUtsTokens).toHaveBeenCalledTimes(1);
  });

  it('renews every stale startup scope in one call and serves the rest from its cache', async () => {
    const epoch = currentAuthEpoch();
    const session = newSession();
    const expired = Date.now() - 1;
    for (const expiredScope of MOBILE_STARTUP_SCOPES) {
      session.tokens.set(expiredScope, { value: 'expired', expiresAt: expired });
    }
    publishMobileGrant(session, epoch);
    deps.requestUtsTokens.mockResolvedValueOnce(issued(MOBILE_STARTUP_SCOPES));

    await expect(mobileAccessToken(ORGANIZATIONS_SCOPE, origin, epoch)).resolves.toEqual(
      expect.any(String)
    );
    expect(deps.requestUtsTokens).toHaveBeenCalledExactlyOnceWith(key, startupRenewalForm());

    const served = await Promise.all(
      MOBILE_STARTUP_SCOPES.map(startupScope =>
        mobileAccessToken(startupScope, scopeOrigin(startupScope), epoch)
      )
    );
    expect(new Set(served).size).toBe(MOBILE_STARTUP_SCOPES.length);
    expect(deps.requestUtsTokens).toHaveBeenCalledTimes(1);
  });

  it('coalesces concurrent renewals of two stale startup scopes into one call', async () => {
    const epoch = currentAuthEpoch();
    const session = newSession();
    publishMobileGrant(session, epoch);
    const response = Promise.withResolvers<unknown>();
    deps.requestUtsTokens.mockReturnValue(response.promise);

    const pending = [
      mobileAccessToken(PROFILE_SCOPE, origin, epoch),
      mobileAccessToken(EVENT_SCOPE, scopeOrigin(EVENT_SCOPE), epoch),
    ];
    response.resolve(issued(MOBILE_STARTUP_SCOPES));
    const [profile, event] = await Promise.all(pending);

    expect(profile).toBe(session.tokens.get(PROFILE_SCOPE)?.value);
    expect(event).toBe(session.tokens.get(EVENT_SCOPE)?.value);
    expect(deps.requestUtsTokens).toHaveBeenCalledExactlyOnceWith(key, startupRenewalForm());
    expect([...session.tokens.keys()]).toEqual([...MOBILE_STARTUP_SCOPES]);
  });

  it('falls back to the requested scope when a startup batch is refused invalid_scope', async () => {
    const epoch = currentAuthEpoch();
    const refused = vi.fn<(epoch: number) => Promise<void>>().mockResolvedValue(undefined);
    const remove = setMobileGrantRefusedHandler(refused);
    const session = newSession();
    publishMobileGrant(session, epoch);
    deps.requestUtsTokens
      .mockRejectedValueOnce(new MobileUtsError('invalid_scope'))
      .mockResolvedValueOnce(issued(PROFILE_SCOPE));

    await expect(mobileAccessToken(PROFILE_SCOPE, origin, epoch)).resolves.toEqual(
      expect.any(String)
    );

    expect(deps.requestUtsTokens).toHaveBeenCalledTimes(2);
    expect(deps.requestUtsTokens).toHaveBeenNthCalledWith(1, key, startupRenewalForm());
    expect(deps.requestUtsTokens).toHaveBeenNthCalledWith(
      2,
      key,
      new URLSearchParams({
        scope: PROFILE_SCOPE,
        resource: 'urn:kilo:service:kilo-api',
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
      })
    );
    // An older grant that cannot mint a newer startup scope stays a valid session.
    expect(refused).not.toHaveBeenCalled();
    expect(session.tokens.get(PROFILE_SCOPE)?.value).toEqual(expect.any(String));
    remove();
  });

  it('renews a concurrent sibling alone when the startup batch falls back', async () => {
    const epoch = currentAuthEpoch();
    const session = newSession();
    publishMobileGrant(session, epoch);
    mockGrantRefusingLatency();

    const [profile, organizations] = await Promise.all([
      mobileAccessToken(PROFILE_SCOPE, origin, epoch),
      mobileAccessToken(ORGANIZATIONS_SCOPE, origin, epoch),
    ]);

    // The sibling joined the refused batch, but its own scope was never refused: it renews
    // alone instead of inheriting a fabricated `invalid_scope` from the initiator's fallback.
    expect(profile).toBe(session.tokens.get(PROFILE_SCOPE)?.value);
    expect(organizations).toBe(session.tokens.get(ORGANIZATIONS_SCOPE)?.value);
    expect(deps.requestUtsTokens).toHaveBeenCalledTimes(3);
    expect(deps.requestUtsTokens).toHaveBeenNthCalledWith(1, key, startupRenewalForm());
    expect(deps.requestUtsTokens).toHaveBeenCalledWith(key, singleScopeForm(PROFILE_SCOPE));
    expect(deps.requestUtsTokens).toHaveBeenCalledWith(key, singleScopeForm(ORGANIZATIONS_SCOPE));

    // The refused batch latches this grant to single-scope renewals: the next stale startup
    // scope renews alone, with no wasted multi-scope batch attempt.
    session.tokens.delete(PROFILE_SCOPE);
    const renewedProfile = await mobileAccessToken(PROFILE_SCOPE, origin, epoch);
    expect(renewedProfile).toBe(session.tokens.get(PROFILE_SCOPE)?.value);
    expect(deps.requestUtsTokens).toHaveBeenCalledTimes(4);
    expect(deps.requestUtsTokens).toHaveBeenNthCalledWith(4, key, singleScopeForm(PROFILE_SCOPE));
  });

  it('refuses an unsupported originator without failing its concurrent sibling', async () => {
    const epoch = currentAuthEpoch();
    const session = newSession();
    publishMobileGrant(session, epoch);
    mockGrantRefusingLatency();

    const [originator, sibling] = await Promise.allSettled([
      mobileAccessToken(LATENCY_INGEST_SCOPE, scopeOrigin(LATENCY_INGEST_SCOPE), epoch),
      mobileAccessToken(PROFILE_SCOPE, origin, epoch),
    ]);

    // Only the originator's own single-scope renewal refused `invalid_scope`; the sibling's
    // supported scope renews alone and resolves with its token.
    if (originator.status !== 'rejected') {
      throw new Error('unsupported originator unexpectedly resolved');
    }
    expect(originator.reason).toMatchObject({ code: 'invalid_scope' });
    if (sibling.status !== 'fulfilled') {
      throw new Error('supported sibling unexpectedly rejected');
    }
    expect(sibling.value).toBe(session.tokens.get(PROFILE_SCOPE)?.value);
    expect(deps.requestUtsTokens).toHaveBeenCalledTimes(3);
    expect(deps.requestUtsTokens).toHaveBeenNthCalledWith(1, key, startupRenewalForm());
    expect(deps.requestUtsTokens).toHaveBeenCalledWith(key, singleScopeForm(LATENCY_INGEST_SCOPE));
    expect(deps.requestUtsTokens).toHaveBeenCalledWith(key, singleScopeForm(PROFILE_SCOPE));
  });

  it('lets a sibling succeed when the initiator’s post-batch single-scope retry fails transiently', async () => {
    const epoch = currentAuthEpoch();
    const session = newSession();
    publishMobileGrant(session, epoch);
    deps.requestUtsTokens.mockImplementation((_key: string, params: URLSearchParams) => {
      const scopes = (params.get('scope') ?? '').split(' ').filter(Boolean);
      if (scopes.length > 1) {
        return Promise.reject(new MobileUtsError('invalid_scope'));
      }
      if (scopes[0] === PROFILE_SCOPE) {
        return Promise.reject(new MobileUtsError('server_error'));
      }
      return Promise.resolve(issued(scopes));
    });

    const [originator, sibling] = await Promise.allSettled([
      mobileAccessToken(PROFILE_SCOPE, origin, epoch),
      mobileAccessToken(ORGANIZATIONS_SCOPE, origin, epoch),
    ]);

    if (originator.status !== 'rejected') {
      throw new Error('failing originator unexpectedly resolved');
    }
    expect(originator.reason).toMatchObject({ code: 'server_error' });
    if (sibling.status !== 'fulfilled') {
      throw new Error('independent sibling unexpectedly rejected');
    }
    expect(sibling.value).toBe(session.tokens.get(ORGANIZATIONS_SCOPE)?.value);
  });

  it('renews a non-startup scope alone even while every startup token is stale', async () => {
    const epoch = currentAuthEpoch();
    publishMobileGrant(newSession(), epoch);
    deps.requestUtsTokens.mockResolvedValueOnce(issued(EXA_SCOPE));

    await expect(mobileAccessToken(EXA_SCOPE, origin, epoch)).resolves.toEqual(expect.any(String));

    expect(deps.requestUtsTokens).toHaveBeenCalledExactlyOnceWith(
      key,
      new URLSearchParams({
        scope: EXA_SCOPE,
        resource: 'urn:kilo:service:kilo-api',
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
      })
    );
  });

  it('restores a grant with a missing stored grant id using the record it already read', async () => {
    await persistMobileGrant(newSession(), new AbortController().signal);
    const stored = JSON.parse(deps.store.get(grantKey) ?? '{}') as Record<string, unknown>;
    delete stored.grantId;
    deps.store.set(grantKey, JSON.stringify(stored));
    deps.requestUtsTokens.mockResolvedValue(issued(MOBILE_STARTUP_SCOPES));
    deps.readStoredValueWithRetry.mockClear();

    const restored = await restoreMobileGrant(currentAuthEpoch(), () => true);

    expect(restored?.subject).toEqual(subject);
    expect(JSON.parse(deps.store.get(grantKey) ?? '')).toMatchObject({
      kind: 'grant',
      grantId: subject.grantId,
    });
    const grantReads = deps.readStoredValueWithRetry.mock.calls.filter(
      ([storageKey]) => storageKey === grantKey
    );
    expect(grantReads).toHaveLength(1);
  });

  it('falls back to the profile token without retiring the grant', async () => {
    await persistMobileGrant(newSession(), new AbortController().signal);
    deps.requestUtsTokens
      .mockRejectedValueOnce(new MobileUtsError('invalid_scope'))
      .mockResolvedValueOnce(issued(PROFILE_SCOPE));
    const restored = await restoreMobileGrant(currentAuthEpoch(), () => true);
    expect(restored?.tokens.get(PROFILE_SCOPE)?.value).toEqual(expect.any(String));
    expect(deps.requestUtsTokens).toHaveBeenCalledTimes(2);
    const fallbackForm = new URLSearchParams({
      scope: PROFILE_SCOPE,
      resource: 'urn:kilo:service:kilo-api',
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
    });
    expect(deps.requestUtsTokens).toHaveBeenNthCalledWith(2, key, fallbackForm);
    // An older grant that cannot mint a newer scope is not an ended session: it stays stored.
    expect(JSON.parse(deps.store.get(grantKey) ?? '')).toMatchObject({ kind: 'grant' });
  });

  it('retires the grant when the batch refresh is refused as invalid_grant', async () => {
    await persistMobileGrant(newSession(), new AbortController().signal);
    deps.requestUtsTokens.mockRejectedValueOnce(new MobileUtsError('invalid_grant'));
    await expect(restoreMobileGrant(currentAuthEpoch(), () => true)).rejects.toMatchObject({
      code: 'invalid_grant',
    });
    expect(deps.requestUtsTokens).toHaveBeenCalledTimes(1);
    expect(JSON.parse(deps.store.get(grantKey) ?? '')).toStrictEqual({
      kind: 'revoking',
      refreshToken,
    });
  });

  it('mints a personal scoped token and never names an organization on refresh', async () => {
    const epoch = currentAuthEpoch();
    publishMobileGrant(startupSession([CLOUD_AGENT_SESSIONS_READ_SCOPE]), epoch);
    deps.requestUtsTokens.mockResolvedValue(issued(CLOUD_AGENT_SESSIONS_READ_SCOPE));
    await expect(
      mobileAccessToken(CLOUD_AGENT_SESSIONS_READ_SCOPE, origin, epoch)
    ).resolves.toBeTypeOf('string');
    expect(deps.requestUtsTokens).toHaveBeenLastCalledWith(
      key,
      new URLSearchParams({
        scope: CLOUD_AGENT_SESSIONS_READ_SCOPE,
        resource: 'urn:kilo:service:kilo-api',
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
      })
    );
    // A second mint of the same scope serves the cached token.
    await expect(
      mobileAccessToken(CLOUD_AGENT_SESSIONS_READ_SCOPE, origin, epoch)
    ).resolves.toBeTypeOf('string');
    expect(deps.requestUtsTokens).toHaveBeenCalledTimes(1);
  });

  it('only renews the selected resource and shares concurrent renewals of that scope', async () => {
    const epoch = currentAuthEpoch();
    publishMobileGrant(startupSession([ORGANIZATIONS_SCOPE]), epoch);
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
    publishMobileGrant(startupSession([PROFILE_SCOPE]), epoch);
    deps.requestUtsTokens.mockReturnValue(response.promise);
    const pending = mobileAccessToken(PROFILE_SCOPE, origin, epoch);
    bumpAuthEpoch();
    publishMobileGrant(newSession(), currentAuthEpoch());
    response.resolve(issued(PROFILE_SCOPE));
    await expect(pending).rejects.toMatchObject({ code: 'superseded' });
  });

  it('starts a teardown renewal instead of joining one begun before sign-out', async () => {
    const epoch = currentAuthEpoch();
    publishMobileGrant(startupSession([PROFILE_SCOPE]), epoch);
    const preFenceResponse = Promise.withResolvers<unknown>();
    deps.requestUtsTokens
      .mockReturnValueOnce(preFenceResponse.promise)
      .mockResolvedValueOnce(issued(PROFILE_SCOPE));
    const ordinary = mobileAccessToken(PROFILE_SCOPE, origin, epoch);
    await vi.waitFor(() => {
      expect(deps.requestUtsTokens).toHaveBeenCalledTimes(1);
    });
    setSignOutActive(true);
    try {
      await expect(
        mobileAccessToken(PROFILE_SCOPE, origin, epoch, { allowSignOutTeardown: true })
      ).resolves.toBeTypeOf('string');
      expect(deps.requestUtsTokens).toHaveBeenCalledTimes(2);

      preFenceResponse.resolve(issued(PROFILE_SCOPE));
      await expect(ordinary).rejects.toMatchObject({ code: 'superseded' });
    } finally {
      setSignOutActive(false);
    }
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
    expect(refused).toHaveBeenCalledExactlyOnceWith(epoch);
    remove();
  });

  it('drops the cached grant and gates reads when protected data locks', async () => {
    const epoch = currentAuthEpoch();
    const session = newSession();
    await persistMobileGrant(session, new AbortController().signal);
    session.tokens.set(PROFILE_SCOPE, {
      value: 'cached-profile',
      expiresAt: Date.now() + 600_000,
    });
    publishMobileGrant(session, epoch);
    expect(await mobileAccessToken(PROFILE_SCOPE, origin, epoch)).toBe('cached-profile');

    setProtectedDataAvailable(false);
    try {
      expect(isProtectedDataAvailable()).toBe(false);
      await expect(mobileAccessToken(PROFILE_SCOPE, origin, epoch)).rejects.toBeInstanceOf(
        ProtectedDataUnavailableError
      );
      expect(deps.requestUtsTokens).not.toHaveBeenCalled();
    } finally {
      setProtectedDataAvailable(true);
    }

    // The lock really dropped the in-memory owner: the next read restores from the stored grant.
    deps.requestUtsTokens.mockResolvedValueOnce(issued(MOBILE_STARTUP_SCOPES));
    await expect(mobileAccessToken(PROFILE_SCOPE, origin, epoch)).resolves.toEqual(
      expect.any(String)
    );
    expect(deps.requestUtsTokens).toHaveBeenCalledTimes(1);
  });

  it('does not publish a restore that began before protected data locked', async () => {
    await persistMobileGrant(newSession(), new AbortController().signal);
    const exchangeStarted = Promise.withResolvers<undefined>();
    const response = Promise.withResolvers<unknown>();
    deps.requestUtsTokens.mockImplementationOnce(() => {
      exchangeStarted.resolve(undefined);
      return response.promise;
    });

    const restoring = ensureMobileGrantRestored();
    await exchangeStarted.promise;
    setProtectedDataAvailable(false);
    try {
      expect(isProtectedDataAvailable()).toBe(false);
      // Even after the device unlocks again, the restore that began before the lock cannot
      // repopulate the grant: the lock moved the clear generation.
      setProtectedDataAvailable(true);
      response.resolve(issued(MOBILE_STARTUP_SCOPES));
      await expect(restoring).resolves.toBe(false);
      expect(deps.requestUtsTokens).toHaveBeenCalledTimes(1);
    } finally {
      setProtectedDataAvailable(true);
    }

    // The fenced session was never cached; the next read restores fresh after unlock.
    deps.requestUtsTokens.mockResolvedValueOnce(issued(MOBILE_STARTUP_SCOPES));
    await expect(ensureMobileGrantRestored()).resolves.toBe(true);
    expect(deps.requestUtsTokens).toHaveBeenCalledTimes(2);
  });

  it('starts a fresh headless restore after a lock instead of joining the stale exchange', async () => {
    await persistMobileGrant(newSession(), new AbortController().signal);
    const staleStarted = Promise.withResolvers<undefined>();
    const staleResponse = Promise.withResolvers<unknown>();
    deps.requestUtsTokens.mockImplementationOnce(() => {
      staleStarted.resolve(undefined);
      return staleResponse.promise;
    });
    const stale = ensureMobileGrantRestored();
    await staleStarted.promise;

    setProtectedDataAvailable(false);
    setProtectedDataAvailable(true);
    const freshResponse = Promise.withResolvers<unknown>();
    deps.requestUtsTokens.mockImplementationOnce(() => freshResponse.promise);
    const fresh = ensureMobileGrantRestored();
    expect(fresh).not.toBe(stale);

    staleResponse.resolve(issued(MOBILE_STARTUP_SCOPES));
    await expect(stale).resolves.toBe(false);
    await vi.waitFor(() => {
      expect(deps.requestUtsTokens).toHaveBeenCalledTimes(2);
    });
    // The stale restore settling did not clear the fresh promise another caller can join.
    expect(ensureMobileGrantRestored()).toBe(fresh);

    freshResponse.resolve(issued(MOBILE_STARTUP_SCOPES));
    await expect(fresh).resolves.toBe(true);
  });

  it('backfills the stored grant id on a delivery-path renewal outside sign-out', async () => {
    const epoch = currentAuthEpoch();
    const adopting = { ...newSession(), subject: { userId: subject.userId, grantId: '' } };
    await persistMobileGrant(adopting, new AbortController().signal);
    publishMobileGrant(adopting, epoch);
    deps.requestUtsTokens.mockResolvedValueOnce(issued(MOBILE_STARTUP_SCOPES));

    await expect(
      mobileAccessToken(PROFILE_SCOPE, origin, epoch, { allowSignOutTeardown: true })
    ).resolves.toBeTypeOf('string');

    expect(adopting.subject).toEqual(subject);
    expect(JSON.parse(deps.store.get(grantKey) ?? '')).toMatchObject({
      kind: 'grant',
      grantId: subject.grantId,
    });
  });

  it('skips stored grant-id backfill while teardown owns the renewal', async () => {
    const epoch = currentAuthEpoch();
    const adopting = { ...newSession(), subject: { userId: subject.userId, grantId: '' } };
    await persistMobileGrant(adopting, new AbortController().signal);
    publishMobileGrant(adopting, epoch);
    deps.requestUtsTokens.mockResolvedValueOnce(issued(MOBILE_STARTUP_SCOPES));
    setSignOutActive(true);

    try {
      await expect(
        mobileAccessToken(PROFILE_SCOPE, origin, epoch, { allowSignOutTeardown: true })
      ).resolves.toBeTypeOf('string');
    } finally {
      setSignOutActive(false);
    }

    expect(adopting.subject).toEqual(subject);
    expect(JSON.parse(deps.store.get(grantKey) ?? '')).not.toHaveProperty('grantId');
  });

  it('does not publish a renewal that locked during grant-id backfill', async () => {
    const epoch = currentAuthEpoch();
    const adopting = { ...newSession(), subject: { userId: subject.userId, grantId: '' } };
    await persistMobileGrant(adopting, new AbortController().signal);
    publishMobileGrant(adopting, epoch);
    deps.requestUtsTokens.mockResolvedValueOnce(issued(MOBILE_STARTUP_SCOPES));
    deps.writeStoredValue.mockImplementationOnce(() => {
      setProtectedDataAvailable(false);
      return Promise.reject(new ProtectedDataUnavailableError());
    });

    try {
      await expect(mobileAccessToken(PROFILE_SCOPE, origin, epoch)).rejects.toBeInstanceOf(
        ProtectedDataUnavailableError
      );
    } finally {
      setProtectedDataAvailable(true);
    }
    expect(adopting.subject.grantId).toBe('');
    expect(adopting.tokens.size).toBe(0);
    expect(deps.requestUtsTokens).toHaveBeenCalledTimes(1);
  });

  it('refuses to publish tokens while protected data is unavailable', async () => {
    const epoch = currentAuthEpoch();
    const session = newSession();
    session.tokens.set(PROFILE_SCOPE, {
      value: 'cached-profile',
      expiresAt: Date.now() + 60_000,
    });
    setProtectedDataAvailable(false);
    try {
      publishMobileGrant(session, epoch);
      await expect(mobileAccessToken(PROFILE_SCOPE, origin, epoch)).rejects.toBeInstanceOf(
        ProtectedDataUnavailableError
      );
    } finally {
      setProtectedDataAvailable(true);
    }

    // The refused publish never exposed the cached token after unlock either.
    await expect(mobileAccessToken(PROFILE_SCOPE, origin, epoch)).rejects.toMatchObject({
      code: 'resource_not_available',
    });
  });

  it('stages and revokes the active in-memory grant when retiring without a stored record', async () => {
    const epoch = currentAuthEpoch();
    const session = newSession();
    session.tokens.set(PROFILE_SCOPE, {
      value: 'cached-profile',
      expiresAt: Date.now() + 600_000,
    });
    publishMobileGrant(session, epoch);
    expect(await mobileAccessToken(PROFILE_SCOPE, origin, epoch)).toBe('cached-profile');

    await retireMobileGrant();

    expect(deps.revokeMobileGrant).toHaveBeenCalledWith(refreshToken);
    await vi.waitFor(() => {
      expect(deps.store.has(grantKey)).toBe(false);
    });
    await expect(mobileAccessToken(PROFILE_SCOPE, origin, epoch)).rejects.toMatchObject({
      code: 'resource_not_available',
    });
  });

  it('reports the local retirement once, before it asks the server to revoke', async () => {
    const epoch = currentAuthEpoch();
    publishMobileGrant(newSession(), epoch);
    const order: string[] = [];
    deps.revokeMobileGrant.mockImplementationOnce(async () => {
      order.push('revoke');
      await Promise.resolve();
      throw new Error('offline');
    });

    await retireMobileGrant(() => {
      order.push('retired');
    });

    expect(order).toEqual(['retired', 'revoke']);
  });

  it('runs the teardown cleanup after staging retirement and before dropping the grant', async () => {
    const epoch = currentAuthEpoch();
    const session = startupSession();
    await persistMobileGrant(session, new AbortController().signal);
    publishMobileGrant(session, epoch);
    const order: string[] = [];
    setSignOutActive(true);
    try {
      await retireMobileGrant(
        () => {
          order.push('retired');
        },
        {
          onLocalRetireReady: async () => {
            order.push('cleanup');
            expect(JSON.parse(deps.store.get(grantKey) ?? '')).toMatchObject({
              kind: 'revoking',
              refreshToken,
            });
            await expect(
              mobileAccessToken(PROFILE_SCOPE, origin, epoch, { allowSignOutTeardown: true })
            ).resolves.toBe(`cached:${PROFILE_SCOPE}`);
            await expect(mobileAccessToken(PROFILE_SCOPE, origin, epoch)).rejects.toMatchObject({
              code: 'resource_not_available',
            });
          },
        }
      );
    } finally {
      setSignOutActive(false);
    }

    expect(order).toEqual(['cleanup', 'retired']);
  });

  it('skips the teardown cleanup when local retirement staging rejects', async () => {
    const epoch = currentAuthEpoch();
    const session = startupSession();
    await persistMobileGrant(session, new AbortController().signal);
    publishMobileGrant(session, epoch);
    deps.writeStoredValue.mockRejectedValueOnce(new ProtectedDataUnavailableError());
    const cleanup = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);

    await expect(
      retireMobileGrant(undefined, { onLocalRetireReady: cleanup })
    ).rejects.toBeInstanceOf(ProtectedDataUnavailableError);

    expect(cleanup).not.toHaveBeenCalled();
    expect(await mobileAccessToken(PROFILE_SCOPE, origin, epoch)).toBe(`cached:${PROFILE_SCOPE}`);
  });

  it('does not restore a grant when minting a teardown token while signed out', async () => {
    const epoch = currentAuthEpoch();
    setSignOutActive(true);
    try {
      await expect(
        mobileAccessToken(PROFILE_SCOPE, origin, epoch, { allowSignOutTeardown: true })
      ).rejects.toMatchObject({ code: 'resource_not_available' });
    } finally {
      setSignOutActive(false);
    }

    expect(deps.requestUtsTokens).not.toHaveBeenCalled();
  });

  it('returns from retirement while the remote revocation is still pending', async () => {
    const epoch = currentAuthEpoch();
    publishMobileGrant(newSession(), epoch);
    const revocation = Promise.withResolvers<undefined>();
    deps.revokeMobileGrant.mockReturnValueOnce(revocation.promise);

    const outcome = await Promise.race([
      retireMobileGrant().then(() => 'retired' as const),
      new Promise<'blocked'>(resolve => {
        setTimeout(() => {
          resolve('blocked');
        }, 1000);
      }),
    ]);

    expect(outcome).toBe('retired');
    expect(deps.revokeMobileGrant).toHaveBeenCalledWith(refreshToken);
    expect(JSON.parse(deps.store.get(grantKey) ?? '')).toStrictEqual({
      kind: 'revoking',
      refreshToken,
    });
    await expect(mobileAccessToken(PROFILE_SCOPE, origin, epoch)).rejects.toMatchObject({
      code: 'resource_not_available',
    });

    revocation.resolve(undefined);
    await vi.waitFor(() => {
      expect(deps.store.has(grantKey)).toBe(false);
    });
  });

  it('keeps a replacement grant staged while a pending retirement settles', async () => {
    const epoch = currentAuthEpoch();
    publishMobileGrant(newSession(), epoch);
    const revocation = Promise.withResolvers<undefined>();
    deps.revokeMobileGrant.mockReturnValueOnce(revocation.promise);

    await retireMobileGrant();

    const replacement = {
      kind: 'grant',
      key,
      refreshToken: `kilo_rt_${'B'.repeat(21)}A${'B'.repeat(42)}A`,
    };
    deps.store.set(grantKey, JSON.stringify(replacement));
    revocation.resolve(undefined);
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });
    // The background cleanup checks ownership on the auth-transition queue; wait behind it.
    await chainSave('auth-transition', () => Promise.resolve());

    expect(JSON.parse(deps.store.get(grantKey) ?? '')).toStrictEqual(replacement);
  });

  it('keeps a durable revoking record when the held grant cannot be revoked offline', async () => {
    const epoch = currentAuthEpoch();
    publishMobileGrant(newSession(), epoch);
    deps.revokeMobileGrant.mockRejectedValueOnce(new Error('offline'));

    await retireMobileGrant();

    expect(JSON.parse(deps.store.get(grantKey) ?? '')).toStrictEqual({
      kind: 'revoking',
      refreshToken,
    });
    await expect(mobileAccessToken(PROFILE_SCOPE, origin, epoch)).rejects.toMatchObject({
      code: 'resource_not_available',
    });
  });

  it('revokes a held grant when the stored record is unreadable', async () => {
    const epoch = currentAuthEpoch();
    deps.store.set(grantKey, '{not-json');
    publishMobileGrant(newSession(), epoch);

    await retireMobileGrant();

    expect(deps.revokeMobileGrant).toHaveBeenCalledWith(refreshToken);
    await vi.waitFor(() => {
      expect(deps.store.has(grantKey)).toBe(false);
    });
    await expect(mobileAccessToken(PROFILE_SCOPE, origin, epoch)).rejects.toMatchObject({
      code: 'resource_not_available',
    });
  });

  it('still revokes and drops a held grant when staging the revoking record fails', async () => {
    const epoch = currentAuthEpoch();
    publishMobileGrant(newSession(), epoch);
    deps.writeStoredValue.mockRejectedValueOnce(new ProtectedDataUnavailableError());

    await retireMobileGrant();

    expect(deps.revokeMobileGrant).toHaveBeenCalledWith(refreshToken);
    expect(deps.store.has(grantKey)).toBe(false);
    await expect(mobileAccessToken(PROFILE_SCOPE, origin, epoch)).rejects.toMatchObject({
      code: 'resource_not_available',
    });
  });

  it('keeps a durable revoking record when staging fails and revocation is offline', async () => {
    const epoch = currentAuthEpoch();
    publishMobileGrant(newSession(), epoch);
    deps.writeStoredValue.mockRejectedValueOnce(new ProtectedDataUnavailableError());
    deps.revokeMobileGrant.mockRejectedValueOnce(new Error('offline'));

    await retireMobileGrant();

    expect(deps.writeStoredValue).toHaveBeenCalledTimes(2);
    expect(JSON.parse(deps.store.get(grantKey) ?? '')).toStrictEqual({
      kind: 'revoking',
      refreshToken,
    });
    await expect(mobileAccessToken(PROFILE_SCOPE, origin, epoch)).rejects.toMatchObject({
      code: 'resource_not_available',
    });
  });

  it('defers staging the revoking record until protected data is available again', async () => {
    const epoch = currentAuthEpoch();
    publishMobileGrant(newSession(), epoch);
    deps.writeStoredValue.mockImplementationOnce(() => {
      setProtectedDataAvailable(false);
      return Promise.reject(new ProtectedDataUnavailableError());
    });
    deps.revokeMobileGrant.mockRejectedValueOnce(new Error('offline'));

    try {
      await retireMobileGrant();

      // A locked keychain rejects every write, so the retry must wait for unlock instead of
      // dropping the only copy of the refresh token.
      expect(deps.writeStoredValue).toHaveBeenCalledTimes(1);
      expect(deps.store.has(grantKey)).toBe(false);

      setProtectedDataAvailable(true);
      await vi.waitFor(() => {
        expect(JSON.parse(deps.store.get(grantKey) ?? '')).toStrictEqual({
          kind: 'revoking',
          refreshToken,
        });
      });
      expect(deps.writeStoredValue).toHaveBeenCalledTimes(2);
    } finally {
      setProtectedDataAvailable(true);
    }
  });

  it('re-arms deferred staging when the unlock write locks again', async () => {
    const epoch = currentAuthEpoch();
    publishMobileGrant(newSession(), epoch);
    deps.writeStoredValue
      .mockImplementationOnce(() => {
        setProtectedDataAvailable(false);
        return Promise.reject(new ProtectedDataUnavailableError());
      })
      .mockImplementationOnce(() => {
        setProtectedDataAvailable(false);
        return Promise.reject(new ProtectedDataUnavailableError());
      });
    deps.revokeMobileGrant.mockRejectedValueOnce(new Error('offline'));

    try {
      await retireMobileGrant();
      expect(deps.writeStoredValue).toHaveBeenCalledTimes(1);
      expect(deps.store.has(grantKey)).toBe(false);

      setProtectedDataAvailable(true);
      await vi.waitFor(() => {
        expect(deps.writeStoredValue).toHaveBeenCalledTimes(2);
      });
      expect(deps.store.has(grantKey)).toBe(false);

      setProtectedDataAvailable(true);
      await vi.waitFor(() => {
        expect(JSON.parse(deps.store.get(grantKey) ?? '')).toStrictEqual({
          kind: 'revoking',
          refreshToken,
        });
      });
      expect(deps.writeStoredValue).toHaveBeenCalledTimes(3);
    } finally {
      setProtectedDataAvailable(true);
    }
  });

  it('retries a transient staging failure after unlock instead of dropping the obligation', async () => {
    const epoch = currentAuthEpoch();
    publishMobileGrant(newSession(), epoch);
    deps.writeStoredValue
      .mockImplementationOnce(() => {
        setProtectedDataAvailable(false);
        return Promise.reject(new ProtectedDataUnavailableError());
      })
      .mockRejectedValueOnce(new Error('transient write failure'));
    deps.revokeMobileGrant.mockRejectedValueOnce(new Error('offline'));

    try {
      await retireMobileGrant();
      setProtectedDataAvailable(true);
      await vi.waitFor(() => {
        expect(JSON.parse(deps.store.get(grantKey) ?? '')).toStrictEqual({
          kind: 'revoking',
          refreshToken,
        });
      });
      expect(deps.writeStoredValue).toHaveBeenCalledTimes(3);
    } finally {
      setProtectedDataAvailable(true);
    }
  });

  it('keeps retrying deferred staging while unlocked after the backoff is spent', async () => {
    vi.useFakeTimers();
    try {
      const epoch = currentAuthEpoch();
      publishMobileGrant(newSession(), epoch);
      deps.writeStoredValue.mockImplementationOnce(() => {
        setProtectedDataAvailable(false);
        return Promise.reject(new ProtectedDataUnavailableError());
      });
      for (let failure = 0; failure < 6; failure += 1) {
        deps.writeStoredValue.mockRejectedValueOnce(new Error('store busy'));
      }
      deps.revokeMobileGrant.mockRejectedValueOnce(new Error('offline'));

      await retireMobileGrant();
      expect(deps.writeStoredValue).toHaveBeenCalledTimes(1);
      setProtectedDataAvailable(true);

      // Every earlier retry fails; the obligation must still be staged without waiting for a
      // lock/unlock transition that may never come.
      await vi.advanceTimersByTimeAsync(30_000);

      expect(JSON.parse(deps.store.get(grantKey) ?? '')).toStrictEqual({
        kind: 'revoking',
        refreshToken,
      });
    } finally {
      vi.useRealTimers();
      setProtectedDataAvailable(true);
    }
  });

  it('skips a deferred revoking record once a newer sign-in owns the store', async () => {
    vi.useFakeTimers();
    try {
      const epoch = currentAuthEpoch();
      publishMobileGrant(newSession(), epoch);
      deps.writeStoredValue.mockRejectedValue(new Error('store busy'));
      deps.revokeMobileGrant.mockRejectedValueOnce(new Error('offline'));

      await retireMobileGrant();
      await vi.advanceTimersByTimeAsync(10_000);

      const newerToken = `kilo_rt_${'B'.repeat(21)}A${'B'.repeat(42)}A`;
      const newerSession = { ...newSession(), refreshToken: newerToken };
      deps.store.set(grantKey, JSON.stringify({ kind: 'grant', key, refreshToken: newerToken }));
      publishMobileGrant(newerSession, epoch);
      deps.writeStoredValue.mockImplementation(async (storageKey, value) => {
        await Promise.resolve();
        deps.store.set(storageKey, value);
      });
      const writesBefore = deps.writeStoredValue.mock.calls.length;

      // The old obligation must not overwrite the newer sign-in on its next retry or a
      // subsequent unlock.
      setProtectedDataAvailable(false);
      setProtectedDataAvailable(true);
      await vi.advanceTimersByTimeAsync(30_000);

      expect(JSON.parse(deps.store.get(grantKey) ?? '')).toStrictEqual({
        kind: 'grant',
        key,
        refreshToken: newerToken,
      });
      expect(deps.writeStoredValue).toHaveBeenCalledTimes(writesBefore);
    } finally {
      vi.useRealTimers();
      setProtectedDataAvailable(true);
    }
  });

  it('removes a malformed stored record when staging fails and revocation succeeds', async () => {
    const epoch = currentAuthEpoch();
    deps.store.set(grantKey, '{not-json');
    publishMobileGrant(newSession(), epoch);
    deps.writeStoredValue.mockRejectedValueOnce(new Error('transient write failure'));

    await retireMobileGrant();

    expect(deps.revokeMobileGrant).toHaveBeenCalledWith(refreshToken);
    await vi.waitFor(() => {
      expect(deps.store.has(grantKey)).toBe(false);
    });
  });

  it('durably retires a refused grant from a headless renewal with no refusal handler mounted', async () => {
    await persistMobileGrant(newSession(), new AbortController().signal);
    deps.store.set('active-user-id', subject.userId);
    const epoch = currentAuthEpoch();
    publishMobileGrant(newSession(), epoch);
    deps.requestUtsTokens.mockRejectedValueOnce(new MobileUtsError('invalid_grant'));

    await expect(mobileAccessToken(PROFILE_SCOPE, origin, epoch)).rejects.toMatchObject({
      code: 'invalid_grant',
    });

    // No provider reported the refusal: the stored record and identity hint are retired anyway.
    expect(JSON.parse(deps.store.get(grantKey) ?? '')).toStrictEqual({
      kind: 'revoking',
      refreshToken,
    });
    expect(deps.store.has('active-user-id')).toBe(false);
    // A later offline launch reads the retired record, never the removed hint, and stays signed out.
    await expect(restoreMobileGrant(currentAuthEpoch(), () => true)).resolves.toBeNull();
    expect(deps.requestUtsTokens).toHaveBeenCalledTimes(1);
    expect(deps.revokeMobileGrant).toHaveBeenCalledWith(refreshToken);
    await vi.waitFor(() => {
      expect(deps.store.has(grantKey)).toBe(false);
    });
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
    const replacement = newSession();
    replacement.tokens.set(PROFILE_SCOPE, { value: 'replacement', expiresAt: Date.now() + 60_000 });
    publishMobileGrant(replacement, epoch);
    response.reject(new MobileUtsError('invalid_grant'));
    await expect(restoring).rejects.toMatchObject({ code: 'invalid_grant' });
    await expect(mobileAccessToken(PROFILE_SCOPE, origin, epoch)).resolves.toBe('replacement');
  });

  it('durably retires a refused grant and its identity hint before reporting the session ended', async () => {
    await persistMobileGrant(newSession(), new AbortController().signal);
    deps.store.set('active-user-id', subject.userId);
    deps.requestUtsTokens.mockRejectedValueOnce(new MobileUtsError('invalid_grant'));

    await expect(restoreMobileGrant(currentAuthEpoch(), () => true)).rejects.toMatchObject({
      code: 'invalid_grant',
    });

    expect(JSON.parse(deps.store.get(grantKey) ?? '')).toStrictEqual({
      kind: 'revoking',
      refreshToken,
    });
    expect(deps.store.has('active-user-id')).toBe(false);

    // A later offline launch reads the retired record, never the removed hint, and stays signed out.
    await expect(restoreMobileGrant(currentAuthEpoch(), () => true)).resolves.toBeNull();
    expect(deps.requestUtsTokens).toHaveBeenCalledTimes(1);
    expect(deps.revokeMobileGrant).toHaveBeenCalledWith(refreshToken);
    await vi.waitFor(() => {
      expect(deps.store.has(grantKey)).toBe(false);
    });
  });

  it('retries a durable revoking record on a signed-out launch and keeps it until both parts settle', async () => {
    const nativeKey = 'native:development:00000000-0000-4000-8000-000000000002';
    deps.store.set(grantKey, JSON.stringify({ kind: 'revoking', key: nativeKey, refreshToken }));
    widgetKeyMock.deleteUtsWidgetKey.mockRejectedValueOnce(new Error('keychain locked'));

    await expect(restoreMobileGrant(currentAuthEpoch(), () => true)).resolves.toBeNull();
    expect(deps.revokeMobileGrant).toHaveBeenCalledWith(refreshToken);
    // The local key is still held, so the record waits for the next signed-out launch.
    await vi.waitFor(() => {
      expect(widgetKeyMock.deleteUtsWidgetKey).toHaveBeenCalled();
    });
    expect(deps.store.get(grantKey)).toContain('"kind":"revoking"');

    await expect(restoreMobileGrant(currentAuthEpoch(), () => true)).resolves.toBeNull();
    await vi.waitFor(() => {
      expect(widgetKeyMock.deleteUtsWidgetKey.mock.calls).toEqual([[nativeKey], [nativeKey]]);
    });
    await vi.waitFor(() => {
      expect(deps.store.has(grantKey)).toBe(false);
    });
  });

  it('never restores a locally retired grant and completes pending revoke before storing another', async () => {
    const session = newSession();
    await persistMobileGrant(session, new AbortController().signal);
    publishMobileGrant(session, currentAuthEpoch());
    deps.revokeMobileGrant.mockRejectedValueOnce(new Error('offline'));
    await retireMobileGrant();
    expect(await restoreMobileGrant(currentAuthEpoch(), () => true)).toBeNull();
    expect(deps.requestUtsTokens).not.toHaveBeenCalled();
    await vi.waitFor(() => {
      expect(deps.store.has(grantKey)).toBe(false);
    });
    await persistMobileGrant(
      { ...session, refreshToken: `kilo_rt_${'B'.repeat(21)}A${'B'.repeat(42)}A` },
      new AbortController().signal
    );
    expect(deps.revokeMobileGrant.mock.calls).toEqual([[refreshToken], [refreshToken]]);
    expect(deps.store.get(grantKey)).not.toContain(refreshToken);
  });

  it('revokes the parent grant even when native widget key retirement fails', async () => {
    const nativeKey = 'native:development:00000000-0000-4000-8000-000000000002';
    deps.store.set(grantKey, JSON.stringify({ kind: 'grant', key: nativeKey, refreshToken }));
    widgetKeyMock.deleteUtsWidgetKey.mockRejectedValueOnce(new Error('keychain locked'));

    await retireMobileGrant();

    await vi.waitFor(() => {
      expect(widgetKeyMock.deleteUtsWidgetKey).toHaveBeenCalledWith(nativeKey);
    });
    // The key failure must not skip the revoke: both parts settle before the record clears.
    expect(deps.revokeMobileGrant).toHaveBeenCalledWith(refreshToken);
    // The key is still there, so the durable `revoking` record waits for the next attempt.
    expect(deps.store.get(grantKey)).toContain('"kind":"revoking"');
  });

  it('leaves the session in place when the grant cannot mint one scope', async () => {
    const epoch = currentAuthEpoch();
    const refused = vi.fn<(epoch: number) => Promise<void>>().mockResolvedValue(undefined);
    const remove = setMobileGrantRefusedHandler(refused);
    publishMobileGrant(startupSession([PROFILE_SCOPE]), epoch);
    deps.requestUtsTokens.mockRejectedValueOnce(new MobileUtsError('invalid_scope'));
    await expect(mobileAccessToken(PROFILE_SCOPE, origin, epoch)).rejects.toMatchObject({
      code: 'invalid_scope',
    });
    // A scope the grant does not include is not an ended account session: only a refused grant is.
    expect(refused).not.toHaveBeenCalled();
    deps.requestUtsTokens.mockResolvedValueOnce(issued(PROFILE_SCOPE));
    await expect(mobileAccessToken(PROFILE_SCOPE, origin, epoch)).resolves.toEqual(
      expect.any(String)
    );
    remove();
  });

  it.each(['production'] as const)(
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
      expect(restored?.subject).toEqual(subject);
      expect(restored?.tokens.get(PROFILE_SCOPE)?.value).toBe('scoped-token');
      const expectedForm = new URLSearchParams({ scope: MOBILE_STARTUP_SCOPES.join(' ') });
      for (const audience of [
        'kilo-api',
        'session-sync',
        'event-service',
        'kilo-gateway',
        'latency-ingest',
      ]) {
        expectedForm.append('resource', `urn:kilo:service:${audience}`);
      }
      expectedForm.set('grant_type', 'refresh_token');
      expectedForm.set('refresh_token', refreshToken);
      expect(deps.requestUtsTokens).toHaveBeenCalledExactlyOnceWith(key, expectedForm);
      vi.doUnmock('./uts-protocol');
      vi.doUnmock('@/lib/config');
      vi.resetModules();
    }
  );

  it('purges a leftover retired staging grant and widget key on upgrade', async () => {
    const stagingKey = 'native:staging:00000000-0000-4000-8000-000000000009';
    deps.store.set(
      'mobile.uts.credentials.v1.staging',
      JSON.stringify({ kind: 'grant', key: stagingKey, refreshToken })
    );
    widgetKeyMock.deleteUtsWidgetKey.mockResolvedValueOnce(undefined);

    await retireMobileGrant();

    expect(widgetKeyMock.deleteUtsWidgetKey).toHaveBeenCalledWith(stagingKey);
    expect(deps.store.has('mobile.uts.credentials.v1.staging')).toBe(false);
    expect(deps.revokeMobileGrant).not.toHaveBeenCalled();
  });

  it('accepts sso_org and unknown future claims on issued UTS access tokens', async () => {
    await persistMobileGrant(newSession(), new AbortController().signal);
    deps.requestUtsTokens.mockResolvedValueOnce(
      issued(MOBILE_STARTUP_SCOPES, 'development', {
        extraClaims: {
          sso_org: 'org_01K1V7KF5MXBPGS665QA5JRXSX',
          future_claim: 'v2',
        },
      })
    );
    const epoch = currentAuthEpoch();
    const restored = await restoreMobileGrant(epoch, () => true);
    if (restored === null) {
      throw new Error('restore returned no session');
    }
    publishMobileGrant(restored, epoch);
    await expect(mobileAccessToken(PROFILE_SCOPE, origin, epoch)).resolves.toEqual(
      expect.any(String)
    );
  });

  it('persists and restores a 96-hex-char P-384 DPoP key grant', async () => {
    const p384Key = 'a'.repeat(96);
    await persistMobileGrant({ ...newSession(), key: p384Key }, new AbortController().signal);
    deps.requestUtsTokens.mockResolvedValueOnce(issued(MOBILE_STARTUP_SCOPES, 'development'));

    const restored = await restoreMobileGrant(currentAuthEpoch(), () => true);

    expect(restored?.key).toBe(p384Key);
    expect(deps.requestUtsTokens).toHaveBeenCalledWith(p384Key, expect.any(URLSearchParams));
  });

  it('serves repeated grant-presence checks and identity-hint restore from one cached record read', async () => {
    await persistMobileGrant(newSession(), new AbortController().signal);
    deps.store.set('active-user-id', subject.userId);
    deps.readStoredValue.mockClear();
    deps.readStoredValueWithRetry.mockClear();

    expect(await hasStoredMobileGrant()).toBe(true);
    expect(await hasStoredMobileGrant()).toBe(true);
    const restored = await restoreMobileGrant(currentAuthEpoch(), () => true, {
      allowCachedIdentityHint: true,
    });

    expect(restored?.subject).toEqual({ userId: subject.userId, grantId: subject.grantId });
    expect(restored?.tokens.size).toBe(0);
    expect(deps.requestUtsTokens).not.toHaveBeenCalled();
    const recordReads = [
      ...deps.readStoredValue.mock.calls,
      ...deps.readStoredValueWithRetry.mock.calls,
    ].filter(([storageKey]) => storageKey === grantKey);
    expect(recordReads).toHaveLength(1);
  });

  it('never caches a malformed or unreadable stored record', async () => {
    deps.store.set(grantKey, '{not-json');
    await expect(hasStoredMobileGrant()).resolves.toBeUndefined();
    deps.store.delete(grantKey);
    deps.readStoredValue.mockRejectedValueOnce(new Error('keychain locked'));
    await expect(hasStoredMobileGrant()).resolves.toBeUndefined();

    await persistMobileGrant(newSession(), new AbortController().signal);
    deps.store.set(grantKey, '{not-json');
    deps.readStoredValue.mockClear();
    deps.readStoredValueWithRetry.mockClear();

    await expect(hasStoredMobileGrant()).resolves.toBeUndefined();
    await expect(hasStoredMobileGrant()).resolves.toBeUndefined();
    expect(
      deps.readStoredValue.mock.calls.filter(([storageKey]) => storageKey === grantKey)
    ).toHaveLength(2);
  });

  it('invalidates the stored-record cache on writes, deletes, and protected-data lock', async () => {
    await persistMobileGrant(newSession(), new AbortController().signal);
    deps.store.set('active-user-id', subject.userId);
    expect(await hasStoredMobileGrant()).toBe(true);

    const replacement = {
      ...newSession(),
      refreshToken: `kilo_rt_${'B'.repeat(21)}A${'B'.repeat(42)}A`,
    };
    await persistMobileGrant(replacement, new AbortController().signal);
    const restored = await restoreMobileGrant(currentAuthEpoch(), () => true, {
      allowCachedIdentityHint: true,
    });
    expect(restored?.refreshToken).toBe(replacement.refreshToken);

    setProtectedDataAvailable(false);
    setProtectedDataAvailable(true);
    deps.store.delete(grantKey);
    expect(await hasStoredMobileGrant()).toBe(false);

    await persistMobileGrant(newSession(), new AbortController().signal);
    expect(await hasStoredMobileGrant()).toBe(true);
    await retireMobileGrant();
    expect(await hasStoredMobileGrant()).toBe(false);
  });

  it('does not let an in-flight read repopulate the cache after a write invalidates it', async () => {
    await persistMobileGrant(newSession(), new AbortController().signal);
    const staleRaw = deps.store.get(grantKey) ?? '';
    const started = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    deps.readStoredValue.mockImplementationOnce(async storageKey => {
      if (storageKey !== grantKey) {
        return deps.store.get(storageKey) ?? null;
      }
      started.resolve(undefined);
      await release.promise;
      return staleRaw;
    });
    const staleRead = hasStoredMobileGrant();
    await started.promise;

    const replacement = {
      ...newSession(),
      refreshToken: `kilo_rt_${'B'.repeat(21)}A${'B'.repeat(42)}A`,
    };
    await persistMobileGrant(replacement, new AbortController().signal);
    deps.store.set('active-user-id', subject.userId);
    release.resolve(undefined);
    await expect(staleRead).resolves.toBe(true);

    const restored = await restoreMobileGrant(currentAuthEpoch(), () => true, {
      allowCachedIdentityHint: true,
    });
    expect(restored?.refreshToken).toBe(replacement.refreshToken);
  });

  it('invalidates the stored-record cache again after an in-flight write settles', async () => {
    const sessionWithoutGrantId = { ...newSession(), subject: { ...subject, grantId: '' } };
    await persistMobileGrant(sessionWithoutGrantId, new AbortController().signal);
    deps.store.set('active-user-id', subject.userId);
    deps.requestUtsTokens.mockResolvedValue(issued(MOBILE_STARTUP_SCOPES));
    const writeStarted = Promise.withResolvers<undefined>();
    const releaseWrite = Promise.withResolvers<undefined>();
    deps.writeStoredValue.mockImplementationOnce(async (storageKey, value) => {
      writeStarted.resolve(undefined);
      await releaseWrite.promise;
      deps.store.set(storageKey, value);
    });

    const restoring = restoreMobileGrant(currentAuthEpoch(), () => true);
    await writeStarted.promise;
    // A read started during the write captures the old record before it lands.
    const duringWrite = await restoreMobileGrant(currentAuthEpoch(), () => true, {
      allowCachedIdentityHint: true,
    });
    expect(duringWrite?.subject.grantId).toBe('');
    releaseWrite.resolve(undefined);
    await restoring;

    const afterWrite = await restoreMobileGrant(currentAuthEpoch(), () => true, {
      allowCachedIdentityHint: true,
    });
    expect(afterWrite?.subject.grantId).toBe(subject.grantId);
  });

  it('invalidates the stored-record cache again after an in-flight delete settles', async () => {
    deps.store.set(grantKey, JSON.stringify({ kind: 'revoking', refreshToken }));
    const deleteStarted = Promise.withResolvers<undefined>();
    const releaseDelete = Promise.withResolvers<undefined>();
    deps.deleteStoredValue.mockImplementationOnce(async storageKey => {
      deleteStarted.resolve(undefined);
      await releaseDelete.promise;
      deps.store.delete(storageKey);
    });

    await expect(restoreMobileGrant(currentAuthEpoch(), () => true)).resolves.toBeNull();
    await deleteStarted.promise;
    // A read started during the delete caches the not-yet-removed record.
    expect(await hasStoredMobileGrant()).toBe(false);
    const readsBefore = deps.readStoredValue.mock.calls.filter(
      ([storageKey]) => storageKey === grantKey
    ).length;
    releaseDelete.resolve(undefined);
    await vi.waitFor(() => {
      expect(deps.store.has(grantKey)).toBe(false);
    });
    await Promise.resolve();

    expect(await hasStoredMobileGrant()).toBe(false);
    const readsAfter = deps.readStoredValue.mock.calls.filter(
      ([storageKey]) => storageKey === grantKey
    ).length;
    expect(readsAfter).toBe(readsBefore + 1);
  });

  it('falls back to a synchronous token exchange when no cached identity hint exists', async () => {
    await persistMobileGrant(newSession(), new AbortController().signal);
    deps.requestUtsTokens.mockResolvedValue(issued(MOBILE_STARTUP_SCOPES));

    const restored = await restoreMobileGrant(currentAuthEpoch(), () => true, {
      allowCachedIdentityHint: true,
    });

    expect(restored?.tokens.size).toBe(MOBILE_STARTUP_SCOPES.length);
    expect(deps.requestUtsTokens).toHaveBeenCalledTimes(1);
  });

  it('never returns a cached identity hint for a revoking or absent record', async () => {
    deps.store.set('active-user-id', subject.userId);
    await expect(
      restoreMobileGrant(currentAuthEpoch(), () => true, { allowCachedIdentityHint: true })
    ).resolves.toBeNull();

    setProtectedDataAvailable(false);
    setProtectedDataAvailable(true);
    deps.store.set(grantKey, JSON.stringify({ kind: 'revoking', refreshToken }));
    await expect(
      restoreMobileGrant(currentAuthEpoch(), () => true, { allowCachedIdentityHint: true })
    ).resolves.toBeNull();
    expect(deps.requestUtsTokens).not.toHaveBeenCalled();
    await vi.waitFor(() => {
      expect(deps.store.has(grantKey)).toBe(false);
    });
  });

  it('batches known-supported stale startup scopes after a multi-scope refusal', async () => {
    const epoch = currentAuthEpoch();
    const session = newSession();
    publishMobileGrant(session, epoch);
    mockGrantRefusingLatency();

    await expect(mobileAccessToken(PROFILE_SCOPE, origin, epoch)).resolves.toEqual(
      expect.any(String)
    );
    await expect(mobileAccessToken(ORGANIZATIONS_SCOPE, origin, epoch)).resolves.toEqual(
      expect.any(String)
    );
    session.tokens.delete(PROFILE_SCOPE);
    session.tokens.delete(ORGANIZATIONS_SCOPE);
    const callsBefore = deps.requestUtsTokens.mock.calls.length;

    await expect(mobileAccessToken(PROFILE_SCOPE, origin, epoch)).resolves.toEqual(
      expect.any(String)
    );

    expect(deps.requestUtsTokens).toHaveBeenCalledTimes(callsBefore + 1);
    const batchedForm = deps.requestUtsTokens.mock.calls[callsBefore]?.[1] as URLSearchParams;
    const batchedScopes = (batchedForm.get('scope') ?? '').split(' ').sort();
    expect(batchedScopes).toEqual([ORGANIZATIONS_SCOPE, PROFILE_SCOPE].sort());
  });

  it('carries learned startup scope support from restore into the published owner', async () => {
    await persistMobileGrant(newSession(), new AbortController().signal);
    mockGrantRefusingLatency();
    const epoch = currentAuthEpoch();

    const restored = await restoreMobileGrant(epoch, () => true);
    if (restored === null) {
      throw new Error('restore returned no session');
    }
    publishMobileGrant(restored, epoch);
    expect(deps.requestUtsTokens).toHaveBeenCalledTimes(2);
    restored.tokens.delete(PROFILE_SCOPE);

    await expect(mobileAccessToken(PROFILE_SCOPE, origin, epoch)).resolves.toEqual(
      expect.any(String)
    );
    expect(deps.requestUtsTokens).toHaveBeenCalledTimes(3);
    expect(deps.requestUtsTokens).toHaveBeenNthCalledWith(3, key, singleScopeForm(PROFILE_SCOPE));
  });

  it('warms tokens through one shared exchange and lets concurrent reads join it', async () => {
    const epoch = currentAuthEpoch();
    publishMobileGrant(newSession(), epoch);
    const response = Promise.withResolvers<unknown>();
    deps.requestUtsTokens.mockReturnValue(response.promise);

    const warming = warmMobileGrantTokens(epoch);
    const read = mobileAccessToken(PROFILE_SCOPE, origin, epoch);
    response.resolve(issued(MOBILE_STARTUP_SCOPES));

    await warming;
    await expect(read).resolves.toEqual(expect.any(String));
    expect(deps.requestUtsTokens).toHaveBeenCalledExactlyOnceWith(key, startupRenewalForm());
  });

  it('retires and notifies when background warming is refused invalid_grant', async () => {
    await persistMobileGrant(newSession(), new AbortController().signal);
    const epoch = currentAuthEpoch();
    publishMobileGrant(newSession(), epoch);
    const refused = vi.fn<(epoch: number) => Promise<void>>().mockResolvedValue(undefined);
    const remove = setMobileGrantRefusedHandler(refused);
    deps.requestUtsTokens.mockRejectedValue(new MobileUtsError('invalid_grant'));

    await warmMobileGrantTokens(epoch);

    expect(refused).toHaveBeenCalledExactlyOnceWith(epoch);
    expect(JSON.parse(deps.store.get(grantKey) ?? '')).toStrictEqual({
      kind: 'revoking',
      refreshToken,
    });
    remove();
  });

  it('retires and notifies when background warming cannot mint the profile scope', async () => {
    await persistMobileGrant(newSession(), new AbortController().signal);
    const epoch = currentAuthEpoch();
    publishMobileGrant(newSession(), epoch);
    const refused = vi.fn<(epoch: number) => Promise<void>>().mockResolvedValue(undefined);
    const remove = setMobileGrantRefusedHandler(refused);
    deps.requestUtsTokens.mockRejectedValue(new MobileUtsError('invalid_scope'));

    await warmMobileGrantTokens(epoch);

    expect(refused).toHaveBeenCalledExactlyOnceWith(epoch);
    expect(JSON.parse(deps.store.get(grantKey) ?? '')).toStrictEqual({
      kind: 'revoking',
      refreshToken,
    });
    remove();
  });

  it('resolves background warming when the refusal handler rejects', async () => {
    await persistMobileGrant(newSession(), new AbortController().signal);
    const epoch = currentAuthEpoch();
    publishMobileGrant(newSession(), epoch);
    const refused = vi.fn(() => Promise.reject(new Error('sign-out failed')));
    const remove = setMobileGrantRefusedHandler(refused);
    deps.requestUtsTokens.mockRejectedValue(new MobileUtsError('invalid_scope'));

    await expect(warmMobileGrantTokens(epoch)).resolves.toBeUndefined();
    expect(refused).toHaveBeenCalledExactlyOnceWith(epoch);
    remove();
  });

  it('keeps a learned-unsupported startup scope out of later startup batches', async () => {
    const epoch = currentAuthEpoch();
    const session = startupSession([LATENCY_INGEST_SCOPE]);
    publishMobileGrant(session, epoch);
    mockGrantRefusingLatency();

    await expect(
      mobileAccessToken(LATENCY_INGEST_SCOPE, scopeOrigin(LATENCY_INGEST_SCOPE), epoch)
    ).rejects.toMatchObject({ code: 'invalid_scope' });
    expect(deps.requestUtsTokens).toHaveBeenCalledExactlyOnceWith(
      key,
      singleScopeForm(LATENCY_INGEST_SCOPE)
    );

    session.tokens.delete(PROFILE_SCOPE);
    await expect(mobileAccessToken(PROFILE_SCOPE, origin, epoch)).resolves.toEqual(
      expect.any(String)
    );
    expect(deps.requestUtsTokens).toHaveBeenCalledTimes(2);
    expect(deps.requestUtsTokens).toHaveBeenNthCalledWith(2, key, singleScopeForm(PROFILE_SCOPE));
  });

  it('keeps a learned-unsupported startup scope out of a later restore request', async () => {
    await persistMobileGrant(newSession(), new AbortController().signal);
    const epoch = currentAuthEpoch();
    publishMobileGrant(startupSession([LATENCY_INGEST_SCOPE]), epoch);
    mockGrantRefusingLatency();

    await expect(
      mobileAccessToken(LATENCY_INGEST_SCOPE, scopeOrigin(LATENCY_INGEST_SCOPE), epoch)
    ).rejects.toMatchObject({ code: 'invalid_scope' });
    deps.requestUtsTokens.mockClear();

    const restored = await restoreMobileGrant(epoch, () => true);
    expect(restored?.tokens.get(PROFILE_SCOPE)?.value).toEqual(expect.any(String));
    expect(deps.requestUtsTokens).toHaveBeenCalledTimes(1);
    const restoredForm = deps.requestUtsTokens.mock.calls[0]?.[1] as URLSearchParams;
    const restoredScopes = restoredForm.get('scope')?.split(' ');
    expect(restoredScopes).not.toContain(LATENCY_INGEST_SCOPE);
    expect(restoredScopes).toContain(PROFILE_SCOPE);
  });

  it('does not remember a refused startup batch when the owner was dropped mid-flight', async () => {
    const epoch = currentAuthEpoch();
    publishMobileGrant(startupSession([PROFILE_SCOPE]), epoch);
    const pending = Promise.withResolvers<unknown>();
    deps.requestUtsTokens.mockReturnValueOnce(pending.promise);
    const request = mobileAccessToken(PROFILE_SCOPE, origin, epoch);
    await vi.waitFor(() => {
      expect(deps.requestUtsTokens).toHaveBeenCalledTimes(1);
    });

    setProtectedDataAvailable(false);
    setProtectedDataAvailable(true);
    pending.reject(new MobileUtsError('invalid_scope'));
    await expect(request).rejects.toBeInstanceOf(ProtectedDataUnavailableError);

    publishMobileGrant(newSession(), epoch);
    deps.requestUtsTokens.mockResolvedValueOnce(issued(MOBILE_STARTUP_SCOPES));
    await expect(mobileAccessToken(PROFILE_SCOPE, origin, epoch)).resolves.toEqual(
      expect.any(String)
    );
    expect(deps.requestUtsTokens).toHaveBeenNthCalledWith(2, key, startupRenewalForm());
  });

  it('does not remember an unsupported single scope when its owner was dropped mid-flight', async () => {
    const epoch = currentAuthEpoch();
    publishMobileGrant(startupSession([LATENCY_INGEST_SCOPE]), epoch);
    const pending = Promise.withResolvers<unknown>();
    deps.requestUtsTokens.mockReturnValueOnce(pending.promise);
    const request = mobileAccessToken(
      LATENCY_INGEST_SCOPE,
      scopeOrigin(LATENCY_INGEST_SCOPE),
      epoch
    );
    await vi.waitFor(() => {
      expect(deps.requestUtsTokens).toHaveBeenCalledTimes(1);
    });

    clearActiveMobileGrant();
    pending.reject(new MobileUtsError('invalid_scope'));
    await expect(request).rejects.toMatchObject({ code: 'invalid_scope' });

    const session = startupSession([ORGANIZATIONS_SCOPE, LATENCY_INGEST_SCOPE]);
    publishMobileGrant(session, epoch);
    deps.requestUtsTokens.mockReset();
    mockGrantRefusingLatency();
    await expect(mobileAccessToken(ORGANIZATIONS_SCOPE, origin, epoch)).resolves.toEqual(
      expect.any(String)
    );
    const firstForm = deps.requestUtsTokens.mock.calls[0]?.[1] as URLSearchParams;
    const firstScopes = firstForm.get('scope')?.split(' ');
    expect(firstScopes).toEqual(
      expect.arrayContaining([ORGANIZATIONS_SCOPE, LATENCY_INGEST_SCOPE])
    );
  });

  it('drops replaced grant capabilities when a new grant is persisted', async () => {
    const epoch = currentAuthEpoch();
    const oldSession = startupSession([LATENCY_INGEST_SCOPE]);
    await persistMobileGrant(oldSession, new AbortController().signal);
    publishMobileGrant(oldSession, epoch);
    mockGrantRefusingLatency();
    await expect(
      mobileAccessToken(LATENCY_INGEST_SCOPE, scopeOrigin(LATENCY_INGEST_SCOPE), epoch)
    ).rejects.toMatchObject({ code: 'invalid_scope' });

    const newerToken = `kilo_rt_${'B'.repeat(21)}A${'B'.repeat(42)}A`;
    bumpAuthEpoch();
    await persistMobileGrant(
      { ...newSession(), refreshToken: newerToken },
      new AbortController().signal
    );
    const newerEpoch = currentAuthEpoch();
    oldSession.tokens.delete(ORGANIZATIONS_SCOPE);
    publishMobileGrant(oldSession, newerEpoch);
    deps.requestUtsTokens.mockReset();
    mockGrantRefusingLatency();

    await expect(mobileAccessToken(ORGANIZATIONS_SCOPE, origin, newerEpoch)).resolves.toEqual(
      expect.any(String)
    );
    const firstForm = deps.requestUtsTokens.mock.calls[0]?.[1] as URLSearchParams;
    const firstScopes = firstForm.get('scope')?.split(' ');
    expect(firstScopes).toEqual(
      expect.arrayContaining([ORGANIZATIONS_SCOPE, LATENCY_INGEST_SCOPE])
    );
  });
});

describe('mobileUtsTicket', () => {
  const terminal = {
    purpose: 'terminal',
    audience: 'cloud-agent-terminal',
    resourceId: 'terminal:session-1:pty_1',
  } as const;
  const terminalTicket = {
    ticket: 'one-time-ticket',
    expires_in: 60,
    purpose: 'terminal',
    audience: 'cloud-agent-terminal',
  };

  it('mints from the held grant with its key, naming the purpose, audience resource and object', async () => {
    const epoch = currentAuthEpoch();
    publishMobileGrant(newSession(), epoch);
    deps.requestUtsTicket.mockResolvedValueOnce(terminalTicket);
    const before = Date.now();

    const minted = await mobileUtsTicket({ ...terminal, epoch });

    expect(minted.ticket).toBe('one-time-ticket');
    expect(minted.expiresAt).toBeGreaterThanOrEqual(before + 60_000);
    expect(deps.requestUtsTicket).toHaveBeenCalledExactlyOnceWith(
      key,
      new URLSearchParams({
        refresh_token: refreshToken,
        purpose: 'terminal',
        resource: 'urn:kilo:service:cloud-agent-terminal',
        resource_id: 'terminal:session-1:pty_1',
      })
    );
    expect(deps.requestUtsTokens).not.toHaveBeenCalled();
  });

  it('names the organization that owns the object', async () => {
    const epoch = currentAuthEpoch();
    publishMobileGrant(newSession(), epoch);
    deps.requestUtsTicket.mockResolvedValueOnce(terminalTicket);
    const organizationId = '6b1d2c3e-4f5a-4b6c-8d7e-9f0a1b2c3d4e';

    await mobileUtsTicket({ ...terminal, organizationId, epoch });

    const form = deps.requestUtsTicket.mock.calls[0]?.[1];
    expect(form).toBeInstanceOf(URLSearchParams);
    expect(form instanceof URLSearchParams ? form.getAll('org') : []).toStrictEqual([
      organizationId,
    ]);
  });

  it('refuses without a current owner and never contacts the issuer', async () => {
    const epoch = currentAuthEpoch();
    publishMobileGrant(newSession(), epoch);
    bumpAuthEpoch();

    await expect(mobileUtsTicket({ ...terminal, epoch })).rejects.toMatchObject({
      code: 'resource_not_available',
    });
    expect(deps.requestUtsTicket).not.toHaveBeenCalled();
  });

  it('reports a locked keychain as ProtectedDataUnavailableError instead of forbidding tickets', async () => {
    const epoch = currentAuthEpoch();
    publishMobileGrant(newSession(), epoch);
    setProtectedDataAvailable(false);
    try {
      await expect(mobileUtsTicket({ ...terminal, epoch })).rejects.toBeInstanceOf(
        ProtectedDataUnavailableError
      );
    } finally {
      setProtectedDataAvailable(true);
    }
    expect(deps.requestUtsTicket).not.toHaveBeenCalled();
  });

  it('reports a lock during ticket minting as ProtectedDataUnavailableError', async () => {
    const epoch = currentAuthEpoch();
    publishMobileGrant(newSession(), epoch);
    const started = Promise.withResolvers<undefined>();
    const response = Promise.withResolvers<unknown>();
    deps.requestUtsTicket.mockImplementationOnce(() => {
      started.resolve(undefined);
      return response.promise;
    });
    const pending = mobileUtsTicket({ ...terminal, epoch });
    await started.promise;
    setProtectedDataAvailable(false);
    setProtectedDataAvailable(true);
    response.resolve(terminalTicket);

    await expect(pending).rejects.toBeInstanceOf(ProtectedDataUnavailableError);
  });

  it('rejects a ticket the issuer minted for another audience or purpose', async () => {
    const epoch = currentAuthEpoch();
    publishMobileGrant(newSession(), epoch);
    deps.requestUtsTicket.mockResolvedValueOnce({
      ...terminalTicket,
      purpose: 'stream',
      audience: 'cloud-agent-stream',
    });

    await expect(mobileUtsTicket({ ...terminal, epoch })).rejects.toMatchObject({
      code: 'invalid_response',
    });
  });

  it.each(['access_denied', 'invalid_target', 'temporarily_unavailable'] as const)(
    'keeps the grant when the issuer refuses the ticket with %s',
    async code => {
      const epoch = currentAuthEpoch();
      const refused = vi.fn<(epoch: number) => Promise<void>>().mockResolvedValue(undefined);
      const remove = setMobileGrantRefusedHandler(refused);
      publishMobileGrant(newSession(), epoch);
      deps.requestUtsTicket
        .mockRejectedValueOnce(new MobileUtsError(code))
        .mockResolvedValueOnce(terminalTicket);

      await expect(mobileUtsTicket({ ...terminal, epoch })).rejects.toMatchObject({ code });

      expect(refused).not.toHaveBeenCalled();
      await expect(mobileUtsTicket({ ...terminal, epoch })).resolves.toMatchObject({
        ticket: 'one-time-ticket',
      });
      remove();
    }
  );

  it('retires the grant when the issuer refuses the ticket with invalid_grant', async () => {
    const epoch = currentAuthEpoch();
    const refused = vi.fn<(epoch: number) => Promise<void>>().mockResolvedValue(undefined);
    const remove = setMobileGrantRefusedHandler(refused);
    publishMobileGrant(newSession(), epoch);

    deps.requestUtsTicket.mockRejectedValueOnce(new MobileUtsError('invalid_grant'));
    await expect(mobileUtsTicket({ ...terminal, epoch })).rejects.toMatchObject({
      code: 'invalid_grant',
    });
    expect(refused).toHaveBeenCalledExactlyOnceWith(epoch);
    await expect(mobileUtsTicket({ ...terminal, epoch })).rejects.toMatchObject({
      code: 'resource_not_available',
    });
    remove();
  });
});

describe('ensureMobileGrantRestored grant refusal', () => {
  const storedGrant = () =>
    deps.store.set(grantKey, JSON.stringify({ kind: 'grant', key, refreshToken }));

  it.each(['invalid_grant', 'invalid_scope'] as const)(
    'notifies the refused handler when restore is refused with %s',
    async code => {
      storedGrant();
      const epoch = currentAuthEpoch();
      let signedOut = false;
      const refused = vi.fn(async (refusedEpoch: number) => {
        expect(refusedEpoch).toBe(epoch);
        // A provider sign-out joins the auth-transition queue; the notification must not hold it.
        await chainSave('auth-transition', () => {
          signedOut = true;
          return Promise.resolve();
        });
      });
      const remove = setMobileGrantRefusedHandler(refused);
      deps.requestUtsTokens.mockRejectedValue(new MobileUtsError(code));

      await expect(ensureMobileGrantRestored()).resolves.toBe(false);
      expect(refused).toHaveBeenCalledExactlyOnceWith(epoch);
      expect(signedOut).toBe(true);
      remove();
    }
  );

  it('notifies after a lock dropped the active grant and the device unlocked', async () => {
    const epoch = currentAuthEpoch();
    await persistMobileGrant(newSession(), new AbortController().signal);
    publishMobileGrant(newSession(), epoch);
    setProtectedDataAvailable(false);
    setProtectedDataAvailable(true);
    const refused = vi.fn(() => Promise.resolve());
    const remove = setMobileGrantRefusedHandler(refused);
    deps.requestUtsTokens.mockRejectedValueOnce(new MobileUtsError('invalid_grant'));

    await expect(ensureMobileGrantRestored()).resolves.toBe(false);
    expect(refused).toHaveBeenCalledExactlyOnceWith(epoch);
    remove();
  });

  it.each([
    ['a transient server error', () => new MobileUtsError('temporarily_unavailable')],
    ['unavailable protected data', () => new ProtectedDataUnavailableError()],
  ])('does not notify on %s', async (_label, makeError) => {
    storedGrant();
    const refused = vi.fn(() => Promise.resolve());
    const remove = setMobileGrantRefusedHandler(refused);
    deps.requestUtsTokens.mockRejectedValue(makeError());

    await expect(ensureMobileGrantRestored()).resolves.toBe(false);
    expect(refused).not.toHaveBeenCalled();
    remove();
  });

  it('does not notify when there is no stored grant', async () => {
    const refused = vi.fn(() => Promise.resolve());
    const remove = setMobileGrantRefusedHandler(refused);

    await expect(ensureMobileGrantRestored()).resolves.toBe(false);
    expect(refused).not.toHaveBeenCalled();
    remove();
  });

  it('does not notify when the stored grant is already revoking', async () => {
    deps.store.set(grantKey, JSON.stringify({ kind: 'revoking', refreshToken }));
    const refused = vi.fn(() => Promise.resolve());
    const remove = setMobileGrantRefusedHandler(refused);

    await expect(ensureMobileGrantRestored()).resolves.toBe(false);
    expect(refused).not.toHaveBeenCalled();
    await vi.waitFor(() => {
      expect(deps.store.has(grantKey)).toBe(false);
    });
    remove();
  });

  it('does not notify when the auth epoch changed during the restore', async () => {
    storedGrant();
    const refused = vi.fn(() => Promise.resolve());
    const remove = setMobileGrantRefusedHandler(refused);
    const started = Promise.withResolvers<undefined>();
    const response = Promise.withResolvers<unknown>();
    deps.requestUtsTokens.mockImplementationOnce(() => {
      started.resolve(undefined);
      return response.promise;
    });

    const restoring = ensureMobileGrantRestored();
    await started.promise;
    bumpAuthEpoch();
    response.reject(new MobileUtsError('invalid_grant'));

    await expect(restoring).resolves.toBe(false);
    expect(refused).not.toHaveBeenCalled();
    remove();
  });

  it('does not notify when sign-out became active during the restore', async () => {
    storedGrant();
    const refused = vi.fn(() => Promise.resolve());
    const remove = setMobileGrantRefusedHandler(refused);
    const started = Promise.withResolvers<undefined>();
    const response = Promise.withResolvers<unknown>();
    deps.requestUtsTokens.mockImplementationOnce(() => {
      started.resolve(undefined);
      return response.promise;
    });

    const restoring = ensureMobileGrantRestored();
    await started.promise;
    setSignOutActive(true);
    response.reject(new MobileUtsError('invalid_grant'));

    await expect(restoring).resolves.toBe(false);
    expect(refused).not.toHaveBeenCalled();
    remove();
  });

  it('resolves false when the refused handler rejects', async () => {
    storedGrant();
    const refused = vi.fn(() => Promise.reject(new Error('sign-out failed')));
    const remove = setMobileGrantRefusedHandler(refused);
    deps.requestUtsTokens.mockRejectedValueOnce(new MobileUtsError('invalid_grant'));

    await expect(ensureMobileGrantRestored()).resolves.toBe(false);
    expect(refused).toHaveBeenCalledTimes(1);
    remove();
  });

  it('notifies the handler once for concurrent coalesced callers', async () => {
    storedGrant();
    const epoch = currentAuthEpoch();
    const refused = vi.fn(() => Promise.resolve());
    const remove = setMobileGrantRefusedHandler(refused);
    const response = Promise.withResolvers<unknown>();
    deps.requestUtsTokens.mockReturnValue(response.promise);

    const first = ensureMobileGrantRestored();
    const second = ensureMobileGrantRestored();
    expect(second).toBe(first);
    await vi.waitFor(() => {
      expect(deps.requestUtsTokens).toHaveBeenCalledTimes(1);
    });
    response.reject(new MobileUtsError('invalid_grant'));

    await expect(Promise.all([first, second])).resolves.toEqual([false, false]);
    expect(refused).toHaveBeenCalledExactlyOnceWith(epoch);
    remove();
  });
});

describe('organization-bound mobileAccessToken minting', () => {
  const orgA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const orgB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

  it('sends canonical lowercase org, keeps single-scope renewal, and isolates cache per org and personal slot', async () => {
    const epoch = currentAuthEpoch();
    publishMobileGrant(newSession(), epoch);
    deps.requestUtsTokens.mockImplementation((_k: string, params: URLSearchParams) => {
      const scopes = (params.get('scope') ?? '').split(' ').filter(Boolean);
      const requestedOrg = params.get('org') ?? undefined;
      return Promise.resolve(issued(scopes, 'development', requestedOrg));
    });

    const personalToken = await mobileAccessToken(CLOUD_AGENT_SESSIONS_READ_SCOPE, origin, epoch);
    const orgAToken = await mobileAccessToken(CLOUD_AGENT_SESSIONS_READ_SCOPE, origin, epoch, {
      organizationId: orgA.toUpperCase(),
    });
    const orgATokenCached = await mobileAccessToken(
      CLOUD_AGENT_SESSIONS_READ_SCOPE,
      origin,
      epoch,
      {
        organizationId: orgA,
      }
    );
    const orgBToken = await mobileAccessToken(CLOUD_AGENT_SESSIONS_READ_SCOPE, origin, epoch, {
      organizationId: orgB,
    });

    expect(orgATokenCached).toBe(orgAToken);
    expect(orgAToken).not.toBe(personalToken);
    expect(orgBToken).not.toBe(orgAToken);
    expect(orgBToken).not.toBe(personalToken);
    expect(deps.requestUtsTokens).toHaveBeenCalledTimes(3);

    const orgACall = deps.requestUtsTokens.mock.calls[1]?.[1] as URLSearchParams;
    expect(orgACall.get('org')).toBe(orgA);
    expect(orgACall.get('scope')).toBe(CLOUD_AGENT_SESSIONS_READ_SCOPE);
    const orgBCall = deps.requestUtsTokens.mock.calls[2]?.[1] as URLSearchParams;
    expect(orgBCall.get('org')).toBe(orgB);
    expect(orgBCall.get('scope')).toBe(CLOUD_AGENT_SESSIONS_READ_SCOPE);
  });

  it('coalesces concurrent renewals for the same (scope, org) without coalescing across orgs or personal', async () => {
    const epoch = currentAuthEpoch();
    publishMobileGrant(newSession(), epoch);
    const orgADeferred = Promise.withResolvers<unknown>();
    const orgBDeferred = Promise.withResolvers<unknown>();
    deps.requestUtsTokens.mockImplementation((_k: string, params: URLSearchParams) => {
      if (params.get('org') === orgA) {
        return orgADeferred.promise;
      }
      if (params.get('org') === orgB) {
        return orgBDeferred.promise;
      }
      return Promise.resolve(issued((params.get('scope') ?? '').split(' '), 'development'));
    });

    const a1 = mobileAccessToken(CLOUD_AGENT_SESSIONS_READ_SCOPE, origin, epoch, {
      organizationId: orgA,
    });
    const a2 = mobileAccessToken(CLOUD_AGENT_SESSIONS_READ_SCOPE, origin, epoch, {
      organizationId: orgA,
    });
    const b1 = mobileAccessToken(CLOUD_AGENT_SESSIONS_READ_SCOPE, origin, epoch, {
      organizationId: orgB,
    });

    await vi.waitFor(() => {
      expect(deps.requestUtsTokens).toHaveBeenCalledTimes(2);
    });
    orgADeferred.resolve(issued(CLOUD_AGENT_SESSIONS_READ_SCOPE, 'development', orgA));
    orgBDeferred.resolve(issued(CLOUD_AGENT_SESSIONS_READ_SCOPE, 'development', orgB));

    const [tokA1, tokA2, tokB1] = await Promise.all([a1, a2, b1]);
    expect(tokA1).toBe(tokA2);
    expect(tokB1).not.toBe(tokA1);
  });

  it('rejects a mismatched org claim from the issuer as invalid_response without caching it', async () => {
    const epoch = currentAuthEpoch();
    publishMobileGrant(newSession(), epoch);
    deps.requestUtsTokens
      .mockResolvedValueOnce(issued(CLOUD_AGENT_SESSIONS_READ_SCOPE, 'development', orgB))
      .mockResolvedValueOnce(issued(CLOUD_AGENT_SESSIONS_READ_SCOPE, 'development', orgA));

    await expect(
      mobileAccessToken(CLOUD_AGENT_SESSIONS_READ_SCOPE, origin, epoch, { organizationId: orgA })
    ).rejects.toMatchObject({ code: 'invalid_response' });

    // Nothing was cached on refusal: a follow-up call hits the issuer again.
    await expect(
      mobileAccessToken(CLOUD_AGENT_SESSIONS_READ_SCOPE, origin, epoch, { organizationId: orgA })
    ).resolves.toContain('header.');
    expect(deps.requestUtsTokens).toHaveBeenCalledTimes(2);
  });

  it('rejects an org renewal as superseded when the auth epoch changes mid-flight without caching', async () => {
    const epoch = currentAuthEpoch();
    const session = newSession();
    publishMobileGrant(session, epoch);
    const deferred = Promise.withResolvers<unknown>();
    deps.requestUtsTokens.mockReturnValueOnce(deferred.promise);

    const pending = mobileAccessToken(CLOUD_AGENT_SESSIONS_READ_SCOPE, origin, epoch, {
      organizationId: orgA,
    });
    await vi.waitFor(() => {
      expect(deps.requestUtsTokens).toHaveBeenCalledTimes(1);
    });
    bumpAuthEpoch();
    deferred.resolve(issued(CLOUD_AGENT_SESSIONS_READ_SCOPE, 'development', orgA));

    await expect(pending).rejects.toMatchObject({ code: 'superseded' });
    expect(session.tokens.size).toBe(0);
  });

  it.each(['access_denied', 'interaction_required', 'invalid_scope'] as const)(
    'does not retire the personal grant on non-terminal org refusal %s',
    async code => {
      const epoch = currentAuthEpoch();
      publishMobileGrant(newSession(), epoch);
      const refused = vi.fn(() => Promise.resolve());
      const remove = setMobileGrantRefusedHandler(refused);
      deps.requestUtsTokens
        .mockRejectedValueOnce(new MobileUtsError(code))
        .mockResolvedValueOnce(issued(MOBILE_STARTUP_SCOPES, 'development'));

      await expect(
        mobileAccessToken(CLOUD_AGENT_SESSIONS_READ_SCOPE, origin, epoch, { organizationId: orgA })
      ).rejects.toMatchObject({ code });
      expect(refused).not.toHaveBeenCalled();

      // Primary personal grant remains active and usable.
      await expect(mobileAccessToken(PROFILE_SCOPE, origin, epoch)).resolves.toContain('header.');
      remove();
    }
  );

  it('retires the grant on terminal invalid_grant during an org refresh', async () => {
    const epoch = currentAuthEpoch();
    await persistMobileGrant(newSession(), new AbortController().signal);
    publishMobileGrant(newSession(), epoch);
    const refused = vi.fn(() => Promise.resolve());
    const remove = setMobileGrantRefusedHandler(refused);
    deps.requestUtsTokens.mockRejectedValueOnce(new MobileUtsError('invalid_grant'));

    await expect(
      mobileAccessToken(CLOUD_AGENT_SESSIONS_READ_SCOPE, origin, epoch, { organizationId: orgA })
    ).rejects.toMatchObject({ code: 'invalid_grant' });
    expect(refused).toHaveBeenCalledExactlyOnceWith(epoch);
    remove();
  });

  it('rejects non-UUID organizationId or sign-out teardown with organizationId before touching the issuer', async () => {
    const epoch = currentAuthEpoch();
    publishMobileGrant(newSession(), epoch);

    await expect(
      mobileAccessToken(CLOUD_AGENT_SESSIONS_READ_SCOPE, origin, epoch, {
        organizationId: 'not-a-uuid',
      })
    ).rejects.toMatchObject({ code: 'invalid_request' });

    await expect(
      mobileAccessToken(CLOUD_AGENT_SESSIONS_READ_SCOPE, origin, epoch, {
        organizationId: orgA,
        allowSignOutTeardown: true,
      })
    ).rejects.toMatchObject({ code: 'invalid_request' });

    expect(deps.requestUtsTokens).not.toHaveBeenCalled();
  });
});
