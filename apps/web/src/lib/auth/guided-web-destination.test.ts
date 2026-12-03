import { safeGuidedWebDestination } from './guided-web-destination';
import { guidedLegacyReturn, guidedRefusalPath } from './guided-migration-config';

jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session-config', () => ({
  utsBrowserSessionServingEnvironment: () => 'development',
  utsBrowserSignInEnvironment: () =>
    process.env.UTS_BROWSER_SESSIONS === 'on' ? 'development' : null,
}));

it.each([
  'https://foreign.example.test/path',
  '//foreign.example.test/path',
  '/a/..//foreign.example.test',
  '/%2e%2e//foreign.example.test',
  '/users/move-account?result=failed',
])('refuses the guided destination %s', path => {
  expect(safeGuidedWebDestination(path)).toBeNull();
});

it('preserves the canonical same-origin path, query and fragment', () => {
  expect(safeGuidedWebDestination('/profile/../organizations/a?from=sign-in#billing')).toBe(
    '/organizations/a?from=sign-in#billing'
  );
});

it('keeps the validated pending flow in a direct or wrapped refusal', () => {
  jest.replaceProperty(process, 'env', { ...process.env, UTS_BROWSER_SESSIONS: 'on' });
  try {
    const flowId = 'e9ae92ef-14a1-43db-9eca-c39ac991e7fb';
    const direct = `/users/move-account?flow=${flowId}`;
    const wrapped = `/users/after-sign-in?${new URLSearchParams({ callbackPath: direct })}`;
    for (const callback of [direct, wrapped]) {
      const moving = guidedLegacyReturn(callback);
      expect(moving).not.toBeNull();
      expect(guidedRefusalPath('another-method', moving?.flowId)).toBe(
        `/users/move-account?result=another-method&flow=${flowId}`
      );
    }
    expect(guidedLegacyReturn(`${direct}&flow=${flowId}`)).toEqual({});
    expect(
      guidedLegacyReturn(
        `/users/after-sign-in?${new URLSearchParams({ callbackPath: `https://foreign.example.test${direct}` })}`
      )
    ).toBeNull();
  } finally {
    jest.restoreAllMocks();
  }
});
