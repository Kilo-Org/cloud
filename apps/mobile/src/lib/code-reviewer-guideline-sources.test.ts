import { describe, expect, it } from 'vitest';

import {
  decideGuidelineSourceRepositoryAdd,
  MAX_GUIDELINE_SOURCE_REPOSITORIES,
} from './code-reviewer-guideline-sources';

describe('decideGuidelineSourceRepositoryAdd', () => {
  it('treats blank and whitespace-only input as a silent no-op', () => {
    expect(decideGuidelineSourceRepositoryAdd({ value: '', existingRepositories: [] })).toEqual({
      accepted: false,
      silent: true,
    });
    expect(
      decideGuidelineSourceRepositoryAdd({ value: '   \t ', existingRepositories: [] })
    ).toEqual({ accepted: false, silent: true });
  });

  it('trims surrounding whitespace before accepting', () => {
    expect(
      decideGuidelineSourceRepositoryAdd({
        value: '  acme/guidelines  ',
        existingRepositories: [],
      })
    ).toEqual({ accepted: true, repository: 'acme/guidelines' });
  });

  it('accepts owner and repository characters allowed by the persistence schema', () => {
    expect(
      decideGuidelineSourceRepositoryAdd({
        value: 'Acme-Org/review_guidelines.v2-beta',
        existingRepositories: [],
      })
    ).toEqual({ accepted: true, repository: 'Acme-Org/review_guidelines.v2-beta' });
  });

  it.each([
    'acme',
    'https://github.com/acme/guidelines',
    '/acme/guidelines',
    'acme/guidelines/',
    'acme/',
    '/guidelines',
    'acme/guide lines',
    'acme/guides\u0007',
    'acme_org/guidelines',
    'acme/guide*lines',
  ])('rejects the malformed repository %j', value => {
    expect(decideGuidelineSourceRepositoryAdd({ value, existingRepositories: [] })).toEqual({
      accepted: false,
      silent: false,
      error: 'invalid',
    });
  });

  it('accepts a repository of exactly 140 characters and rejects longer input', () => {
    const atLimit = `${'a'.repeat(78)}/${'b'.repeat(61)}`;
    expect(atLimit).toHaveLength(140);
    expect(
      decideGuidelineSourceRepositoryAdd({ value: atLimit, existingRepositories: [] })
    ).toEqual({ accepted: true, repository: atLimit });
    expect(
      decideGuidelineSourceRepositoryAdd({
        value: `${'a'.repeat(78)}/${'b'.repeat(62)}`,
        existingRepositories: [],
      })
    ).toEqual({ accepted: false, silent: false, error: 'invalid' });
  });

  it('treats a duplicate (after trim) as a silent no-op', () => {
    expect(
      decideGuidelineSourceRepositoryAdd({
        value: ' acme/guidelines ',
        existingRepositories: ['acme/guidelines'],
      })
    ).toEqual({ accepted: false, silent: true });
  });

  it('treats a differently cased duplicate as a silent no-op', () => {
    expect(
      decideGuidelineSourceRepositoryAdd({
        value: 'Acme/Guidelines',
        existingRepositories: ['acme/guidelines'],
      })
    ).toEqual({ accepted: false, silent: true });
  });

  it('treats a duplicate of a differently cased existing repository as a silent no-op', () => {
    expect(
      decideGuidelineSourceRepositoryAdd({
        value: 'acme/guidelines',
        existingRepositories: [' Acme/Guidelines '],
      })
    ).toEqual({ accepted: false, silent: true });
  });

  it('caps the list at 100 entries', () => {
    const atCap = Array.from(
      { length: MAX_GUIDELINE_SOURCE_REPOSITORIES },
      (_, index) => `acme/repo${index}`
    );
    expect(
      decideGuidelineSourceRepositoryAdd({
        value: 'acme/another',
        existingRepositories: atCap,
      })
    ).toEqual({ accepted: false, silent: false, error: 'limit' });
    expect(
      decideGuidelineSourceRepositoryAdd({
        value: 'acme/another',
        existingRepositories: atCap.slice(0, -1),
      })
    ).toEqual({ accepted: true, repository: 'acme/another' });
  });

  it('still treats a duplicate at the cap as silent before the limit error', () => {
    const atCap = Array.from(
      { length: MAX_GUIDELINE_SOURCE_REPOSITORIES },
      (_, index) => `acme/repo${index}`
    );
    expect(
      decideGuidelineSourceRepositoryAdd({
        value: 'acme/repo0',
        existingRepositories: atCap,
      })
    ).toEqual({ accepted: false, silent: true });
  });
});
