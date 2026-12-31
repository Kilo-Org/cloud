import { describe, expect, it } from 'vitest';

import {
  parseAuthorizationRedirect,
  remoteMcpOAuthClientSchema,
  remoteMcpOAuthTokensSchema,
} from './remote-mcp-oauth';

describe('remote MCP OAuth schemas', () => {
  it('keeps extra RFC fields and rejects empty strings', () => {
    expect(
      remoteMcpOAuthTokensSchema.parse({
        access_token: 'access',
        token_type: 'Bearer',
        extra_field: 'kept',
      })
    ).toEqual({ access_token: 'access', token_type: 'Bearer', extra_field: 'kept' });
    expect(
      remoteMcpOAuthTokensSchema.safeParse({ access_token: '', token_type: 'Bearer' }).success
    ).toBe(false);
    expect(remoteMcpOAuthClientSchema.safeParse({ client_id: '' }).success).toBe(false);
    expect(remoteMcpOAuthClientSchema.parse({ client_id: 'client', future_field: true })).toEqual({
      client_id: 'client',
      future_field: true,
    });
  });
});

describe('parseAuthorizationRedirect', () => {
  const base = 'https://app.example/redirect';

  it('validates state before OAuth errors and requires one non-empty code', () => {
    expect(parseAuthorizationRedirect(`${base}?code=c&state=s`, 's')).toBe('c');
    expect(() =>
      parseAuthorizationRedirect(`${base}?error=access_denied&state=wrong`, 's')
    ).toThrow(/state/iu);
    expect(() => parseAuthorizationRedirect(`${base}?code=c&state=`, '')).toThrow(/state/iu);
    expect(() => parseAuthorizationRedirect(`${base}?code=c&state=s&state=s`, 's')).toThrow(
      /state/iu
    );
    expect(() => parseAuthorizationRedirect(`${base}?state=s&code=`, 's')).toThrow(/code/iu);
    expect(() => parseAuthorizationRedirect(`${base}?state=s&code=a&code=b`, 's')).toThrow(
      /code/iu
    );
    expect(() => parseAuthorizationRedirect(`${base}?error=access_denied&state=s`, 's')).toThrow(
      /access_denied/u
    );
  });
});
