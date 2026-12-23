import {
  isPagesAuthAudience,
  PAGES_AUTH_CALLBACK_PATH,
  pagesAuthCallbackUrl,
} from './pages-auth-clients';

const PAGES_PROD = 'pages';
const PAGES_DEV = 'pages-dev';

describe('pages-auth-clients', () => {
  test.each([
    [PAGES_PROD, 'https://pages.kiloapps.io'],
    [PAGES_DEV, 'https://pages-dev.kiloapps.io'],
  ])('the %s deployment may sign people in at %s', (audience, expectedOrigin) => {
    expect(isPagesAuthAudience(audience)).toBe(true);
    const url = new URL(
      pagesAuthCallbackUrl(audience, { code: 'a.b', state: 'S'.repeat(43) }) ?? 'invalid:'
    );

    expect(url.origin).toBe(expectedOrigin);
    expect(url.pathname).toBe(PAGES_AUTH_CALLBACK_PATH);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      code: 'a.b',
      state: 'S'.repeat(43),
    });
  });

  test.each(['https://pages.kiloapps.io', 'Pages', 'pages ', 'kilo-api', 'kilo-gateway', ''])(
    'an audience that is not exactly a deployment is refused: %s',
    audience => {
      expect(isPagesAuthAudience(audience)).toBe(false);
      expect(pagesAuthCallbackUrl(audience, { code: 'a.b', state: 'S'.repeat(43) })).toBeNull();
    }
  );
});
