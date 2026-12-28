import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  inspectOrganizationBrowserPolicy,
  MAX_ORGANIZATION_BROWSER_ALLOWED_ORIGINS,
  MAX_ORGANIZATION_BROWSER_ORIGIN_LENGTH,
  normalizeOrganizationBrowserOrigin,
  parseOrganizationBrowserOrigins,
} from '@/lib/organization/browser-policy';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('inspectOrganizationBrowserPolicy', () => {
  it('uses the client default when the organization never stored a policy', () => {
    expect(inspectOrganizationBrowserPolicy(undefined)).toEqual({
      policy: { browserControl: 'allow', browserAllowedOrigins: [] },
      storedControl: 'absent',
    });
    expect(inspectOrganizationBrowserPolicy({})).toEqual({
      policy: { browserControl: 'allow', browserAllowedOrigins: [] },
      storedControl: 'absent',
    });
  });

  it('reads a stored policy and normalizes and deduplicates its origins', () => {
    expect(
      inspectOrganizationBrowserPolicy({
        browserControl: 'playwright_only',
        browserAllowedOrigins: [
          'https://Example.com/',
          'https://example.com',
          'http://app.example.com:8443',
          'https://path.example.com/allowed',
          'https://user@example.com',
          42,
        ],
      })
    ).toEqual({
      policy: {
        browserControl: 'playwright_only',
        browserAllowedOrigins: ['https://example.com', 'http://app.example.com:8443'],
      },
      storedControl: 'readable',
    });
  });

  it('fails closed when the stored control mode is unreadable', () => {
    expect(
      inspectOrganizationBrowserPolicy({
        browserControl: 'invalid-mode',
        browserAllowedOrigins: ['https://example.com'],
      })
    ).toEqual({
      policy: { browserControl: 'off', browserAllowedOrigins: ['https://example.com'] },
      storedControl: 'unreadable',
    });
    expect(inspectOrganizationBrowserPolicy({ browserControl: null }).storedControl).toBe(
      'unreadable'
    );
  });

  it('stops reading origins at the stored maximum', () => {
    const origins = Array.from(
      { length: MAX_ORGANIZATION_BROWSER_ALLOWED_ORIGINS + 5 },
      (_, index) => `https://host-${index}.example.com`
    );
    expect(
      inspectOrganizationBrowserPolicy({ browserAllowedOrigins: origins }).policy
        .browserAllowedOrigins
    ).toHaveLength(MAX_ORGANIZATION_BROWSER_ALLOWED_ORIGINS);
  });
});

describe('normalizeOrganizationBrowserOrigin', () => {
  it('accepts bare http and https origins and strips a trailing slash', () => {
    expect(normalizeOrganizationBrowserOrigin(' https://Example.com/ ')).toBe(
      'https://example.com'
    );
    expect(normalizeOrganizationBrowserOrigin('http://example.test:3000')).toBe(
      'http://example.test:3000'
    );
  });

  it('rejects paths, queries, fragments, credentials and non-http schemes', () => {
    expect(normalizeOrganizationBrowserOrigin('https://example.com/path')).toBeNull();
    expect(normalizeOrganizationBrowserOrigin('https://example.com/?a=1')).toBeNull();
    expect(normalizeOrganizationBrowserOrigin('https://example.com/#section')).toBeNull();
    expect(normalizeOrganizationBrowserOrigin('https://user@example.com')).toBeNull();
    expect(normalizeOrganizationBrowserOrigin('ftp://example.com')).toBeNull();
    expect(normalizeOrganizationBrowserOrigin('not an origin')).toBeNull();
    expect(normalizeOrganizationBrowserOrigin('https://example.com//')).toBeNull();
    expect(
      normalizeOrganizationBrowserOrigin(`https://example.com${String.fromCodePoint(92)}@evil.test`)
    ).toBeNull();
  });

  it('canonicalizes default ports, leading-zero ports and international hosts', () => {
    expect(normalizeOrganizationBrowserOrigin('https://Example.com:443/')).toBe(
      'https://example.com'
    );
    expect(normalizeOrganizationBrowserOrigin('https://example.com:0443')).toBe(
      'https://example.com'
    );
    expect(normalizeOrganizationBrowserOrigin('http://example.com:80/')).toBe('http://example.com');
    expect(normalizeOrganizationBrowserOrigin('https://münich.example')).toBe(
      'https://xn--mnich-kva.example'
    );
  });

  it('normalizes without the React Native URL polyfill', () => {
    function UnusableUrl(): never {
      throw new Error('the URL polyfill must not be used');
    }
    vi.stubGlobal('URL', UnusableUrl);
    expect(normalizeOrganizationBrowserOrigin('https://Example.com:443/')).toBe(
      'https://example.com'
    );
    expect(parseOrganizationBrowserOrigins('https://Example.com/\nhttps://example.com')).toEqual({
      kind: 'ok',
      origins: ['https://example.com'],
    });
  });
});

describe('parseOrganizationBrowserOrigins', () => {
  it('parses trimmed non-empty lines and deduplicates normalized origins', () => {
    expect(
      parseOrganizationBrowserOrigins(
        '\n https://Example.com/ \nhttps://example.com\nhttp://example.test:3000\n\n'
      )
    ).toEqual({
      kind: 'ok',
      origins: ['https://example.com', 'http://example.test:3000'],
    });
  });

  it('reports every invalid entry', () => {
    expect(
      parseOrganizationBrowserOrigins('https://example.com\nhttps://example.com/path\nftp://x')
    ).toEqual({
      kind: 'invalid',
      entries: ['https://example.com/path', 'ftp://x'],
    });
  });

  it('rejects an entry longer than the stored maximum', () => {
    const longOrigin = `https://${'a'.repeat(MAX_ORGANIZATION_BROWSER_ORIGIN_LENGTH)}.com`;
    expect(parseOrganizationBrowserOrigins(longOrigin)).toEqual({
      kind: 'invalid',
      entries: [longOrigin],
    });
  });

  it('rejects more unique origins than the stored maximum after deduplicating', () => {
    const tooMany = Array.from(
      { length: MAX_ORGANIZATION_BROWSER_ALLOWED_ORIGINS + 1 },
      (_, index) => `https://host-${index}.example.com`
    ).join('\n');
    expect(parseOrganizationBrowserOrigins(tooMany)).toEqual({
      kind: 'too-many',
      max: MAX_ORGANIZATION_BROWSER_ALLOWED_ORIGINS,
    });
    const exactlyMaximum = Array.from(
      { length: MAX_ORGANIZATION_BROWSER_ALLOWED_ORIGINS },
      (_, index) => `https://host-${index}.example.com`
    ).join('\n');
    expect(
      parseOrganizationBrowserOrigins(`${exactlyMaximum}\nhttps://host-0.example.com`).kind
    ).toBe('ok');
  });
});
