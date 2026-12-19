import { describe, expect, it } from 'vitest';
import { isCredentialKeyName, splitCredentialKeyTokens } from './credential-keys';

describe('credential-key classification', () => {
  it('splits separators, digits, and camelCase humps', () => {
    expect(splitCredentialKeyTokens('accessKeyId')).toEqual(['access', 'key', 'id']);
    expect(splitCredentialKeyTokens('MYSQL_PASSWORD')).toEqual(['mysql', 'password']);
    expect(splitCredentialKeyTokens('x-api2-key')).toEqual(['x', 'api', 'key']);
  });

  it.each([
    'key',
    'private_key',
    'privateKey',
    'accessKeyId',
    'x-functions-key',
    'apiKey',
    'secret',
    'password',
    'authorization',
    'keyid',
    'passkey',
    'passphrase',
    'pwd',
    'passwordhash',
    'secretvalue',
    'tokenvalue',
    'tokenhash',
    'passcode',
    'passcodes',
    'tokenvalues',
    'mytokens',
    'secretvalues',
    'cookievalue',
    'authorizationheader',
    'mytoken',
    'mysqlpassword',
    'MYSQLPASSWORD',
    'dbpass',
    'pgpass',
    'mongopass',
    'oraclepass',
    'mysqlpwd',
    'redis_passphrase',
  ])('classifies %s as a credential key', key => {
    expect(isCredentialKeyName(key)).toBe(true);
  });

  it.each([
    'tokenizer',
    'keywords',
    'keyboard',
    'secretary',
    'secretion',
    'secretive',
    'passage',
    'passthrough',
    'turnkey',
    'monkey',
    'compass',
    'overpass',
    'bypassed',
    'trespasses',
    'order',
    'zdr',
  ])('leaves ordinary key %s unredacted', key => {
    expect(isCredentialKeyName(key)).toBe(false);
  });

  it('stays linear on a pathologically long property name', () => {
    const name = 'a' + 'key'.repeat(200_000);
    const started = Date.now();
    expect(isCredentialKeyName(name)).toBe(false);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
