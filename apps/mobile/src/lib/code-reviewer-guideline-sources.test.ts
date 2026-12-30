import { describe, expect, it } from 'vitest';

import {
  decideGuidelineSourceAdd,
  MAX_GUIDELINE_SOURCE_REPOSITORIES,
} from './code-reviewer-guideline-sources';

describe('decideGuidelineSourceAdd', () => {
  it('accepts a trimmed owner/repo entry', () => {
    expect(
      decideGuidelineSourceAdd({ value: '  acme/review-guidelines  ', existingSources: [] })
    ).toEqual({
      accepted: true,
      source: 'acme/review-guidelines',
    });
  });

  it('accepts hyphens, underscores, and dots in the owner and repository names', () => {
    expect(
      decideGuidelineSourceAdd({
        value: 'acme-labs/guidelines.repo_name',
        existingSources: [],
      })
    ).toEqual({ accepted: true, source: 'acme-labs/guidelines.repo_name' });
  });

  it('treats blank input as a silent no-op', () => {
    expect(decideGuidelineSourceAdd({ value: '   ', existingSources: [] })).toEqual({
      accepted: false,
      silent: true,
    });
  });

  it.each([
    'acme',
    'acme/',
    '/guidelines',
    'https://github.com/acme/guidelines',
    'acme/two words',
    'acme/guidelines/extra',
  ])('rejects the invalid entry %s', value => {
    expect(decideGuidelineSourceAdd({ value, existingSources: [] })).toEqual({
      accepted: false,
      silent: false,
      error: 'invalid',
    });
  });

  it('rejects an entry longer than 140 characters', () => {
    expect(
      decideGuidelineSourceAdd({
        value: `acme/${'x'.repeat(136)}`,
        existingSources: [],
      })
    ).toEqual({ accepted: false, silent: false, error: 'invalid' });
  });

  it('accepts an entry exactly 140 characters long', () => {
    const source = `acme/${'x'.repeat(135)}`;
    expect(source).toHaveLength(140);
    expect(decideGuidelineSourceAdd({ value: source, existingSources: [] })).toEqual({
      accepted: true,
      source,
    });
  });

  it('treats an exact duplicate as a silent no-op', () => {
    expect(
      decideGuidelineSourceAdd({ value: ' acme/guidelines ', existingSources: ['acme/guidelines'] })
    ).toEqual({ accepted: false, silent: true });
  });

  it('treats a differently cased entry as distinct', () => {
    expect(
      decideGuidelineSourceAdd({ value: 'Acme/guidelines', existingSources: ['acme/guidelines'] })
    ).toEqual({ accepted: true, source: 'Acme/guidelines' });
  });

  it('shows the limit error when the list is full', () => {
    const existingSources = Array.from(
      { length: MAX_GUIDELINE_SOURCE_REPOSITORIES },
      (_, index) => `acme/repo-${index}`
    );
    expect(decideGuidelineSourceAdd({ value: 'acme/new', existingSources })).toEqual({
      accepted: false,
      silent: false,
      error: 'limit',
    });
  });

  it('treats a duplicate in a full list as silent before the cap error', () => {
    const existingSources = Array.from(
      { length: MAX_GUIDELINE_SOURCE_REPOSITORIES },
      (_, index) => `acme/repo-${index}`
    );
    expect(decideGuidelineSourceAdd({ value: 'acme/repo-0', existingSources })).toEqual({
      accepted: false,
      silent: true,
    });
  });
});
