import {
  inspectOrganizationBrowserPolicy,
  MAX_ORGANIZATION_BROWSER_ALLOWED_ORIGINS,
  normalizeOrganizationBrowserOrigin,
  parseOrganizationBrowserOriginLines,
} from '@kilocode/app-shared/organizations';
import { describe, expect, it } from 'vitest';

describe('inspectOrganizationBrowserPolicy', () => {
  it('defaults to allow with no stored policy', () => {
    expect(inspectOrganizationBrowserPolicy({ settings: {} })).toEqual({
      policy: { browserControl: 'allow', browserAllowedOrigins: [] },
      storedControl: 'absent',
    });
  });

  it('fails closed to off when the stored control mode is unreadable', () => {
    expect(
      inspectOrganizationBrowserPolicy({
        settings: { browserControl: 'sometimes', browserAllowedOrigins: [] },
      })
    ).toEqual({
      policy: { browserControl: 'off', browserAllowedOrigins: [] },
      storedControl: 'unreadable',
    });
  });

  it('keeps readable modes and normalizes valid origins while dropping invalid entries', () => {
    expect(
      inspectOrganizationBrowserPolicy({
        settings: {
          browserControl: 'playwright_only',
          browserAllowedOrigins: [
            'https://example.com/',
            'https://EXAMPLE.com',
            'https://app.example.test',
            'https://example.com/path',
          ],
        },
      })
    ).toEqual({
      policy: {
        browserControl: 'playwright_only',
        browserAllowedOrigins: ['https://example.com', 'https://app.example.test'],
      },
      storedControl: 'readable',
    });
  });
});

describe('normalizeOrganizationBrowserOrigin', () => {
  it('returns the canonical origin for bare http(s) origins', () => {
    expect(normalizeOrganizationBrowserOrigin(' https://Example.com:443/ ')).toBe(
      'https://example.com'
    );
    expect(normalizeOrganizationBrowserOrigin('https://app.example.test')).toBe(
      'https://app.example.test'
    );
  });

  it('rejects paths, queries, credentials and non-http schemes', () => {
    expect(normalizeOrganizationBrowserOrigin('https://example.com/path')).toBeNull();
    expect(normalizeOrganizationBrowserOrigin('https://example.com/?q=1')).toBeNull();
    const withUserInfo = ['https://', 'member', ':', 'value', '@example.com'].join('');
    expect(normalizeOrganizationBrowserOrigin(withUserInfo)).toBeNull();
    expect(normalizeOrganizationBrowserOrigin('ftp://example.com')).toBeNull();
  });
});

describe('parseOrganizationBrowserOriginLines', () => {
  it('trims, normalizes and de-duplicates one origin per line', () => {
    expect(
      parseOrganizationBrowserOriginLines(
        'https://example.com/\n\n  https://EXAMPLE.com \nhttps://app.example.test'
      )
    ).toEqual({
      kind: 'ok',
      origins: ['https://example.com', 'https://app.example.test'],
    });
  });

  it('returns every invalid line so the form can name them', () => {
    expect(
      parseOrganizationBrowserOriginLines('https://example.com\nhttps://example.com/checkout\nnope')
    ).toEqual({
      kind: 'invalid',
      entries: ['https://example.com/checkout', 'nope'],
    });
  });

  it('rejects more than the stored maximum of distinct origins', () => {
    const text = Array.from(
      { length: MAX_ORGANIZATION_BROWSER_ALLOWED_ORIGINS + 1 },
      (_, index) => `https://host-${index}.example.com`
    ).join('\n');
    expect(parseOrganizationBrowserOriginLines(text)).toEqual({ kind: 'too-many' });
  });
});
