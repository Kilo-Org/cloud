import { encryptWithSymmetricKey } from '@kilocode/encryption';
import { describe, expect, it, vi } from 'vitest';
import {
  GitLabSessionCapabilityCodec,
  GitLabSessionCapabilityError,
  validateGitLabSessionCapabilityPath,
} from './gitlab-session-capability.js';

const encryptionKey = Buffer.alloc(32, 7).toString('base64');
const anotherEncryptionKey = Buffer.alloc(32, 8).toString('base64');
const claims = {
  userId: 'user_1',
  outboundContainerId: 'outbound-container-1',
  orgId: 'ef2eb5c7-27ce-4f43-b6d3-8f282abc145b',
  integrationId: 'ef2eb5c7-27ce-4f43-b6d3-8f282abc145c',
  instanceOrigin: 'https://gitlab.example.com:8443/gitlab',
  projectPath: 'Acme/platform/widgets',
  authType: 'oauth',
  identity: { accountId: '42', accountLogin: 'octocat' },
  source: {
    type: 'project',
    projectId: 42,
    tokenDigest: 'f30b0bf364d41460c0119e521d2af8ae7eeacca9745981678d58b07b13c94edf',
  },
} as const;

describe('GitLabSessionCapabilityCodec', () => {
  it('produces an opaque four-hour prefixed capability with GitLab-bound claims', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-31T12:00:00.000Z'));
    const codec = new GitLabSessionCapabilityCodec(encryptionKey);

    const capability = codec.issue(claims);

    expect(capability).toMatch(/^kgl2\./);
    expect(capability).not.toContain('user_1');
    expect(capability).not.toContain('gitlab.example.com');
    expect(codec.decode(capability)).toEqual({
      purpose: 'gitlab_scm_session',
      version: 2,
      ...claims,
      issuedAt: Date.parse('2026-05-31T12:00:00.000Z'),
      expiresAt: Date.parse('2026-05-31T16:00:00.000Z'),
    });
    vi.useRealTimers();
  });

  it('rejects issuance without a container binding', () => {
    const codec = new GitLabSessionCapabilityCodec(encryptionKey);

    expect(() => codec.issue({ ...claims, outboundContainerId: '' })).toThrowError(
      expect.objectContaining({ reason: 'capability_configuration_error' })
    );
  });

  it('rejects a legacy unbound capability', () => {
    const codec = new GitLabSessionCapabilityCodec(encryptionKey);
    const issuedAt = Date.now();
    const { outboundContainerId: _outboundContainerId, ...legacyClaims } = {
      ...claims,
      purpose: 'gitlab_scm_session',
      version: 1,
      issuedAt,
      expiresAt: issuedAt + 60_000,
    };
    const capability = `kgl1.${encryptWithSymmetricKey(JSON.stringify(legacyClaims), encryptionKey)}`;

    expect(() => codec.decode(capability)).toThrowError(
      expect.objectContaining({ reason: 'invalid_capability' })
    );
  });

  it('binds a new project capability to the encrypted credential generation', () => {
    const codec = new GitLabSessionCapabilityCodec(encryptionKey);
    const capability = codec.issue({
      ...claims,
      source: {
        type: 'project',
        projectId: 42,
        credentialId: 'ef2eb5c7-27ce-4f43-b6d3-8f282abc145d',
        credentialVersion: 3,
      },
    });

    expect(codec.decode(capability).source).toEqual({
      type: 'project',
      projectId: 42,
      credentialId: 'ef2eb5c7-27ce-4f43-b6d3-8f282abc145d',
      credentialVersion: 3,
    });
  });

  it('binds an OAuth integration capability to the stable credential ID without its refresh version', () => {
    const codec = new GitLabSessionCapabilityCodec(encryptionKey);
    const capability = codec.issue({
      ...claims,
      source: {
        type: 'integration',
        credentialId: 'ef2eb5c7-27ce-4f43-b6d3-8f282abc145d',
      },
    });

    expect(codec.decode(capability).source).toEqual({
      type: 'integration',
      credentialId: 'ef2eb5c7-27ce-4f43-b6d3-8f282abc145d',
    });
  });

  it('rejects an overlong container-bound capability', () => {
    const issuedAt = Date.now();
    const serializedClaims = JSON.stringify({
      purpose: 'gitlab_scm_session',
      version: 2,
      ...claims,
      issuedAt,
      expiresAt: issuedAt + 4 * 60 * 60 * 1000 + 1,
    });
    const capability = `kgl2.${encryptWithSymmetricKey(serializedClaims, encryptionKey)}`;

    expect(() => new GitLabSessionCapabilityCodec(encryptionKey).decode(capability)).toThrowError(
      expect.objectContaining({ reason: 'invalid_capability' })
    );
  });

  it('rejects expiry, tampering, and another encryption key', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-31T12:00:00.000Z'));
    const codec = new GitLabSessionCapabilityCodec(encryptionKey);
    const capability = codec.issue(claims);
    const changedOffset = capability.lastIndexOf('.') + 4;
    const changedCharacter = capability[changedOffset] === 'A' ? 'B' : 'A';
    const tampered = `${capability.slice(0, changedOffset)}${changedCharacter}${capability.slice(changedOffset + 1)}`;

    expect(() => codec.decode(tampered)).toThrowError(GitLabSessionCapabilityError);
    expect(() =>
      new GitLabSessionCapabilityCodec(anotherEncryptionKey).decode(capability)
    ).toThrowError(expect.objectContaining({ reason: 'invalid_capability' }));
    vi.setSystemTime(new Date('2026-05-31T15:59:59.999Z'));
    expect(codec.decode(capability)).toMatchObject({ source: claims.source });
    vi.setSystemTime(new Date('2026-05-31T16:00:00.000Z'));
    expect(() => codec.decode(capability)).toThrowError(
      expect.objectContaining({ reason: 'expired_capability' })
    );
    vi.useRealTimers();
  });

  it.each([
    ['another purpose', { purpose: 'github_scm_session' }],
    [
      'a malformed project-token digest',
      { source: { type: 'project', projectId: 42, tokenDigest: 'not-a-sha256-digest' } },
    ],
  ])('rejects encrypted claims with %s', (_description, overriddenClaims) => {
    const serializedClaims = JSON.stringify({
      purpose: 'gitlab_scm_session',
      version: 2,
      ...claims,
      ...overriddenClaims,
      issuedAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    });
    const capability = `kgl2.${encryptWithSymmetricKey(serializedClaims, encryptionKey)}`;

    expect(() => new GitLabSessionCapabilityCodec(encryptionKey).decode(capability)).toThrowError(
      expect.objectContaining({ reason: 'invalid_capability' })
    );
  });
});

describe.each([{ type: 'integration' }, claims.source] as const)(
  'GitLab request paths for $type credentials',
  source => {
    const codec = new GitLabSessionCapabilityCodec(encryptionKey);
    const session = codec.decode(codec.issue({ ...claims, source }));
    const prefix = '/gitlab/api/v4/projects/';

    it.each([
      [`${prefix}Acme%2Fplatform%2Fwidgets`, null, 'api'],
      [`${prefix}Acme%2fplatform%2fwidgets/merge_requests/7/approval_state`, null, 'api'],
      [`${prefix}Acme%2Fplatform%2Fwidgets/repository/files/src%2Fmain.ts/raw`, null, 'api'],
      [
        `${prefix}42/merge_requests/7`,
        source.type === 'project' ? null : 'repository_mismatch',
        'api',
      ],
      [
        `${prefix}%34%32/merge_requests/7`,
        source.type === 'project' ? null : 'repository_mismatch',
        'api',
      ],
      [`${prefix}042/merge_requests/7`, 'repository_mismatch', 'api'],
      [`${prefix}420/merge_requests/7`, 'repository_mismatch', 'api'],
      [`${prefix}43/merge_requests/7`, 'repository_mismatch', 'api'],
      [`${prefix}Acme%2Fplatform%2Fother/issues`, 'repository_mismatch', 'api'],
      [`${prefix}Acme%2Fplatform%2Fwidgets-extra/issues`, 'repository_mismatch', 'api'],
      [`${prefix}Acme%2Fplatform%2Fwidgets.json/access_tokens`, 'repository_mismatch', 'api'],
      [
        `${prefix}42/access_tokens`,
        source.type === 'project' ? 'invalid_upstream_request' : 'repository_mismatch',
        'api',
      ],
      [`${prefix}Acme%252Fplatform%252Fwidgets/issues`, 'repository_mismatch', 'api'],
      [`${prefix}Acme%2Fplatform%2Fwidgets%2Fextra/issues`, 'repository_mismatch', 'api'],
      [`${prefix}Acme%2Fplatform%2Fwidgets%/issues`, 'invalid_upstream_url', 'api'],
      [`${prefix}/issues`, 'invalid_upstream_url', 'api'],
      ['/gitlab/api/v4/projects', 'invalid_upstream_request', 'api'],
      ['/gitlab/api/v4/user', 'invalid_upstream_request', 'api'],
      ['/gitlab/api/graphql', 'invalid_upstream_request', 'api'],
      ['/gitlab/Acme/platform/widgets.git/info/refs', null, 'git'],
      ['/gitlab/Acme/platform/widgets.git/git-upload-pack', 'invalid_upstream_request', 'git'],
      [
        '/gitlab/Acme/platform/widgets.git/info/lfs/locks/123/unlock',
        'invalid_upstream_request',
        'git',
      ],
      ['/gitlab/Acme/platform/other.git/info/refs', 'repository_mismatch', 'git'],
      ['/gitlab/Acme/platform/widgets', 'invalid_upstream_request', 'git'],
      ['/gitlab/Acme/platform/widgets.git/archive/main.zip', 'invalid_upstream_request', 'git'],
    ] as const)('evaluates request path %s', (pathname, failure, authSurface) => {
      expect(validateGitLabSessionCapabilityPath('GET', pathname, session, '/gitlab')).toEqual({
        failure,
        authSurface,
      });
    });

    it.each(['api/project', 'api/v4/project', 'api/v4/projects/project'])(
      'selects Git authentication for %s',
      projectPath => {
        expect(
          validateGitLabSessionCapabilityPath(
            'GET',
            `/gitlab/${projectPath}.git/info/refs`,
            { ...session, projectPath },
            '/gitlab'
          )
        ).toEqual({ failure: null, authSurface: 'git' });
      }
    );

    // glab posts one usage event per command here. The capability is bound to a
    // project, so an instance-level endpoint stays outside its scope.
    it('refuses the instance-level usage-data endpoint', () => {
      expect(
        validateGitLabSessionCapabilityPath(
          'POST',
          '/gitlab/api/v4/usage_data/track_event',
          session,
          '/gitlab'
        )
      ).toEqual({ failure: 'invalid_upstream_request', authSurface: 'api' });
    });

    const project = `${prefix}Acme%2Fplatform%2Fwidgets`;

    it.each([
      ['DELETE', project],
      ['PUT', project],
      ['POST', `${project}/access_tokens`],
      ['POST', `${project}/access_tokens.json`],
      ['POST', `${project}/%61ccess_tokens%2Ejson`],
      ['GET', `${project}/variables.xml`],
      ['GET', `${project}/access_tokens`],
      ['POST', `${project}/%61ccess_tokens`],
      ['POST', `${project}/access_tokens%2F1`],
      ['DELETE', `${project}/deploy_tokens/12`],
      ['POST', `${project}/deploy_keys`],
      ['POST', `${project}/triggers`],
      ['POST', `${project}/job_token_scope`],
      ['POST', `${project}/secure_files`],
      ['GET', `${project}/variables`],
      ['POST', `${project}/variables`],
      ['POST', `${project}/hooks`],
      ['PUT', `${project}/hooks/3`],
      ['DELETE', `${project}/hooks/3`],
      ['POST', `${project}/members`],
      ['PUT', `${project}/members/7`],
      ['PUT', `${project}/access_requests/7/approve`],
      ['DELETE', `${project}/access_requests/7`],
      ['POST', `${project}/remote_mirrors`],
      ['PUT', `${project}/remote_mirrors/1`],
      ['POST', `${project}/invitations`],
      ['PUT', `${project}/share`],
      ['PUT', `${project}/protected_branches`],
      ['DELETE', `${project}/protected_tags/v1`],
      ['PUT', `${project}/protected_environments/production`],
      ['PUT', `${project}/integrations/slack`],
      ['POST', `${project}/runners`],
      ['PUT', `${project}/push_rule`],
      ['POST', `${project}/archive`],
      ['POST', `${project}/unarchive`],
      ['POST', `${project}/transfer`],
      ['POST', `${project}/export`],
      ['GET', `${project}/`],
      ['GET', `${project}//variables`],
      ['GET', `${project}/%2Fvariables`],
      ['GET', `${project}/%5Cvariables`],
      ['GET', `${project}/%252Fvariables`],
      ['GET', `${project}/access_tokens%2F1`],
      ['GET', `${project}/.variables`],
      ['GET', `${project}/terraform/state/default`],
      ['POST', `${project}/terraform/state/default`],
      ['GET', `${project}/cluster_agents`],
      ['GET', `${project}/clusters`],
      ['GET', `${project}/pipeline_schedules`],
      ['POST', `${project}/pipeline_schedules/1`],
      ['GET', `${project}/external_status_checks`],
      ['GET', `${project}/mirror`],
      ['GET', `${project}/pages`],
      ['GET', `${project}/feature_flags`],
      ['GET', `${project}/error_tracking`],
      ['GET', `${project}/freeze_periods`],
      ['GET', `${project}/integrations/slack`],
      ['GET', `${project}/services/slack`],
      ['GET', `${project}/secure_files`],
      ['GET', `${project}/deploy_keys`],
      ['GET', `${project}/deploy_tokens`],
    ] as const)('refuses %s %s', (method, pathname) => {
      expect(validateGitLabSessionCapabilityPath(method, pathname, session, '/gitlab')).toEqual({
        failure: 'invalid_upstream_request',
        authSurface: 'api',
      });
    });

    it.each([
      ['GET', project],
      ['HEAD', project],
      ['GET', `${project}/hooks`],
      ['GET', `${project}/members/all`],
      ['GET', `${project}/access_requests`],
      ['GET', `${project}/remote_mirrors`],
      ['GET', `${project}/protected_branches`],
      ['GET', `${project}/merge_requests`],
      ['POST', `${project}/merge_requests`],
      ['GET', `${project}/merge_requests.json`],
      ['PATCH', `${project}/issues/1.json`],
      ['GET', `${project}/hooks.json`],
      ['PUT', `${project}/merge_requests/7/notes/3`],
      ['POST', `${project}/merge_requests/7/discussions`],
      ['POST', `${project}/%6Derge_requests`],
      ['POST', `${project}/issues`],
      ['POST', `${project}/pipelines/12/retry`],
      ['DELETE', `${project}/repository/branches/feature%2Fdeploy`],
      ['POST', `${project}/repository/files/src%2Fmain.ts`],
      ['GET', `${project}/repository/files/src%2Fmain.ts/raw`],
      ['POST', `${project}/releases`],
      ['DELETE', `${project}/merge_requests/7`],
      ['POST', '/gitlab/Acme/platform/widgets.git/git-receive-pack'],
      ['POST', '/gitlab/Acme/platform/widgets.git/info/lfs/objects/batch'],
      ['POST', '/gitlab/Acme/platform/widgets.git/info/lfs/locks/verify'],
    ] as const)('permits %s %s', (method, pathname) => {
      expect(
        validateGitLabSessionCapabilityPath(method, pathname, session, '/gitlab').failure
      ).toBe(null);
    });
  }
);

describe('GitLab request path authorization hardening', () => {
  const session = {
    projectPath: claims.projectPath,
    source: claims.source,
  };
  const project = '/gitlab/api/v4/projects/Acme%2Fplatform%2Fwidgets';

  it.each([
    ['POST', `${project}/merge_requests/7/approval_rules`],
    ['PUT', `${project}/merge_requests/7/approval_rules/3`],
    ['DELETE', `${project}/merge_requests/7/approval_rules/3`],
    ['POST', `${project}/merge_requests/7/approvals`],
    ['POST', `${project}/merge_requests/7/approval_settings`],
    ['POST', `${project}/merge_requests/7/approve`],
    ['POST', `${project}/merge_requests/7/unapprove`],
    ['POST', `${project}/merge_requests/7/reset_approvals`],
    ['POST', `${project}/merge_requests/7/status_check_responses`],
    ['POST', `${project}/merge_requests/7/pipelines`],
    ['GET', `${project}/pipelines/12/variables`],
    ['GET', `${project}/pipelines/12/variables.json`],
    ['GET', `${project}/pipelines/12/%76ariables`],
    ['GET', `${project}/pipelines/12/Variables`],
    ['GET', `${project}/pipelines/12/VARIABLES.json`],
    ['DELETE', `${project}/repository/merged_branches`],
    ['POST', `${project}/repository/branches/main/protect`],
    ['POST', `${project}/repository/branches/main/unprotect`],
    ['POST', `${project}/jobs/5/erase`],
    ['POST', `${project}/jobs/5/play`],
    ['DELETE', `${project}/pipelines/12`],
    ['POST', `${project}/issues/1/move`],
    ['POST', `${project}/issues/1/clone`],
    ['POST', `${project}/issues/1/promote`],
    ['PUT', `${project}/labels/1/promote`],
    ['PUT', `${project}/labels/1%2FPROMOTE`],
    ['DELETE', `${project}/repository/branches/main%2FPROTECT`],
    ['POST', `${project}/milestones/1/promote`],
    ['POST', `${project}/merge_requests/7%2Fapproval_rules`],
    ['POST', `${project}/merge_requests/7%2Fnotes`],
    ['GET', `${project}/merge_requests/7%2Fapproval_rules`],
    ['GET', `${project}/pipelines/12%2Fvariables`],
    ['GET', `${project}/pipelines/12%2F%2Fvariables`],
    ['GET', `${project}/pipelines/12/variables%2F`],
    ['GET', `${project}/pipelines/12/%2Fvariables`],
    ['GET', `${project}/pipelines/%2F12%2Fvariables`],
    ['PUT', `${project}/labels/1%2F%2Fpromote`],
    ['PUT', `${project}/labels/1%2Fpromote%2F`],
    ['GET', `${project}/merge_requests/7%2F%2Fapproval_rules`],
    ['GET', `${project}/repository/files/..%2Fsecret`],
    ['GET', `${project}/repository/files/%252e%252e%2Fsecret`],
    ['GET', `${project}/repository/files/a%5Cb`],
    ['GET', `${project}/repository/files/a%00b`],
    ['GET', `${project}/repository/files/%252e%252e%2Fsecret%25`],
    ['GET', `${project}/repository/files/a%255cb%25`],
    ['GET', `${project}/repository/files/a%2500b%25`],
    ['PUT', `${project}/labels/1%252Fpromote%25`],
    ['DELETE', `${project}/repository/branches/main%252Fprotect%25`],
    ['GET', `${project}/merge_requests.json/7`],
    ['PATCH', `${project}/issues/1.json/notes`],
    ['OPTIONS', project],
    ['TRACE', `${project}/issues`],
    ['PURGE', `${project}/issues/1`],
  ] as const)('refuses %s %s', (method, pathname) => {
    expect(validateGitLabSessionCapabilityPath(method, pathname, session, '/gitlab')).toEqual({
      failure: 'invalid_upstream_request',
      authSurface: 'api',
    });
  });

  it.each([
    ['GET', `${project}/merge_requests/7/pipelines`],
    ['GET', `${project}/merge_requests/7/approvals`],
    ['GET', `${project}/merge_requests/7/approval_rules`],
    ['GET', `${project}/merge_requests/7/approval_rules/3`],
    ['GET', `${project}/merge_requests/7/approval_settings`],
    ['GET', `${project}/merge_requests/7/status_check_responses`],
    ['GET', `${project}/releases/1.0/assets/links`],
    ['GET', `${project}/repository/tags/1.0/signature`],
    ['GET', `${project}/repository/commits/1.0/diff`],
    ['GET', `${project}/repository/commits/1.0/statuses`],
    ['GET', `${project}/pipelines/latest`],
    ['HEAD', `${project}/pipelines/latest`],
    ['GET', `${project}/pipelines/latest.json`],
    ['GET', `${project}/jobs/artifacts/main/download`],
    ['GET', `${project}/jobs/artifacts/1.0/download`],
    ['GET', `${project}/jobs/artifacts/1.0/browse`],
    ['GET', `${project}/jobs/artifacts/main/browse`],
    ['GET', `${project}/jobs/artifacts/main/raw/path/to/artifact.txt`],
    ['GET', `${project}/jobs/artifacts/main/raw/1.0/artifact.txt`],
    ['GET', `${project}/jobs/artifacts/main/raw/notes.md/artifact.txt`],
    ['GET', `${project}/jobs/12/artifacts/1.0/artifact.txt`],
    ['GET', `${project}/repository/files/notes.md/raw`],
    ['GET', `${project}/repository/files/variables.tf/raw`],
    ['GET', `${project}/repository/files/1.json/raw`],
    ['GET', `${project}/repository/files/100%25.txt/raw`],
    ['PUT', `${project}/labels/50%25%20done`],
  ] as const)('permits read or identifier value %s %s', (method, pathname) => {
    expect(validateGitLabSessionCapabilityPath(method, pathname, session, '/gitlab')).toEqual({
      failure: null,
      authSurface: 'api',
    });
  });

  it('reports malformed encoding in later segments as invalid_upstream_url', () => {
    expect(
      validateGitLabSessionCapabilityPath(
        'GET',
        `${project}/repository/files/%E0%A4%A`,
        session,
        '/gitlab'
      )
    ).toEqual({ failure: 'invalid_upstream_url', authSurface: 'api' });
  });

  it.each([
    ['GET', '/gitlab/Acme/platform/widgets.git/info/refs', null],
    ['HEAD', '/gitlab/Acme/platform/widgets.git/info/refs', null],
    ['POST', '/gitlab/Acme/platform/widgets.git/info/refs', 'invalid_upstream_request'],
    ['GET', '/gitlab/Acme/platform/widgets.git/git-upload-pack', 'invalid_upstream_request'],
    ['POST', '/gitlab/Acme/platform/widgets.git/git-upload-pack', null],
    ['GET', '/gitlab/Acme/platform/widgets.git/git-receive-pack', 'invalid_upstream_request'],
    ['POST', '/gitlab/Acme/platform/widgets.git/git-receive-pack', null],
    ['GET', '/gitlab/Acme/platform/widgets.git/info/lfs/objects/batch', 'invalid_upstream_request'],
    ['POST', '/gitlab/Acme/platform/widgets.git/info/lfs/objects/batch', null],
    ['PUT', '/gitlab/Acme/platform/widgets.git/info/lfs/locks', 'invalid_upstream_request'],
    ['GET', '/gitlab/Acme/platform/widgets.git/info/lfs/locks', null],
    ['POST', '/gitlab/Acme/platform/widgets.git/info/lfs/locks', null],
    ['GET', '/gitlab/Acme/platform/widgets.git/info/lfs/locks/verify', 'invalid_upstream_request'],
    ['POST', '/gitlab/Acme/platform/widgets.git/info/lfs/locks/verify', null],
    [
      'DELETE',
      '/gitlab/Acme/platform/widgets.git/info/lfs/locks/1/unlock',
      'invalid_upstream_request',
    ],
    ['POST', '/gitlab/Acme/platform/widgets.git/info/lfs/locks/1/unlock', null],
  ] as const)('enforces the method for git endpoint %s %s', (method, pathname, failure) => {
    expect(validateGitLabSessionCapabilityPath(method, pathname, session, '/gitlab')).toEqual({
      failure,
      authSurface: 'git',
    });
  });

  it.each([
    ['POST', `${project}/merge_requests/7/award_emoji`],
    ['DELETE', `${project}/merge_requests/7/award_emoji/2`],
    ['POST', `${project}/merge_requests/7/discussions/abc/notes`],
    ['PUT', `${project}/merge_requests/7/discussions/abc`],
    ['PATCH', `${project}/merge_requests/7/discussions/abc`],
    ['PUT', `${project}/merge_requests/7/discussions/abc/notes/3`],
    ['POST', `${project}/issues/1/notes`],
    ['DELETE', `${project}/issues/1/notes/2`],
    ['POST', `${project}/issues/1/links`],
    ['DELETE', `${project}/issues/1/links/4`],
    ['POST', `${project}/repository/branches`],
    ['POST', `${project}/repository/tags`],
    ['DELETE', `${project}/repository/tags/v1`],
    ['POST', `${project}/repository/commits`],
    ['POST', `${project}/jobs/1/retry`],
    ['POST', `${project}/jobs/1/cancel`],
    ['POST', `${project}/pipelines/1/cancel`],
    ['PUT', `${project}/labels/priority%2Fhigh`],
    ['POST', `${project}/milestones`],
    ['PUT', `${project}/milestones/2`],
    ['DELETE', `${project}/milestones/2`],
    ['POST', `${project}/statuses/abc123`],
    ['POST', `${project}/uploads`],
    ['POST', `${project}/wikis/attachments`],
    ['PUT', `${project}/wikis/home`],
    ['DELETE', `${project}/wikis/home`],
  ] as const)('permits legitimate mutating operation %s %s', (method, pathname) => {
    expect(validateGitLabSessionCapabilityPath(method, pathname, session, '/gitlab')).toEqual({
      failure: null,
      authSurface: 'api',
    });
  });
});
