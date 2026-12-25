import { describe, expect, it } from 'vitest';
import {
  githubTaskGrantSchema,
  type GitHubTaskGrant,
} from '@kilocode/worker-utils/github-task-grant';
import { authorizeGitHubTaskRequest, type GitHubTaskRequest } from './github-task-policy.js';

const grant: GitHubTaskGrant = {
  revision: 1,
  scopeId: 'worktree_security_test',
  repository: {
    id: 101,
    nodeId: 'R_fixture_a',
    owner: 'na2-org',
    name: 'cloud-agent-security-test-a',
  },
  taskRef: 'refs/heads/kilo/security-test',
};
const repository = `https://api.github.com/repos/${grant.repository.owner}/${grant.repository.name}`;
const git = `https://github.com/${grant.repository.owner}/${grant.repository.name}.git`;
const bytes = (text: string) => new TextEncoder().encode(text);
const json = (url: string, body: unknown, method = 'POST'): GitHubTaskRequest => ({
  method,
  url,
  contentType: 'application/json',
  body: bytes(JSON.stringify(body)),
});
const authorize = (request: GitHubTaskRequest) => authorizeGitHubTaskRequest(request, grant);
const graphql = (query: string, variables?: Record<string, unknown>) =>
  authorize(json('https://api.github.com/graphql', { query, variables }));
const read = { allowed: true, operation: 'read', checks: [] };
const write = { allowed: true, operation: 'write', checks: [] };

describe('numeric GitHub repository paths', () => {
  const numeric = `https://api.github.com/repositories/${grant.repository.id}`;
  it.each([numeric, `${numeric}/pulls`, `${numeric}/pulls?page=2&per_page=100`])(
    'reads the granted repository by numeric ID: %s',
    url => {
      expect(authorize({ method: 'GET', url })).toEqual(read);
    }
  );
  it.each([`${numeric}/tarball`, `${numeric}/zipball/main`, `${numeric}/tarball/v1.0.0`])(
    'reads an archive of the granted repository by numeric ID: %s',
    url => {
      expect(authorize({ method: 'GET', url })).toEqual(read);
    }
  );
  it.each([
    'https://api.github.com/repositories/202/tarball',
    'https://api.github.com/repositories/202/zipball/main',
  ])('rejects an archive of another numeric repository ID: %s', url => {
    expect(authorize({ method: 'GET', url })).toEqual({
      allowed: false,
      reason: 'repository_mismatch',
    });
  });
  it('applies the repository write policy to the granted numeric ID', () => {
    expect(authorize(json(`${numeric}/issues/42/comments`, { body: 'done' }))).toEqual(write);
    expect(authorize(json(`${numeric}/hooks`, { name: 'web' }))).toEqual({
      allowed: false,
      reason: 'operation_not_allowed',
    });
  });
  it.each([
    'https://api.github.com/repositories/202/pulls',
    'https://api.github.com/repositories/0/pulls',
    'https://api.github.com/repositories/0101/pulls',
    'https://api.github.com/repositories/abc/pulls',
    'https://api.github.com/repositories/99999999999999999999/pulls',
    'https://api.github.com/repositories/9007199254740993/pulls',
  ])('rejects a numeric ID other than the granted repository: %s', url => {
    expect(authorize({ method: 'GET', url })).toEqual({
      allowed: false,
      reason: 'repository_mismatch',
    });
    expect(authorize(json(url.replace(/pulls$/, 'issues'), { title: 'x' }))).toEqual({
      allowed: false,
      reason: 'repository_mismatch',
    });
  });
  it.each([
    `https://api.github.com/repositories/${grant.repository.id}/../202/pulls`,
    `https://api.github.com/repositories/${grant.repository.id}/%2e%2e/202/pulls`,
    'https://api.github.com/repositories/%31%30%31/pulls',
    'https://api.github.com/repositories//pulls',
  ])('rejects traversal and encoded IDs: %s', url => {
    expect(authorize({ method: 'GET', url }).allowed).toBe(false);
  });
});

describe('GitHub repository write boundary', () => {
  it('permits LFS pre-push lock verification without granting lock management', () => {
    expect(
      authorize({
        ...json(`${git}/info/lfs/locks/verify`, { ref: { name: grant.taskRef } }),
        contentType: 'application/vnd.git-lfs+json',
      })
    ).toEqual(write);
  });
  it.each([
    ['POST', '/info/lfs/locks'],
    ['GET', '/info/lfs/locks'],
    ['POST', '/info/lfs/locks/42/unlock'],
  ])('keeps task lock management outside the supported operation set: %s %s', (method, path) => {
    expect(
      authorize({
        ...json(`${git}${path}`, {}, method),
        contentType: 'application/vnd.git-lfs+json',
      }).allowed
    ).toBe(false);
  });

  it.each(['main', 'other', 'kilo/security-test'])(
    'permits Git pushes and PR creation from %s',
    branch => {
      expect(
        authorize({
          method: 'POST',
          url: `${git}/git-receive-pack`,
          contentType: 'application/x-git-receive-pack-request',
          body: bytes(branch),
        })
      ).toEqual(write);
      expect(
        authorize(json(`${repository}/pulls`, { title: 'PR', head: branch, base: 'main' }))
      ).toEqual(write);
      expect(
        graphql(
          'mutation($input:CreatePullRequestInput!){createPullRequest(input:$input){pullRequest{id}}}',
          {
            input: {
              repositoryId: grant.repository.nodeId,
              headRefName: branch,
              baseRefName: 'main',
              title: 'PR',
            },
          }
        )
      ).toEqual(write);
    }
  );

  it.each([
    ['/pulls/42', { title: 'Updated' }, 'PATCH'],
    ['/issues', { title: 'Issue', body: 'Details', labels: ['bug'] }, 'POST'],
    ['/issues/7', { state: 'closed' }, 'PATCH'],
    ['/issues/7/comments', { body: 'Issue or PR comment' }, 'POST'],
    ['/issues/comments/9', { body: 'Edited comment' }, 'PATCH'],
    ['/pulls/7/reviews', { event: 'APPROVE', body: 'Reviewed' }, 'POST'],
    ['/pulls/7/reviews', { event: 'COMMENT', body: 'Reviewed' }, 'POST'],
    [
      '/pulls/7/comments',
      { body: 'Inline', path: 'index.ts', line: 3, commit_id: 'a'.repeat(40) },
      'POST',
    ],
    ['/pulls/7/comments/9/replies', { body: 'Reply' }, 'POST'],
  ])('allows repository workflow writes to %s', (path, body, method) => {
    expect(authorize(json(`${repository}${path}`, body, method))).toEqual(write);
    expect(
      authorize(json(`${repository.replace('test-a', 'test-b')}${path}`, body, method)).allowed
    ).toBe(false);
    expect(
      authorize(json(`${repository.replace('na2-org', 'personal-user')}${path}`, body, method))
        .allowed
    ).toBe(false);
  });

  it.each(['na2-org/other', 'personal-user/private', 'public-owner/public'])(
    'denies pushes and receive negotiation to %s',
    target => {
      for (const request of [
        {
          method: 'POST',
          url: `https://github.com/${target}.git/git-receive-pack`,
          contentType: 'application/x-git-receive-pack-request',
        },
        {
          method: 'GET',
          url: `https://github.com/${target}.git/info/refs?service=git-receive-pack`,
        },
      ])
        expect(authorize(request)).toEqual({ allowed: false, reason: 'repository_mismatch' });
    }
  );

  it('checks opaque PR and issue IDs against the current repository', () => {
    expect(
      graphql(
        'mutation($input:UpdatePullRequestInput!){updatePullRequest(input:$input){pullRequest{id}}}',
        {
          input: { pullRequestId: 'PR_other_branch', title: 'Updated' },
        }
      )
    ).toEqual({
      allowed: true,
      operation: 'write',
      checks: [{ kind: 'repository-pull-request-node', nodeId: 'PR_other_branch' }],
    });
    expect(
      graphql(
        'mutation($input:AddCommentInput!){addComment(input:$input){commentEdge{node{id}}}}',
        {
          input: { subjectId: 'I_or_PR', body: 'Comment' },
        }
      )
    ).toEqual({
      allowed: true,
      operation: 'write',
      checks: [{ kind: 'repository-subject-node', nodeId: 'I_or_PR' }],
    });
    expect(
      graphql('mutation($input:UpdateIssueInput!){updateIssue(input:$input){issue{id}}}', {
        input: { id: 'I_current', title: 'Updated' },
      })
    ).toEqual({
      allowed: true,
      operation: 'write',
      checks: [{ kind: 'repository-issue-node', nodeId: 'I_current' }],
    });
  });

  it('allows issue creation only in the selected repository', () => {
    const query = 'mutation($input:CreateIssueInput!){createIssue(input:$input){issue{id title}}}';
    expect(
      graphql(query, { input: { repositoryId: grant.repository.nodeId, title: 'Issue' } })
    ).toEqual(write);
    expect(graphql(query, { input: { repositoryId: 'R_personal', title: 'Issue' } }).allowed).toBe(
      false
    );
  });

  it('enforces the same field validation on REST and GraphQL task mutations', () => {
    const createPullRequest =
      'mutation($input:CreatePullRequestInput!){createPullRequest(input:$input){pullRequest{id}}}';
    const input = {
      repositoryId: grant.repository.nodeId,
      headRefName: 'main',
      baseRefName: 'main',
      title: 'PR',
    };
    const invalid = { allowed: false, reason: 'invalid_upstream_request' };

    expect(authorize(json(`${repository}/pulls`, { title: 'PR', head: '', base: 'main' }))).toEqual(
      invalid
    );
    expect(graphql(createPullRequest, { input: { ...input, headRefName: '' } })).toEqual(invalid);
    expect(graphql(createPullRequest, { input: { ...input, repositoryId: '' } })).toEqual(invalid);
    expect(
      authorize(json(`${repository}/pulls`, { title: '', head: 'main', base: 'main' }))
    ).toEqual(invalid);
    expect(graphql(createPullRequest, { input: { ...input, title: '' } })).toEqual(invalid);
    expect(authorize(json(`${repository}/pulls`, { title: 'PR', head: 'main', base: '' }))).toEqual(
      invalid
    );
    expect(graphql(createPullRequest, { input: { ...input, baseRefName: '' } })).toEqual(invalid);
    expect(
      authorize(
        json(`${repository}/pulls/7/reviews`, {
          event: 'INVALID',
          commit_id: 'a'.repeat(40),
        })
      )
    ).toEqual(invalid);
    expect(
      graphql(
        'mutation($input:AddPullRequestReviewInput!){addPullRequestReview(input:$input){pullRequestReview{id}}}',
        {
          input: {
            pullRequestId: 'PR_1',
            event: 'INVALID',
            commitOID: 'a'.repeat(40),
          },
        }
      )
    ).toEqual(invalid);
  });
});

describe('GitHub branch reads', () => {
  it.each(['/branches/main', '/branches/kilo/task', '/branches/kilo%2Ftask', '/branches/feat/a/b'])(
    'allows branch read %s',
    path => {
      for (const method of ['GET', 'HEAD']) {
        expect(authorize({ method, url: `${repository}${path}` })).toEqual(read);
        expect(
          authorize({
            method,
            url: `https://api.github.com/repositories/${grant.repository.id}${path}`,
          })
        ).toEqual(read);
      }
    }
  );

  it.each([
    '/branches/main/protection',
    '/branches/main%2Fprotection',
    '/branches/KILO%2Ftask%2FPROTECTION',
    '/branches/kilo/task/protection',
    '/branches/main/protection/required_status_checks',
  ])('denies branch protection read %s', path => {
    for (const method of ['GET', 'HEAD']) {
      expect(authorize({ method, url: `${repository}${path}` })).toEqual({
        allowed: false,
        reason: 'operation_not_allowed',
      });
      expect(
        authorize({
          method,
          url: `https://api.github.com/repositories/${grant.repository.id}${path}`,
        })
      ).toEqual({
        allowed: false,
        reason: 'operation_not_allowed',
      });
    }
  });

  it.each(['/branches/', '/branches/kilo/', '/branches/kilo%2F'])(
    'denies trailing-slash branch path %s',
    path => {
      expect(authorize({ method: 'GET', url: `${repository}${path}` })).toEqual({
        allowed: false,
        reason: 'operation_not_allowed',
      });
    }
  );

  it.each(['/branches/kilo//task', '/branches/kilo/%2e%2e/task'])(
    'denies traversal or double-slash branch path %s',
    path => {
      expect(authorize({ method: 'GET', url: `${repository}${path}` })).toEqual({
        allowed: false,
        reason: 'invalid_upstream_url',
      });
    }
  );

  it.each(['/branches/kilo/task', '/branches/kilo%2Ftask'])('denies branch write %s', path => {
    for (const method of ['POST', 'PATCH', 'PUT']) {
      expect(authorize({ method, url: `${repository}${path}` })).toEqual({
        allowed: false,
        reason: 'operation_not_allowed',
      });
    }
  });
});

describe('GitHub repository reads', () => {
  it.each([
    '',
    '/contents/src%2Findex.ts',
    '/pulls/42',
    '/pulls/42/files',
    '/issues/7/comments',
    '/commits/abc/check-runs',
    '/actions/runs/123/jobs',
    '/tarball',
    '/zipball/main',
  ])('allows selected repository read %s', path =>
    expect(authorize({ method: 'GET', url: `${repository}${path}` })).toEqual(read)
  );

  it.each(['na2-org/other', 'personal-user/private', 'public-owner/public'])(
    'requires trusted read authorization for %s across REST, Git, archives and GraphQL',
    target => {
      const [owner, name] = target.split('/');
      const expected = {
        allowed: true,
        operation: 'read',
        checks: [{ kind: 'repository-read', owner, name }],
      };
      for (const request of [
        { method: 'GET', url: `https://api.github.com/repos/${target}/contents/file` },
        { method: 'HEAD', url: `https://api.github.com/repos/${target}/zipball/main` },
        {
          method: 'GET',
          url: `https://github.com/${target}.git/info/refs?service=git-upload-pack`,
        },
        { method: 'POST', url: `https://github.com/${target}.git/git-upload-pack` },
      ])
        expect(authorize(request)).toEqual(expected);
      expect(
        graphql(
          'query($owner:String!,$name:String!){repository(owner:$owner,name:$name){object(expression:"HEAD:file"){... on Blob{text}}}}',
          { owner, name }
        )
      ).toEqual(expected);
    }
  );

  it.each(['orgs', 'users'])('allows discovery only under the current owner through /%s', kind => {
    expect(
      authorize({ method: 'GET', url: `https://api.github.com/${kind}/na2-org/repos` })
    ).toEqual({ allowed: true, operation: 'read', checks: [{ kind: 'owner-read' }] });
    expect(
      authorize({ method: 'GET', url: `https://api.github.com/${kind}/personal-user/repos` })
        .allowed
    ).toBe(false);
  });

  it.each(['organization', 'user'])('limits GraphQL %s discovery to the current owner', field => {
    const query = `query($login:String!){${field}(login:$login){repositories(first:10){nodes{name}}}}`;
    expect(graphql(query, { login: 'na2-org' })).toEqual({
      allowed: true,
      operation: 'read',
      checks: [{ kind: 'owner-read' }],
    });
    expect(graphql(query, { login: 'personal-user' }).allowed).toBe(false);
  });

  it.each(['organization', 'user'])(
    'preserves metadata discovery through GraphQL %s connections and edges',
    field => {
      expect(
        graphql(`query {
          ${field}(login:"na2-org") {
            repositories(first:10) {
              ... on RepositoryConnection {
                totalCount
                pageInfo { hasNextPage endCursor }
                nodes { name defaultBranchRef { name target { oid } } }
                edges { cursor node { ...RepositoryMetadata } }
              }
            }
          }
        }
        fragment RepositoryMetadata on Repository { id nameWithOwner owner { login } }`)
      ).toEqual({ allowed: true, operation: 'read', checks: [{ kind: 'owner-read' }] });
    }
  );

  it.each(['organization', 'user'])(
    'denies repository contents reached through GraphQL %s discovery',
    field => {
      for (const selection of [
        'nodes { object(expression:"HEAD:file") { ... on Blob { text } } }',
        'edges { node { object(expression:"HEAD") { ... on Tree { entries { name object { ... on Blob { text } } } } } } }',
        'nodes { defaultBranchRef { target { ... on Commit { message } } } }',
        'nodes { issues(first:1) { nodes { body } } }',
        'nodes { ...RepositoryContents }',
      ]) {
        const fragment = selection.includes('RepositoryContents')
          ? 'fragment RepositoryContents on Repository { object(expression:"HEAD:file") { ... on Blob { text } } }'
          : '';
        expect(
          graphql(
            `query { ${field}(login:"na2-org") { repositories(first:10) { ${selection} } } } ${fragment}`
          )
        ).toMatchObject({ allowed: false });
      }
    }
  );

  it('checks all repository selections, including aliases and skipped fields', () => {
    expect(
      graphql(
        '{repository(owner:"na2-org",name:"cloud-agent-security-test-a"){id} personal:repository(owner:"personal-user",name:"private") @skip(if:true){id}}'
      )
    ).toEqual({
      allowed: true,
      operation: 'read',
      checks: [{ kind: 'repository-read', owner: 'personal-user', name: 'private' }],
    });
  });
});

describe('GitHub LFS repository boundary', () => {
  const object = { oid: 'a'.repeat(64), size: 17 };
  const batchUrl = `${git}/info/lfs/objects/batch`;
  const lfs = (url: string, body: unknown) => ({
    ...json(url, body),
    contentType: 'application/vnd.git-lfs+json; charset=utf-8',
  });
  it.each(['main', 'other'])(
    'allows uploads to any valid branch %s in the current repository',
    branch => {
      const batch = lfs(batchUrl, {
        operation: 'upload',
        objects: [object],
        ref: { name: `refs/heads/${branch}` },
      });
      expect(authorize(batch)).toEqual(write);
      expect(authorize({ ...batch, url: batch.url.replace('test-a', 'test-b') }).allowed).toBe(
        false
      );
    }
  );
  it('checks other-repository download batches and managed downloads as reads', () => {
    for (const request of [
      lfs(batchUrl.replace('test-a', 'test-b'), { operation: 'download', objects: [object] }),
      {
        method: 'GET',
        url: `${git.replace('test-a', 'test-b')}/info/lfs/kilo-download/${object.oid}?size=17`,
      },
    ])
      expect(authorize(request)).toEqual({
        allowed: true,
        operation: 'read',
        checks: [
          { kind: 'repository-read', owner: 'na2-org', name: 'cloud-agent-security-test-b' },
        ],
      });
  });
  it.each([
    { operation: 'upload', objects: [object] },
    { operation: 'download', objects: [object, object] },
    { operation: 'download', objects: [{ ...object, size: -1 }] },
    { operation: 'download', objects: [{ ...object, oid: '../other' }] },
    { operation: 'download', objects: [object], url: 'https://other.example' },
  ])('rejects unsupported LFS input', body =>
    expect(authorize(lfs(batchUrl, body)).allowed).toBe(false)
  );
});

describe('GitHub authorization parsing', () => {
  it.each([
    `${repository}/../other`,
    `${repository}/%2e%2e/other`,
    `${repository}/%252e%252e/other`,
    `${repository}/contents/%5c..%5csecret`,
    `${repository}/contents/%00`,
    `${repository}/contents/%`,
    `${repository}/contents/a#fragment`,
    `${repository}/contents/a\n`,
    `${repository.replace('https:', 'http:')}/contents/a`,
    `${repository.replace('api.github.com', 'api.github.com:8443')}/contents/a`,
    `${repository.replace('api.github.com', 'api.github.com.evil.example')}/contents/a`,
    `${repository.replace('na2-org', 'na2-org%2fother')}/contents/a`,
  ])('rejects unsafe URLs %s', url =>
    expect(authorize({ method: 'GET', url }).allowed).toBe(false)
  );

  it.each([
    '/user/repos',
    '/user/orgs',
    '/repositories/102/contents/file',
    '/search/code?q=private',
    '/orgs/personal-user/repos',
  ])('denies unbounded account reads %s', path =>
    expect(authorize({ method: 'GET', url: `https://api.github.com${path}` }).allowed).toBe(false)
  );
  it.each(['/actions/secrets', '/hooks', '/actions/runners/registration-token'])(
    'denies credential and administrative endpoints %s',
    path => expect(authorize({ method: 'GET', url: `${repository}${path}` }).allowed).toBe(false)
  );
  it.each([
    '{viewer{repositories(first:10){nodes{name}}}}',
    '{node(id:"R_personal"){... on Repository{name}}}',
    '{search(query:"private",type:REPOSITORY,first:10){nodes{... on Repository{name}}}}',
    '{repository(owner:"na2-org",name:"cloud-agent-security-test-a"){owner{... on Organization{repositories(first:10){nodes{name}}}}}}',
    '{repository(owner:"na2-org",name:"cloud-agent-security-test-a"){parent{object(expression:"HEAD:secret"){... on Blob{text}}}}}',
    '{repository(owner:"na2-org",name:"cloud-agent-security-test-a"){pullRequests(first:1000){nodes{id}}}}',
    'query A{viewer{login}} query B{viewer{login}}',
    '{repository(owner:"na2-org",name:"cloud-agent-security-test-a"){...cycle}} fragment cycle on Repository{...cycle}',
  ])('denies alternate GraphQL authority paths %s', query =>
    expect(graphql(query).allowed).toBe(false)
  );

  it('rejects unsupported write fields and mutation URL parameters', () => {
    expect(
      authorize(
        json(`${repository}/pulls`, {
          title: 'PR',
          head: 'main',
          base: 'other',
          head_repo: 'other',
        })
      ).allowed
    ).toBe(false);
    expect(
      authorize(json(`${repository}/issues?access_token=synthetic`, { title: 'Issue' })).allowed
    ).toBe(false);
    expect(
      authorize({ ...json(`${repository}/issues`, { title: 'Issue' }), contentType: 'text/plain' })
        .allowed
    ).toBe(false);
  });
  it.each(['refs/heads/a..b', 'refs/heads/.hidden', 'refs/heads/a b', 'refs/heads/a.lock'])(
    'still validates persisted task metadata %s',
    taskRef => expect(githubTaskGrantSchema.safeParse({ ...grant, taskRef }).success).toBe(false)
  );
});
