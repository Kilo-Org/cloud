import { KILO_MOBILE_CLIENT_ID } from '@kilocode/uts-contracts';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { randomOAuthValue, sha256Base64url } from './uts-dpop';
import { MobileUtsError } from './uts-error';
import {
  completeNativeSignIn,
  passkeyResponseSchema,
  requestNativeChallenge,
  startNativeEmailSignIn,
} from './uts-native-signin';
import { createUtsWidgetKey, deleteUtsWidgetKey, widgetUtsSupported } from './uts-widget-key';

const native = vi.hoisted(() => ({
  attestation: vi.fn(),
  fetch: vi.fn<(input: string, init: RequestInit) => Promise<Response>>(),
}));

vi.mock('react-native', () => ({ Platform: { OS: 'ios' } }));
vi.mock('./admission', () => ({ hasAttestationCapability: () => true }));
vi.mock('./uts-browser', () => ({ openMobileUtsBrowser: vi.fn() }));
vi.mock('./uts-config', () => ({
  MOBILE_UTS_REDIRECT: 'com.kilocode.kiloapp:/oauth/callback',
  PROFILE_SCOPE: 'kilo-api:profile.read',
  mobileUtsConfig: () => ({
    environment: 'development',
    issuer: 'https://uts.example.test',
    scopes: [],
    unattestedLoopback: false,
  }),
}));
vi.mock('./uts-attestation', () => ({
  addUtsAttestation: vi.fn(),
  buildEmailStartAttestation: native.attestation,
}));
vi.mock('./uts-protocol', () => ({
  nativeWidgetKeySchema: {
    safeParse: (value: string) => ({ success: value.startsWith('native:') }),
  },
  readScopedTokens: vi.fn(),
  refreshGrantSchema: { safeParse: (value: string) => ({ success: true, data: value }) },
  requestUtsTokens: vi.fn(),
  revokeMobileGrant: vi.fn(),
  tokenSelection: vi.fn(),
}));
vi.mock('./uts-widget-key', () => ({
  widgetUtsSupported: vi.fn(),
  createUtsWidgetKey: vi.fn(),
  deleteUtsWidgetKey: vi.fn(),
}));
vi.mock('./uts-dpop', () => ({
  createDpopKey: vi.fn(),
  dpopThumbprint: vi.fn(),
  randomOAuthValue: vi.fn(),
  sha256Base64url: vi.fn(),
}));

const EMAIL = 'user@example.com';

describe('native passkey assertion', () => {
  const assertion = {
    clientDataJSON: 'client-data',
    authenticatorData: 'authenticator-data',
    signature: 'signature',
  };

  it('fills and drops the null fields iOS react-native-passkeys reports', () => {
    expect(
      passkeyResponseSchema.parse({
        id: 'credential-1',
        rawId: null,
        type: 'public-key',
        authenticatorAttachment: null,
        clientExtensionResults: null,
        response: { ...assertion, attestationObject: null, userHandle: null },
      })
    ).toStrictEqual({
      id: 'credential-1',
      rawId: 'credential-1',
      type: 'public-key',
      clientExtensionResults: {},
      response: assertion,
    });
  });

  it('keeps the fields a complete assertion carries', () => {
    expect(
      passkeyResponseSchema.parse({
        id: 'credential-1',
        rawId: 'raw-1',
        type: 'public-key',
        authenticatorAttachment: 'platform',
        clientExtensionResults: { credProps: { rk: true } },
        response: { ...assertion, userHandle: 'user-handle' },
      })
    ).toStrictEqual({
      id: 'credential-1',
      rawId: 'raw-1',
      type: 'public-key',
      authenticatorAttachment: 'platform',
      clientExtensionResults: { credProps: { rk: true } },
      response: { ...assertion, userHandle: 'user-handle' },
    });
  });

  it('drops an empty userHandle', () => {
    const parsed = passkeyResponseSchema.parse({
      id: 'credential-1',
      type: 'public-key',
      response: { ...assertion, userHandle: '' },
    });
    expect(parsed.response).toStrictEqual(assertion);
  });

  it('rejects an assertion that is not a public-key credential', () => {
    expect(
      passkeyResponseSchema.safeParse({
        id: 'credential-1',
        type: 'password',
        response: assertion,
      }).success
    ).toBe(false);
  });

  it('rejects an unknown authenticator attachment', () => {
    expect(
      passkeyResponseSchema.safeParse({
        id: 'credential-1',
        type: 'public-key',
        authenticatorAttachment: 'roaming',
        response: assertion,
      }).success
    ).toBe(false);
  });

  it.each(['clientDataJSON', 'authenticatorData', 'signature'])('rejects an empty %s', field => {
    expect(
      passkeyResponseSchema.safeParse({
        id: 'credential-1',
        type: 'public-key',
        response: { ...assertion, [field]: '' },
      }).success
    ).toBe(false);
  });
});

function jsonResponse(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

function emailChallenge(id: string, challenge: string) {
  return { method: 'email', challenge_id: id, challenge, expires_in: 300 };
}

const refusal = (error: string) => jsonResponse({ error }, 400);

function bodies(): Record<string, unknown>[] {
  return native.fetch.mock.calls.map(call => {
    const body = call[1].body;
    if (typeof body !== 'string') {
      throw new TypeError('the request body is not a JSON string');
    }
    const parsed: unknown = JSON.parse(body);
    if (typeof parsed !== 'object' || parsed === null) {
      throw new TypeError('the request body is not a JSON object');
    }
    return parsed as Record<string, unknown>;
  });
}

beforeEach(() => {
  vi.stubGlobal('fetch', native.fetch);
  native.fetch.mockReset();
  native.attestation.mockReset();
});

describe('native email start', () => {
  it('names the single-use email challenge and its device proof', async () => {
    native.attestation.mockResolvedValue({
      kind: 'other',
      attestation: { type: 'app_attest_key', proof: 'attestation', key_id: 'new-key' },
    });
    native.fetch
      .mockResolvedValueOnce(jsonResponse(emailChallenge('A'.repeat(43), 'B'.repeat(43))))
      .mockResolvedValueOnce(jsonResponse({ sent: true, with_code: true, expires_in: 600 }));
    expect(await startNativeEmailSignIn(EMAIL)).toEqual({ withCode: true });
    expect(native.attestation).toHaveBeenCalledExactlyOnceWith('B'.repeat(43), false);
    expect(bodies()).toEqual([
      { client_id: KILO_MOBILE_CLIENT_ID, method: 'email' },
      {
        client_id: KILO_MOBILE_CLIENT_ID,
        email: EMAIL,
        challenge_id: 'A'.repeat(43),
        challenge: 'B'.repeat(43),
        attestation: { type: 'app_attest_key', proof: 'attestation', key_id: 'new-key' },
      },
    ]);
  });

  it('sends no attestation in the unattested loopback build', async () => {
    native.attestation.mockResolvedValue(null);
    native.fetch
      .mockResolvedValueOnce(jsonResponse(emailChallenge('A'.repeat(43), 'B'.repeat(43))))
      .mockResolvedValueOnce(jsonResponse({ sent: true, with_code: false, expires_in: 600 }));
    expect(await startNativeEmailSignIn(EMAIL)).toEqual({ withCode: false });
    expect(bodies()[1]).toEqual({
      client_id: KILO_MOBILE_CLIENT_ID,
      email: EMAIL,
      challenge_id: 'A'.repeat(43),
      challenge: 'B'.repeat(43),
    });
  });

  it('retries once over a fresh challenge when the stored App Attest key is unknown', async () => {
    native.attestation
      .mockResolvedValueOnce({
        kind: 'assertion',
        attestation: { type: 'app_attest_assertion', proof: 'assertion', key_id: 'stored' },
      })
      .mockResolvedValueOnce({
        kind: 'other',
        attestation: { type: 'app_attest_key', proof: 'fresh', key_id: 'new-key' },
      });
    native.fetch
      .mockResolvedValueOnce(jsonResponse(emailChallenge('A'.repeat(43), 'B'.repeat(43))))
      .mockResolvedValueOnce(refusal('attestation_required'))
      .mockResolvedValueOnce(jsonResponse(emailChallenge('C'.repeat(43), 'D'.repeat(43))))
      .mockResolvedValueOnce(jsonResponse({ sent: true, with_code: true, expires_in: 600 }));
    expect(await startNativeEmailSignIn(EMAIL)).toEqual({ withCode: true });
    expect(native.fetch).toHaveBeenCalledTimes(4);
    expect(native.attestation.mock.calls).toEqual([
      ['B'.repeat(43), false],
      ['D'.repeat(43), true],
    ]);
    expect(bodies()[3]).toMatchObject({
      challenge_id: 'C'.repeat(43),
      challenge: 'D'.repeat(43),
      attestation: { type: 'app_attest_key', proof: 'fresh', key_id: 'new-key' },
    });
  });

  it('does not retry a refusal that no App Attest assertion preceded', async () => {
    native.attestation.mockResolvedValue({
      kind: 'other',
      attestation: { type: 'play_integrity', proof: 'token' },
    });
    native.fetch
      .mockResolvedValueOnce(jsonResponse(emailChallenge('A'.repeat(43), 'B'.repeat(43))))
      .mockResolvedValueOnce(refusal('attestation_required'));
    await expect(startNativeEmailSignIn(EMAIL)).rejects.toMatchObject({
      code: 'attestation_required',
    });
    expect(native.fetch).toHaveBeenCalledTimes(2);
  });

  it('rejects a malformed email start response with an invalid_response error', async () => {
    native.attestation.mockResolvedValue(null);
    native.fetch
      .mockResolvedValueOnce(jsonResponse(emailChallenge('A'.repeat(43), 'B'.repeat(43))))
      .mockResolvedValueOnce(jsonResponse({ sent: true, with_code: 'yes' }));
    const request = startNativeEmailSignIn(EMAIL);

    await expect(request).rejects.toBeInstanceOf(MobileUtsError);
    await expect(request).rejects.toMatchObject({ code: 'invalid_response' });
  });
});

describe('native challenge', () => {
  it('rejects a malformed challenge response with an invalid_response error', async () => {
    native.fetch.mockResolvedValueOnce(jsonResponse({ method: 'apple' }));
    const request = requestNativeChallenge('apple');

    await expect(request).rejects.toBeInstanceOf(MobileUtsError);
    await expect(request).rejects.toMatchObject({ code: 'invalid_response' });
  });
});

describe('native sign-in completion', () => {
  const signal = new AbortController().signal;

  beforeEach(() => {
    vi.mocked(widgetUtsSupported).mockReset();
    vi.mocked(widgetUtsSupported).mockResolvedValue(true);
    vi.mocked(createUtsWidgetKey).mockReset();
    vi.mocked(createUtsWidgetKey).mockResolvedValue({
      key: 'widget-key',
      thumbprint: 'thumbprint',
    });
    vi.mocked(deleteUtsWidgetKey).mockReset();
    vi.mocked(deleteUtsWidgetKey).mockResolvedValue(undefined);
    vi.mocked(randomOAuthValue).mockReset();
    vi.mocked(randomOAuthValue).mockResolvedValue('random-value');
    vi.mocked(sha256Base64url).mockReset();
    vi.mocked(sha256Base64url).mockResolvedValue('challenge');
  });

  it('discards the widget signing key when sign-in preparation fails', async () => {
    vi.mocked(randomOAuthValue).mockRejectedValueOnce(new Error('random source unavailable'));

    await expect(
      completeNativeSignIn({ method: 'apple', idToken: 'id-token' }, undefined, signal)
    ).rejects.toThrow('random source unavailable');

    expect(deleteUtsWidgetKey).toHaveBeenCalledExactlyOnceWith('widget-key');
  });

  it('discards the widget signing key when the passkey proof is malformed', async () => {
    await expect(
      completeNativeSignIn({ method: 'passkey', response: { id: '' } }, undefined, signal)
    ).rejects.toMatchObject({ code: 'invalid_response' });

    expect(deleteUtsWidgetKey).toHaveBeenCalledExactlyOnceWith('widget-key');
  });

  it('discards the widget signing key when the platform challenge is missing', async () => {
    await expect(
      completeNativeSignIn({ method: 'apple', idToken: 'id-token' }, undefined, signal)
    ).rejects.toMatchObject({ code: 'invalid_request' });

    expect(deleteUtsWidgetKey).toHaveBeenCalledExactlyOnceWith('widget-key');
  });

  it('rejects a malformed token response and discards the widget signing key', async () => {
    native.fetch.mockResolvedValueOnce(jsonResponse({ code: 'short' }));
    const request = completeNativeSignIn(
      { method: 'email_otp', email: EMAIL, code: '123456' },
      undefined,
      signal
    );

    await expect(request).rejects.toBeInstanceOf(MobileUtsError);
    await expect(request).rejects.toMatchObject({ code: 'invalid_response' });

    expect(native.fetch).toHaveBeenCalledTimes(1);
    expect(deleteUtsWidgetKey).toHaveBeenCalledExactlyOnceWith('widget-key');
  });

  it('maps X-Kilo-Attestation-Refused on native email start to device_attestation_refused without reclassifying ordinary invalid_grant', async () => {
    native.attestation.mockResolvedValue({
      kind: 'other',
      attestation: { type: 'play_integrity', proof: 'token' },
    });
    native.fetch
      .mockResolvedValueOnce(jsonResponse(emailChallenge('A'.repeat(43), 'B'.repeat(43))))
      .mockResolvedValueOnce(
        Response.json(
          { error: 'invalid_grant', error_description: 'the device attestation was refused' },
          { status: 400, headers: { 'X-Kilo-Attestation-Refused': '1' } }
        )
      );
    await expect(startNativeEmailSignIn(EMAIL)).rejects.toMatchObject({
      code: 'device_attestation_refused',
    });

    native.fetch
      .mockResolvedValueOnce(jsonResponse(emailChallenge('C'.repeat(43), 'D'.repeat(43))))
      .mockResolvedValueOnce(refusal('invalid_grant'));
    await expect(startNativeEmailSignIn(EMAIL)).rejects.toMatchObject({
      code: 'invalid_grant',
    });
  });
});
