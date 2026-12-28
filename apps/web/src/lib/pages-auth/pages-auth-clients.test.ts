import {
  isPagesAuthAudience,
  PAGES_AUTH_CALLBACK_PATH,
  pagesAuthCallbackAction,
} from './pages-auth-clients';

const PAGES_PROD = 'pages';
const PAGES_DEV = 'pages-dev';

describe('pages-auth-clients', () => {
  test.each([
    [PAGES_PROD, 'https://pages.kiloapps.io'],
    [PAGES_DEV, 'https://pages-dev.kiloapps.io'],
  ])('the %s deployment may sign people in at %s', (audience, expectedOrigin) => {
    expect(isPagesAuthAudience(audience)).toBe(true);
    const url = new URL(pagesAuthCallbackAction(audience) ?? 'invalid:');

    expect(url.origin).toBe(expectedOrigin);
    expect(url.pathname).toBe(PAGES_AUTH_CALLBACK_PATH);
    expect(url.search).toBe('');
  });

  test.each(['https://pages.kiloapps.io', 'Pages', 'pages ', 'kilo-api', 'kilo-gateway', ''])(
    'an audience that is not exactly a deployment is refused: %s',
    audience => {
      expect(isPagesAuthAudience(audience)).toBe(false);
      expect(pagesAuthCallbackAction(audience)).toBeNull();
    }
  );
});
