import { describe, expect, it } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  assertGitHubIdentityPrecondition,
  buildGitHubAppGrantRevocationUrl,
  buildGitHubOAuthAccessTokenUrl,
  GITHUB_API_BASE_URL,
  GITHUB_OAUTH_BASE_URL,
  GitHubIdentityConflictError,
  GitHubOAuthAccessTokenResponseSchema,
  GitHubUserTokenResponseSchema,
  resolveGitHubApiBaseUrl,
  type GitHubIdentityPrecondition,
  type GitHubIdentityReader,
} from './github-identity';

const validTokenResponse = {
  access_token: 'synthetic-access-token',
  expires_in: 28800,
  refresh_token: 'synthetic-refresh-token',
  refresh_token_expires_in: 15552000,
};

describe('GitHub OAuth endpoint builders', () => {
  it('defaults the access token endpoint to github.com', () => {
    expect(GITHUB_OAUTH_BASE_URL).toBe('https://github.com');
    expect(buildGitHubOAuthAccessTokenUrl()).toBe('https://github.com/login/oauth/access_token');
  });

  it('strips trailing slashes from a custom OAuth base URL', () => {
    expect(buildGitHubOAuthAccessTokenUrl('https://github.example.test///')).toBe(
      'https://github.example.test/login/oauth/access_token'
    );
  });

  it('defaults the revocation endpoint to api.github.com', () => {
    expect(GITHUB_API_BASE_URL).toBe('https://api.github.com');
    expect(buildGitHubAppGrantRevocationUrl('synthetic-client')).toBe(
      'https://api.github.com/applications/synthetic-client/grant'
    );
  });

  it('strips trailing slashes and encodes the client id in the revocation URL', () => {
    expect(
      buildGitHubAppGrantRevocationUrl('client/id with spaces', 'https://github.example.test///')
    ).toBe('https://github.example.test/applications/client%2Fid%20with%20spaces/grant');
  });

  it('trims whitespace and falls back to the public API for empty or slash-only bases', () => {
    expect(
      buildGitHubAppGrantRevocationUrl('synthetic-client', '  https://github.example.test///  ')
    ).toBe('https://github.example.test/applications/synthetic-client/grant');
    expect(
      buildGitHubAppGrantRevocationUrl('synthetic-client', '  https://github.example.test/ ')
    ).toBe('https://github.example.test/applications/synthetic-client/grant');
    expect(buildGitHubAppGrantRevocationUrl('synthetic-client', '')).toBe(
      'https://api.github.com/applications/synthetic-client/grant'
    );
    expect(buildGitHubAppGrantRevocationUrl('synthetic-client', '   ')).toBe(
      'https://api.github.com/applications/synthetic-client/grant'
    );
    expect(buildGitHubAppGrantRevocationUrl('synthetic-client', '///')).toBe(
      'https://api.github.com/applications/synthetic-client/grant'
    );
  });
});

describe('resolveGitHubApiBaseUrl', () => {
  it('defaults to the public GitHub API for empty, whitespace, and slash-only overrides', () => {
    expect(resolveGitHubApiBaseUrl()).toBe(GITHUB_API_BASE_URL);
    expect(resolveGitHubApiBaseUrl('')).toBe(GITHUB_API_BASE_URL);
    expect(resolveGitHubApiBaseUrl('   ')).toBe(GITHUB_API_BASE_URL);
    expect(resolveGitHubApiBaseUrl('///')).toBe(GITHUB_API_BASE_URL);
  });

  it('trims whitespace and strips trailing slashes from a configured base URL', () => {
    expect(resolveGitHubApiBaseUrl(' https://api.github.example.test/// ')).toBe(
      'https://api.github.example.test'
    );
  });
});

describe('GitHubOAuthAccessTokenResponseSchema', () => {
  it('accepts a minimal access-token response', () => {
    const response = { access_token: 'synthetic-access-token' };
    expect(GitHubOAuthAccessTokenResponseSchema.parse(response)).toEqual(response);
  });

  it('rejects an empty access_token', () => {
    expect(GitHubOAuthAccessTokenResponseSchema.safeParse({ access_token: '' }).success).toBe(
      false
    );
  });
});

describe('GitHubUserTokenResponseSchema', () => {
  it('accepts the complete GitHub App user-token response contract', () => {
    expect(GitHubUserTokenResponseSchema.parse(validTokenResponse)).toEqual(validTokenResponse);
  });

  it.each([
    ['missing access_token', { ...validTokenResponse, access_token: undefined }],
    ['empty access_token', { ...validTokenResponse, access_token: '' }],
    ['missing refresh_token', { ...validTokenResponse, refresh_token: undefined }],
    ['empty refresh_token', { ...validTokenResponse, refresh_token: '' }],
    ['missing expires_in', { ...validTokenResponse, expires_in: undefined }],
    ['zero expires_in', { ...validTokenResponse, expires_in: 0 }],
    ['negative expires_in', { ...validTokenResponse, expires_in: -1 }],
    [
      'missing refresh_token_expires_in',
      { ...validTokenResponse, refresh_token_expires_in: undefined },
    ],
    ['zero refresh_token_expires_in', { ...validTokenResponse, refresh_token_expires_in: 0 }],
    ['negative refresh_token_expires_in', { ...validTokenResponse, refresh_token_expires_in: -1 }],
  ])('rejects %s', (_label, response) => {
    expect(GitHubUserTokenResponseSchema.safeParse(response).success).toBe(false);
  });
});

type FakeAuthorization = {
  id: string;
  credential_version: number;
  [key: string]: unknown;
};

type FakeRow = {
  blockedReason: string | null;
  deletionRequestedAt: string | null;
  authorization: FakeAuthorization | null;
};

type RecordedQuery = {
  joinSql?: string;
  joinParams?: unknown[];
  whereSql?: string;
  whereParams?: unknown[];
  limit?: number;
};

function createPreconditionReader(rows: FakeRow[]) {
  const dialect = new PgDialect();
  const queries: RecordedQuery[] = [];
  const reader = {
    select: () => {
      const query: RecordedQuery = {};
      queries.push(query);
      return {
        from: () => ({
          leftJoin: (_table: unknown, condition: SQL) => {
            const compiledJoin = dialect.sqlToQuery(condition);
            query.joinSql = compiledJoin.sql;
            query.joinParams = compiledJoin.params;
            return {
              where: (where: SQL) => {
                const compiledWhere = dialect.sqlToQuery(where);
                query.whereSql = compiledWhere.sql;
                query.whereParams = compiledWhere.params;
                return {
                  limit: (limit: number) => {
                    query.limit = limit;
                    return Promise.resolve(rows);
                  },
                };
              },
            };
          },
        }),
      };
    },
  };
  return { reader: reader as unknown as GitHubIdentityReader, queries };
}

describe('assertGitHubIdentityPrecondition', () => {
  const authorization: FakeAuthorization = {
    id: '00000000-0000-4000-8000-000000000001',
    credential_version: 2,
    github_user_id: '101',
    github_login: 'octocat',
  };
  const matchingExpected: GitHubIdentityPrecondition = {
    authorizationId: authorization.id,
    credentialVersion: authorization.credential_version,
  };

  it('loads the user guard and standard authorization in one left-joined query', async () => {
    const { reader, queries } = createPreconditionReader([
      { blockedReason: null, deletionRequestedAt: null, authorization },
    ]);

    await expect(
      assertGitHubIdentityPrecondition(reader, 'user-1', matchingExpected)
    ).resolves.toEqual(authorization);

    expect(queries).toHaveLength(1);
    expect(queries[0]).toMatchObject({
      whereSql: '"kilocode_users"."id" = $1',
      whereParams: ['user-1'],
      limit: 1,
    });
    expect(queries[0]?.joinSql).toContain(
      '"user_github_app_tokens"."kilo_user_id" = "kilocode_users"."id"'
    );
    expect(queries[0]?.joinSql).toContain('"user_github_app_tokens"."github_app_type" =');
    expect(queries[0]?.joinParams).toEqual(['standard']);
  });

  it('returns undefined when the user has no standard authorization row', async () => {
    const { reader } = createPreconditionReader([
      { blockedReason: null, deletionRequestedAt: null, authorization: null },
    ]);

    await expect(
      assertGitHubIdentityPrecondition(reader, 'user-1', {
        authorizationId: null,
        credentialVersion: null,
      })
    ).resolves.toBeUndefined();
  });

  const mismatches: Array<[string, FakeAuthorization | null, GitHubIdentityPrecondition]> = [
    [
      'authorization id differs',
      authorization,
      { authorizationId: '00000000-0000-4000-8000-000000000002', credentialVersion: 2 },
    ],
    [
      'credential version differs',
      authorization,
      { authorizationId: authorization.id, credentialVersion: 3 },
    ],
    ['authorization is absent', null, matchingExpected],
  ];
  it.each(mismatches)('rejects when %s', async (_label, rowAuthorization, expected) => {
    const { reader } = createPreconditionReader([
      { blockedReason: null, deletionRequestedAt: null, authorization: rowAuthorization },
    ]);

    await expect(
      assertGitHubIdentityPrecondition(reader, 'user-1', expected)
    ).rejects.toBeInstanceOf(GitHubIdentityConflictError);
  });

  const guardedRows: Array<[string, FakeRow[]]> = [
    ['user is missing', []],
    [
      'user is soft-deleted',
      [
        {
          blockedReason: 'soft-deleted at 2026-01-01T00:00:00.000Z',
          deletionRequestedAt: null,
          authorization,
        },
      ],
    ],
    [
      'user is being deleted',
      [
        {
          blockedReason: 'deletion-in-progress at 2026-01-01T00:00:00.000Z',
          deletionRequestedAt: null,
          authorization,
        },
      ],
    ],
    [
      'user has a pending deletion request',
      [
        {
          blockedReason: null,
          deletionRequestedAt: '2026-01-01T00:00:00.000Z',
          authorization,
        },
      ],
    ],
  ];
  it.each(guardedRows)('rejects when %s even with matching authorization', async (_label, rows) => {
    const { reader } = createPreconditionReader(rows);

    await expect(
      assertGitHubIdentityPrecondition(reader, 'user-1', matchingExpected)
    ).rejects.toBeInstanceOf(GitHubIdentityConflictError);
  });
});
