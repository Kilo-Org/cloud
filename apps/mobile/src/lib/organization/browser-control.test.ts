import { describe, expect, it } from 'vitest';

import {
  inspectBrowserControlPolicy,
  MAX_BROWSER_ALLOWED_ORIGINS,
  MAX_BROWSER_ORIGIN_LENGTH,
  normalizeBrowserOrigin,
  parseBrowserOriginLines,
} from '@/lib/organization/browser-control';

describe('inspectBrowserControlPolicy', () => {
  it('defaults an absent policy to allow with no origins', () => {
    expect(inspectBrowserControlPolicy(undefined)).toEqual({
      browserControl: 'allow',
      browserAllowedOrigins: [],
      controlUnreadable: false,
    });
    expect(inspectBrowserControlPolicy({})).toEqual({
      browserControl: 'allow',
      browserAllowedOrigins: [],
      controlUnreadable: false,
    });
    expect(inspectBrowserControlPolicy(null)).toEqual({
      browserControl: 'allow',
      browserAllowedOrigins: [],
      controlUnreadable: false,
    });
  });

  it('reads a readable policy and normalizes and deduplicates its origins', () => {
    expect(
      inspectBrowserControlPolicy({
        browserControl: 'playwright_only',
        browserAllowedOrigins: [
          'https://Example.com/',
          'https://example.com',
          ' http://app.example.com:3000 ',
        ],
      })
    ).toEqual({
      browserControl: 'playwright_only',
      browserAllowedOrigins: ['https://example.com', 'http://app.example.com:3000'],
      controlUnreadable: false,
    });
  });

  it('fails closed to off and flags an unreadable stored control', () => {
    expect(inspectBrowserControlPolicy({ browserControl: 'ask' })).toEqual({
      browserControl: 'off',
      browserAllowedOrigins: [],
      controlUnreadable: true,
    });
    expect(inspectBrowserControlPolicy({ browserControl: 42 })).toEqual({
      browserControl: 'off',
      browserAllowedOrigins: [],
      controlUnreadable: true,
    });
  });

  it('parses the control and origins independently', () => {
    expect(
      inspectBrowserControlPolicy({
        browserControl: 'allow',
        browserAllowedOrigins: ['not a url', 7, 'https://good.example', 'https://good.example/'],
      })
    ).toEqual({
      browserControl: 'allow',
      browserAllowedOrigins: ['https://good.example'],
      controlUnreadable: false,
    });
    expect(
      inspectBrowserControlPolicy({
        browserControl: 'broken',
        browserAllowedOrigins: ['https://good.example'],
      })
    ).toEqual({
      browserControl: 'off',
      browserAllowedOrigins: ['https://good.example'],
      controlUnreadable: true,
    });
  });

  it('reads only own properties', () => {
    const inherited = Object.create({
      browserControl: 'off',
      browserAllowedOrigins: ['https://inherited.example'],
    }) as Record<string, unknown>;
    expect(inspectBrowserControlPolicy(inherited)).toEqual({
      browserControl: 'allow',
      browserAllowedOrigins: [],
      controlUnreadable: false,
    });
  });

  it('caps the stored origins at the shared maximum', () => {
    const entries = Array.from(
      { length: MAX_BROWSER_ALLOWED_ORIGINS + 5 },
      (_, index) => `https://host-${index}.example.com`
    );
    const policy = inspectBrowserControlPolicy({ browserAllowedOrigins: entries });
    expect(policy.browserAllowedOrigins).toHaveLength(MAX_BROWSER_ALLOWED_ORIGINS);
    expect(policy.browserAllowedOrigins[0]).toBe('https://host-0.example.com');
  });

  it('does not grant origins when the stored value is not an array', () => {
    expect(
      inspectBrowserControlPolicy({
        browserControl: 'off',
        browserAllowedOrigins: 'https://example.com',
      }).browserAllowedOrigins
    ).toEqual([]);
  });
});

describe('normalizeBrowserOrigin', () => {
  it('canonicalizes bare http and https origins', () => {
    expect(normalizeBrowserOrigin('https://Example.com:443/')).toBe('https://example.com');
    expect(normalizeBrowserOrigin(' http://app.example.com:3000 ')).toBe(
      'http://app.example.com:3000'
    );
    expect(normalizeBrowserOrigin('https://app.example.com:8443')).toBe(
      'https://app.example.com:8443'
    );
  });

  it.each([
    '',
    '   ',
    'ftp://example.com',
    'https://reserved-user@example.com',
    'https://example.com/path',
    'https://example.com/?q=1',
    'https://example.com/#fragment',
    'example.com',
    `https://${'a'.repeat(MAX_BROWSER_ORIGIN_LENGTH)}.example.com`,
  ])('rejects %s', value => {
    expect(normalizeBrowserOrigin(value)).toBeNull();
  });

  it('accepts an origin at the length limit', () => {
    const suffix = '.example.com';
    const host = `${'a'.repeat(MAX_BROWSER_ORIGIN_LENGTH - 'https://'.length - suffix.length)}${suffix}`;
    const value = `https://${host}`;
    expect(value).toHaveLength(MAX_BROWSER_ORIGIN_LENGTH);
    expect(normalizeBrowserOrigin(value)).toBe(value);
  });
});

describe('parseBrowserOriginLines', () => {
  it('normalizes, deduplicates and ignores blank lines', () => {
    expect(
      parseBrowserOriginLines(
        '\n https://Example.com/ \n\n https://example.com \nhttps://app.example.com:8443\n'
      )
    ).toEqual({
      ok: true,
      origins: ['https://example.com', 'https://app.example.com:8443'],
    });
  });

  it('names every invalid entry together', () => {
    expect(parseBrowserOriginLines('https://example.com\nbad\nftp://files.example')).toEqual({
      ok: false,
      reason: 'invalid-origin',
      entries: ['bad', 'ftp://files.example'],
    });
  });

  it('rejects more than the maximum number of distinct origins', () => {
    const text = Array.from(
      { length: MAX_BROWSER_ALLOWED_ORIGINS + 1 },
      (_, index) => `https://host-${index}.example.com`
    ).join('\n');
    expect(parseBrowserOriginLines(text)).toEqual({
      ok: false,
      reason: 'too-many-origins',
      max: MAX_BROWSER_ALLOWED_ORIGINS,
    });
  });

  it('allows an empty list', () => {
    expect(parseBrowserOriginLines(' \n ')).toEqual({ ok: true, origins: [] });
  });
});
