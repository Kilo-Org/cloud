import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { requiresUtsSignOutConfirmation } from './uts-sign-out-everywhere';

afterEach(() => {
  jest.restoreAllMocks();
});

describe('requiresUtsSignOutConfirmation', () => {
  it('keeps legacy NextAuth sign-out working on ordinary Vercel previews with UTS_BROWSER_SESSIONS=on', () => {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      VERCEL: '1',
      VERCEL_ENV: 'preview',
      VERCEL_TARGET_ENV: 'preview',
      UTS_BROWSER_SESSIONS: 'on',
      UTS_WEB_ACCOUNT_COPY: undefined,
      UTS_WEB_AUTHORITY_EVENTS: undefined,
    });
    expect(requiresUtsSignOutConfirmation()).toBe(false);
  });

  it('does not treat the retired staging label alone as a UTS copy to confirm', () => {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      VERCEL: '1',
      VERCEL_ENV: 'preview',
      VERCEL_TARGET_ENV: 'staging',
      UTS_BROWSER_SESSIONS: 'on',
      UTS_WEB_ACCOUNT_COPY: undefined,
      UTS_WEB_AUTHORITY_EVENTS: undefined,
    });
    expect(requiresUtsSignOutConfirmation()).toBe(false);
  });
});
