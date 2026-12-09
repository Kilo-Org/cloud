import { describe, expect, it, vi } from 'vitest';
import { buildSessionMetadataFromRegistration } from './session-registration-metadata.js';
import { parseSessionMetadata } from '../persistence/session-metadata.js';

vi.mock('@cloudflare/containers', () => ({}));

vi.mock('cloudflare:workers', () => ({
  DurableObject: class DurableObject {
    ctx: unknown;
    env: unknown;
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));

vi.mock('../logger.js', () => {
  const logger = {
    setTags: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    withFields: vi.fn(),
  };
  logger.withFields.mockReturnValue(logger);
  return {
    logger,
    withLogTags: async (_tags: unknown, fn: () => Promise<void>) => fn(),
    WithLogTags: () => (_target: unknown, _propertyKey: string, descriptor: PropertyDescriptor) =>
      descriptor,
  };
});

vi.mock('drizzle-orm/durable-sqlite', () => ({ drizzle: vi.fn(() => ({})) }));
vi.mock('drizzle-orm/durable-sqlite/migrator', () => ({ migrate: vi.fn() }));
vi.mock('./queries/index.js', () => ({
  createExecutionQueries: vi.fn(() => ({})),
  createEventQueries: vi.fn(() => ({})),
  createLeaseQueries: vi.fn(() => ({})),
}));
vi.mock('../websocket/stream.js', () => ({
  createStreamHandler: vi.fn(),
  getConnectedStreamClientCount: vi.fn(() => 0),
}));
vi.mock('@kilocode/db/client', () => ({
  getWorkerDb: () => ({
    select: () => ({
      from: () => ({
        where: () => ({ limit: async () => [{ api_token_pepper: null, blocked_reason: null }] }),
      }),
    }),
  }),
}));

const GITHUB_REPOSITORY = {
  type: 'github' as const,
  repo: 'acme/widgets',
  pullRequestNumber: 17,
};
const GENERATED_BRANCH = 'kilo/eager-hub-j9o';

describe('session registration repository metadata', () => {
  it.each(['webhook', 'scheduled'])(
    'preserves a repository agent without runtimeAgents for %s',
    async createdOnPlatform => {
      const result = await buildSessionMetadataFromRegistration({
        generatedBranch: GENERATED_BRANCH,
        identity: {
          sessionId: 'workspace_probe',
          userId: 'user_fixture',
          createdOnPlatform,
          billingOrigin: createdOnPlatform,
        },
        auth: {},
        agent: { mode: 'foreman', model: 'kilo/test-model' },
        repository: GITHUB_REPOSITORY,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(result.error);
      expect(result.metadata.agent?.mode).toBe('foreman');
      expect(result.metadata.profile?.runtimeAgents).toBeUndefined();
      expect(result.metadata.workspace?.githubAuthorization).toBe('task');
    }
  );

  it.each(['webhook', 'scheduled'])(
    'does not defer to a client-supplied %s label with a public billing origin',
    async createdOnPlatform => {
      const result = await buildSessionMetadataFromRegistration({
        generatedBranch: GENERATED_BRANCH,
        identity: {
          sessionId: 'workspace_probe',
          userId: 'user_fixture',
          createdOnPlatform,
          billingOrigin: 'cloud-agent',
        },
        auth: {},
        agent: { mode: 'foreman', model: 'kilo/test-model' },
        repository: GITHUB_REPOSITORY,
      });
      expect(result).toEqual({
        ok: false,
        error:
          'Mode "foreman" is not a built-in and does not match any runtimeAgents on this session',
      });
    }
  );

  it.each(['cloud-agent-web', 'discord', 'slack', 'code-review', undefined])(
    'retains missing custom-agent rejection for %s',
    async createdOnPlatform => {
      const result = await buildSessionMetadataFromRegistration({
        generatedBranch: GENERATED_BRANCH,
        identity: {
          sessionId: 'workspace_probe',
          userId: 'user_fixture',
          createdOnPlatform,
          billingOrigin: createdOnPlatform,
        },
        auth: {},
        agent: { mode: 'foreman', model: 'kilo/test-model' },
        repository: GITHUB_REPOSITORY,
      });
      expect(result).toEqual({
        ok: false,
        error:
          'Mode "foreman" is not a built-in and does not match any runtimeAgents on this session',
      });
    }
  );

  it('stores opt-in and server-authoritative child lineage outside the profile bundle', async () => {
    for (const scope of [
      { allowSubagentSessions: true },
      { parentCloudAgentSessionId: 'workspace_parent' },
      { allowSubagentSessions: true, parentCloudAgentSessionId: 'workspace_parent' },
    ]) {
      const result = await buildSessionMetadataFromRegistration({
        generatedBranch: GENERATED_BRANCH,
        identity: { sessionId: 'workspace_child', userId: 'user_fixture' },
        auth: {},
        agent: { mode: 'code', model: 'kilo/test-model' },
        repository: GITHUB_REPOSITORY,
        ...scope,
      });
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error(result.error);
      expect(result.metadata.allowSubagentSessions).toBe(scope.allowSubagentSessions ?? false);
      expect(result.metadata.parentCloudAgentSessionId).toBe(scope.parentCloudAgentSessionId);
      expect(result.metadata.profile).toBeUndefined();
    }
  });

  it('persists the GitHub pull request number from the registration input', async () => {
    const result = await buildSessionMetadataFromRegistration({
      generatedBranch: GENERATED_BRANCH,
      identity: { sessionId: 'agent_test', userId: 'user_test' },
      auth: {},
      agent: { mode: 'code', model: 'kilo/test-model' },
      repository: GITHUB_REPOSITORY,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.metadata.repository).toMatchObject({
      type: 'github',
      repo: 'acme/widgets',
      pullRequestNumber: 17,
    });
  });

  it('persists the GitHub user authorization decision from the registration input', async () => {
    const result = await buildSessionMetadataFromRegistration({
      generatedBranch: GENERATED_BRANCH,
      identity: { sessionId: 'agent_test', userId: 'user_test', orgId: 'org_test' },
      auth: {},
      agent: { mode: 'code', model: 'kilo/test-model' },
      repository: { ...GITHUB_REPOSITORY, allowUserAuthorization: true },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.metadata.repository).toMatchObject({
      type: 'github',
      repo: 'acme/widgets',
      allowUserAuthorization: true,
    });
  });

  it('persists stacked base fields and the parent worktree, and appends the stack instruction', async () => {
    const baseSha = 'a'.repeat(40);
    const result = await buildSessionMetadataFromRegistration({
      generatedBranch: GENERATED_BRANCH,
      identity: { sessionId: 'workspace_child', userId: 'user_fixture' },
      auth: {},
      agent: { mode: 'code', model: 'kilo/test-model', appendSystemPrompt: 'Be concise.' },
      repository: { ...GITHUB_REPOSITORY, baseBranch: 'feat/parent', baseSha },
      parentWorktreeId: 'worktree_12345678-1234-4123-8123-123456789012',
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.metadata.repository).toMatchObject({
      type: 'github',
      baseBranch: 'feat/parent',
      baseSha,
    });
    expect(result.metadata.workspace?.parentWorktreeId).toBe(
      'worktree_12345678-1234-4123-8123-123456789012'
    );
    expect(result.metadata.agent?.appendSystemPrompt).toContain('Be concise.');
    expect(result.metadata.agent?.appendSystemPrompt).toContain('--base feat/parent');
    expect(result.metadata.agent?.appendSystemPrompt).toContain(
      'Do not rebase or push branches other than'
    );
    expect(result.metadata.agent?.appendSystemPrompt).toContain(
      result.metadata.workspace?.branchName
    );
  });

  it('does not write stacked fields or the stack instruction for a fork/clone create', async () => {
    const result = await buildSessionMetadataFromRegistration({
      generatedBranch: GENERATED_BRANCH,
      identity: { sessionId: 'workspace_fork', userId: 'user_fixture' },
      auth: {},
      agent: { mode: 'code', model: 'kilo/test-model' },
      repository: GITHUB_REPOSITORY,
      clone: {
        cloneFromKiloSessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa',
      },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.metadata.repository).not.toHaveProperty('baseBranch');
    expect(result.metadata.repository).not.toHaveProperty('baseSha');
    expect(result.metadata.workspace?.parentWorktreeId).toBeUndefined();
    expect(result.metadata.agent?.appendSystemPrompt).toBeUndefined();
  });
});

describe('session registration environment metadata', () => {
  const ENVIRONMENT_ID = '11111111-1111-4111-8111-111111111111';
  const memberOf = (repoFullName: string) => ({
    identity: { platform: 'github' as const, repoFullName },
    repoFullName,
    leaf: repoFullName.split('/')[1],
  });
  const V2_SCOPE = {
    environmentId: ENVIRONMENT_ID,
    owner: { type: 'user' as const, id: 'user_fixture' },
    configurationRevision: 2,
    repositories: [memberOf('acme/widgets'), memberOf('acme/api'), memberOf('acme/docs')],
  };
  const V1_SCOPE = {
    environmentId: ENVIRONMENT_ID,
    owner: { type: 'user' as const, id: 'user_fixture' },
    configurationRevision: 2,
    repository: { platform: 'github' as const, repoFullName: 'acme/widgets' },
  };
  const build = async (overrides: Record<string, unknown>) => {
    const result = await buildSessionMetadataFromRegistration({
      generatedBranch: GENERATED_BRANCH,
      identity: { sessionId: 'agent_test', userId: 'user_fixture' },
      auth: {},
      agent: { mode: 'code', model: 'kilo/test-model' },
      ...overrides,
    });
    if (!result.ok) throw new Error(result.error);
    return result.metadata;
  };

  it('uses one generated branch for the branch name, the generated field and unrequested members', async () => {
    const metadata = await build({
      repository: { type: 'github', repo: 'acme/widgets' },
      environment: V2_SCOPE,
      requestedEnvironmentRepositories: [{ repoFullName: 'acme/api', branch: 'feature/api' }],
    });

    const generated = metadata.workspace?.generatedBranchName;
    expect(generated).toBe(GENERATED_BRANCH);
    expect(metadata.workspace?.branchName).toBe(generated);
    expect(
      metadata.environment?.repositories?.map(entry => [entry.repoFullName, entry.branch])
    ).toEqual([
      ['acme/widgets', generated],
      ['acme/api', 'feature/api'],
      ['acme/docs', generated],
    ]);
  });

  it('keeps the upstream branch as the branch name and the launch branch, and the generated branch for the rest', async () => {
    const metadata = await build({
      repository: { type: 'github', repo: 'acme/widgets', branch: 'release/1' },
      environment: V2_SCOPE,
    });

    const generated = metadata.workspace?.generatedBranchName;
    expect(metadata.workspace?.branchName).toBe('release/1');
    expect(generated).toBe(GENERATED_BRANCH);
    expect(
      metadata.environment?.repositories?.map(entry => [entry.repoFullName, entry.branch])
    ).toEqual([
      ['acme/widgets', 'release/1'],
      ['acme/api', generated],
      ['acme/docs', generated],
    ]);
  });

  it('stores the V1 reference as it is and no generated field', async () => {
    const metadata = await build({
      repository: { type: 'github', repo: 'acme/widgets' },
      environment: V1_SCOPE,
    });

    expect(metadata.environment).toEqual(V1_SCOPE);
    expect(metadata.workspace).not.toHaveProperty('generatedBranchName');
  });

  it('stores no generated field without an environment', async () => {
    const metadata = await build({ repository: { type: 'github', repo: 'acme/widgets' } });

    expect(metadata.environment).toBeUndefined();
    expect(metadata.workspace).not.toHaveProperty('generatedBranchName');
  });

  it('persists the environment setup binding', async () => {
    const environmentSetup = {
      runId: '22222222-2222-4222-8222-222222222222',
      environmentId: ENVIRONMENT_ID,
      role: 'setup' as const,
    };

    const metadata = await build({
      repository: { type: 'github', repo: 'acme/widgets' },
      environmentSetup,
    });

    expect(metadata.environmentSetup).toEqual(environmentSetup);
  });

  it('rejects a V2 environment on a repository that has no environment identity', async () => {
    const result = await buildSessionMetadataFromRegistration({
      generatedBranch: GENERATED_BRANCH,
      identity: { sessionId: 'agent_test', userId: 'user_fixture' },
      auth: {},
      agent: { mode: 'code', model: 'kilo/test-model' },
      repository: { type: 'git', url: 'https://example.com/repo.git' },
      environment: V2_SCOPE,
    });

    expect(result).toMatchObject({ ok: false });
  });
});

describe('session registration hosted repository metadata', () => {
  const integrationId = '123e4567-e89b-42d3-a456-426614174022';
  const registration = {
    generatedBranch: GENERATED_BRANCH,
    identity: { sessionId: 'workspace_hosted', userId: 'user_fixture', orgId: 'org-fixture' },
    auth: {},
    agent: { mode: 'code', model: 'kilo/test-model' },
    repository: {
      type: 'github' as const,
      repo: 'acme/widgets',
      githubIntegrationId: integrationId,
      branch: 'release/1',
    },
    workspace: { worktreeId: 'worktree_12345678-1234-4123-8123-123456789012' as const },
    hostedGitHubRepositories: {
      integrationId,
      primary: { id: 100, fullName: 'acme/widgets' },
      additional: [
        { id: 103, fullName: 'acme/docs' },
        { id: 102, fullName: 'acme/api' },
      ],
    },
  };

  it('persists a canonical manifest for promptless registration and preserves the primary branch', async () => {
    const result = await buildSessionMetadataFromRegistration(registration);
    if (!result.ok) throw new Error(result.error);
    const metadata = parseSessionMetadata(JSON.parse(JSON.stringify(result.metadata)));
    expect(metadata.hostedGitHubRepositories?.additional.map(repository => repository.id)).toEqual([
      102, 103,
    ]);
    expect(metadata.workspace).toMatchObject({
      branchName: 'release/1',
      generatedBranchName: GENERATED_BRANCH,
    });
    expect(metadata.environment).toBeUndefined();
    expect(metadata.initialMessage).toBeUndefined();
  });

  it.each([
    { id: 100, fullName: 'acme/api' },
    { id: 102, fullName: 'other/Widgets' },
    { id: 102, fullName: 'acme/.git' },
  ])('rejects an ambiguous or unsafe checkout: $fullName', async additional => {
    await expect(
      buildSessionMetadataFromRegistration({
        ...registration,
        hostedGitHubRepositories: {
          ...registration.hostedGitHubRepositories,
          additional: [additional],
        },
      })
    ).resolves.toMatchObject({ ok: false });
  });
});

describe('session registration GitLab review identity', () => {
  const base = {
    generatedBranch: 'kilo/eager-hub-j9o',
    identity: {
      sessionId: 'workspace_probe',
      userId: 'user_fixture',
      createdOnPlatform: 'code-review',
      billingOrigin: 'code-review',
    },
    auth: {},
    agent: { mode: 'code', model: 'kilo/test-model' },
  };

  it('carries the merge request IID into GitLab repository metadata for a review', async () => {
    const result = await buildSessionMetadataFromRegistration({
      ...base,
      repository: {
        type: 'gitlab',
        url: 'https://gitlab.example.com/acme/widgets.git',
        branch: 'main',
        mergeRequestIid: 7,
      },
    });
    if (!result.ok) throw new Error(result.error);
    const metadata = parseSessionMetadata(JSON.parse(JSON.stringify(result.metadata)));
    expect(metadata.repository).toMatchObject({ type: 'gitlab', mergeRequestIid: 7 });
  });

  it('omits the merge request IID for an ordinary GitLab session', async () => {
    const result = await buildSessionMetadataFromRegistration({
      ...base,
      repository: {
        type: 'gitlab',
        url: 'https://gitlab.example.com/acme/widgets.git',
        branch: 'main',
      },
    });
    if (!result.ok) throw new Error(result.error);
    const metadata = parseSessionMetadata(JSON.parse(JSON.stringify(result.metadata)));
    expect(metadata.repository).not.toHaveProperty('mergeRequestIid');
  });
});

describe('session registration GitHub task authorization', () => {
  const ENVIRONMENT_ID = '11111111-1111-4111-8111-111111111111';
  const member = (platform: 'github' | 'gitlab', repoFullName: string) => ({
    identity:
      platform === 'github'
        ? { platform: 'github' as const, repoFullName }
        : { platform: 'gitlab' as const, cloneUrl: `https://gitlab.example/${repoFullName}.git` },
    repoFullName,
    leaf: repoFullName.split('/')[1],
  });
  const github = { type: 'github' as const, repo: 'acme/widgets' };
  const gitlab = { type: 'gitlab' as const, url: 'https://gitlab.example/acme/widgets.git' };
  const plainGit = { type: 'git' as const, url: 'https://example.com/acme/widgets.git' };
  const build = async (overrides: Record<string, unknown>) => {
    const result = await buildSessionMetadataFromRegistration({
      generatedBranch: GENERATED_BRANCH,
      identity: { sessionId: 'workspace_task', userId: 'user_fixture' },
      auth: {},
      agent: { mode: 'code', model: 'kilo/test-model' },
      ...overrides,
    });
    if (!result.ok) throw new Error(result.error);
    return result.metadata;
  };

  it.each([
    ['a GitHub launch repository', { repository: github }, 'task'],
    ['a plain git launch repository', { repository: plainGit }, undefined],
    ['a GitLab launch repository', { repository: gitlab }, undefined],
    ['no repository', {}, undefined],
  ])('authorizes %s as %s', async (_name, overrides, expected) => {
    const metadata = await build(overrides);
    expect(metadata.workspace?.githubAuthorization).toBe(expected);
  });

  it('keeps the task policy for a GitHub member of a mixed GitLab environment', async () => {
    const metadata = await build({
      repository: gitlab,
      environment: {
        environmentId: ENVIRONMENT_ID,
        owner: { type: 'user', id: 'user_fixture' },
        configurationRevision: 2,
        repositories: [member('gitlab', 'acme/widgets'), member('github', 'acme/api')],
      },
    });
    expect(metadata.workspace?.githubAuthorization).toBe('task');
  });

  it('keeps legacy authorization for an environment with no GitHub repository', async () => {
    const metadata = await build({
      repository: gitlab,
      environment: {
        environmentId: ENVIRONMENT_ID,
        owner: { type: 'user', id: 'user_fixture' },
        configurationRevision: 2,
        repositories: [member('gitlab', 'acme/widgets'), member('gitlab', 'acme/api')],
      },
    });
    expect(metadata.workspace?.githubAuthorization).toBeUndefined();
  });

  it('keeps repository-ID authorization for a pinned GitHub repository', async () => {
    const metadata = await build({
      repository: {
        ...github,
        githubIntegrationId: '12345678-1234-4234-8234-123456789abc',
        githubRepositoryId: 4242,
        allowUserAuthorization: false,
      },
    });
    expect(metadata.repository).toMatchObject({ githubRepositoryId: 4242 });
    expect(metadata.workspace?.githubAuthorization).toBeUndefined();
  });

  it('keeps legacy authorization for a V1 environment repository alone', async () => {
    const metadata = await build({
      repository: plainGit,
      environment: {
        environmentId: ENVIRONMENT_ID,
        owner: { type: 'user', id: 'user_fixture' },
        configurationRevision: 2,
        repository: { platform: 'github', repoFullName: 'acme/widgets' },
      },
    });
    expect(metadata.workspace?.githubAuthorization).toBeUndefined();
  });

  it('keeps legacy authorization for hosted and AWS workspaces', async () => {
    const integrationId = '12345678-1234-4234-8234-123456789abc';
    const hosted = await build({
      identity: { sessionId: 'workspace_hosted', userId: 'user_fixture', orgId: 'org-fixture' },
      repository: { ...github, githubIntegrationId: integrationId, branch: 'release/1' },
      workspace: { worktreeId: 'worktree_12345678-1234-4123-8123-123456789012' },
      hostedGitHubRepositories: {
        integrationId,
        primary: { id: 100, fullName: 'acme/widgets' },
        additional: [{ id: 103, fullName: 'acme/docs' }],
      },
    });
    expect(hosted.workspace?.githubAuthorization).toBeUndefined();
    const aws = await build({ repository: github, workspace: { sandboxProvider: 'aws-ec2' } });
    expect(aws.workspace?.githubAuthorization).toBeUndefined();
  });
});
