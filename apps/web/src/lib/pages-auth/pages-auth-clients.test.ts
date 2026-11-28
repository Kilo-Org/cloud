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

describe('pages-auth-clients', () => {
  beforeEach(() => {
    // Production is configured; the dev deployment has no secret.
    process.env.PAGES_AUTH_SECRET = SECRET;
    process.env.PAGES_DEV_AUTH_SECRET = '';
  });

  afterEach(() => {
    globalThis.__kilocodeServerSecretRead = undefined;
  });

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

  test('only the configured secret proves a deployment', async () => {
    await expect(isPagesAuthClient(PAGES, SECRET)).resolves.toBe(true);
    await expect(isPagesAuthClient(PAGES, null)).resolves.toBe(false);
    await expect(isPagesAuthClient(PAGES, '')).resolves.toBe(false);
    await expect(isPagesAuthClient(PAGES, 'p'.repeat(39))).resolves.toBe(false);
    await expect(isPagesAuthClient(PAGES, 'p'.repeat(41))).resolves.toBe(false);
    await expect(isPagesAuthClient(PAGES, 'q'.repeat(40))).resolves.toBe(false);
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

  test('reads only the named deployment secret, per request, as optional', async () => {
    const read = jest.fn(async (name: string, _optional: boolean) =>
      name === 'PAGES_AUTH_SECRET' ? 'r'.repeat(40) : ''
    );
    installServerSecretRead(read);

    await expect(isPagesAuthClient(PAGES, 'r'.repeat(40))).resolves.toBe(true);
    await expect(isPagesAuthClient(PAGES, SECRET)).resolves.toBe(false);
    await expect(isPagesAuthAudience('kilo-api')).resolves.toBe(false);
    expect(read.mock.calls).toEqual([
      ['PAGES_AUTH_SECRET', true],
      ['PAGES_AUTH_SECRET', true],
    ]);
  });

  test('fails closed when the installed read rejects', async () => {
    installServerSecretRead(async () => {
      throw new Error('STS unavailable');
    });

    await expect(isPagesAuthClient(PAGES, SECRET)).rejects.toThrow('STS unavailable');
  });
});
