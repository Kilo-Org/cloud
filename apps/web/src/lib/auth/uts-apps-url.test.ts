import { describe, expect, it } from '@jest/globals';

import { utsConnectedAppsUrl } from './uts-apps-url';

const production = { VERCEL: '1', VERCEL_ENV: 'production', VERCEL_TARGET_ENV: 'production' };
const local = {};

describe('utsConnectedAppsUrl', () => {
  it('points at the production issuer apps page in production', () => {
    expect(utsConnectedAppsUrl(undefined, production)).toBe('https://uts.kiloapps.io/signin/apps');
  });

  it('points at the local issuer apps page outside Vercel', () => {
    expect(utsConnectedAppsUrl(undefined, local)).toBe('http://localhost:8800/signin/apps');
  });

  it('binds the production apps page to the web account id', () => {
    expect(utsConnectedAppsUrl('user-123', production)).toBe(
      'https://uts.kiloapps.io/signin/apps?account=user-123'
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

  it('returns null for an unregistered production label', () => {
    expect(utsConnectedAppsUrl(undefined, { VERCEL: '1', VERCEL_ENV: 'production' })).toBeNull();
    expect(utsConnectedAppsUrl('user-123', { VERCEL: '1', VERCEL_ENV: 'production' })).toBeNull();
  });

  it('returns null in a preview or retired staging target, which no UTS environment serves', () => {
    for (const target of ['preview', 'staging']) {
      expect(
        utsConnectedAppsUrl(undefined, {
          VERCEL: '1',
          VERCEL_ENV: 'preview',
          VERCEL_TARGET_ENV: target,
        })
      ).toBeNull();
      expect(
        utsConnectedAppsUrl('user-123', {
          VERCEL: '1',
          VERCEL_ENV: 'preview',
          VERCEL_TARGET_ENV: target,
        })
      ).toBeNull();
    }
  });
});
