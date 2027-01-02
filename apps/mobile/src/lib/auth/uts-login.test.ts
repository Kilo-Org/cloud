import {
  KILO_API_HOME_WIDGET_SCOPE,
  UTS_MOBILE_BROWSER_ADMISSION_PARAM,
  UTS_MOBILE_BROWSER_ADMISSION_VALUE,
} from '@kilocode/uts-contracts';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { authorizeMobile, discardMobileSession } from './uts-login';

const mocks = vi.hoisted(() => ({
  platform: { OS: 'ios' as 'ios' | 'android' },
  hasAttestation: true,
  unattestedLoopback: true,
  scopes: ['kilo-api:profile.read'],
  supported: vi.fn(),
  createKey: vi.fn(),
  authorize:
    vi.fn<
      (url: string, state: string, issuer: string) => Promise<{ kind: 'code'; code: string }>
    >(),
  addUtsAttestation: vi.fn(),
  requestTokens: vi.fn(),
  createDpopKey: vi.fn(),
  dpopThumbprint: vi.fn(),
  randomOAuthValue: vi.fn(),
  sha256Base64url: vi.fn(),
  deleteKey: vi.fn(),
  revoke: vi.fn(),
}));

vi.mock('react-native', () => ({ Platform: mocks.platform }));
vi.mock('./admission', () => ({ hasAttestationCapability: () => mocks.hasAttestation }));
vi.mock('./uts-config', () => ({
  PROFILE_SCOPE: 'kilo-api:profile.read',
  mobileUtsConfig: () => ({
    environment: 'development',
    issuer: 'https://issuer.test',
    scopes: mocks.scopes,
    unattestedLoopback: mocks.unattestedLoopback,
  }),
  MOBILE_UTS_REDIRECT: 'kilo://callback',
}));
vi.mock('./uts-attestation', () => ({ addUtsAttestation: mocks.addUtsAttestation }));
vi.mock('./uts-browser', () => ({ openMobileUtsBrowser: mocks.authorize }));
vi.mock('./uts-dpop', () => ({
  createDpopKey: mocks.createDpopKey,
  dpopThumbprint: mocks.dpopThumbprint,
  randomOAuthValue: mocks.randomOAuthValue,
  sha256Base64url: mocks.sha256Base64url,
}));
vi.mock('./uts-widget-key', () => ({
  widgetUtsSupported: mocks.supported,
  createUtsWidgetKey: mocks.createKey,
  deleteUtsWidgetKey: mocks.deleteKey,
}));
vi.mock('./uts-protocol', () => ({
  nativeWidgetKeySchema: {
    safeParse: (value: string) => ({ success: value.startsWith('native:') }),
  },
  readScopedTokens: () => ({ subject: { userId: 'user', grantId: 'grant' }, tokens: new Map() }),
  refreshGrantSchema: { safeParse: (value: string) => ({ success: true, data: value }) },
  requestUtsTokens: mocks.requestTokens,
  revokeMobileGrant: mocks.revoke,
  tokenSelection: (scopes: readonly string[]) =>
    new URLSearchParams(scopes.map(scope => ['scope', scope])),
}));

const signal = () => new AbortController().signal;

function requestedScopes(): string[] {
  const call = mocks.authorize.mock.calls.at(-1);
  if (call === undefined) {
    throw new Error('authorize was not called');
  }
  return new URL(call[0]).searchParams.getAll('scope');
}

beforeEach(() => {
  mocks.platform.OS = 'ios';
  mocks.hasAttestation = true;
  mocks.unattestedLoopback = true;
  mocks.supported.mockReset();
  mocks.createKey.mockReset();
  mocks.authorize.mockReset().mockResolvedValue({ kind: 'code', code: 'auth-code' });
  mocks.addUtsAttestation.mockReset().mockResolvedValue('other');
  mocks.requestTokens.mockReset().mockResolvedValue({ refresh_token: 'refresh' });
  mocks.createDpopKey.mockReset().mockResolvedValue('software-key');
  mocks.dpopThumbprint.mockReset().mockResolvedValue('software-jkt');
  mocks.randomOAuthValue.mockReset().mockResolvedValue('random');
  mocks.sha256Base64url.mockReset().mockResolvedValue('challenge');
  mocks.deleteKey.mockReset().mockResolvedValue(undefined);
  mocks.revoke.mockReset().mockResolvedValue(undefined);
});

describe('authorizeMobile and the optional widget signer', () => {
  it('asks for the widget scope with a device-bound key when the platform supports it', async () => {
    mocks.supported.mockResolvedValue(true);
    mocks.createKey.mockResolvedValue({
      key: 'native:development:00000000-0000-4000-8000-000000000000',
      thumbprint: 'native-jkt',
    });

    const session = await authorizeMobile(signal());

    expect(session?.key).toBe('native:development:00000000-0000-4000-8000-000000000000');
    expect(mocks.createKey).toHaveBeenCalledExactlyOnceWith('development');
    expect(requestedScopes()).toContain(KILO_API_HOME_WIDGET_SCOPE);
  });

  it('signs in with the app-only signer and no widget scope when unsupported', async () => {
    mocks.supported.mockResolvedValue(false);

    const session = await authorizeMobile(signal());

    expect(mocks.createKey).not.toHaveBeenCalled();
    expect(session?.key).toBe('software-key');
    expect(requestedScopes()).not.toContain(KILO_API_HOME_WIDGET_SCOPE);
  });

  it('never fails the sign-in when the probe or key creation fails', async () => {
    mocks.supported.mockRejectedValueOnce(new Error('probe failed'));
    const unsupported = await authorizeMobile(signal());
    expect(unsupported?.key).toBe('software-key');

    mocks.supported.mockResolvedValue(true);
    mocks.createKey.mockRejectedValueOnce(new Error('keystore failed'));
    const session = await authorizeMobile(signal());
    expect(session?.key).toBe('software-key');
    expect(requestedScopes()).not.toContain(KILO_API_HOME_WIDGET_SCOPE);
  });

  it('asks the browser page to start Google when the Google tile is tapped', async () => {
    mocks.supported.mockResolvedValue(false);

    await authorizeMobile(signal(), { kind: 'provider', provider: 'google' });

    const url = new URL(mocks.authorize.mock.calls.at(-1)?.[0] ?? 'about:blank');
    expect(url.searchParams.get('provider')).toBe('google');
    expect(url.searchParams.has('sso')).toBe(false);
    expect(url.searchParams.has('domain')).toBe(false);
  });

  it('passes the SSO recovery hint and its domain to the browser page', async () => {
    mocks.supported.mockResolvedValue(false);

    await authorizeMobile(signal(), { kind: 'sso', domain: 'example.com' });

    const url = new URL(mocks.authorize.mock.calls.at(-1)?.[0] ?? 'about:blank');
    expect(url.searchParams.get('sso')).toBe('true');
    expect(url.searchParams.get('domain')).toBe('example.com');
    expect(url.searchParams.has('provider')).toBe(false);
  });

  it('passes the SSO hint without a domain when the address names none', async () => {
    mocks.supported.mockResolvedValue(false);

    await authorizeMobile(signal(), { kind: 'sso' });

    const url = new URL(mocks.authorize.mock.calls.at(-1)?.[0] ?? 'about:blank');
    expect(url.searchParams.get('sso')).toBe('true');
    expect(url.searchParams.has('domain')).toBe(false);
  });

  it('adds no sign-in hint when the caller names none', async () => {
    mocks.supported.mockResolvedValue(false);

    await authorizeMobile(signal());

    const url = new URL(mocks.authorize.mock.calls.at(-1)?.[0] ?? 'about:blank');
    expect(url.searchParams.has('provider')).toBe(false);
    expect(url.searchParams.has('sso')).toBe(false);
    expect(url.searchParams.has('domain')).toBe(false);
    expect(url.searchParams.has('login_hint')).toBe(false);
  });

  it('passes the SSO address as login_hint beside its domain', async () => {
    mocks.supported.mockResolvedValue(false);

    await authorizeMobile(signal(), {
      kind: 'sso',
      domain: 'kilocode.ai',
      loginHint: 'igor@kilocode.ai',
    });

    const raw = mocks.authorize.mock.calls.at(-1)?.[0] ?? 'about:blank';
    expect(raw).toContain('sso=true&domain=kilocode.ai&login_hint=igor%40kilocode.ai');
  });

  it('passes a typed address as login_hint without starting SSO', async () => {
    mocks.supported.mockResolvedValue(false);

    await authorizeMobile(signal(), { kind: 'email', loginHint: 'user@example.com' });

    const raw = mocks.authorize.mock.calls.at(-1)?.[0] ?? 'about:blank';
    expect(raw).toContain('login_hint=user%40example.com');
    const url = new URL(raw);
    expect(url.searchParams.has('sso')).toBe(false);
    expect(url.searchParams.has('provider')).toBe(false);
  });

  it('omits a blank login_hint', async () => {
    mocks.supported.mockResolvedValue(false);

    await authorizeMobile(signal(), { kind: 'email', loginHint: '  ' });

    const url = new URL(mocks.authorize.mock.calls.at(-1)?.[0] ?? 'about:blank');
    expect(url.searchParams.has('login_hint')).toBe(false);
  });

  it('ignores a synchronous widget key cleanup failure after a cancelled sign-in', async () => {
    mocks.supported.mockResolvedValue(true);
    mocks.createKey.mockResolvedValue({
      key: 'native:development:00000000-0000-4000-8000-000000000000',
      thumbprint: 'native-jkt',
    });
    mocks.deleteKey.mockImplementation(() => {
      throw new Error('keychain unavailable');
    });
    const controller = new AbortController();
    controller.abort();

    await expect(authorizeMobile(controller.signal)).resolves.toBeNull();
    expect(mocks.deleteKey).toHaveBeenCalledExactlyOnceWith(
      'native:development:00000000-0000-4000-8000-000000000000'
    );
  });

  it('discards the signing key and grant of a session the caller never persisted', async () => {
    mocks.supported.mockResolvedValue(true);
    mocks.createKey.mockResolvedValue({
      key: 'native:development:00000000-0000-4000-8000-000000000000',
      thumbprint: 'native-jkt',
    });

    const session = await authorizeMobile(signal());
    if (session === null) {
      throw new Error('sign-in returned no session');
    }
    await discardMobileSession(session);

    expect(mocks.deleteKey).toHaveBeenCalledExactlyOnceWith(
      'native:development:00000000-0000-4000-8000-000000000000'
    );
    expect(mocks.revoke).toHaveBeenCalledExactlyOnceWith('refresh');
  });

  it('uses browser_verified admission on Android without requiring device attestation', async () => {
    mocks.platform.OS = 'android';
    mocks.hasAttestation = false;
    mocks.unattestedLoopback = false;
    mocks.supported.mockResolvedValue(false);

    const session = await authorizeMobile(signal());

    expect(session?.key).toBe('software-key');
    const url = new URL(mocks.authorize.mock.calls.at(-1)?.[0] ?? 'about:blank');
    expect(url.searchParams.get(UTS_MOBILE_BROWSER_ADMISSION_PARAM)).toBe(
      UTS_MOBILE_BROWSER_ADMISSION_VALUE
    );
    expect(mocks.addUtsAttestation).not.toHaveBeenCalled();
  });

  it('uses browser_verified admission on unsupported iOS without requiring device attestation', async () => {
    mocks.platform.OS = 'ios';
    mocks.hasAttestation = false;
    mocks.unattestedLoopback = false;
    mocks.supported.mockResolvedValue(false);

    const session = await authorizeMobile(signal());

    expect(session?.key).toBe('software-key');
    const url = new URL(mocks.authorize.mock.calls.at(-1)?.[0] ?? 'about:blank');
    expect(url.searchParams.get(UTS_MOBILE_BROWSER_ADMISSION_PARAM)).toBe(
      UTS_MOBILE_BROWSER_ADMISSION_VALUE
    );
    expect(mocks.addUtsAttestation).not.toHaveBeenCalled();
  });

  it('keeps attested browser exchange on supported iOS and unattested loopback dev', async () => {
    mocks.platform.OS = 'ios';
    mocks.hasAttestation = true;
    mocks.unattestedLoopback = false;
    mocks.supported.mockResolvedValue(false);

    await authorizeMobile(signal());
    const supportedIosUrl = new URL(mocks.authorize.mock.calls.at(-1)?.[0] ?? 'about:blank');
    expect(supportedIosUrl.searchParams.has(UTS_MOBILE_BROWSER_ADMISSION_PARAM)).toBe(false);
    expect(mocks.addUtsAttestation).toHaveBeenCalledTimes(1);

    mocks.addUtsAttestation.mockClear();
    mocks.platform.OS = 'android';
    mocks.unattestedLoopback = true;

    await authorizeMobile(signal());
    const loopbackUrl = new URL(mocks.authorize.mock.calls.at(-1)?.[0] ?? 'about:blank');
    expect(loopbackUrl.searchParams.has(UTS_MOBILE_BROWSER_ADMISSION_PARAM)).toBe(false);
    expect(mocks.addUtsAttestation).toHaveBeenCalledTimes(1);
  });
});
