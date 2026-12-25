import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import { MAX_GITHUB_LEGACY_GRAPHQL_BYTES } from '@kilocode/worker-utils/scm-capability-contract';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  authorizeLegacyGitHubGraphql,
  MAX_LEGACY_GRAPHQL_BODY_BYTES,
} from './github-legacy-graphql.js';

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

function validBodyOfSize(targetBytes: number): Uint8Array {
  const body = {
    query: 'query($padding: String) { viewer { login } }',
    variables: { padding: '' },
  };
  const baseBytes = encode(body).byteLength;
  expect(targetBytes).toBeGreaterThan(baseBytes);
  body.variables.padding = 'a'.repeat(targetBytes - baseBytes);
  const bytes = encode(body);
  expect(bytes.byteLength).toBe(targetBytes);
  return bytes;
}

describe('legacy kgh2 repository-binding GraphQL filter', () => {
  it('derives the body limit from the shared SCM capability contract', async () => {
    expect(MAX_LEGACY_GRAPHQL_BODY_BYTES).toBe(MAX_GITHUB_LEGACY_GRAPHQL_BYTES);

    const overriddenLimit = 256;
    vi.resetModules();
    vi.doMock('@kilocode/worker-utils/scm-capability-contract', () => ({
      MAX_GITHUB_LEGACY_GRAPHQL_BYTES: overriddenLimit,
    }));
    try {
      const mod = await import('./github-legacy-graphql.js');
      expect(mod.MAX_LEGACY_GRAPHQL_BODY_BYTES).toBe(overriddenLimit);
      expect(
        mod.authorizeLegacyGitHubGraphql(
          {
            contentType: 'application/json',
            body: validBodyOfSize(overriddenLimit),
          },
          repository
        )
      ).toEqual({ allowed: true, repositoryNodeIds: [] });
      expect(
        mod.authorizeLegacyGitHubGraphql(
          {
            contentType: 'application/json',
            body: validBodyOfSize(overriddenLimit + 1),
          },
          repository
        )
      ).toEqual({ allowed: false, reason: 'invalid_upstream_request' });
    } finally {
      vi.doUnmock('@kilocode/worker-utils/scm-capability-contract');
      vi.resetModules();
    }
  });

  it('enforces the shared SCM GraphQL body limit at the exact boundary', () => {
    expect(
      authorizeLegacyGitHubGraphql(
        {
          contentType: 'application/json',
          body: validBodyOfSize(MAX_GITHUB_LEGACY_GRAPHQL_BYTES),
        },
        repository
      )
    ).toEqual({ allowed: true, repositoryNodeIds: [] });
    expect(
      authorizeLegacyGitHubGraphql(
        {
          contentType: 'application/json',
          body: validBodyOfSize(MAX_GITHUB_LEGACY_GRAPHQL_BYTES + 1),
        },
        repository
      )
    ).toEqual({ allowed: false, reason: 'invalid_upstream_request' });
  });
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

  it('denies organization member/team enumeration at every depth and foreign organization queries', () => {
    for (const query of [
      'query { organization(login: "acme") { membersWithRole(first: 10) { nodes { login } } } }',
      'query { organization(login: "acme") { teams(first: 10) { nodes { name members(first: 10) { nodes { login } } } } } }',
      'query { organization(login: "acme") { team(slug: "eng") { members(first: 10) { nodes { login } } } } }',
      'query { repository(owner: "acme", name: "repo") { owner { ... on Organization { membersWithRole(first: 10) { nodes { login } } } } } }',
      'query { repository(owner: "acme", name: "repo") { owner { ... on Organization { teams(first: 10) { nodes { name } } } } } }',
      'query { node(id: "O_1") { ... on Organization { membersWithRole(first: 10) { nodes { login } } } } }',
      'query { nodes(ids: ["O_1"]) { ... on Organization { teams(first: 10) { nodes { name } } } } }',
    ]) {
      expect(graphql({ query })).toEqual({ allowed: false, reason: 'operation_not_allowed' });
    }
    expect(graphql({ query: 'query { organization(login: "other") { id } }' })).toEqual({
      allowed: false,
      reason: 'repository_mismatch',
    });
    expect(
      graphql({
        query: 'query { node(id: "N_1") { ... on Query { organization(login: "other") { id } } } }',
      })
    ).toEqual({ allowed: false, reason: 'repository_mismatch' });
  });

  it('restricts repositoryOwner to scalar identity fields and the single session repository', () => {
    expect(
      graphql({
        query:
          'query { repositoryOwner(login: "acme") { id login repository(name: "repo") { id } } }',
      })
    ).toEqual({ allowed: true, repositoryNodeIds: [] });
    expect(
      graphql({
        query: 'query { repositoryOwner(login: "acme") { repository(name: "other") { id } } }',
      })
    ).toEqual({ allowed: false, reason: 'repository_mismatch' });
    for (const query of [
      'query { repositoryOwner(login: "acme") { ... on User { starredRepositories(first: 10) { nodes { name } } } } }',
      'query { repositoryOwner(login: "acme") { ... on User { topRepositories(first: 10) { nodes { name } } } } }',
      'query { repositoryOwner(login: "acme") { ... on User { organizations(first: 10) { nodes { login } } } } }',
      'query { repositoryOwner(login: "acme") { ... on User { gists(first: 10) { nodes { name } } } } }',
      'query { repositoryOwner(login: "acme") { ... on Organization { membersWithRole(first: 10) { nodes { login } } } } }',
    ]) {
      expect(graphql({ query })).toEqual({ allowed: false, reason: 'operation_not_allowed' });
    }
  });

  it('allows root __type introspection for gh feature detection while keeping __schema denied', () => {
    expect(
      graphql({
        query: `query PullRequest_fields {
          PullRequest: __type(name: "PullRequest") { fields { name } }
          StatusCheckRollupContextConnection: __type(name: "StatusCheckRollupContextConnection") { fields { name } }
          WorkflowRun: __type(name: "WorkflowRun") { fields { name } }
        }`,
      })
    ).toEqual({ allowed: true, repositoryNodeIds: [] });
    expect(
      graphql({
        query:
          'query Search_fields($name: String!) { SearchType: __type(name: $name) { enumValues { name } } }',
        variables: { name: 'SearchType' },
      })
    ).toEqual({ allowed: true, repositoryNodeIds: [] });
    expect(graphql({ query: 'query { __schema { types { name } } }' })).toEqual({
      allowed: false,
      reason: 'operation_not_allowed',
    });
    expect(graphql({ query: 'query { __type(name: "") { fields { name } } }' })).toEqual({
      allowed: false,
      reason: 'invalid_upstream_request',
    });
  });

  it('enforces strict quote/paren-aware search qualifier, type, resource, and fragment checks', () => {
    // Real gh CLI queries from cli/cli pkg/search/query.go (AdvancedIssueSearchString + quote).
    for (const allowedSearch of [
      'repo:acme/repo is:pr',
      '( fix bug ) repo:acme/repo is:pr is:open label:"good first issue"',
      '( x ) repo:acme/repo is:issue is:open milestone:"v1 2"',
      '( "exact phrase" ) repo:acme/repo is:pr author:@me draft:true',
      '( foo OR bar ) repo:acme/repo is:pr',
    ]) {
      expect(
        graphql({
          query: 'query($q: String!) { search(query: $q, type: ISSUE, first: 5) { issueCount } }',
          variables: { q: allowedSearch },
        })
      ).toEqual({ allowed: true, repositoryNodeIds: [] });
    }
    for (const searchQuery of [
      'repo:acme/repo OR repo:other/secret',
      'repo:acme/repo OR is:pr',
      'NOT repo:acme/repo',
      'NOT ( fix ) repo:acme/repo',
      '( fix ) OR repo:acme/repo',
      '"a repo:acme/repo b" is:issue',
      '"a repo:other/secret b" repo:acme/repo',
      'repo:acme/repo label:"repo:other/secret"',
      'repo:acme/repo label:"org:other"',
      '(repo:acme/repo)OR(repo:other/secret)',
      '( repo:acme/repo )',
      '( repo:other/secret ) repo:acme/repo',
      'repo:acme/repo (org:other)',
      'org:acme is:pr',
      '-repo:acme/repo is:pr',
      'repo:"acme/repo" is:pr',
      '( fix bug repo:acme/repo',
      'fix bug ) repo:acme/repo',
      'repo:acme/repo label:"unclosed',
    ]) {
      expect(
        graphql({
          query: 'query($q: String!) { search(query: $q, type: ISSUE, first: 5) { issueCount } }',
          variables: { q: searchQuery },
        })
      ).toEqual({ allowed: false, reason: 'repository_mismatch' });
    }
    for (const type of ['USER', 'REPOSITORY', 'DISCUSSION']) {
      expect(
        graphql({
          query: `query { search(query: "repo:acme/repo", type: ${type}, first: 5) { issueCount } }`,
        })
      ).toEqual({ allowed: false, reason: 'operation_not_allowed' });
    }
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

  it('fails closed on missing body, oversized body, excessive mutation variable nodes, non-JSON, and subscriptions', () => {
    expect(authorizeLegacyGitHubGraphql({ contentType: 'application/json' }, repository)).toEqual({
      allowed: false,
      reason: 'missing_graphql_body',
    });
    expect(
      authorizeLegacyGitHubGraphql(
        {
          contentType: 'application/json',
          body: new Uint8Array(MAX_GITHUB_LEGACY_GRAPHQL_BYTES + 1),
        },
        repository
      )
    ).toEqual({ allowed: false, reason: 'invalid_upstream_request' });
    expect(
      graphql({
        query: COMMIT_MUTATION,
        variables: {
          input: {
            branch: { repositoryNameWithOwner: 'acme/repo', branchName: 'feat/max-files' },
            expectedHeadOid: 'a'.repeat(40),
            message: { headline: 'feat: max 1000 additions' },
            fileChanges: {
              additions: Array.from({ length: 1_000 }, (_, i) => ({
                path: `src/file-${i}.ts`,
                contents: 'YQ==',
              })),
              deletions: [],
            },
          },
        },
      })
    ).toEqual({ allowed: true, repositoryNodeIds: [] });
    expect(
      graphql({
        query: 'mutation($input: AddCommentInput!) { addComment(input: $input) { __typename } }',
        variables: { input: { subjectId: 'PR_1', body: 'ok', extra: new Array(5000).fill(0) } },
      })
    ).toEqual({ allowed: false, reason: 'invalid_upstream_request' });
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
