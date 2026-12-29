import { describe, expect, it } from 'vitest';

import { parseGuidelineSourceRepositories } from './code-reviewer-guideline-sources';

describe('parseGuidelineSourceRepositories', () => {
  it('trims entries, drops blank lines, and allows an empty list', () => {
    expect(parseGuidelineSourceRepositories('')).toEqual({ success: true, data: [] });
    expect(parseGuidelineSourceRepositories(' \n\n \t ')).toEqual({ success: true, data: [] });
    expect(parseGuidelineSourceRepositories(' acme/repo \n\n acme/two \n')).toEqual({
      success: true,
      data: ['acme/repo', 'acme/two'],
    });
  });

  it('accepts the same owner/repo characters as the backend schema', () => {
    const entries = ['acme/review-guidelines', 'Org-1/repo.v2_test', 'a/b'];

    expect(parseGuidelineSourceRepositories(entries.join('\n'))).toEqual({
      success: true,
      data: entries,
    });
  });

  it.each([
    'acme',
    'acme/',
    '/repo',
    'acme/repo/extra',
    'acme/re po',
    'acme/repo@1',
    'acme/repo?x',
    'acme/repo#section',
  ])('rejects the invalid repository %s', input => {
    expect(parseGuidelineSourceRepositories(input)).toEqual({
      success: false,
      reason: 'invalid',
      repository: input,
      preview: input,
    });
  });

  it('truncates an invalid entry preview at 80 characters with an ellipsis', () => {
    const long = `acme/${'a'.repeat(119)}!`;

    expect(parseGuidelineSourceRepositories(long)).toEqual({
      success: false,
      reason: 'invalid',
      repository: long,
      preview: `${long.slice(0, 80)}…`,
    });
  });

  it('accepts exactly 100 entries and rejects 101', () => {
    const exactly100 = Array.from({ length: 100 }, (_, index) => `acme/repo-${index}`).join('\n');
    const overLimit = Array.from({ length: 101 }, (_, index) => `acme/repo-${index}`).join('\n');

    expect(parseGuidelineSourceRepositories(exactly100)).toEqual({
      success: true,
      data: Array.from({ length: 100 }, (_, index) => `acme/repo-${index}`),
    });
    expect(parseGuidelineSourceRepositories(overLimit)).toEqual({
      success: false,
      reason: 'tooMany',
      count: 101,
    });
  });

  it('accepts an entry of 140 characters and rejects 141', () => {
    const prefix = 'acme/';
    const exactly140 = `${prefix}${'a'.repeat(140 - prefix.length)}`;
    const overLimit = `${prefix}${'a'.repeat(141 - prefix.length)}`;

    expect(exactly140).toHaveLength(140);
    expect(parseGuidelineSourceRepositories(exactly140)).toEqual({
      success: true,
      data: [exactly140],
    });
    expect(overLimit).toHaveLength(141);
    expect(parseGuidelineSourceRepositories(overLimit)).toEqual({
      success: false,
      reason: 'invalid',
      repository: overLimit,
      preview: `${overLimit.slice(0, 80)}…`,
    });
  });
});
