import { createRequire } from 'node:module';
import { describe, expect, jest, test } from '@jest/globals';
import React from 'react';
import type FinishSignOutPageType from './page';

// Jest compiles JSX with the classic runtime, which reads `React` from the global scope.
(globalThis as typeof globalThis & { React: typeof React }).React = React;

jest.mock('./FinishSignOutClient', () => ({
  FinishSignOutClient: ({ callbackUrl }: { callbackUrl: string }) =>
    React.createElement('div', { 'data-callback-url': callbackUrl }),
}));

// Jest compiles JSX with the classic runtime, so load the page after the global React shim is set.
const requireFromHere = createRequire(__filename);
const FinishSignOutPage = (requireFromHere('./page') as { default: typeof FinishSignOutPageType })
  .default;

async function renderPage(callbackPath: string | string[] | undefined): Promise<string> {
  const element = await FinishSignOutPage({
    searchParams: Promise.resolve({ callbackPath }),
  } as never);
  const client = (element as React.ReactElement<{ callbackUrl: string }>).props;
  return client.callbackUrl;
}

describe('FinishSignOutPage', () => {
  test.each([
    ['missing', undefined],
    ['empty', ''],
    ['repeated', ['/profile', '/settings']],
  ])('passes /users/sign_in when callbackPath is %s', async (_label, callbackPath) => {
    await expect(renderPage(callbackPath)).resolves.toBe('/users/sign_in');
  });

  test.each([
    'https://evil.example/profile',
    '//evil.example',
    'javascript:alert(1)',
    '/a/../api/x',
    '/API/x',
    '/api/auth/uts/end',
    '/a%2F..',
    '/profile#fragment',
    '/\\evil.example',
  ])('falls back to /users/sign_in for unsafe callbackPath %s', async callbackPath => {
    await expect(renderPage(callbackPath)).resolves.toBe('/users/sign_in');
  });

  test('unwraps /users/after-sign-in while preserving its query', async () => {
    await expect(renderPage('/users/after-sign-in?callbackPath=%2Fprofile')).resolves.toBe(
      '/users/sign_in?callbackPath=%2Fprofile'
    );
  });

  test('unwraps a bare /users/after-sign-in without adding a query', async () => {
    await expect(renderPage('/users/after-sign-in')).resolves.toBe('/users/sign_in');
  });

  test('wraps canonical page paths, including query strings and similar prefixes', async () => {
    await expect(renderPage('/profile?tab=1')).resolves.toBe(
      `/users/sign_in?callbackPath=${encodeURIComponent('/profile?tab=1')}`
    );
    await expect(renderPage('/users/after-sign-in/extra?x=1')).resolves.toBe(
      `/users/sign_in?callbackPath=${encodeURIComponent('/users/after-sign-in/extra?x=1')}`
    );
  });
});
