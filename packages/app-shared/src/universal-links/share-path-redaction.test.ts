import { describe, expect, it } from 'vitest';

import { redactSharePaths } from './share-path-redaction';

const ANALYTICS_PLACEHOLDERS = {
  shareToken: ':share_token',
  shareId: ':share_id',
} as const;

const CANARY_PLACEHOLDERS = {
  shareToken: '[redacted]',
  shareId: '[redacted]',
} as const;

describe('redactSharePaths', () => {
  it.each([
    ['/s/fake-token', '/s/:share_token'],
    ['/share/fake-id', '/share/:share_id'],
    ['/shared/fake-token', '/shared/:share_token'],
    ['kiloapp:///shared/fake-token', 'kiloapp:///shared/:share_token'],
    ['/(app)/shared/fake-token', '/(app)/shared/:share_token'],
    ['Navigation to shared/fake-token', 'Navigation to shared/:share_token'],
    ['https://app.kilo.ai/share/fake-id/view', 'https://app.kilo.ai/share/:share_id/view'],
  ])('redacts the credential in %s', (input, expected) => {
    expect(redactSharePaths(input, ANALYTICS_PLACEHOLDERS)).toBe(expected);
  });

  it.each([
    ['%2Fs%2Ffake-token', '%2Fs%2F:share_token'],
    ['%2fshare%2ffake-id', '%2fshare%2f:share_id'],
    ['%252Fshared%252Ffake-token', '%252Fshared%252F:share_token'],
    ['/%73hare/fake-id', '/%73hare/:share_id'],
    ['/%2573hared/fake-token', '/%2573hared/:share_token'],
    ['%252Fs%252Ffake-token', '%252Fs%252F:share_token'],
  ])('redacts encoded share paths in %s', (input, expected) => {
    expect(redactSharePaths(input, ANALYTICS_PLACEHOLDERS)).toBe(expected);
  });

  it.each([
    ['/s/fake-token?tab=usage', '/s/:share_token?tab=usage'],
    ['/s/fake-token#fragment', '/s/:share_token#fragment'],
    ['/s/fake-token&next=1', '/s/:share_token&next=1'],
    ['/s/fake-token next', '/s/:share_token next'],
    ['/s/fake-token"next', '/s/:share_token"next'],
    ["/s/fake-token'next", "/s/:share_token'next"],
    ['/s/fake-token%3Ftab=usage', '/s/:share_token%3Ftab=usage'],
    ['/s/fake-token%23fragment', '/s/:share_token%23fragment'],
    ['/s/fake-token%26next=1', '/s/:share_token%26next=1'],
    ['/s/fake-token%2Fnext', '/s/:share_token%2Fnext'],
    ['/s/fake-token%20next', '/s/:share_token%20next'],
    ['/s/fake-token%22next', '/s/:share_token%22next'],
    ['/s/fake-token%27next', '/s/:share_token%27next'],
  ])('stops at the boundary in %s', (input, expected) => {
    expect(redactSharePaths(input, ANALYTICS_PLACEHOLDERS)).toBe(expected);
  });

  it.each(['/sessions/secret', '/shares/secret', '/api/users/list', '/shared'])(
    'keeps non-share path %s unchanged',
    input => {
      expect(redactSharePaths(input, ANALYTICS_PLACEHOLDERS)).toBe(input);
    }
  );

  it('uses the caller placeholder format', () => {
    expect(
      redactSharePaths('/s/fake-token /share/fake-id /shared/fake-token', CANARY_PLACEHOLDERS)
    ).toBe('/s/[redacted] /share/[redacted] /shared/[redacted]');
  });
});
