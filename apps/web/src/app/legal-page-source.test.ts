import { afterEach, describe, expect, jest, test } from '@jest/globals';

import {
  createLegalPageSource,
  extractLegalMainHtml,
  invalidateLegalMainHtmlCache,
  LEGAL_MAIN_HTML_CACHE_MAX_ENTRIES,
  LEGAL_SOURCE_REVALIDATE_SECONDS,
  loadLegalMainHtml,
} from './legal-page-source';

const MISSING_MESSAGE = 'Could not find terms content.';

function extractMain(body: string): string {
  return extractLegalMainHtml({
    html: `<html><body><main>${body}</main></body></html>`,
    sourceUrl: 'https://kilo.ai/terms',
    missingMessage: MISSING_MESSAGE,
  });
}

const DROPPED_MARKUP_CASES: Array<[label: string, markup: string, expected: string]> = [
  ['a handler separated by a slash', '<svg/onload=alert(1)></svg>', ''],
  ['a handler on an unknown element', '<svg/onload=alert(document.cookie)>text</svg>', 'text'],
  ['an event handler attribute', `<h1 onclick="alert('xss')">Title</h1>`, '<h1>Title</h1>'],
  [
    'an image error handler',
    `<img src="/logo.png" onerror="alert('xss')">`,
    '<img src="https://kilo.ai/logo.png" />',
  ],
  ['a script element with a closing tag', `<script>alert('xss')</script>`, ''],
  ['a script element without a closing tag', `<script src="https://example.com/x.js">`, ''],
  ['an iframe element', `<iframe src="https://example.com"></iframe>`, ''],
  ['an object element', '<object data="https://example.com"></object>', ''],
  ['an embed element', '<embed src="https://example.com">', ''],
  ['a form element', '<form action="/x"><input name="y"></form>', ''],
  ['a base element', '<base href="https://evil.example/">', ''],
  [
    'a meta refresh element',
    '<meta http-equiv="refresh" content="0;url=https://evil.example">',
    '',
  ],
  ['a style element', '<style>body{background:url(/x)}</style>', ''],
  ['a javascript: link', `<a href="javascript:alert(1)">click</a>`, '<a>click</a>'],
  ['a mixed-case javascript: link', `<a href="JaVaScRiPt:alert(1)">click</a>`, '<a>click</a>'],
  [
    'a tab-obfuscated javascript: link',
    '<a href="java\tscript:alert(1)">click</a>',
    '<a>click</a>',
  ],
  [
    // The reference decodes only after the target resolves, so the link is now
    // an absolute kilo.ai URL: a non-legal destination, keeping its words alone.
    'an entity-encoded javascript: link',
    `<a href="&#106;avascript:alert(1)">click</a>`,
    '<span>click</span>',
  ],
  [
    'a data: link',
    '<a href="data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==">click</a>',
    '<a>click</a>',
  ],
  ['a data: image source', '<img src="data:image/svg+xml,<svg onload=alert(1)>">', '<img />'],
  ['a protocol-relative link', '<a href="//evil.example/x">click</a>', '<a>click</a>'],
  [
    'a source-only class attribute',
    '<div class="wrapper"><p>Body</p></div>',
    '<div><p>Body</p></div>',
  ],
  ['a source-only style attribute', '<p style="color:red">Body</p>', '<p>Body</p>'],
  ['a source-only data attribute', '<p data-sentry-component="Legal">Body</p>', '<p>Body</p>'],
];

describe('extractLegalMainHtml', () => {
  test('throws when the document has no main element', () => {
    expect(() =>
      extractLegalMainHtml({
        html: '<html><body><p>No main</p></body></html>',
        sourceUrl: 'https://kilo.ai/terms',
        missingMessage: MISSING_MESSAGE,
      })
    ).toThrow(MISSING_MESSAGE);
  });

  test('throws when only active markup remains', () => {
    expect(() =>
      extractMain('<script>alert(1)</script><iframe src="https://example.com"></iframe>')
    ).toThrow(MISSING_MESSAGE);
  });

  test.each(DROPPED_MARKUP_CASES)('drops %s', (_label, markup, expected) => {
    expect(extractMain(`<p>Body</p>${markup}`)).toBe(`<p>Body</p>${expected}`);
  });

  test('keeps ordinary legal content and source-only attributes stay out', () => {
    const result = extractMain(`
      <div class="wrapper" style="color:red" data-sentry-component="Legal">
        <h1 id="terms">Terms of Service</h1>
        <p>Read the <a href="https://support.example.com/support" target="_blank" rel="noreferrer noopener">support policy</a>.</p>
        <p>Text with <strong>bold</strong>, <em>emphasis</em>, <code>code</code> and <sup>1</sup>.</p>
        <ul><li>One</li><li>Two</li></ul>
        <ol start="3"><li>Three</li></ol>
        <blockquote>Quoted terms</blockquote>
        <table><thead><tr><th scope="col">A</th></tr></thead><tbody><tr><td colspan="2">B</td></tr></tbody></table>
        <img src="/logo.png" alt="Logo">
      </div>
    `);

    expect(result).toContain('<h1 id="terms">Terms of Service</h1>');
    expect(result).toContain('href="https://support.example.com/support"');
    expect(result).toContain('target="_blank"');
    expect(result).toContain('rel="noreferrer noopener"');
    expect(result).toContain('<strong>bold</strong>');
    expect(result).toContain('<em>emphasis</em>');
    expect(result).toContain('<code>code</code>');
    expect(result).toContain('<sup>1</sup>');
    expect(result).toContain('<ul><li>One</li><li>Two</li></ul>');
    expect(result).toContain('<ol start="3"><li>Three</li></ol>');
    expect(result).toContain('<blockquote>Quoted terms</blockquote>');
    expect(result).toContain('<th scope="col">A</th>');
    expect(result).toContain('<td colspan="2">B</td>');
    expect(result).toContain('<img src="https://kilo.ai/logo.png" alt="Logo" />');
    expect(result).not.toContain('class=');
    expect(result).not.toContain('style=');
    expect(result).not.toContain('data-sentry');
  });

  test('absolutizes a relative target that carries a query string', () => {
    expect(extractMain('<img src="/logo.png?w=800&amp;q=75" alt="Logo">')).toBe(
      '<img src="https://kilo.ai/logo.png?w=800&amp;q=75" alt="Logo" />'
    );
  });

  test('keeps entity text readable', () => {
    expect(extractMain('<p>a &amp; b &lt;tag&gt;</p>')).toBe('<p>a &amp; b &lt;tag&gt;</p>');
  });

  test('pairs new-tab links with the site-wide rel convention', () => {
    expect(extractMain('<a href="https://support.example.com/x" target="_blank">one</a>')).toBe(
      '<a href="https://support.example.com/x" target="_blank" rel="noopener noreferrer">one</a>'
    );
    expect(
      extractMain('<a href="https://support.example.com/y" target="_blank" rel="nofollow">two</a>')
    ).toBe(
      '<a href="https://support.example.com/y" target="_blank" rel="nofollow noopener noreferrer">two</a>'
    );
    expect(extractMain('<a href="mailto:hi@kilo.ai">three</a>')).toBe(
      '<a href="mailto:hi@kilo.ai">three</a>'
    );
    expect(extractMain('<a href="https://support.example.com/w" target="_BLANK">four</a>')).toBe(
      '<a href="https://support.example.com/w" target="_BLANK" rel="noopener noreferrer">four</a>'
    );
  });

  test('keeps only the legal kilo.ai destinations as links', () => {
    expect(extractMain('<a href="/terms">terms</a>')).toBe(
      '<a href="https://kilo.ai/terms">terms</a>'
    );
    expect(extractMain('<a href="/privacy/apps">apps</a>')).toBe(
      '<a href="https://kilo.ai/privacy/apps">apps</a>'
    );
    expect(extractMain('<a href="mailto:hi@kilo.ai">email</a>')).toBe(
      '<a href="mailto:hi@kilo.ai">email</a>'
    );
  });

  test.each([
    ['the pricing page', '<a href="/pricing">pricing</a>', '<span>pricing</span>'],
    ['a plans page', '<a href="/plans">plans</a>', '<span>plans</span>'],
    ['a marketing page', '<a href="/features">features</a>', '<span>features</span>'],
    [
      'an absolute marketing link',
      '<a href="https://kilo.ai/pricing">pricing</a>',
      '<span>pricing</span>',
    ],
    ['a relative marketing link', '<a href="pricing">pricing</a>', '<span>pricing</span>'],
    [
      'a relative marketing link with a query string',
      '<a href="/pricing?plan=pro&amp;ref=app">pricing</a>',
      '<span>pricing</span>',
    ],
    [
      'a copied pricing URL',
      '<a href="https://kilo.ai/pricing?plan=pro">pricing</a>',
      '<span>pricing</span>',
    ],
    [
      'a legal page from another host that is not kilo.ai',
      '<a href="https://www.anaconda.com/legal/terms/terms-of-service">terms</a>',
      '<a href="https://www.anaconda.com/legal/terms/terms-of-service">terms</a>',
    ],
  ])('strips the destination of %s but keeps its words', (_label, markup, expected) => {
    expect(extractMain(markup)).toBe(expected);
  });
});

describe('loadLegalMainHtml', () => {
  const originalFetch = global.fetch;
  const sourceUrl = 'https://kilo.ai/terms';
  const html = '<main><p>Body</p></main>';

  function okResponse(body = html): Response {
    return { ok: true, status: 200, text: async () => body } as Response;
  }

  afterEach(() => {
    invalidateLegalMainHtmlCache();
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  test('reuses the sanitized result without re-fetching or re-extracting', async () => {
    global.fetch = jest.fn(async () => okResponse());
    const extract = jest.fn((source: string) => source);

    const first = await loadLegalMainHtml({ sourceUrl, extract });
    const second = await loadLegalMainHtml({ sourceUrl, extract });

    expect(first).toBe(html);
    expect(second).toBe(html);
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(extract).toHaveBeenCalledTimes(1);
  });

  test('treats a different extractor for the same URL as a separate entry', async () => {
    global.fetch = jest.fn(async () => okResponse());
    const extractA = jest.fn((source: string) => `A:${source}`);
    const extractB = jest.fn((source: string) => `B:${source}`);

    await expect(loadLegalMainHtml({ sourceUrl, extract: extractA })).resolves.toBe(`A:${html}`);
    await expect(loadLegalMainHtml({ sourceUrl, extract: extractA })).resolves.toBe(`A:${html}`);
    await expect(loadLegalMainHtml({ sourceUrl, extract: extractB })).resolves.toBe(`B:${html}`);

    expect(extractA).toHaveBeenCalledTimes(1);
    expect(extractB).toHaveBeenCalledTimes(1);
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });

  test('expires cached entries after the source revalidation window', async () => {
    let now = 1000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    global.fetch = jest.fn(async () => okResponse());
    const extract = jest.fn((source: string) => source);
    const ttlMs = LEGAL_SOURCE_REVALIDATE_SECONDS * 1000;

    await loadLegalMainHtml({ sourceUrl, extract });
    now += ttlMs - 1;
    await loadLegalMainHtml({ sourceUrl, extract });
    expect(global.fetch).toHaveBeenCalledTimes(1);

    now += 1;
    await loadLegalMainHtml({ sourceUrl, extract });
    expect(global.fetch).toHaveBeenCalledTimes(2);
    expect(extract).toHaveBeenCalledTimes(2);
  });

  test('evicts the least recently used entry once the cache is full', async () => {
    global.fetch = jest.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      return okResponse(`<main>${url}</main>`);
    });
    const extract = (source: string) => source;
    const load = (index: number) =>
      loadLegalMainHtml({ sourceUrl: `https://kilo.ai/legal/${index}`, extract });

    for (let index = 0; index < LEGAL_MAIN_HTML_CACHE_MAX_ENTRIES; index += 1) {
      await load(index);
    }
    expect(global.fetch).toHaveBeenCalledTimes(LEGAL_MAIN_HTML_CACHE_MAX_ENTRIES);

    await load(0);
    expect(global.fetch).toHaveBeenCalledTimes(LEGAL_MAIN_HTML_CACHE_MAX_ENTRIES);

    await load(LEGAL_MAIN_HTML_CACHE_MAX_ENTRIES);
    expect(global.fetch).toHaveBeenCalledTimes(LEGAL_MAIN_HTML_CACHE_MAX_ENTRIES + 1);

    // The newly added entry is cached, while the least recently used one was evicted.
    await load(LEGAL_MAIN_HTML_CACHE_MAX_ENTRIES);
    expect(global.fetch).toHaveBeenCalledTimes(LEGAL_MAIN_HTML_CACHE_MAX_ENTRIES + 1);
    await load(1);
    expect(global.fetch).toHaveBeenCalledTimes(LEGAL_MAIN_HTML_CACHE_MAX_ENTRIES + 2);
  });

  test('coalesces concurrent loads for the same source and extractor', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    global.fetch = jest.fn(async () => {
      await gate;
      return okResponse();
    });
    const extract = jest.fn((source: string) => source);

    const first = loadLegalMainHtml({ sourceUrl, extract });
    const second = loadLegalMainHtml({ sourceUrl, extract });
    release();

    await expect(Promise.all([first, second])).resolves.toEqual([html, html]);
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(extract).toHaveBeenCalledTimes(1);
  });

  test('explicit invalidation evicts the cached entry', async () => {
    global.fetch = jest.fn(async () => okResponse());
    const extract = jest.fn((source: string) => source);

    await loadLegalMainHtml({ sourceUrl, extract });
    invalidateLegalMainHtmlCache(sourceUrl);
    await loadLegalMainHtml({ sourceUrl, extract });

    expect(global.fetch).toHaveBeenCalledTimes(2);
    expect(extract).toHaveBeenCalledTimes(2);
  });

  test('global invalidation clears every cached entry', async () => {
    global.fetch = jest.fn(async () => okResponse());
    const extract = (source: string) => source;

    await loadLegalMainHtml({ sourceUrl: 'https://kilo.ai/terms', extract });
    await loadLegalMainHtml({ sourceUrl: 'https://kilo.ai/privacy', extract });
    invalidateLegalMainHtmlCache();
    await loadLegalMainHtml({ sourceUrl: 'https://kilo.ai/terms', extract });
    await loadLegalMainHtml({ sourceUrl: 'https://kilo.ai/privacy', extract });

    expect(global.fetch).toHaveBeenCalledTimes(4);
  });

  test('does not let a pre-invalidation in-flight fetch repopulate the cache', async () => {
    let releaseFirst!: () => void;
    const gate = new Promise<void>(resolve => {
      releaseFirst = resolve;
    });
    let calls = 0;
    global.fetch = jest.fn(async () => {
      calls += 1;
      if (calls === 1) {
        await gate;
        return okResponse('<main>Old</main>');
      }
      return okResponse('<main>New</main>');
    });
    const extract = jest.fn((source: string) => source);

    const first = loadLegalMainHtml({ sourceUrl, extract });
    invalidateLegalMainHtmlCache(sourceUrl);
    await expect(loadLegalMainHtml({ sourceUrl, extract })).resolves.toBe('<main>New</main>');

    releaseFirst();
    await expect(first).resolves.toBe('<main>Old</main>');

    await expect(loadLegalMainHtml({ sourceUrl, extract })).resolves.toBe('<main>New</main>');
    expect(global.fetch).toHaveBeenCalledTimes(2);
    expect(extract).toHaveBeenCalledTimes(2);
  });

  test('does not let a pre-global-invalidation in-flight fetch repopulate the cache', async () => {
    let releaseFirst!: () => void;
    const gate = new Promise<void>(resolve => {
      releaseFirst = resolve;
    });
    let calls = 0;
    global.fetch = jest.fn(async () => {
      calls += 1;
      if (calls === 1) {
        await gate;
        return okResponse('<main>Old</main>');
      }
      return okResponse('<main>New</main>');
    });
    const extract = jest.fn((source: string) => source);

    const first = loadLegalMainHtml({ sourceUrl, extract });
    invalidateLegalMainHtmlCache();
    await expect(loadLegalMainHtml({ sourceUrl, extract })).resolves.toBe('<main>New</main>');

    releaseFirst();
    await expect(first).resolves.toBe('<main>Old</main>');

    await expect(loadLegalMainHtml({ sourceUrl, extract })).resolves.toBe('<main>New</main>');
    expect(global.fetch).toHaveBeenCalledTimes(2);
    expect(extract).toHaveBeenCalledTimes(2);
  });

  test('does not cache fetch rejections', async () => {
    let calls = 0;
    global.fetch = jest.fn(async () => {
      calls += 1;
      if (calls === 1) {
        throw new Error('network unavailable');
      }
      return okResponse();
    });
    const extract = (source: string) => source;

    await expect(loadLegalMainHtml({ sourceUrl, extract })).rejects.toThrow('network unavailable');
    await expect(loadLegalMainHtml({ sourceUrl, extract })).resolves.toBe(html);
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });

  test('does not cache non-OK responses', async () => {
    let calls = 0;
    global.fetch = jest.fn(async () => {
      calls += 1;
      if (calls === 1) {
        return { ok: false, status: 503, text: async () => '' } as Response;
      }
      return okResponse();
    });
    const extract = (source: string) => source;

    await expect(loadLegalMainHtml({ sourceUrl, extract })).rejects.toThrow('Failed to fetch');
    await expect(loadLegalMainHtml({ sourceUrl, extract })).resolves.toBe(html);
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });

  test('does not cache extraction failures', async () => {
    global.fetch = jest.fn(async () => okResponse());
    let calls = 0;
    const extract = (source: string) => {
      calls += 1;
      if (calls === 1) {
        throw new Error('Could not find terms content.');
      }
      return source;
    };

    await expect(loadLegalMainHtml({ sourceUrl, extract })).rejects.toThrow(
      'Could not find terms content.'
    );
    await expect(loadLegalMainHtml({ sourceUrl, extract })).resolves.toBe(html);
    expect(global.fetch).toHaveBeenCalledTimes(2);
    expect(calls).toBe(2);
  });
});

describe('createLegalPageSource', () => {
  const originalFetch = global.fetch;
  const sourceUrl = 'https://kilo.ai/legal/shared-test';
  const fallbackHtml = '<h1>Fallback</h1>';

  function okResponse(body = '<main><p>Body</p></main>'): Response {
    return { ok: true, status: 200, text: async () => body } as Response;
  }

  afterEach(() => {
    invalidateLegalMainHtmlCache(sourceUrl);
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  test('exposes a stable extractor that reuses cached content', async () => {
    const source = createLegalPageSource({
      sourceUrl,
      missingMessage: MISSING_MESSAGE,
      fallbackHtml,
    });
    global.fetch = jest.fn(async () => okResponse());

    await loadLegalMainHtml({ sourceUrl, extract: source.extractMainHtml });
    await source.loadMainHtml();

    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  test('throws from load while fetch resolves to the fallback HTML', async () => {
    const source = createLegalPageSource({
      sourceUrl,
      missingMessage: MISSING_MESSAGE,
      fallbackHtml,
    });
    global.fetch = jest.fn(async () => {
      throw new Error('network unavailable');
    });

    await expect(source.loadMainHtml()).rejects.toThrow('network unavailable');
    await expect(source.fetchMainHtml()).resolves.toBe(fallbackHtml);
  });
});
