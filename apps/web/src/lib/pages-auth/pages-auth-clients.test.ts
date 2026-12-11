import {
  isPagesAuthAudience,
  PAGES_AUTH_CALLBACK_PATH,
  pagesAuthCallbackUrl,
} from './pages-auth-clients';

const PAGES_DEV = 'pages-dev';

describe('pages-auth-clients', () => {
  test('the Pages dev deployment may sign people in', () => {
    expect(isPagesAuthAudience(PAGES_DEV)).toBe(true);
    expect(pagesAuthCallbackUrl(PAGES_DEV, { code: 'a.b', state: 'S'.repeat(43) })).not.toBeNull();
  });

  test('the retired production audience is refused', () => {
    expect(isPagesAuthAudience('pages')).toBe(false);
    expect(pagesAuthCallbackUrl('pages', { code: 'a.b', state: 'S'.repeat(43) })).toBeNull();
  });

  test.each(['https://pages.kiloapps.io', 'Pages', 'pages ', 'kilo-api', 'kilo-gateway', ''])(
    'an audience that is not exactly a deployment is refused: %s',
    audience => {
      expect(isPagesAuthAudience(audience)).toBe(false);
      expect(pagesAuthCallbackUrl(audience, { code: 'a.b', state: 'S'.repeat(43) })).toBeNull();
    }
  );

  test('the callback is the fixed path on the deployment, with the code and state', () => {
    const url = new URL(
      pagesAuthCallbackUrl(PAGES_DEV, { code: 'a.b', state: 'S'.repeat(43) }) ?? 'invalid:'
    );

    expect(url.origin).toBe('https://pages-dev.kiloapps.io');
    expect(url.pathname).toBe(PAGES_AUTH_CALLBACK_PATH);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      code: 'a.b',
      state: 'S'.repeat(43),
    });
  });
});
