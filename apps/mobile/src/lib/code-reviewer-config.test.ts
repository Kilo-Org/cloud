import { describe, expect, it } from 'vitest';

import {
  parseReviewerPlatform,
  parseReviewerScope,
  PERSONAL_SCOPE,
  toPersonalPlatform,
} from './code-reviewer-config';

const ORG_ID = '00000000-0000-4000-8000-000000000001';

describe('parseReviewerScope', () => {
  it('accepts the personal scope and an organization UUID', () => {
    expect(parseReviewerScope(PERSONAL_SCOPE)).toBe(PERSONAL_SCOPE);
    expect(parseReviewerScope(ORG_ID)).toBe(ORG_ID);
    expect(parseReviewerScope(ORG_ID.toUpperCase())).toBe(ORG_ID.toUpperCase());
  });

  it('rejects a missing, empty, or repeated segment', () => {
    expect(parseReviewerScope(undefined)).toBeNull();
    expect(parseReviewerScope('')).toBeNull();
    expect(parseReviewerScope([PERSONAL_SCOPE, PERSONAL_SCOPE])).toBeNull();
  });

  it.each([
    '../../agent-chat/new?prompt=hi',
    '..%2F..%2Fagent-chat%2Fnew%3Fprompt%3Dhi',
    'personal?prompt=hi',
    'personal#fragment',
    'not-an-org-id',
    'undefined',
    'null',
    '[object Object]',
    'personal ',
  ])('rejects the invalid scope %o', scope => {
    expect(parseReviewerScope(scope)).toBeNull();
  });
});

describe('parseReviewerPlatform', () => {
  it('returns an org platform object for every platform', () => {
    expect(parseReviewerPlatform(ORG_ID, 'github')).toEqual({
      kind: 'org',
      organizationId: ORG_ID,
      platform: 'github',
    });
    expect(parseReviewerPlatform(ORG_ID, 'gitlab')).toEqual({
      kind: 'org',
      organizationId: ORG_ID,
      platform: 'gitlab',
    });
    expect(parseReviewerPlatform(ORG_ID, 'bitbucket')).toEqual({
      kind: 'org',
      organizationId: ORG_ID,
      platform: 'bitbucket',
    });
  });

  it('returns a personal platform object for github and gitlab', () => {
    expect(parseReviewerPlatform(PERSONAL_SCOPE, 'github')).toEqual({
      kind: 'personal',
      platform: 'github',
    });
    expect(parseReviewerPlatform(PERSONAL_SCOPE, 'gitlab')).toEqual({
      kind: 'personal',
      platform: 'gitlab',
    });
  });

  it('rejects invalid scopes before returning an org platform object', () => {
    expect(parseReviewerPlatform('org-1', 'github')).toBeNull();
    expect(parseReviewerPlatform('../agent-chat/new?prompt=hi', 'github')).toBeNull();
    expect(parseReviewerPlatform('..%2F..%2Fagent-chat%2Fnew%3Fprompt%3Dhi', 'github')).toBeNull();
    expect(parseReviewerPlatform(`${ORG_ID}?x=1`, 'github')).toBeNull();
  });

  it('rejects bitbucket for the personal scope (org-only platform)', () => {
    expect(parseReviewerPlatform(PERSONAL_SCOPE, 'bitbucket')).toBeNull();
  });

  it('rejects an unknown platform', () => {
    expect(parseReviewerPlatform(ORG_ID, 'gitea')).toBeNull();
    expect(parseReviewerPlatform(PERSONAL_SCOPE, 'gitea')).toBeNull();
  });

  it('rejects a missing or repeated route segment', () => {
    expect(parseReviewerPlatform(ORG_ID, undefined)).toBeNull();
    expect(parseReviewerPlatform(ORG_ID, ['github', 'gitlab'])).toBeNull();
  });
});

describe('toPersonalPlatform', () => {
  it('passes github and gitlab through unchanged', () => {
    expect(toPersonalPlatform('github')).toBe('github');
    expect(toPersonalPlatform('gitlab')).toBe('gitlab');
  });

  it('throws on bitbucket instead of rewriting it to github', () => {
    expect(() => toPersonalPlatform('bitbucket')).toThrow();
  });
});
