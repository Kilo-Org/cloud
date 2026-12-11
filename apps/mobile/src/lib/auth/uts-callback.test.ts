import { describe, expect, it, vi } from 'vitest';

import { readMobileCallback } from './uts-callback';
import { MOBILE_UTS_REDIRECT } from './uts-config';

vi.mock('@/lib/config', () => ({ WEB_BASE_URL: 'http://localhost:3000' }));

const issuer = 'http://localhost:8800';
const state = 'pending-state';
const code = 'A'.repeat(43);
const parameters = new URLSearchParams({ state, iss: issuer, code }).toString();
const callback = `${MOBILE_UTS_REDIRECT}?${parameters}`;

describe('mobile UTS system-browser callback', () => {
  it('accepts the exact URI with one matching state and issuer', () => {
    expect(readMobileCallback(callback, state, issuer)).toEqual({ kind: 'code', code });
  });

  it.each([
    callback.replace(':/oauth', ':///oauth'),
    callback.replace('/callback?', '/callback/other?'),
    callback.replace('/oauth', '/%6fauth'),
    callback.replace(encodeURIComponent(issuer), encodeURIComponent(`${issuer}/`)),
    callback.replace(state, 'another-attempt'),
    callback.replace('&iss=', '&unknown='),
    `${callback}&state=${state}`,
    `${callback}&iss=${encodeURIComponent(issuer)}`,
    `${callback}&code=${code}`,
    `${callback}#fragment`,
    `${callback}&error=access_denied`,
  ])('rejects non-contract callback %s', url => {
    expect(readMobileCallback(url, state, issuer)).toBeNull();
  });

  it('distinguishes a valid issuer denial from an uncorrelated redirect', () => {
    const denied = `${MOBILE_UTS_REDIRECT}?${new URLSearchParams({
      state,
      iss: issuer,
      error: 'access_denied',
    }).toString()}`;
    expect(readMobileCallback(denied, state, issuer)).toEqual({ kind: 'refused' });
  });
});
