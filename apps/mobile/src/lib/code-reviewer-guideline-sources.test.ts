import { describe, expect, it } from 'vitest';

import {
  formatGuidelineSourceRepositories,
  GUIDELINE_SOURCE_EXAMPLE,
  guidelineSourcePlaceholder,
  isGuidelineSourcesDirty,
  isValidGuidelineSourceRepository,
  parseGuidelineSourceRepositories,
} from './code-reviewer-guideline-sources';

describe('guidelineSourcePlaceholder', () => {
  it('keeps a translated owner/repo placeholder when it is valid', () => {
    expect(guidelineSourcePlaceholder('acme/guidelines')).toBe('acme/guidelines');
  });

  it('falls back to the literal valid repository slug when a locale translates the example', () => {
    expect(guidelineSourcePlaceholder('acme/إرشادات-المراجعة')).toBe(GUIDELINE_SOURCE_EXAMPLE);
    expect(guidelineSourcePlaceholder('مالك/مستودع')).toBe(GUIDELINE_SOURCE_EXAMPLE);
  });
});

describe('isValidGuidelineSourceRepository', () => {
  it('accepts the owner/repo grammar and rejects localized or malformed examples', () => {
    expect(isValidGuidelineSourceRepository(GUIDELINE_SOURCE_EXAMPLE)).toBe(true);
    expect(isValidGuidelineSourceRepository('acme/repo_1.2')).toBe(true);
    expect(isValidGuidelineSourceRepository('acme/إرشادات-المراجعة')).toBe(false);
    expect(isValidGuidelineSourceRepository('https://github.com/acme/x')).toBe(false);
  });
});

describe('parseGuidelineSourceRepositories', () => {
  it('trims each line and ignores blank lines', () => {
    expect(parseGuidelineSourceRepositories(' acme/guidelines \n\n acme/policies\n')).toEqual({
      success: true,
      data: ['acme/guidelines', 'acme/policies'],
    });
  });

  it('accepts an empty list', () => {
    expect(parseGuidelineSourceRepositories('  \n')).toEqual({ success: true, data: [] });
  });

  it('accepts owner and repository characters allowed by the backend schema', () => {
    expect(
      parseGuidelineSourceRepositories('acme-org/review.guidelines_2026\nexample/repo-name')
    ).toEqual({
      success: true,
      data: ['acme-org/review.guidelines_2026', 'example/repo-name'],
    });
  });

  it.each([
    ['a full URL', 'https://github.com/acme/x', 'https://github.com/acme/x'],
    ['a missing owner/repo slash', 'acme', 'acme'],
    ['an underscore in the owner', 'acme_org/repo', 'acme_org/repo'],
    ['a second slash', 'acme/repo/extra', 'acme/repo/extra'],
    ['a space inside the value', 'acme/review guidelines', 'acme/review guidelines'],
  ])('rejects %s', (_label, input, preview) => {
    expect(parseGuidelineSourceRepositories(input)).toEqual({
      success: false,
      error: { kind: 'invalid', preview },
    });
  });

  it('reports the first invalid entry after valid lines', () => {
    expect(
      parseGuidelineSourceRepositories('acme/guidelines\n\nhttps://github.com/acme/x\nacme')
    ).toEqual({
      success: false,
      error: { kind: 'invalid', preview: 'https://github.com/acme/x' },
    });
  });

  it('rejects an entry longer than 140 characters and shortens its preview', () => {
    const tooLong = `acme/${'x'.repeat(136)}`;
    expect(tooLong.length).toBe(141);
    const result = parseGuidelineSourceRepositories(tooLong);
    expect(result.success).toBe(false);
    if (result.success) {
      return;
    }
    expect(result.error).toEqual({
      kind: 'invalid',
      preview: `acme/${'x'.repeat(75)}…`,
    });
  });

  it('accepts a 140-character entry when it matches owner/repo', () => {
    const atLimit = `acme/${'x'.repeat(135)}`;
    expect(atLimit.length).toBe(140);
    expect(parseGuidelineSourceRepositories(atLimit)).toEqual({
      success: true,
      data: [atLimit],
    });
  });

  it('reports the count when there are more than 100 entries', () => {
    const input = Array.from({ length: 101 }, (_, index) => `acme/repo-${index}`).join('\n');
    expect(parseGuidelineSourceRepositories(input)).toEqual({
      success: false,
      error: { kind: 'too-many', count: 101 },
    });
  });

  it('accepts exactly 100 entries', () => {
    const values = Array.from({ length: 100 }, (_, index) => `acme/repo-${index}`);
    expect(parseGuidelineSourceRepositories(values.join('\n'))).toEqual({
      success: true,
      data: values,
    });
  });
});

describe('formatGuidelineSourceRepositories', () => {
  it('joins repositories one per line', () => {
    expect(formatGuidelineSourceRepositories(['acme/guidelines', 'acme/policies'])).toBe(
      'acme/guidelines\nacme/policies'
    );
    expect(formatGuidelineSourceRepositories([])).toBe('');
  });
});

describe('isGuidelineSourcesDirty', () => {
  it('treats blank lines and surrounding whitespace as unchanged', () => {
    expect(
      isGuidelineSourcesDirty(' acme/guidelines \n\nacme/policies\n', [
        'acme/guidelines',
        'acme/policies',
      ])
    ).toBe(false);
  });

  it('detects changed, added, removed, and invalid drafts', () => {
    expect(isGuidelineSourcesDirty('acme/other', ['acme/guidelines'])).toBe(true);
    expect(isGuidelineSourcesDirty('acme/guidelines\nacme/policies', ['acme/guidelines'])).toBe(
      true
    );
    expect(isGuidelineSourcesDirty('', ['acme/guidelines'])).toBe(true);
    expect(isGuidelineSourcesDirty('not a repo', [])).toBe(true);
  });
});
