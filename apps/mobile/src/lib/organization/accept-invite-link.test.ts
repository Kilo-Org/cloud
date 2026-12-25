import { describe, expect, it } from 'vitest';

import { acceptInviteHrefForToken, parseAcceptInviteLink } from './accept-invite-link';

describe('parseAcceptInviteLink', () => {
  it.each([
    ['https://app.kilo.ai/users/accept-invite/token-1', '/(app)/accept-invite/token-1'],
    ['https://app.kilo.ai/users/accept-invite/token-1/', '/(app)/accept-invite/token-1'],
    ['kiloapp:///users/accept-invite/token-2', '/(app)/accept-invite/token-2'],
    ['kiloapp://users/accept-invite/token-3', '/(app)/accept-invite/token-3'],
    ['kiloapp://app.kilo.ai/users/accept-invite/token-4', '/(app)/accept-invite/token-4'],
    ['/users/accept-invite/token-5', '/(app)/accept-invite/token-5'],
    [
      'https://app.kilo.ai/users/accept-invite/token-6?source=email',
      '/(app)/accept-invite/token-6',
    ],
    ['/users/accept-invite/token-7#fragment', '/(app)/accept-invite/token-7'],
  ])('maps %s to the invitation route', (raw, expected) => {
    expect(parseAcceptInviteLink(raw)).toBe(expected);
  });

  it('decodes one opaque token segment and re-encodes it for the route', () => {
    expect(parseAcceptInviteLink('/users/accept-invite/token%2D1')).toBe(
      '/(app)/accept-invite/token-1'
    );
  });

  it.each([
    '/users/accept-invite/',
    '/users/accept-invite',
    '/users/accept-invite/token/extra',
    '/users/accept-invite/token%2Fextra',
    'kiloapp:///users/accept-invite/token/extra',
    'https://app.kilo.ai/users/accept-invite/a/b',
    'https://example.com/users/accept-invite/token',
    'http://app.kilo.ai/users/accept-invite/token',
    '/users/accept-invite/%E0%A4%A',
    '/users/accept-invite/token/extra?x=1',
    '/users/accept-invite/..',
    '/users/accept-invite/.',
    'https://app.kilo.ai/users/accept-invite/token/extra',
    '',
  ])('rejects invalid or multi-segment path %s', raw => {
    expect(parseAcceptInviteLink(raw)).toBeNull();
  });

  it('builds the route href for an explicit token', () => {
    expect(acceptInviteHrefForToken('invite-token')).toBe('/(app)/accept-invite/invite-token');
  });
});
