import { describe, expect, it } from 'vitest';

import {
  browserControlValues,
  MAX_BROWSER_ALLOWED_ORIGINS,
  normalizeBrowserOrigin,
  parseBrowserOriginLines,
} from '@/lib/organization/browser-control';

describe('browserControlValues', () => {
  it('shows the organization default when no policy is stored', () => {
    expect(browserControlValues(undefined)).toEqual({
      browserControl: 'allow',
      browserAllowedOrigins: [],
      controlUnreadable: false,
    });
    expect(browserControlValues({})).toEqual({
      browserControl: 'allow',
      browserAllowedOrigins: [],
      controlUnreadable: false,
    });
  });

  it('shows the stored policy clients enforce', () => {
    expect(
      browserControlValues({
        browserControl: 'playwright_only',
        browserAllowedOrigins: ['https://example.com'],
      })
    ).toEqual({
      browserControl: 'playwright_only',
      browserAllowedOrigins: ['https://example.com'],
      controlUnreadable: false,
    });
  });

  it('fails closed to Off and flags the stored value when the stored mode is unreadable', () => {
    expect(browserControlValues({ browserControl: 'ask' })).toEqual({
      browserControl: 'off',
      browserAllowedOrigins: [],
      controlUnreadable: true,
    });
  });

  it('fails closed to Off for a non-string stored mode', () => {
    expect(browserControlValues({ browserControl: 1 })).toEqual({
      browserControl: 'off',
      browserAllowedOrigins: [],
      controlUnreadable: true,
    });
  });

  it('treats a null or non-object settings row as no stored policy', () => {
    const expected = { browserControl: 'allow', browserAllowedOrigins: [] };
    expect(browserControlValues(null)).toEqual({ ...expected, controlUnreadable: false });
    expect(browserControlValues('not settings')).toEqual({
      ...expected,
      controlUnreadable: false,
    });
    expect(browserControlValues([1, 2])).toEqual({ ...expected, controlUnreadable: false });
  });

  it('drops unreadable origins individually and keeps the rest', () => {
    expect(
      browserControlValues({
        browserControl: 'off',
        browserAllowedOrigins: [
          'https://example.com/checkout',
          'https://ok.example',
          'not an origin',
          'http://origin.example:3000/',
          'https://userinfo@not-origin.example',
          'https://query.example/?a=1',
          'https://hash.example/#section',
          'ftp://ftp.example',
          null,
        ],
      })
    ).toEqual({
      browserControl: 'off',
      browserAllowedOrigins: ['https://ok.example', 'http://origin.example:3000'],
      controlUnreadable: false,
    });
  });

  it('deduplicates origins that normalize to the same value', () => {
    expect(
      browserControlValues({
        browserAllowedOrigins: [
          'https://example.com/',
          'https://EXAMPLE.com',
          'https://example.com:443',
        ],
      }).browserAllowedOrigins
    ).toEqual(['https://example.com']);
  });

  it('treats an unreadable origins value as no origins but keeps the control mode', () => {
    expect(
      browserControlValues({
        browserControl: 'playwright_only',
        browserAllowedOrigins: 'https://example.com',
      })
    ).toEqual({
      browserControl: 'playwright_only',
      browserAllowedOrigins: [],
      controlUnreadable: false,
    });
  });

  it('stops accepting origins once the list reaches the stored maximum', () => {
    const stored = Array.from(
      { length: MAX_BROWSER_ALLOWED_ORIGINS + 5 },
      (_, index) => `https://site-${index}.example`
    );

    const values = browserControlValues({
      browserControl: 'playwright_only',
      browserAllowedOrigins: stored,
    });

    expect(values.browserAllowedOrigins).toHaveLength(MAX_BROWSER_ALLOWED_ORIGINS);
    expect(values.browserAllowedOrigins[0]).toBe('https://site-0.example');
    expect(values.browserAllowedOrigins.at(-1)).toBe(
      `https://site-${MAX_BROWSER_ALLOWED_ORIGINS - 1}.example`
    );
  });
});

describe('normalizeBrowserOrigin', () => {
  it('returns the bare origin for http and https URLs', () => {
    expect(normalizeBrowserOrigin('https://Example.com:443/')).toBe('https://example.com');
    expect(normalizeBrowserOrigin('http://origin.example:3000/')).toBe(
      'http://origin.example:3000'
    );
  });

  it('rejects values that are not bare http(s) origins', () => {
    expect(normalizeBrowserOrigin('https://example.com/path')).toBeNull();
    expect(normalizeBrowserOrigin('https://example.com?a=1')).toBeNull();
    expect(normalizeBrowserOrigin('https://example.com#hash')).toBeNull();
    expect(normalizeBrowserOrigin('https://userinfo@example.com')).toBeNull();
    expect(normalizeBrowserOrigin('ftp://example.com')).toBeNull();
    expect(normalizeBrowserOrigin('')).toBeNull();
    expect(normalizeBrowserOrigin(`https://example.com/${'a'.repeat(2048)}`)).toBeNull();
  });
});

describe('parseBrowserOriginLines', () => {
  it('trims, skips blank lines, normalizes and deduplicates origins', () => {
    expect(
      parseBrowserOriginLines(
        '  https://Example.com/  \n\nhttps://example.com\nhttp://origin.example:3000/\n'
      )
    ).toEqual({
      ok: true,
      origins: ['https://example.com', 'http://origin.example:3000'],
    });
  });

  it('reports every invalid line and accepts no origins', () => {
    expect(parseBrowserOriginLines('https://example.com\nhttps://example.com/checkout')).toEqual({
      ok: false,
      error: { kind: 'invalid', entries: ['https://example.com/checkout'] },
    });
    expect(parseBrowserOriginLines('not an origin\nftp://files.example')).toEqual({
      ok: false,
      error: { kind: 'invalid', entries: ['not an origin', 'ftp://files.example'] },
    });
  });

  it('accepts the maximum and rejects one more unique origin', () => {
    const atLimit = Array.from(
      { length: MAX_BROWSER_ALLOWED_ORIGINS },
      (_, index) => `https://site-${index}.example`
    ).join('\n');
    expect(parseBrowserOriginLines(atLimit)).toEqual({
      ok: true,
      origins: Array.from(
        { length: MAX_BROWSER_ALLOWED_ORIGINS },
        (_, index) => `https://site-${index}.example`
      ),
    });

    const overLimit = `${atLimit}\nhttps://one-more.example`;
    expect(parseBrowserOriginLines(overLimit)).toEqual({
      ok: false,
      error: { kind: 'limit', max: MAX_BROWSER_ALLOWED_ORIGINS },
    });
  });
});
