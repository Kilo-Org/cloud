import { afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';

import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  DEFAULT_ADMIN_RETURN_PATH,
  MAX_ADMIN_RETURN_PATH_LENGTH,
  safeAdminReturnPath,
} from '@kilocode/uts-contracts';
import type {
  buildUtsPasskeyStepUpUrl as BuildUtsPasskeyStepUpUrl,
  currentAdminReturnPath as CurrentAdminReturnPath,
  interpretStepUpStatus as InterpretStepUpStatus,
  UtsStepUpButton as UtsStepUpButtonComponent,
} from './UtsStepUpButton';
import { isUtsStepUpAdminPath } from './admin-return-path';

const mockQueryState: { current: Record<string, unknown> } = { current: {} };

let buildUtsPasskeyStepUpUrl: typeof BuildUtsPasskeyStepUpUrl;
let currentAdminReturnPath: typeof CurrentAdminReturnPath;
let interpretStepUpStatus: typeof InterpretStepUpStatus;
let UtsStepUpButton: typeof UtsStepUpButtonComponent;

beforeAll(async () => {
  const stepUpModule = await import('./UtsStepUpButton');
  buildUtsPasskeyStepUpUrl = stepUpModule.buildUtsPasskeyStepUpUrl;
  currentAdminReturnPath = stepUpModule.currentAdminReturnPath;
  interpretStepUpStatus = stepUpModule.interpretStepUpStatus;
  UtsStepUpButton = stepUpModule.UtsStepUpButton;
});

jest.mock('next/navigation', () => ({ usePathname: () => '/admin' }));
jest.mock('@tanstack/react-query', () => ({ useQuery: () => mockQueryState.current }));
jest.mock('@/lib/trpc/utils', () => ({
  useTRPC: () => ({
    stepUp: { getStatus: { queryOptions: () => ({ queryKey: ['step-up-status'] }) } },
  }),
}));
jest.mock('./StepUpSignInAgainButton', () => ({
  StepUpSignInAgainButton: (props: { revokeAllBrowsers?: boolean }) =>
    React.createElement(
      'button',
      { 'data-revoke-all-browsers': String(props?.revokeAllBrowsers ?? 'default') },
      'Sign out and sign in again'
    ),
  resolveStepUpCallbackPath: () => '/admin',
}));

const ISSUER = 'https://uts.kiloapps.io';

describe('buildUtsPasskeyStepUpUrl', () => {
  const SESSION_ID = '11111111-1111-4111-8111-111111111111';

  it('builds the issuer step-up URL for an admin path', () => {
    expect(buildUtsPasskeyStepUpUrl(ISSUER, '/admin/signing-keys')).toBe(
      `${ISSUER}/signin/passkey/step-up?return_to=%2Fadmin%2Fsigning-keys`
    );
  });

  it('binds the URL to the Web session when one is given', () => {
    expect(buildUtsPasskeyStepUpUrl(ISSUER, '/admin/signing-keys', SESSION_ID)).toBe(
      `${ISSUER}/signin/passkey/step-up?return_to=%2Fadmin%2Fsigning-keys&session_id=${SESSION_ID}`
    );
  });

  it('omits a malformed session id', () => {
    expect(buildUtsPasskeyStepUpUrl(ISSUER, '/admin', 'not-a-uuid')).toBe(
      `${ISSUER}/signin/passkey/step-up?return_to=%2Fadmin`
    );
  });

  it('falls back to /admin for anything that is not an admin path', () => {
    for (const path of [
      '/users/sign_in',
      'https://evil.test/admin',
      '/admin//evil.test',
      '/admin?next=//evil.test',
      '/admin#//evil.test',
      '/admin/../users',
      '/admin@evil.test',
      String.raw`/\evil.test/admin`,
      `/admin?pad=${'a'.repeat(MAX_ADMIN_RETURN_PATH_LENGTH)}`,
    ]) {
      expect(buildUtsPasskeyStepUpUrl(ISSUER, path)).toBe(
        `${ISSUER}/signin/passkey/step-up?return_to=%2Fadmin`
      );
    }
  });

  it('shares the admin return-path contract with UTS', () => {
    expect(DEFAULT_ADMIN_RETURN_PATH).toBe('/admin');
    expect(MAX_ADMIN_RETURN_PATH_LENGTH).toBe(2048);
    expect(safeAdminReturnPath('/admin?next=//evil.test')).toBeNull();
    expect(safeAdminReturnPath('/admin#//evil.test')).toBeNull();
    expect(safeAdminReturnPath(`${ISSUER}/admin?next=//evil.test`, ISSUER)).toBeNull();
    expect(safeAdminReturnPath(`${ISSUER}/admin#//evil.test`, ISSUER)).toBeNull();
    expect(safeAdminReturnPath(`${ISSUER}/admin/secrets`, ISSUER)).toBe('/admin/secrets');
    expect(safeAdminReturnPath(`${ISSUER}/admin/secrets`)).toBeNull();
    expect(safeAdminReturnPath('https://evil.test/admin', ISSUER)).toBeNull();
    expect(
      safeAdminReturnPath(`/admin?pad=${'a'.repeat(2048 - '/admin?pad='.length)}`)
    ).not.toBeNull();
    expect(safeAdminReturnPath(`/admin?pad=${'a'.repeat(2048)}`)).toBeNull();
  });
});

describe('isUtsStepUpAdminPath', () => {
  it('matches UTS-backed admin routes and their subpaths or queries', () => {
    for (const path of [
      '/admin/secrets',
      '/admin/secrets?tab=production',
      '/admin/secrets/',
      '/admin/secrets/nested',
      '/admin/secrets#confirm_code=abc',
      '/admin/read-proxy',
      '/admin/read-proxy?q=1',
      '/admin/read-proxy/',
      '/admin/read-proxy/nested',
      '/admin/signing-keys',
      '/admin/signing-keys?view=revoked',
      '/admin/signing-keys/',
      '/admin/signing-keys/nested',
    ]) {
      expect(isUtsStepUpAdminPath(path)).toBe(true);
    }
  });

  it('rejects ordinary admin routes, prefix collisions, dot-segment escapes, and unsafe paths', () => {
    for (const path of [
      '/admin',
      '/admin/users',
      '/admin/users/123',
      '/admin/organizations',
      '/admin/secrets-other',
      '/admin/read-proxy-v2',
      '/admin/signing-keys-other',
      '/admin/secrets/../users',
      '/admin/read-proxy/../users',
      'https://evil.test/admin/secrets',
      '/admin/secrets//evil',
      '/admin/secrets@evil',
      String.raw`/admin/secrets\evil`,
    ]) {
      expect(isUtsStepUpAdminPath(path)).toBe(false);
    }
  });
});

describe('interpretStepUpStatus', () => {
  it('treats an error as failed and unknown even with stale data', () => {
    expect(
      interpretStepUpStatus({
        isError: true,
        isSuccess: false,
        data: { unavailable: false, sessionBound: true, utsStepUp: null },
      })
    ).toEqual({
      statusKnown: false,
      statusFailed: true,
      unavailable: false,
      sessionUnbound: false,
      utsStepUp: null,
    });
  });

  it('suppresses the UTS redirect for unavailable and unbound sessions', () => {
    const utsStepUp = { issuer: ISSUER, sessionId: '11111111-1111-4111-8111-111111111111' };
    expect(
      interpretStepUpStatus({
        isSuccess: true,
        data: { unavailable: true, sessionBound: true, utsStepUp },
      }).utsStepUp
    ).toBeNull();
    expect(
      interpretStepUpStatus({
        isSuccess: true,
        data: { unavailable: false, sessionBound: false, utsStepUp },
      })
    ).toMatchObject({ statusKnown: true, sessionUnbound: true, utsStepUp: null });
  });
});

describe('UtsStepUpButton', () => {
  afterEach(() => {
    mockQueryState.current = {};
  });

  const renderButton = (props: { forceSignInAgain?: boolean } = {}) =>
    renderToStaticMarkup(React.createElement(UtsStepUpButton, props));

  it('offers a retry when status is unavailable with or without a UTS target', () => {
    for (const utsStepUp of [
      null,
      { issuer: ISSUER, sessionId: '11111111-1111-4111-8111-111111111111' },
    ]) {
      mockQueryState.current = {
        isSuccess: true,
        data: { unavailable: true, sessionBound: true, utsStepUp },
        isFetching: false,
      };
      const html = renderButton();
      expect(html).toContain('Retry status check');
      expect(html).toContain('Could not check verification status. Try again.');
      expect(html).not.toContain('Verify with passkey');
      expect(html).not.toContain('Sign out and sign in again');
    }
  });

  it('offers a retry on a failed status query', () => {
    mockQueryState.current = { isError: true, isFetching: false };
    const html = renderButton();
    expect(html).toContain('Retry status check');
    expect(html).toContain('Could not check verification status. Try again.');
  });

  it('signs in again with all browsers revoked for an unbound session and suppresses UTS redirect', () => {
    mockQueryState.current = {
      isSuccess: true,
      data: {
        unavailable: false,
        sessionBound: false,
        utsStepUp: { issuer: ISSUER, sessionId: '11111111-1111-4111-8111-111111111111' },
      },
      isFetching: false,
    };
    const html = renderButton();
    expect(html).toContain('Sign out and sign in again');
    expect(html).toContain('data-revoke-all-browsers="true"');
    expect(html).not.toContain('Verify with passkey');
  });

  it('keeps the explicit sign-in-again path without revoking other browsers', () => {
    const html = renderButton({ forceSignInAgain: true });
    expect(html).toContain('Sign out and sign in again');
    expect(html).toContain('data-revoke-all-browsers="false"');
  });
});

describe('currentAdminReturnPath', () => {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');

  afterEach(() => {
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
    else Reflect.deleteProperty(globalThis, 'window');
  });

  it('keeps the validated pathname when only the query string is rejected', () => {
    for (const search of [
      '?email=alice@example.com',
      '?source=https://example.test',
      '?next=//evil.test',
      `?pad=${'a'.repeat(2100)}`,
    ]) {
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: { location: { pathname: '/admin/secrets', search } },
      });
      expect(currentAdminReturnPath()).toBe('/admin/secrets');
    }
  });
});
