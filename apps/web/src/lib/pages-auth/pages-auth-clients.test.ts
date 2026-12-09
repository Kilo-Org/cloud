import {
  isPagesAuthAudience,
  PAGES_AUTH_CALLBACK_PATH,
  pagesAuthCallbackUrl,
} from './pages-auth-clients';

const PAGES_DEV = 'pages-dev';

function setEnv(vars: { PAGES_AUTH_ACCEPT?: string }) {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    PAGES_AUTH_ACCEPT: '',
    ...vars,
  });
}

afterEach(() => jest.restoreAllMocks());

describe('pages-auth-clients', () => {
  test.each([
    ['unset', {}],
    ['legacy-and-sts', { PAGES_AUTH_ACCEPT: 'legacy-and-sts' }],
    ['sts-only', { PAGES_AUTH_ACCEPT: 'sts-only' }],
  ])('a deployment may sign people in under the %s mode', (_name, vars) => {
    setEnv(vars);
    expect(isPagesAuthAudience(PAGES_DEV)).toBe(true);
    expect(pagesAuthCallbackUrl(PAGES_DEV, { code: 'a.b', state: 'S'.repeat(43) })).not.toBeNull();
  });

  test('an unknown acceptance mode refuses the deployment and its callback', () => {
    setEnv({ PAGES_AUTH_ACCEPT: 'dual' });
    expect(isPagesAuthAudience(PAGES_DEV)).toBe(false);
    expect(pagesAuthCallbackUrl(PAGES_DEV, { code: 'a.b', state: 'S'.repeat(43) })).toBeNull();
  });

  test('the retired production audience is refused', () => {
    setEnv({});
    expect(isPagesAuthAudience('pages')).toBe(false);
    expect(pagesAuthCallbackUrl('pages', { code: 'a.b', state: 'S'.repeat(43) })).toBeNull();
  });

  test.each(['https://pages.kiloapps.io', 'Pages', 'pages ', 'kilo-api', 'kilo-gateway', ''])(
    'an audience that is not exactly a deployment is refused: %s',
    audience => {
      setEnv({});
      expect(isPagesAuthAudience(audience)).toBe(false);
      expect(pagesAuthCallbackUrl(audience, { code: 'a.b', state: 'S'.repeat(43) })).toBeNull();
    }
  );

  test('the callback is the fixed path on the deployment, with the code and state', () => {
    setEnv({});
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
