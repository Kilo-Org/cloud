jest.mock('./constants', () => ({
  ...jest.requireActual<object>('./constants'),
  DEFAULT_LIST_LIMIT: 3,
  DEFAULT_LIST_OFFSET: 2,
  MAX_LIST_LIMIT: 7,
}));

import { describe, expect, it } from '@jest/globals';
import {
  CreateReviewParamsSchema,
  HttpUrlSchema,
  CommitShaSchema,
  ListReviewsParamsSchema,
  ListCodeReviewsInputSchema,
  ListCodeReviewsForUserInputSchema,
} from './schemas';
import { DEFAULT_LIST_LIMIT, DEFAULT_LIST_OFFSET, MAX_LIST_LIMIT } from './constants';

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

describe('code review list pagination schemas', () => {
  const owner = { type: 'user', id: 'user-1', userId: 'user-1' } as const;
  const organizationId = '00000000-0000-4000-8000-000000000001';

  const cases = [
    {
      name: 'ListReviewsParamsSchema',
      schema: ListReviewsParamsSchema,
      input: (overrides: Record<string, unknown>) => ({ owner, ...overrides }),
    },
    {
      name: 'ListCodeReviewsInputSchema',
      schema: ListCodeReviewsInputSchema,
      input: (overrides: Record<string, unknown>) => ({ organizationId, ...overrides }),
    },
    {
      name: 'ListCodeReviewsForUserInputSchema',
      schema: ListCodeReviewsForUserInputSchema,
      input: (overrides: Record<string, unknown>) => ({ ...overrides }),
    },
  ];

  it.each(cases)('$name defaults limit and offset from shared constants', ({ schema, input }) => {
    const parsed = schema.parse(input({}));
    expect(parsed.limit).toBe(DEFAULT_LIST_LIMIT);
    expect(parsed.offset).toBe(DEFAULT_LIST_OFFSET);
  });

  it.each(cases)(
    '$name accepts pagination bounds derived from shared constants',
    ({ schema, input }) => {
      expect(schema.safeParse(input({ limit: 1, offset: 0 })).success).toBe(true);
      expect(schema.safeParse(input({ limit: MAX_LIST_LIMIT, offset: 0 })).success).toBe(true);
      expect(schema.safeParse(input({ limit: MAX_LIST_LIMIT, offset: 25 })).success).toBe(true);
      expect(schema.safeParse(input({ limit: 1, offset: 1_000 })).success).toBe(true);
    }
  );

  it.each(cases)('$name rejects out-of-range pagination values', ({ schema, input }) => {
    expect(schema.safeParse(input({ limit: 0 })).success).toBe(false);
    expect(schema.safeParse(input({ limit: MAX_LIST_LIMIT + 1 })).success).toBe(false);
    expect(schema.safeParse(input({ offset: -1 })).success).toBe(false);
    expect(schema.safeParse(input({ limit: 1.5 })).success).toBe(false);
    expect(schema.safeParse(input({ offset: 1.5 })).success).toBe(false);
  });

  it('keeps input pagination fields optional for omitted values', () => {
    const org = ListCodeReviewsInputSchema.parse({ organizationId });
    expect(org.limit).toBe(DEFAULT_LIST_LIMIT);
    expect(org.offset).toBe(DEFAULT_LIST_OFFSET);
    expect(org.cursor).toBeUndefined();
    expect(org.includeTotal).toBeUndefined();

    const user = ListCodeReviewsForUserInputSchema.parse({});
    expect(user.limit).toBe(DEFAULT_LIST_LIMIT);
    expect(user.offset).toBe(DEFAULT_LIST_OFFSET);
    expect(user.cursor).toBeUndefined();
    expect(user.includeTotal).toBeUndefined();
  });

  it.each(cases)('$name accepts a keyset cursor and includeTotal', ({ schema, input }) => {
    const cursor = { createdAt: '2026-03-04T05:06:07.000Z', id: organizationId };
    const parsed = schema.parse(input({ cursor, includeTotal: false }));
    expect(parsed.cursor).toEqual(cursor);
    expect(parsed.includeTotal).toBe(false);
    expect(parsed.offset).toBe(DEFAULT_LIST_OFFSET);

    expect(schema.parse(input({ cursor, includeTotal: true })).includeTotal).toBe(true);

    const postgresCursor = {
      createdAt: '2026-03-04 05:06:07.123456+00',
      id: organizationId,
    };
    expect(schema.parse(input({ cursor: postgresCursor })).cursor).toEqual(postgresCursor);
  });

  it.each(cases)('$name rejects invalid keyset cursors', ({ schema, input }) => {
    const emptyCreatedAt = { createdAt: '', id: organizationId };
    const invalidCreatedAt = { createdAt: 'not-a-timestamp', id: organizationId };
    const outOfRangeCreatedAt = { createdAt: '2026-02-30T05:06:07.000Z', id: organizationId };
    const invalidId = { createdAt: '2026-03-04T05:06:07.000Z', id: 'not-a-uuid' };
    expect(schema.safeParse(input({ cursor: emptyCreatedAt })).success).toBe(false);
    expect(schema.safeParse(input({ cursor: invalidCreatedAt })).success).toBe(false);
    expect(schema.safeParse(input({ cursor: outOfRangeCreatedAt })).success).toBe(false);
    expect(schema.safeParse(input({ cursor: invalidId })).success).toBe(false);
    expect(schema.safeParse(input({ includeTotal: 'false' })).success).toBe(false);
  });
});
