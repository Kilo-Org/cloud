import { afterEach, describe, expect, it, jest } from '@jest/globals';
import {
  logByokCredentialFailure,
  resolveByokKiloCreditsFallback,
} from '@kilocode/web-shared/lib/ai-gateway/byok/kilo-credits-fallback';

describe('resolveByokKiloCreditsFallback', () => {
  describe('for an organization', () => {
    it.each([
      ['unset settings', undefined],
      ['settings without the value', {}],
      ['settings with the value unset', { byok_kilo_credits_fallback: undefined }],
    ])('defaults to off with %s', (_label, settings) => {
      expect(resolveByokKiloCreditsFallback({ kind: 'organization', settings })).toBe(false);
    });

    it.each([true, false])('uses the stored value %s', value => {
      expect(
        resolveByokKiloCreditsFallback({
          kind: 'organization',
          settings: { byok_kilo_credits_fallback: value },
        })
      ).toBe(value);
    });
  });

  describe('for a user', () => {
    it.each([true, false])('uses the user value %s', value => {
      expect(
        resolveByokKiloCreditsFallback({
          kind: 'user',
          user: { byok_kilo_credits_fallback: value },
        })
      ).toBe(value);
    });
  });
});

describe('logByokCredentialFailure', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  function credentialFailureEvents(warn: { mock: { calls: unknown[][] } }) {
    return warn.mock.calls
      .map(([line]) => line)
      .filter(
        (line): line is string =>
          typeof line === 'string' && line.includes('gateway_byok_credential_failed')
      )
      .map(line => JSON.parse(line) as Record<string, unknown>);
  }

  it('logs the first credential failure with its route and reason', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    logByokCredentialFailure([
      { route: 'chatgpt', reason: 'refresh-failed' },
      { route: 'byok-key', reason: 'unreadable-credential' },
    ]);

    expect(credentialFailureEvents(warn)).toEqual([
      { event: 'gateway_byok_credential_failed', route: 'chatgpt', reason: 'refresh-failed' },
    ]);
  });

  it('stays silent for configuration-shaped reasons and for no reasons', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    logByokCredentialFailure([
      { route: 'byok-key', reason: 'provider-settings' },
      { route: 'byok-key', reason: 'unsupported-api-kind' },
      { route: 'chatgpt', reason: 'not-connected' },
      { route: 'chatgpt', reason: 'connector-gone' },
      { route: 'claude-billing', reason: 'reconnect' },
    ]);
    logByokCredentialFailure([]);

    expect(credentialFailureEvents(warn)).toEqual([]);
  });
});
