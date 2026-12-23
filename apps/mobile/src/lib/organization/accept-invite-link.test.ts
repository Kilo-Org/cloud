import { describe, expect, it } from 'vitest';

import { acceptInviteHref } from './accept-invite-link';

describe('acceptInviteHref', () => {
  it.each([
    ['https://app.kilo.ai/users/accept-invite/invite-token', '/(app)/accept-invite/invite-token'],
    ['https://app.kilo.ai/users/accept-invite/invite-token/', '/(app)/accept-invite/invite-token'],
    ['kiloapp:///users/accept-invite/invite-token', '/(app)/accept-invite/invite-token'],
    ['kiloapp://app.kilo.ai/users/accept-invite/invite-token', '/(app)/accept-invite/invite-token'],
    ['/users/accept-invite/invite-token', '/(app)/accept-invite/invite-token'],
    ['/users/accept-invite/invite-token/', '/(app)/accept-invite/invite-token'],
    ['kiloapp:///(app)/accept-invite/invite-token', '/(app)/accept-invite/invite-token'],
  ])('maps %s', (path, href) => {
    expect(acceptInviteHref(path)).toBe(href);
  });

  it('keeps a percent-encoded token as one route segment', () => {
    expect(acceptInviteHref('https://app.kilo.ai/users/accept-invite/tok%2Fen')).toBe(
      '/(app)/accept-invite/tok%2Fen'
    );
  });

  it('ignores query and fragment after the token', () => {
    expect(acceptInviteHref('https://app.kilo.ai/users/accept-invite/token?src=email#top')).toBe(
      '/(app)/accept-invite/token'
    );
  });

  it.each([
    '',
    'not a url',
    'https://example.com/users/accept-invite/token',
    'https://app.kilo.ai/users/accept-invite',
    'https://app.kilo.ai/users/accept-invite/',
    'https://app.kilo.ai/users/accept-invite/token/extra',
    'https://app.kilo.ai/organizations/org-1',
    'kiloapp:///users/accept-invite/%',
  ])('ignores %s', path => {
    expect(acceptInviteHref(path)).toBeNull();
  });
});
