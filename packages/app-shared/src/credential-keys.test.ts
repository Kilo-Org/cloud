import { describe, expect, it } from 'vitest';
import {
  isCredentialKeyName,
  isCredentialToken,
  splitCredentialKeyTokens,
} from './credential-keys';

describe('credential-key policy', () => {
  it('splits separators, digits, and camelCase humps', () => {
    expect(splitCredentialKeyTokens('X-API-KEY')).toEqual(['x', 'api', 'key']);
    expect(splitCredentialKeyTokens('accessKeyId')).toEqual(['access', 'key', 'id']);
    expect(splitCredentialKeyTokens('db_pass2value')).toEqual(['db', 'pass', 'value']);
    expect(splitCredentialKeyTokens('XMLHttpRequest')).toEqual(['xml', 'http', 'request']);
    expect(splitCredentialKeyTokens('APIKey')).toEqual(['api', 'key']);
    expect(splitCredentialKeyTokens('HTTPSConnection')).toEqual(['https', 'connection']);
  });

  it.each([
    'password',
    'passwords',
    'passwordhash',
    'secretvalue',
    'tokenvalue',
    'cookievalue',
    'authorizationheader',
    'keyid',
    'MYSQLPASSWORD',
    'token',
    'mytoken',
    'customsecret',
    'userpassword',
    'dbpass',
    'pgpass',
    'mongopass',
    'oraclepass',
    'mysql_pwd',
    'db_pass',
    'privateKey',
    'x-functions-key',
    'dbpasswords',
    'usertokens',
    'customsecrets',
  ])('classifies %s as a credential key', key => {
    expect(isCredentialKeyName(key)).toBe(true);
  });

  it.each([
    'tokenizer',
    'tokenize',
    'tokenized',
    'tokenization',
    'keywords',
    'keyboard',
    'turnkey',
    'monkey',
    'hockey',
    'compass',
    'overpass',
    'passage',
    'passthrough',
    'bypassed',
    'trespasses',
  ])('keeps ordinary word %s unclassified', key => {
    expect(isCredentialKeyName(key)).toBe(false);
  });

  it('scans a pathologically long non-credential name in linear time', () => {
    const repeated = 'a' + 'key'.repeat(200_000);
    const started = Date.now();
    expect(isCredentialToken(repeated)).toBe(false);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('splits a long uppercase key in linear time', () => {
    const repeated = 'A'.repeat(200_000);
    const started = Date.now();
    expect(splitCredentialKeyTokens(repeated)).toEqual(['a'.repeat(200_000)]);
    expect(isCredentialKeyName(repeated)).toBe(false);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
