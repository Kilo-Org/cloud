import { describe, expect, it } from 'vitest';
import { PASSKEY_TRANSPORTS, passkeyAuthenticationResponseSchema } from './passkey-response';

const response = {
  clientDataJSON: 'client-data',
  authenticatorData: 'authenticator-data',
  signature: 'signature',
};

const assertion = {
  id: 'credential-1',
  rawId: 'credential-1',
  type: 'public-key',
  clientExtensionResults: {},
  response,
};

describe('PASSKEY_TRANSPORTS', () => {
  it('exports the canonical WebAuthn transport allowlist', () => {
    expect(PASSKEY_TRANSPORTS).toEqual([
      'ble',
      'hybrid',
      'internal',
      'nfc',
      'usb',
      'smart-card',
      'cable',
    ]);
  });
});

describe('passkeyAuthenticationResponseSchema', () => {
  it('normalizes null fields from the native bridge', () => {
    expect(
      passkeyAuthenticationResponseSchema.parse({
        id: 'credential-1',
        rawId: null,
        type: 'public-key',
        authenticatorAttachment: null,
        clientExtensionResults: null,
        response: { ...response, attestationObject: null, userHandle: null },
      })
    ).toStrictEqual(assertion);
  });

  it('fills omitted native fields and omits absent optional members', () => {
    expect(
      passkeyAuthenticationResponseSchema.parse({
        id: 'credential-1',
        type: 'public-key',
        response: { ...response, userHandle: undefined },
      })
    ).toStrictEqual(assertion);
  });

  it('keeps the fields a complete assertion carries', () => {
    expect(
      passkeyAuthenticationResponseSchema.parse({
        ...assertion,
        authenticatorAttachment: 'platform',
        clientExtensionResults: { credProps: { rk: true } },
        response: { ...response, userHandle: 'user-handle' },
      })
    ).toStrictEqual({
      ...assertion,
      authenticatorAttachment: 'platform',
      clientExtensionResults: { credProps: { rk: true } },
      response: { ...response, userHandle: 'user-handle' },
    });
  });

  it('drops an empty userHandle', () => {
    const parsed = passkeyAuthenticationResponseSchema.parse({
      ...assertion,
      response: { ...response, userHandle: '' },
    });
    expect(parsed.response).toStrictEqual(response);
  });

  it.each([
    ['a non-public-key type', { ...assertion, type: 'password' }],
    ['an unknown authenticator attachment', { ...assertion, authenticatorAttachment: 'roaming' }],
    ['an empty credential id', { ...assertion, id: '' }],
    ['an empty raw id', { ...assertion, rawId: '' }],
    ['an array of client extension results', { ...assertion, clientExtensionResults: [] }],
    ['an empty clientDataJSON', { ...assertion, response: { ...response, clientDataJSON: '' } }],
    [
      'an empty authenticatorData',
      { ...assertion, response: { ...response, authenticatorData: '' } },
    ],
    ['an empty signature', { ...assertion, response: { ...response, signature: '' } }],
  ])('rejects %s', (_label, value) => {
    expect(passkeyAuthenticationResponseSchema.safeParse(value).success).toBe(false);
  });
});
