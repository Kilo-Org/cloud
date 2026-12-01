import { credentialSignInPath } from './AccountCredentialsCard';

test('a fresh setup goes through the server-bound selector, reauth keeps its own start', () => {
  expect(credentialSignInPath(false, null, '/profile')).toBe(
    '/api/auth/uts/cohort-start?callbackPath=%2Fprofile'
  );
  expect(credentialSignInPath(false, 'session-reference', '/profile')).toBe(
    '/api/auth/uts/cohort-start?callbackPath=%2Fprofile'
  );
  expect(credentialSignInPath(true, 'session-reference', '/profile')).toBe(
    '/api/auth/uts/start?callbackPath=%2Fprofile&reauth=session-reference'
  );
  expect(credentialSignInPath(true, null, '/profile')).toBe(
    '/api/auth/uts/cohort-start?callbackPath=%2Fprofile'
  );
  expect(credentialSignInPath(false, null, '/profile', '/api/auth/uts/start')).toBe(
    '/api/auth/uts/start?callbackPath=%2Fprofile'
  );
});
