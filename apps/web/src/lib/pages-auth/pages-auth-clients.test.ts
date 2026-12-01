import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import {
  isPagesAuthClient,
  isPagesAuthAudience,
  PAGES_AUTH_CALLBACK_PATH,
  pagesAuthCallbackUrl,
} from './pages-auth-clients';

const PAGES = 'pages';
const PAGES_DEV = 'pages-dev';
const SECRET = 'p'.repeat(40);

beforeEach(() => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    PAGES_AUTH_SECRET: SECRET,
    PAGES_DEV_AUTH_SECRET: '',
  });
});

afterEach(() => jest.restoreAllMocks());

describe('pages-auth-clients', () => {
  test('a configured deployment may sign people in', async () => {
    await expect(isPagesAuthAudience(PAGES)).resolves.toBe(true);
  });

  test('a deployment without a secret may not', async () => {
    await expect(isPagesAuthAudience(PAGES_DEV)).resolves.toBe(false);
    await expect(isPagesAuthClient(PAGES_DEV, '')).resolves.toBe(false);
    await expect(isPagesAuthClient(PAGES_DEV, SECRET)).resolves.toBe(false);
    await expect(
      pagesAuthCallbackUrl(PAGES_DEV, { code: 'a.b', state: 'S'.repeat(43) })
    ).resolves.toBeNull();
  });

  test('uses the selected dev credential without changing the Pages production credential', async () => {
    const original = globalThis.__kilocodeServerSecretRead;
    const selected = 'd'.repeat(40);
    installServerSecretRead(
      Object.assign(
        async (name: string, env: string) => (name === 'PAGES_DEV_AUTH_SECRET' ? selected : env),
        { fromSts: (name: string) => name === 'PAGES_DEV_AUTH_SECRET' }
      )
    );
    try {
      await expect(isPagesAuthClient(PAGES_DEV, selected)).resolves.toBe(true);
      await expect(isPagesAuthClient(PAGES_DEV, SECRET)).resolves.toBe(false);
      await expect(isPagesAuthClient(PAGES, SECRET)).resolves.toBe(true);
    } finally {
      globalThis.__kilocodeServerSecretRead = original;
    }
  });

  test.each(['https://pages.kiloapps.io', 'Pages', 'pages ', 'kilo-api', 'kilo-gateway', ''])(
    'an audience that is not exactly a deployment is refused: %s',
    async audience => {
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
    await expect(isPagesAuthClient(PAGES, input)).resolves.toBe(allowed);
  });

  test('the callback is the fixed path on the deployment, with the code and state', async () => {
    const url = new URL(
      (await pagesAuthCallbackUrl(PAGES, { code: 'a.b', state: 'S'.repeat(43) })) ?? 'invalid:'
    );

    expect(url.origin).toBe('https://pages.kiloapps.io');
    expect(url.pathname).toBe(PAGES_AUTH_CALLBACK_PATH);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      code: 'a.b',
      state: 'S'.repeat(43),
    });
  });
});
