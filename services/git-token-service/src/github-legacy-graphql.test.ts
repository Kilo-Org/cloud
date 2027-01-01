import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import { MAX_GITHUB_LEGACY_GRAPHQL_BYTES } from '@kilocode/worker-utils/scm-capability-contract';
import { describe, expect, it } from 'vitest';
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
    ).toEqual({ allowed: false, reason: 'operation_not_allowed' });
    expect(
      graphql({
        query:
          'query { repository(owner: "acme", name: "repo") { owner { ... on User { organizations(first: 10) { nodes { login } } } } } }',
      })
    ).toEqual({ allowed: false, reason: 'operation_not_allowed' });
  });

  it('denies root node lookups and restricts nested user selections, fragments, and user connections', () => {
    for (const query of [
      'query { node(id: "U_target") { ... on User { id name } } }',
      'query { nodes(ids: ["U_target"]) { ... on User { id name } } }',
      'query { node(id: "R_other") { ... on Repository { name } } }',
      'query { node(id: "U_target") { ... on User { topRepositories(first: 10) { nodes { nameWithOwner } } } } }',
      'query { node(id: "U_target") { ... on User { starredRepositories(first: 10) { nodes { nameWithOwner } } } } }',
      'query { node(id: "U_target") { ... on User { repositoriesContributedTo(first: 10) { nodes { nameWithOwner } } } } }',
      'query { node(id: "U_target") { ... on User { organizations(first: 10) { nodes { login } } } } }',
      'query { node(id: "U_target") { ... on User { gists(first: 10) { nodes { name } } } } }',
      'query { node(id: "U_target") { ... on User { __typename } } fragment U on User { topRepositories(first: 10) { nodes { nameWithOwner } } } }',
      'query { repository(owner: "acme", name: "repo") { owner { ... on User { topRepositories(first: 10) { nodes { nameWithOwner } } } } } }',
      'query { repository(owner: "acme", name: "repo") { owner { ...Owner } } } fragment Owner on RepositoryOwner { ... on User { organizations(first: 10) { nodes { login } } } }',
      'query { repository(owner: "acme", name: "repo") { owner { ...U } } } fragment U on User { topRepositories(first: 10) { nodes { nameWithOwner } } }',
      'query { repository(owner: "acme", name: "repo") { collaborators(first: 10) { nodes { organizations(first: 10) { nodes { login } } } } } }',
      'query { repository(owner: "acme", name: "repo") { collaborators(first: 10) { edges { node { topRepositories(first: 10) { nodes { name } } } } } } }',
      'query { repository(owner: "acme", name: "repo") { collaborators(first: 10) { nodes { ... on User { starredRepositories(first: 10) { nodes { name } } } } } } }',
      'query { repository(owner: "acme", name: "repo") { assignees(first: 10) { nodes { followers(first: 10) { nodes { login } } } } } }',
      'query { repository(owner: "acme", name: "repo") { pullRequest(number: 1) { author { user { topRepositories(first: 10) { nodes { name } } } } } } }',
      'query { repository(owner: "acme", name: "repo") { pullRequest(number: 1) { author { ... on User { gists(first: 10) { nodes { name } } } } } } }',
      'query { repository(owner: "acme", name: "repo") { pullRequest(number: 1) { commits(first: 10) { nodes { committer { user { organizations(first: 10) { nodes { login } } } } } } } } }',
      'query { repository(owner: "acme", name: "repo") { pullRequest(number: 1) { creator { organizations(first: 10) { nodes { login } } } } } }',
      'query { repository(owner: "acme", name: "repo") { pullRequest(number: 1) { mergedBy { organizations(first: 10) { nodes { login } } } } } }',
      'query { repository(owner: "acme", name: "repo") { pullRequest(number: 1) { autoMergeRequest { enabledBy { topRepositories(first: 10) { nodes { name } } } } } } }',
      'query { repository(owner: "acme", name: "repo") { pullRequest(number: 1) { headRepositoryOwner { organizations(first: 10) { nodes { login } } } } } }',
      'query { repository(owner: "acme", name: "repo") { collaborators(first: 10) { nodes { login ...U } } } } fragment U on User { topRepositories(first: 10) { nodes { name } } }',
    ]) {
      expect(graphql({ query })).toEqual({ allowed: false, reason: 'operation_not_allowed' });
    }
    for (const query of [
      'query { repository(owner: "acme", name: "repo") { collaborators(first: 10) { nodes { login } edges { node { login } } pageInfo { hasNextPage } } } }',
      'query { repository(owner: "acme", name: "repo") { assignableUsers(first: 10) { nodes { id login } } assignedActors(first: 10) { totalCount nodes { ... on User { login } } } } }',
      'query { repository(owner: "acme", name: "repo") { pullRequest(number: 1) { author { login user { id login } } } } }',
      'query { repository(owner: "acme", name: "repo") { pullRequest(number: 1) { creator { login } mergedBy { id } headRepositoryOwner { login ... on User { name } } } } }',
      'query { repository(owner: "acme", name: "repo") { pullRequest(number: 1) { commits(first: 10) { nodes { committer { user { login } } } } } } }',
    ]) {
      expect(graphql({ query })).toEqual({ allowed: true, repositoryNodeIds: [] });
    }
  });

  it('restricts nested user-returning fields and user connections to scalar leaves', () => {
    for (const query of [
      'query { repository(owner: "acme", name: "repo") { releases(first: 1) { nodes { mentions(first: 10) { nodes { pullRequests(first: 10) { nodes { title } } } } } } } }',
      'query { repository(owner: "acme", name: "repo") { releases(first: 1) { nodes { mentions(first: 10) { nodes { issues(first: 10) { nodes { title } } } } } } } }',
      'query { repository(owner: "acme", name: "repo") { pullRequest(number: 1) { reactionGroups { users { nodes { pullRequests(first: 10) { nodes { title } } } } } } } }',
      'query { repository(owner: "acme", name: "repo") { releases(first: 1) { nodes { releaseAssets(first: 10) { nodes { uploadedBy { pullRequests(first: 10) { nodes { title } } } } } } } } }',
      'query { repository(owner: "acme", name: "repo") { pullRequest(number: 1) { comments(first: 10) { nodes { pinnedBy { issues(first: 10) { nodes { title } } } } } } } }',
      'query { repository(owner: "acme", name: "repo") { issue(number: 1) { reactionGroups { users { nodes { commitComments(first: 10) { nodes { body } } } } } } } }',
      'query { repository(owner: "acme", name: "repo") { pullRequest(number: 1) { author { ... on User { pullRequests(first: 10) { nodes { title } } } } } } }',
      'query { repository(owner: "acme", name: "repo") { pullRequest(number: 1) { author { user { pullRequests(first: 10) { nodes { title } } } } } } }',
      'query { repository(owner: "acme", name: "repo") { pullRequest(number: 1) { projectItems(first: 10) { nodes { fieldValueByName(name: "x") { ... on ProjectV2ItemFieldUserValue { users(first: 10) { nodes { pullRequests(first: 10) { nodes { title } } } } } } } } } } }',
      'query { repository(owner: "acme", name: "repo") { pullRequest(number: 1) { commits(first: 1) { nodes { commit { signature { signer { pullRequests(first: 10) { nodes { title } } } } } } } } } }',
      'query { repository(owner: "acme", name: "repo") { pullRequest(number: 1) { author { ... on Mannequin { claimant { pullRequests(first: 10) { nodes { title } } } } } } } }',
      'query { repository(owner: "acme", name: "repo") { invitation { invitee { pullRequests(first: 10) { nodes { title } } } } } }',
      'query { repository(owner: "acme", name: "repo") { invitation { inviter { organization(login: "other") { login } } } } }',
      'query { repository(owner: "acme", name: "repo") { owner { ... on ProfileOwner { pullRequests(first: 10) { nodes { title } } } } } }',
      'query { repository(owner: "acme", name: "repo") { owner { ... on Sponsorable { issues(first: 10) { nodes { title } } } } } }',
      'query { repository(owner: "acme", name: "repo") { owner { ... on User { organization(login: "other") { login } } } } }',
      'query { repository(owner: "acme", name: "repo") { owner { ... on User { projects(first: 10) { nodes { name } } } } } }',
      'query { repository(owner: "acme", name: "repo") { owner { ... on User { projectV2(number: 1) { title } } } } }',
      'query { repository(owner: "acme", name: "repo") { releases(first: 1) { nodes { mentions(first: 10) { nodes { organization(login: "other") { login } } } } } } }',
      'query { repository(owner: "acme", name: "repo") { pullRequest(number: 1) { reviewThreads(first: 1) { nodes { resolvedBy { pullRequests(first: 10) { nodes { repository { nameWithOwner } } } } } } } } }',
      'query { repository(owner: "acme", name: "repo") { vulnerabilityAlerts(first: 1) { nodes { dismisser { issues(first: 10) { nodes { title } } } } } } }',
      'query { repository(owner: "acme", name: "repo") { discussion(number: 1) { answerChosenBy { ... on User { pullRequests(first: 10) { nodes { title } } } } } } }',
      'query { repository(owner: "acme", name: "repo") { issue(number: 1) { timelineItems(first: 10) { nodes { ... on CommentDeletedEvent { deletedCommentAuthor { ... on User { pullRequests(first: 10) { nodes { title } } } } } } } } } }',
      'query { repository(owner: "acme", name: "repo") { pullRequest(number: 1) { reviewRequests(first: 10) { nodes { requestedReviewer { ... on User { pullRequests(first: 10) { nodes { title } } } } } } } } }',
      'query { repository(owner: "acme", name: "repo") { pullRequest(number: 1) { reviewRequests(first: 10) { nodes { requestedReviewer { ... on Team { repositories(first: 10) { nodes { nameWithOwner } } } } } } } } }',
      'query { repository(owner: "acme", name: "repo") { pullRequest(number: 1) { reviewRequests(first: 10) { nodes { requestedReviewer { ... on Team { members(first: 10) { nodes { user { pullRequests(first: 10) { nodes { title } } } } } } } } } } } }',
      'query { repository(owner: "acme", name: "repo") { contributors(first: 10) { nodes { pullRequests(first: 10) { nodes { title } } } } } }',
      'query { repository(owner: "acme", name: "repo") { owner { ... on ProjectOwner { projects(first: 10) { nodes { name } } } } } }',
      'query { repository(owner: "acme", name: "repo") { owner { ... on ProjectV2Owner { projectsV2(first: 10) { nodes { title } } } } } }',
      'query { repository(owner: "acme", name: "repo") { owner { ... on User { commitComments(first: 10) { nodes { body } } } } } }',
      'query { repository(owner: "acme", name: "repo") { pullRequest(number: 1) { comments(first: 10) { nodes { userContentEdits(first: 10) { nodes { deletedBy { pullRequests(first: 10) { nodes { title } } } } } } } } } }',
      'query { repository(owner: "acme", name: "repo") { commit { checkSuites(first: 10) { nodes { workflowRun { deploymentReviews(first: 10) { nodes { reviewer { pullRequests(first: 10) { nodes { title } } } } } } } } } } }',
      'query { repository(owner: "acme", name: "repo") { commit { checkSuites(first: 10) { nodes { workflowRun { pendingDeploymentRequests(first: 10) { nodes { requester { pullRequests(first: 10) { nodes { title } } } } } } } } } } }',
      'query { repository(owner: "acme", name: "repo") { vulnerabilityAlerts(first: 10) { nodes { dismissedBy { pullRequests(first: 10) { nodes { title } } } } } } }',
      'query { repository(owner: "acme", name: "repo") { pullRequest(number: 1) { lockedBy { pullRequests(first: 10) { nodes { title } } } } } }',
    ]) {
      expect(graphql({ query })).toEqual({ allowed: false, reason: 'operation_not_allowed' });
    }
    for (const query of [
      'query { repository(owner: "acme", name: "repo") { pullRequests(first: 10) { nodes { title } } issues(first: 10) { nodes { title } } } }',
      'query { repository(owner: "acme", name: "repo") { releases(first: 1) { nodes { mentions(first: 10) { totalCount nodes { login } } } } } }',
      'query { repository(owner: "acme", name: "repo") { pullRequest(number: 1) { reactionGroups { users { totalCount nodes { login } } } } } }',
      'query { repository(owner: "acme", name: "repo") { releases(first: 1) { nodes { releaseAssets(first: 10) { nodes { uploadedBy { login } } } } } } }',
      'query { repository(owner: "acme", name: "repo") { pullRequest(number: 1) { comments(first: 10) { nodes { pinnedBy { login } } } } } }',
      'query { repository(owner: "acme", name: "repo") { pullRequest(number: 1) { projectItems(first: 10) { nodes { fieldValueByName(name: "x") { ... on ProjectV2ItemFieldUserValue { users(first: 10) { nodes { login } } } } } } } } }',
      'query { repository(owner: "acme", name: "repo") { invitation { invitee { login } inviter { login } } } }',
      'query { repository(owner: "acme", name: "repo") { owner { ... on ProfileOwner { login } ... on Sponsorable { __typename } } } }',
      'query { repository(owner: "acme", name: "repo") { commitComments(first: 10) { nodes { body } } } }',
      'query { repository(owner: "acme", name: "repo") { contributors(first: 10) { nodes { login } } } }',
      'query { repository(owner: "acme", name: "repo") { pullRequest(number: 1) { reviewThreads(first: 1) { nodes { resolvedBy { login } } } } } }',
      'query { repository(owner: "acme", name: "repo") { pullRequest(number: 1) { reviewRequests(first: 10) { nodes { requestedReviewer { ... on Team { organization { login } name } } } } } } }',
      'query { organization(login: "acme") { id } }',
      'query { repository(owner: "acme", name: "repo") { recentProjects(first: 10) { nodes { title } } } }',
      'query { repository(owner: "acme", name: "repo") { pullRequest(number: 1) { comments(first: 10) { nodes { userContentEdits(first: 10) { nodes { deletedBy { login } } } } } } } }',
      'query { repository(owner: "acme", name: "repo") { commit { checkSuites(first: 10) { nodes { workflowRun { deploymentReviews(first: 10) { nodes { reviewer { login } } } } } } } } }',
    ]) {
      expect(graphql({ query })).toEqual({ allowed: true, repositoryNodeIds: [] });
    }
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
    for (const resourceUrl of [
      'https://github.com/acme/repo',
      'https://github.com/acme/repo/pull/1',
      'https://github.com/ACME/REPO/pull/1',
      'https://github.com/acme/repo%2Fpull/1',
    ]) {
      expect(graphql({ query: `query { resource(url: "${resourceUrl}") { url } }` })).toEqual({
        allowed: true,
        repositoryNodeIds: [],
      });
    }
    for (const resourceUrl of [
      'https://github.com/acme/other/pull/1',
      'https://github.com/acme/repo-other/pull/1',
      'https://example.com/acme/repo/pull/1',
      'http://github.com/acme/repo/pull/1',
      ['https://', 'u', ':', 'p', '@', 'github.com/acme/repo/pull/1'].join(''),
      'https://github.com:8443/acme/repo/pull/1',
      'https://github.com/acme/repo/pull/1#fragment',
      'https://github.com/acme/../other/pull/1',
    ]) {
      expect(graphql({ query: `query { resource(url: "${resourceUrl}") { url } }` })).toEqual({
        allowed: false,
        reason: 'repository_mismatch',
      });
    }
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
    expect(MAX_LEGACY_GRAPHQL_BODY_BYTES).toBe(MAX_GITHUB_LEGACY_GRAPHQL_BYTES);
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
    const invalidBodies: [string, Uint8Array][] = [
      ['text/plain', encode({ query: '{ viewer { login } }' })],
      ['application/json', new TextEncoder().encode('\uFEFF{"query":"{ viewer { login } }"}')],
      [
        'application/json',
        new Uint8Array([
          ...new TextEncoder().encode('{"query":"query { viewer { login } } # '),
          0xff,
          ...new TextEncoder().encode('\\n"}'),
        ]),
      ],
      ['application/json', new TextEncoder().encode('{bad json')],
    ];
    for (const [contentType, body] of invalidBodies) {
      expect(authorizeLegacyGitHubGraphql({ contentType, body }, repository)).toEqual({
        allowed: false,
        reason: 'invalid_upstream_request',
      });
    }
    expect(graphql({ query: 'subscription { viewer { login } }' })).toEqual({
      allowed: false,
      reason: 'operation_not_allowed',
    });
  });
});
