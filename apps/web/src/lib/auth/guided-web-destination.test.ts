import { safeGuidedWebDestination } from './guided-web-destination';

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
