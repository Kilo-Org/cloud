import { describe, expect, it } from '@jest/globals';

import { utsConnectedAppsUrl } from './uts-apps-url';

const production = {
  UTS_BROWSER_SESSIONS: 'on',
  VERCEL: '1',
  VERCEL_ENV: 'production',
  VERCEL_TARGET_ENV: 'production',
};
const staging = {
  UTS_BROWSER_SESSIONS: 'on',
  VERCEL: '1',
  VERCEL_ENV: 'preview',
  VERCEL_TARGET_ENV: 'staging',
};
const local = { UTS_BROWSER_SESSIONS: 'on' };

describe('utsConnectedAppsUrl', () => {
  it('points at the production issuer apps page in production when UTS sessions are on', () => {
    expect(utsConnectedAppsUrl(undefined, production)).toBe('https://uts.kiloapps.io/signin/apps');
  });

  it('points at the staging issuer apps page in staging when UTS sessions are on', () => {
    expect(utsConnectedAppsUrl(undefined, staging)).toBe(
      'https://uts-staging.kiloapps.io/signin/apps'
    );
  });

  it('points at the local issuer apps page outside Vercel when UTS sessions are on', () => {
    expect(utsConnectedAppsUrl(undefined, local)).toBe('http://localhost:8800/signin/apps');
  });

  it('binds the production apps page to the web account id', () => {
    expect(utsConnectedAppsUrl('user-123', production)).toBe(
      'https://uts.kiloapps.io/signin/apps?account=user-123'
    );
  });

  it('binds the staging apps page to the web account id', () => {
    expect(utsConnectedAppsUrl('user-123', staging)).toBe(
      'https://uts-staging.kiloapps.io/signin/apps?account=user-123'
    );
  });

  it('binds the local apps page to the web account id', () => {
    expect(utsConnectedAppsUrl('user-123', local)).toBe(
      'http://localhost:8800/signin/apps?account=user-123'
    );
  });

  it('treats a blank account id as no account', () => {
    expect(utsConnectedAppsUrl('   ', production)).toBe('https://uts.kiloapps.io/signin/apps');
  });

  it('returns null when UTS browser sessions are off', () => {
    expect(
      utsConnectedAppsUrl(undefined, {
        VERCEL: '1',
        VERCEL_ENV: 'production',
        VERCEL_TARGET_ENV: 'production',
      })
    ).toBeNull();
    expect(
      utsConnectedAppsUrl('user-123', {
        VERCEL: '1',
        VERCEL_ENV: 'production',
        VERCEL_TARGET_ENV: 'production',
      })
    ).toBeNull();
  });

  it('returns null in a non-staging preview, which no UTS environment serves', () => {
    expect(
      utsConnectedAppsUrl(undefined, {
        UTS_BROWSER_SESSIONS: 'on',
        VERCEL: '1',
        VERCEL_ENV: 'preview',
        VERCEL_TARGET_ENV: 'preview',
      })
    ).toBeNull();
    expect(
      utsConnectedAppsUrl('user-123', {
        UTS_BROWSER_SESSIONS: 'on',
        VERCEL: '1',
        VERCEL_ENV: 'preview',
        VERCEL_TARGET_ENV: 'preview',
      })
    ).toBeNull();
  });
});
