import { describe, expect, test } from '@jest/globals';
import { parseDiscordOAuthCredentials } from './discord-oauth-credentials';

describe('parseDiscordOAuthCredentials', () => {
  test('pairs a plain secret with the env client id', () => {
    expect(parseDiscordOAuthCredentials('plain-secret', 'env-client')).toEqual({
      clientId: 'env-client',
      clientSecret: 'plain-secret',
    });
    expect(parseDiscordOAuthCredentials(undefined, undefined)).toEqual({
      clientId: '',
      clientSecret: '',
    });
  });

  test('takes both values from a JSON pair', () => {
    expect(
      parseDiscordOAuthCredentials(
        ' {"clientId":"1576007028156006440","clientSecret":"sec"} ',
        'env-client'
      )
    ).toEqual({ clientId: '1576007028156006440', clientSecret: 'sec' });
  });

  test.each([
    ['malformed JSON', '{"clientId":"1576007028156006440","clientSecret":"leaky-secret-value"'],
    ['a missing field', '{"clientSecret":"leaky-secret-value"}'],
    ['a blank field', '{"clientId":" ","clientSecret":"leaky-secret-value"}'],
  ])('fails closed on %s without quoting the value', (_case, secretValue) => {
    let error: unknown;
    try {
      parseDiscordOAuthCredentials(secretValue, 'env-client');
    } catch (caught) {
      error = caught;
    }
    if (!(error instanceof Error)) throw new Error('expected an Error');
    expect(error.message).toMatch(/DISCORD_OAUTH_CLIENT_SECRET/);
    expect(error.message).not.toContain('leaky-secret-value');
    expect(error.cause).toBeUndefined();
  });
});
