import { describe, expect, it } from 'vitest';
import { parseLinkPage, parseLinkParams, splitLinkEntries } from './github-link-header.js';

describe('github link header parsing', () => {
  it('splits entries without breaking URLs or quoted parameters that contain commas', () => {
    const header =
      '<https://api.github.com/repos/o/r/pulls/1/files?page=2>; rel="next", <https://api.github.com/repos/o/r/pulls/1/files?page=9>; rel="last"; title="a,b"';
    expect(splitLinkEntries(header)).toEqual([
      '<https://api.github.com/repos/o/r/pulls/1/files?page=2>; rel="next"',
      ' <https://api.github.com/repos/o/r/pulls/1/files?page=9>; rel="last"; title="a,b"',
    ]);
  });

  it('parses quoted parameter values with escapes and rejects ambiguous page numbers', () => {
    expect(parseLinkParams('; rel="next"; title="a\\"b"')).toEqual({
      rel: 'next',
      title: 'a"b',
    });
    expect(parseLinkPage('https://api.github.com/items?page=3')).toBe(3);
    expect(parseLinkPage('https://api.github.com/items?page=0')).toBeNull();
    expect(parseLinkPage('https://api.github.com/items?page=1&page=2')).toBeNull();
  });
});
