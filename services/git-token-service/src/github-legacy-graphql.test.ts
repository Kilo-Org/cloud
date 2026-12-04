import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { authorizeLegacyGitHubGraphql } from './github-legacy-graphql.js';

const repository = { owner: 'acme', repo: 'repo' };
const encode = (body: unknown) => new TextEncoder().encode(JSON.stringify(body));
const graphql = (
  body: unknown,
  repo = repository,
  contentType: string | undefined = 'application/json'
) => authorizeLegacyGitHubGraphql({ contentType, body: encode(body) }, repo);

const COMMIT_MUTATION = `mutation KiloCreateCommitOnBranch($input: CreateCommitOnBranchInput!) {
  createCommitOnBranch(input: $input) {
    commit { oid }
  }
}`;

const cliFixtures = z
  .object({
    requests: z.array(
      z.object({
        command: z.string(),
        body: z.object({ query: z.string(), variables: z.record(z.string(), z.unknown()) }),
        publication: z.enum(['read', 'create', 'edit', 'comment']),
      })
    ),
  })
  .parse(
    JSON.parse(
      readFileSync(new URL('./fixtures/github-cli-task-requests.json', import.meta.url), 'utf8')
    )
  );

describe('legacy kgh2 repository-binding GraphQL filter', () => {
  it('allows createCommitOnBranch against the session repository (case-insensitive)', () => {
    const decision = graphql({
      query: COMMIT_MUTATION,
      variables: {
        input: {
          branch: { repositoryNameWithOwner: 'Acme/Repo', branchName: 'feat/signed' },
          expectedHeadOid: 'a'.repeat(40),
          message: { headline: 'feat: signed commit' },
          fileChanges: { additions: [{ path: 'README.md', contents: 'aGkK' }], deletions: [] },
        },
      },
    });
    expect(decision).toEqual({ allowed: true, repositoryNodeIds: [] });
  });

  it('denies createCommitOnBranch targeting another repository', () => {
    const decision = graphql({
      query: COMMIT_MUTATION,
      variables: {
        input: {
          branch: { repositoryNameWithOwner: 'acme/other', branchName: 'main' },
          expectedHeadOid: 'a'.repeat(40),
          message: { headline: 'cross-repo' },
          fileChanges: { additions: [], deletions: [] },
        },
      },
    });
    expect(decision).toEqual({ allowed: false, reason: 'repository_mismatch' });
  });

  it('allows all captured gh CLI requests targeting the session repository', () => {
    const fixtureRepo = { owner: 'na2-org', repo: 'cloud-agent-security-test-a' };
    for (const fixture of cliFixtures.requests) {
      const decision = graphql(fixture.body, fixtureRepo);
      expect(decision.allowed).toBe(true);
      if (decision.allowed && fixture.publication === 'create') {
        expect(decision.repositoryNodeIds).toEqual(['R_fixture_a']);
      }
    }
  });

  it('denies captured gh CLI read queries when variables target another repository', () => {
    const fixtureRepo = { owner: 'na2-org', repo: 'cloud-agent-security-test-a' };
    for (const fixture of cliFixtures.requests.filter(entry => entry.publication === 'read')) {
      const decision = graphql(
        {
          ...fixture.body,
          variables: {
            ...fixture.body.variables,
            name: 'other-repo',
            repo: 'other-repo',
          },
        },
        fixtureRepo
      );
      expect(decision).toEqual({ allowed: false, reason: 'repository_mismatch' });
    }
  });

  it('extracts repositoryId from mutations without restricting mutation names', () => {
    const decision = graphql({
      query: 'mutation($input: CreateRefInput!) { createRef(input: $input) { ref { id } } }',
      variables: {
        input: { repositoryId: 'R_session', name: 'refs/heads/new', oid: 'a'.repeat(40) },
      },
    });
    expect(decision).toEqual({ allowed: true, repositoryNodeIds: ['R_session'] });
  });

  it('allows viewer and user scalar identity lookups while denying nested traversals', () => {
    expect(graphql({ query: 'query { viewer { login id } }' })).toEqual({
      allowed: true,
      repositoryNodeIds: [],
    });
    expect(graphql({ query: 'query { user(login: "reviewer") { id login } }' })).toEqual({
      allowed: true,
      repositoryNodeIds: [],
    });
    expect(
      graphql({ query: 'query { viewer { repositories(first: 10) { nodes { name } } } }' })
    ).toEqual({ allowed: false, reason: 'operation_not_allowed' });
    expect(
      graphql({
        query: 'query { user(login: "victim") { repositories(first: 10) { nodes { name } } } }',
      })
    ).toEqual({ allowed: false, reason: 'operation_not_allowed' });
  });

  it('denies organization member enumeration and foreign organization queries', () => {
    expect(
      graphql({
        query:
          'query { organization(login: "acme") { membersWithRole(first: 10) { nodes { login } } } }',
      })
    ).toEqual({ allowed: false, reason: 'operation_not_allowed' });
    expect(graphql({ query: 'query { organization(login: "other") { id } }' })).toEqual({
      allowed: false,
      reason: 'repository_mismatch',
    });
  });

  it('enforces repository binding on search, resource, and fragment spreads', () => {
    expect(
      graphql({
        query:
          'query { search(query: "repo:acme/repo is:pr", type: ISSUE, first: 5) { issueCount } }',
      })
    ).toEqual({ allowed: true, repositoryNodeIds: [] });
    expect(
      graphql({
        query:
          'query { search(query: "repo:acme/repo OR repo:other/secret", type: ISSUE, first: 5) { issueCount } }',
      })
    ).toEqual({ allowed: false, reason: 'repository_mismatch' });
    expect(
      graphql({
        query: 'query { search(query: "org:acme is:pr", type: ISSUE, first: 5) { issueCount } }',
      })
    ).toEqual({ allowed: false, reason: 'repository_mismatch' });
    expect(
      graphql({ query: 'query { resource(url: "https://github.com/acme/repo/pull/1") { url } }' })
    ).toEqual({ allowed: true, repositoryNodeIds: [] });
    expect(
      graphql({ query: 'query { resource(url: "https://github.com/acme/other/pull/1") { url } }' })
    ).toEqual({ allowed: false, reason: 'repository_mismatch' });
    expect(
      graphql({
        query:
          'fragment CrossRepo on Query { repository(owner: "acme", name: "other") { id } } query { ...CrossRepo }',
      })
    ).toEqual({ allowed: false, reason: 'repository_mismatch' });
  });

  it('fails closed on missing body, non-JSON content type, malformed JSON, and subscriptions', () => {
    expect(authorizeLegacyGitHubGraphql({ contentType: 'application/json' }, repository)).toEqual({
      allowed: false,
      reason: 'invalid_upstream_request',
    });
    expect(graphql({ query: '{ viewer { login } }' }, repository, 'text/plain')).toEqual({
      allowed: false,
      reason: 'invalid_upstream_request',
    });
    expect(
      authorizeLegacyGitHubGraphql(
        { contentType: 'application/json', body: new TextEncoder().encode('{bad json') },
        repository
      )
    ).toEqual({ allowed: false, reason: 'invalid_upstream_request' });
    expect(graphql({ query: 'subscription { viewer { login } }' })).toEqual({
      allowed: false,
      reason: 'operation_not_allowed',
    });
  });
});
