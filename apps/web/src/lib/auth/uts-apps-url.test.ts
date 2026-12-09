import { describe, expect, it } from '@jest/globals';

import { utsConnectedAppsUrl } from './uts-apps-url';

describe('utsConnectedAppsUrl', () => {
  it('points at the production issuer apps page in production when UTS sessions are on', () => {
    expect(
      utsConnectedAppsUrl({
        UTS_BROWSER_SESSIONS: 'on',
        VERCEL: '1',
        VERCEL_ENV: 'production',
        VERCEL_TARGET_ENV: 'production',
      })
    ).toBe('https://uts.kiloapps.io/signin/apps');
  });

  it('points at the staging issuer apps page in staging when UTS sessions are on', () => {
    expect(
      utsConnectedAppsUrl({
        UTS_BROWSER_SESSIONS: 'on',
        VERCEL: '1',
        VERCEL_ENV: 'preview',
        VERCEL_TARGET_ENV: 'staging',
      })
    ).toBe('https://uts-staging.kiloapps.io/signin/apps');
  });

  it('points at the local issuer apps page outside Vercel when UTS sessions are on', () => {
    expect(utsConnectedAppsUrl({ UTS_BROWSER_SESSIONS: 'on' })).toBe(
      'http://localhost:8800/signin/apps'
    );
  });

  it('returns null when UTS browser sessions are off', () => {
    expect(
      utsConnectedAppsUrl({
        VERCEL: '1',
        VERCEL_ENV: 'production',
        VERCEL_TARGET_ENV: 'production',
      })
    ).toBeNull();
  });

  it('returns null in a non-staging preview, which no UTS environment serves', () => {
    expect(
      utsConnectedAppsUrl({
        UTS_BROWSER_SESSIONS: 'on',
        VERCEL: '1',
        VERCEL_ENV: 'preview',
        VERCEL_TARGET_ENV: 'preview',
      })
    ).toBeNull();
  });
});
