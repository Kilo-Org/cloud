import { afterEach, expect, it, jest } from '@jest/globals';
import { fetchVercelProviderLogos } from './vercel-provider-logos';
import { VERCEL_LOGO_BASE } from './vercel-logo-url';

afterEach(() => {
  jest.restoreAllMocks();
});

it('extracts only trusted provider logos across Flight script boundaries', async () => {
  const url = `${VERCEL_LOGO_BASE}rightnow.png?v=42`;
  const logoUrls = {
    runinfra: url,
    'display name': url,
    external: 'https://untrusted.invalid/logo.png',
    outside: `${VERCEL_LOGO_BASE}../other.png`,
    malformed: { url },
  };
  const record = `6a:${JSON.stringify(['$', 'component', null, { children: ['$', { logoUrls }] }])}\n`;
  const split = record.indexOf('rightnow') + 3;
  const html = [record.slice(0, split), record.slice(split)]
    .map(chunk => `<script>self.__next_f.push(${JSON.stringify([1, chunk])})</script>`)
    .join('');
  jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(html));
  await expect(fetchVercelProviderLogos()).resolves.toEqual(new Map([['runinfra', url]]));
});

it.each([
  new Response(null, { status: 503 }),
  new Response('<html>changed layout</html>'),
  new Response('<script>self.__next_f.push([1,invalid])</script>'),
])(
  'allows provider sync to continue when the catalog is unavailable or malformed (case %#)',
  async response => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(response);
    await expect(fetchVercelProviderLogos()).resolves.toEqual(new Map());
  }
);
