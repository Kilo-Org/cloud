import zaiCoding from './zai-coding';

const MODEL = { id: 'glm-5.4' };
const DEFAULT_API_URL = 'https://api.z.ai/api/coding/paas/v4';

async function resolvedApiUrl() {
  const upstream = await zaiCoding.resolveUpstream({
    credential: 'synthetic-key',
    model: MODEL,
    stream: false,
  });
  return upstream.apiUrl;
}

describe('Z.ai Coding Plan direct BYOK provider', () => {
  const original = {
    NODE_ENV: process.env.NODE_ENV,
    VERCEL: process.env.VERCEL,
    ZAI_CODING_API_URL: process.env.ZAI_CODING_API_URL,
  };

  afterEach(() => {
    for (const [name, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  it('sends requests to Z.ai by default', async () => {
    delete process.env.ZAI_CODING_API_URL;

    await expect(resolvedApiUrl()).resolves.toBe(DEFAULT_API_URL);
  });

  it('uses a local mock upstream in development', async () => {
    Object.assign(process.env, { NODE_ENV: 'development' });
    delete process.env.VERCEL;
    process.env.ZAI_CODING_API_URL = 'http://127.0.0.1:8799/';

    await expect(resolvedApiUrl()).resolves.toBe('http://127.0.0.1:8799');
  });

  it.each([
    ['production', { NODE_ENV: 'production', ZAI_CODING_API_URL: 'http://127.0.0.1:8799' }],
    [
      'Vercel',
      { NODE_ENV: 'development', VERCEL: '1', ZAI_CODING_API_URL: 'http://127.0.0.1:8799' },
    ],
    ['a non-HTTP URL', { NODE_ENV: 'development', ZAI_CODING_API_URL: 'ftp://example.com' }],
    ['an unparseable URL', { NODE_ENV: 'development', ZAI_CODING_API_URL: 'not a URL' }],
  ])('ignores the override in %s', async (_name, env) => {
    delete process.env.VERCEL;
    delete process.env.ZAI_CODING_API_URL;
    Object.assign(process.env, env);

    await expect(resolvedApiUrl()).resolves.toBe(DEFAULT_API_URL);
  });
});
