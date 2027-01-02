import { describe, expect, it } from 'vitest';
import {
  sanitizeTabContextText,
  sanitizeTabContextTitle,
  sanitizeTabContextUrl,
} from './tab-context-sanitize';

describe('tab context text sanitizing', () => {
  it('escapes ampersand before angle brackets so entities are not double-escaped', () => {
    expect(sanitizeTabContextText('a & b < c > d')).toBe('a &amp; b &lt; c &gt; d');
    expect(sanitizeTabContextText('&lt;already&gt;')).toBe('&amp;lt;already&amp;gt;');
  });

  it('leaves plain text unchanged', () => {
    expect(sanitizeTabContextText('plain title')).toBe('plain title');
  });
});

describe('tab context title formatting', () => {
  it('removes URL details from URL-valued titles', () => {
    const url = new URL('https://example.com:8443/reset?view=summary#section');

    url.username = 'SYN_USER';
    url.password = 'SYN_VALUE';

    expect(sanitizeTabContextTitle(url.href)).toBe('https://example.com:8443/reset');
  });

  it('removes URL details after leading whitespace and invisible format characters', () => {
    expect(sanitizeTabContextTitle(' \u200B\thttps://example.com/reset?view=summary#hash  ')).toBe(
      'https://example.com/reset'
    );
  });

  it('removes URL details after leading control characters that are not whitespace', () => {
    expect(sanitizeTabContextTitle('\u0001https://example.com/reset?view=summary#section')).toBe(
      'https://example.com/reset'
    );
  });

  it('removes URL details from titles with uppercase schemes', () => {
    expect(sanitizeTabContextTitle('HTTPS://example.com/reset?view=summary#section')).toBe(
      'https://example.com/reset'
    );
  });

  it('removes URL details with leading or trailing non-breaking whitespace', () => {
    expect(sanitizeTabContextTitle('\u00A0https://example.com/reset?view=summary#section')).toBe(
      'https://example.com/reset'
    );
    expect(sanitizeTabContextTitle('https://example.com/reset\u00A0')).toBe(
      'https://example.com/reset'
    );
  });

  it('removes URL details after repeated invisible format characters', () => {
    expect(
      sanitizeTabContextTitle('\u200B\u200Bhttps://example.com/reset?view=summary#section')
    ).toBe('https://example.com/reset');
  });

  it('removes URL details from titles with schemes containing symbols', () => {
    expect(sanitizeTabContextTitle('web+foo://example.com:8443/reset?view=summary#section')).toBe(
      'web+foo://example.com:8443/reset'
    );
  });

  it('leaves ordinary titles with colons unchanged', () => {
    expect(sanitizeTabContextTitle('Note: see the list')).toBe('Note: see the list');
  });

  it('keeps URL paths encoded after removing URL details', () => {
    expect(sanitizeTabContextTitle('https://example.com/reset<marker>?view=summary#section')).toBe(
      'https://example.com/reset%3Cmarker%3E'
    );
  });

  it('reports an unparseable scheme-prefixed title as an invalid URL', () => {
    expect(sanitizeTabContextTitle('https://')).toBe('[invalid URL]');
  });

  it('preserves surrounding whitespace and invisible format characters in ordinary titles', () => {
    expect(sanitizeTabContextTitle('  Plain title\u200B  ')).toBe('  Plain title\u200B  ');
  });

  it('leaves a title unchanged when a URL appears after other text', () => {
    expect(sanitizeTabContextTitle('Notes https://example.com/?view=summary')).toBe(
      'Notes https://example.com/?view=summary'
    );
  });

  it('escapes markup in ordinary titles', () => {
    expect(sanitizeTabContextTitle('a & b < c > d')).toBe('a &amp; b &lt; c &gt; d');
  });
});

describe('tab context URL sanitizing', () => {
  it('strips query and hash while preserving origin and path', () => {
    expect(sanitizeTabContextUrl('https://example.com/path?q=1#section')).toBe(
      'https://example.com/path'
    );
  });

  it('strips a username and password from the authority', () => {
    const url = new URL('https://example.com:8443/path?q=1');

    url.username = 'SYN_USER';
    url.password = 'SYN_SECRET';

    expect(sanitizeTabContextUrl(url.href)).toBe('https://example.com:8443/path');
  });

  it('returns the invalid-URL fallback when parsing fails', () => {
    expect(sanitizeTabContextUrl('not a url')).toBe('[invalid URL]');
    expect(sanitizeTabContextUrl('')).toBe('[invalid URL]');
  });
});
