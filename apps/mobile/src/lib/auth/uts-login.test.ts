import { KILO_API_HOME_WIDGET_SCOPE } from '@kilocode/uts-contracts';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { authorizeMobile } from './uts-login';

const mocks = vi.hoisted(() => ({
  scopes: ['kilo-api:profile.read'],
  supported: vi.fn(),
  createKey: vi.fn(),
  authorize:
    vi.fn<
      (url: string, state: string, issuer: string) => Promise<{ kind: 'code'; code: string }>
    >(),
  requestTokens: vi.fn(),
  createDpopKey: vi.fn(),
  dpopThumbprint: vi.fn(),
  randomOAuthValue: vi.fn(),
  sha256Base64url: vi.fn(),
}));

vi.mock('react-native', () => ({ Platform: { OS: 'ios' } }));
vi.mock('./admission', () => ({ hasAttestationCapability: () => true }));
vi.mock('./uts-config', () => ({
  mobileUtsConfig: () => ({
    environment: 'development',
    issuer: 'https://issuer.test',
    scopes: mocks.scopes,
    unattestedLoopback: true,
  }),
  MOBILE_UTS_REDIRECT: 'kilo://callback',
}));
vi.mock('./uts-attestation', () => ({ addUtsAttestation: vi.fn().mockResolvedValue('none') }));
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
  deleteUtsWidgetKey: vi.fn(),
}));
vi.mock('./uts-protocol', () => ({
  readScopedTokens: () => ({ subject: { userId: 'user', grantId: 'grant' }, tokens: new Map() }),
  refreshGrantSchema: { parse: (value: string) => value },
  requestUtsTokens: mocks.requestTokens,
  revokeMobileGrant: vi.fn().mockResolvedValue(undefined),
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
  mocks.supported.mockReset();
  mocks.createKey.mockReset();
  mocks.authorize.mockReset().mockResolvedValue({ kind: 'code', code: 'auth-code' });
  mocks.requestTokens.mockReset().mockResolvedValue({ refresh_token: 'refresh' });
  mocks.createDpopKey.mockReset().mockResolvedValue('software-key');
  mocks.dpopThumbprint.mockReset().mockResolvedValue('software-jkt');
  mocks.randomOAuthValue.mockReset().mockResolvedValue('random');
  mocks.sha256Base64url.mockReset().mockResolvedValue('challenge');
});

describe('authorizeMobile and the optional widget signer', () => {
  it('asks for the widget scope with a device-bound key when the platform supports it', async () => {
    mocks.supported.mockResolvedValue(true);
    mocks.createKey.mockResolvedValue({ key: 'native:development:key', thumbprint: 'native-jkt' });

    const session = await authorizeMobile(signal());

    expect(session?.key).toBe('native:development:key');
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
});
