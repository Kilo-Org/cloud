import {
  isPagesAuthClient,
  isPagesAuthAudience,
  PAGES_AUTH_CALLBACK_PATH,
  pagesAuthCallbackUrl,
} from './pages-auth-clients';

const PAGES_DEV = 'pages-dev';
const SECRET = 'p'.repeat(40);

function setEnv(vars: { PAGES_AUTH_SECRET?: string; PAGES_DEV_AUTH_SECRET?: string }) {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    PAGES_AUTH_SECRET: '',
    PAGES_DEV_AUTH_SECRET: '',
    ...vars,
  });
}

afterEach(() => jest.restoreAllMocks());

describe('pages-auth-clients', () => {
  test('a configured deployment may sign people in', async () => {
    setEnv({ PAGES_DEV_AUTH_SECRET: SECRET });
    await expect(isPagesAuthAudience(PAGES_DEV)).resolves.toBe(true);
  });

  test('a deployment without a secret may not', async () => {
    setEnv({});
    await expect(isPagesAuthAudience(PAGES_DEV)).resolves.toBe(false);
    await expect(isPagesAuthClient(PAGES_DEV, '')).resolves.toBe(false);
    await expect(isPagesAuthClient(PAGES_DEV, SECRET)).resolves.toBe(false);
    await expect(
      pagesAuthCallbackUrl(PAGES_DEV, { code: 'a.b', state: 'S'.repeat(43) })
    ).resolves.toBeNull();
  });

  test('the retired production audience is refused even when its secret is configured', async () => {
    setEnv({ PAGES_AUTH_SECRET: SECRET, PAGES_DEV_AUTH_SECRET: SECRET });
    await expect(isPagesAuthAudience('pages')).resolves.toBe(false);
    await expect(isPagesAuthClient('pages', SECRET)).resolves.toBe(false);
  });

  test.each(['https://pages.kiloapps.io', 'Pages', 'pages ', 'kilo-api', 'kilo-gateway', ''])(
    'an audience that is not exactly a deployment is refused: %s',
    async audience => {
      setEnv({ PAGES_DEV_AUTH_SECRET: SECRET });
      await expect(isPagesAuthAudience(audience)).resolves.toBe(false);
      await expect(isPagesAuthClient(audience, SECRET)).resolves.toBe(false);
      await expect(
        pagesAuthCallbackUrl(audience, { code: 'a.b', state: 'S'.repeat(43) })
      ).resolves.toBeNull();
    }
  );

  test.each([
    [SECRET, true],
    [null, false],
    ['', false],
    ['p'.repeat(39), false],
    ['p'.repeat(41), false],
    ['q'.repeat(40), false],
  ] as const)('requires the exact configured client credential', async (input, allowed) => {
    setEnv({ PAGES_DEV_AUTH_SECRET: SECRET });
    await expect(isPagesAuthClient(PAGES_DEV, input)).resolves.toBe(allowed);
  });

  test('the callback is the fixed path on the deployment, with the code and state', async () => {
    setEnv({ PAGES_DEV_AUTH_SECRET: SECRET });
    const url = new URL(
      (await pagesAuthCallbackUrl(PAGES_DEV, { code: 'a.b', state: 'S'.repeat(43) })) ?? 'invalid:'
    );

    expect(url.origin).toBe('https://pages-dev.kiloapps.io');
    expect(url.pathname).toBe(PAGES_AUTH_CALLBACK_PATH);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      code: 'a.b',
      state: 'S'.repeat(43),
    });
  });
});
