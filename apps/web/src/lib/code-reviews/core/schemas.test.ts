import { describe, expect, it } from '@jest/globals';
import {
  CreateReviewParamsSchema,
  GitHubPullRequestSchema,
  HttpUrlSchema,
  CommitShaSchema,
} from './schemas';

const VALID_SHA1 = 'a'.repeat(40);
const VALID_SHA256 = '0123456789abcdef'.repeat(4);

function validReviewParams(overrides: Record<string, unknown> = {}) {
  return {
    owner: { type: 'user', id: 'user-1', userId: 'user-1' },
    repoFullName: 'acme/widgets',
    prNumber: 42,
    prUrl: 'https://github.com/acme/widgets/pull/42',
    prTitle: 'Add widgets',
    prAuthor: 'alice',
    baseRef: 'main',
    headRef: 'feature/widgets',
    headSha: VALID_SHA1,
    ...overrides,
  };
}

describe('code review URL and commit SHA schemas', () => {
  it.each([
    'https://github.com/acme/widgets/pull/42',
    'http://gitlab.example.com/acme/widgets/-/merge_requests/42',
    'https://bitbucket.org/acme/widgets/pull-requests/42',
  ])('accepts HTTP(S) URLs: %s', url => {
    expect(CreateReviewParamsSchema.safeParse(validReviewParams({ prUrl: url })).success).toBe(
      true
    );
    expect(HttpUrlSchema.safeParse(url).success).toBe(true);
  });

  it.each([
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    'file:///etc/passwd',
    'ftp://example.com/file',
    'not-a-url',
  ])('rejects non-HTTP(S) URLs: %s', url => {
    expect(CreateReviewParamsSchema.safeParse(validReviewParams({ prUrl: url })).success).toBe(
      false
    );
    expect(
      CreateReviewParamsSchema.safeParse(validReviewParams({ gitLabInstanceUrl: url })).success
    ).toBe(false);
    expect(HttpUrlSchema.safeParse(url).success).toBe(false);
  });

  it('rejects non-HTTP(S) GitHub pull request html_url values', () => {
    const parsed = GitHubPullRequestSchema.safeParse({
      number: 42,
      html_url: 'javascript:alert(1)',
      title: 'Add widgets',
      user: { login: 'alice' },
      base: {
        ref: 'main',
        sha: VALID_SHA1,
        repo: { full_name: 'acme/widgets', private: false },
      },
      head: { ref: 'feature/widgets', sha: VALID_SHA1 },
    });
    expect(parsed.success).toBe(false);
  });

  it.each([VALID_SHA1, VALID_SHA256, VALID_SHA1.toUpperCase(), VALID_SHA256.toUpperCase()])(
    'accepts valid commit SHA: %s',
    headSha => {
      expect(CreateReviewParamsSchema.safeParse(validReviewParams({ headSha })).success).toBe(true);
      expect(CommitShaSchema.safeParse(headSha).success).toBe(true);
    }
  );

  it.each([
    'abc123',
    'not-a-sha',
    'HEAD',
    'refs/heads/main',
    '../main',
    'abc123; rm -rf /',
    'g'.repeat(40),
    'a'.repeat(39),
    'a'.repeat(41),
    'a'.repeat(63),
    'a'.repeat(65),
  ])('rejects invalid commit SHA: %s', headSha => {
    expect(CreateReviewParamsSchema.safeParse(validReviewParams({ headSha })).success).toBe(false);
    expect(CommitShaSchema.safeParse(headSha).success).toBe(false);
  });
});
