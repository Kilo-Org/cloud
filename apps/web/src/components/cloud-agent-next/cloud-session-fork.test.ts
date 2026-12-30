import {
  deriveCloudSessionForkFields,
  parseGitHubRepoFromGitUrl,
  parseGitLabProjectPath,
  cloudForkRejectionMessage,
  continueInNewCloudSession,
  runCloudForkFlow,
  buildCloudChatSessionPath,
  parsePendingCloudClone,
  readPendingCloudClone,
  pendingCloneDisposition,
  findModelOption,
  PendingCloneStorageError,
  type CloudSessionForkCreateInput,
  type CloudRuntimeConfig,
  type CloudForkRejectionReason,
  type CloudSessionForkRuntimeStateResult,
} from './cloud-session-fork';

const CLOUD_SESSION = {
  session_id: 'ses_1234567890abcdef',
  cloud_agent_session_id: 'agent_12345678-1234-4234-9234-123456789abc',
  organization_id: null,
};
const CLI_SESSION = {
  session_id: 'ses_1234567890abcdef',
  cloud_agent_session_id: null,
  organization_id: null,
};

function runtime(overrides: Partial<CloudRuntimeConfig> = {}): CloudRuntimeConfig {
  return {
    platform: 'github',
    githubRepo: 'kilocode/kilo',
    mode: 'code',
    model: 'kilocode/claude-sonnet-4',
    ...overrides,
  };
}

const githubRuntime = runtime({ autoCommit: true });

describe('deriveCloudSessionForkFields', () => {
  it('rejects sessions that are not Cloud Agent sessions', () => {
    const result = deriveCloudSessionForkFields({ session: CLI_SESSION, runtime: runtime() });

    expect(result).toEqual({ ok: false, reason: 'not-a-cloud-session' });
  });

  it('rejects cloud sessions whose runtime configuration is unavailable', () => {
    const result = deriveCloudSessionForkFields({ session: CLOUD_SESSION, runtime: null });

    expect(result).toEqual({ ok: false, reason: 'runtime-unavailable' });
  });

  it('derives a GitHub fork when the runtime exposes a GitHub repository', () => {
    const result = deriveCloudSessionForkFields({
      session: CLOUD_SESSION,
      runtime: runtime({ autoCommit: true }),
    });

    expect(result).toEqual({
      ok: true,
      fields: {
        mode: 'code',
        model: 'kilocode/claude-sonnet-4',
        variant: undefined,
        autoCommit: true,
        repository: { kind: 'github', fullName: 'kilocode/kilo' },
      },
    });
  });

  it('derives a GitHub fork from the runtime git URL when githubRepo is absent', () => {
    const result = deriveCloudSessionForkFields({
      session: CLOUD_SESSION,
      runtime: runtime({
        githubRepo: undefined,
        gitUrl: 'https://github.com/kilocode/kilo.git',
      }),
    });

    expect(result).toEqual({
      ok: true,
      fields: {
        mode: 'code',
        model: 'kilocode/claude-sonnet-4',
        variant: undefined,
        autoCommit: false,
        repository: { kind: 'github', fullName: 'kilocode/kilo' },
      },
    });
  });

  it('infers a GitHub platform from a GitHub git URL when platform is missing', () => {
    const result = deriveCloudSessionForkFields({
      session: CLOUD_SESSION,
      runtime: runtime({
        platform: undefined,
        githubRepo: undefined,
        gitUrl: 'https://github.com/kilocode/kilo.git',
      }),
    });

    expect(result).toEqual({
      ok: true,
      fields: {
        mode: 'code',
        model: 'kilocode/claude-sonnet-4',
        variant: undefined,
        autoCommit: false,
        repository: { kind: 'github', fullName: 'kilocode/kilo' },
      },
    });
  });

  it('carries a model-specific runtime variant such as thinking-v2', () => {
    const result = deriveCloudSessionForkFields({
      session: CLOUD_SESSION,
      runtime: runtime({ variant: 'thinking-v2' }),
    });

    expect(result).toEqual({
      ok: true,
      fields: {
        mode: 'code',
        model: 'kilocode/claude-sonnet-4',
        variant: 'thinking-v2',
        autoCommit: false,
        repository: { kind: 'github', fullName: 'kilocode/kilo' },
      },
    });
  });

  it('preserves runtime agent visibility when continuing in a new session', () => {
    const result = deriveCloudSessionForkFields({
      session: CLOUD_SESSION,
      runtime: runtime({
        runtimeAgents: [
          { slug: 'reviewer', name: 'Reviewer', mode: 'subagent' },
          { slug: 'hidden', name: 'Hidden', hidden: true },
          { slug: 'disabled', name: 'Disabled', disable: true },
        ],
      }),
    });

    expect(result).toMatchObject({
      ok: true,
      fields: {
        runtimeAgents: [
          { slug: 'reviewer', name: 'Reviewer', config: { mode: 'subagent' } },
          { slug: 'hidden', name: 'Hidden', config: { hidden: true } },
          { slug: 'disabled', name: 'Disabled', config: { disable: true } },
        ],
      },
    });
  });

  it('forwards runtime agents so custom agent modes remain forkable', () => {
    const result = deriveCloudSessionForkFields({
      session: CLOUD_SESSION,
      runtime: runtime({
        mode: 'security-review',
        runtimeAgents: [
          {
            slug: 'security-review',
            name: 'Security Review',
            model: 'a-model',
            variant: 'thinking',
          },
          { slug: 'plain-agent', name: 'Plain Agent' },
        ],
      }),
    });

    expect(result).toEqual({
      ok: true,
      fields: {
        mode: 'security-review',
        model: 'kilocode/claude-sonnet-4',
        variant: undefined,
        autoCommit: false,
        runtimeAgents: [
          {
            slug: 'security-review',
            name: 'Security Review',
            config: { model: 'a-model', variant: 'thinking' },
          },
          { slug: 'plain-agent', name: 'Plain Agent', config: {} },
        ],
        repository: { kind: 'github', fullName: 'kilocode/kilo' },
      },
    });
  });

  it('carries the runtime variant and default autoCommit to false when unset', () => {
    const result = deriveCloudSessionForkFields({
      session: CLOUD_SESSION,
      runtime: runtime({ variant: 'thinking' }),
    });

    expect(result).toEqual({
      ok: true,
      fields: {
        mode: 'code',
        model: 'kilocode/claude-sonnet-4',
        variant: 'thinking',
        autoCommit: false,
        repository: { kind: 'github', fullName: 'kilocode/kilo' },
      },
    });
  });

  it('rejects when the runtime has no model', () => {
    const result = deriveCloudSessionForkFields({
      session: CLOUD_SESSION,
      runtime: runtime({ model: undefined }),
    });

    expect(result).toEqual({ ok: false, reason: 'missing-model' });
  });

  it('rejects when the runtime has no mode', () => {
    const result = deriveCloudSessionForkFields({
      session: CLOUD_SESSION,
      runtime: runtime({ mode: undefined }),
    });

    expect(result).toEqual({ ok: false, reason: 'missing-mode' });
  });

  it('rejects when the runtime mode is not a valid mode slug', () => {
    const result = deriveCloudSessionForkFields({
      session: CLOUD_SESSION,
      runtime: runtime({ mode: 'Code Agent' }),
    });

    expect(result).toEqual({ ok: false, reason: 'invalid-mode' });
  });

  it('rejects when the runtime mode exceeds the prepare schema length cap', () => {
    const result = deriveCloudSessionForkFields({
      session: CLOUD_SESSION,
      runtime: runtime({ mode: `a${'b'.repeat(50)}` }),
    });

    expect(result).toEqual({ ok: false, reason: 'invalid-mode' });
  });

  it('rejects a GitHub session whose runtime has no repository', () => {
    const result = deriveCloudSessionForkFields({
      session: CLOUD_SESSION,
      runtime: runtime({ githubRepo: undefined }),
    });

    expect(result).toEqual({ ok: false, reason: 'missing-repository' });
  });

  it('derives a GitLab fork from the runtime git URL', () => {
    const result = deriveCloudSessionForkFields({
      session: CLOUD_SESSION,
      runtime: runtime({
        platform: 'gitlab',
        githubRepo: undefined,
        gitUrl: 'https://gitlab.com/acme/widgets.git',
      }),
    });

    expect(result).toEqual({
      ok: true,
      fields: {
        mode: 'code',
        model: 'kilocode/claude-sonnet-4',
        variant: undefined,
        autoCommit: false,
        repository: { kind: 'gitlab', projectPath: 'acme/widgets' },
      },
    });
  });

  it('rejects a GitLab session whose git URL cannot be parsed into a project path', () => {
    const result = deriveCloudSessionForkFields({
      session: CLOUD_SESSION,
      runtime: runtime({
        platform: 'gitlab',
        githubRepo: undefined,
        gitUrl: 'https://gitlab.com/not-a-nested-project',
      }),
    });

    expect(result).toEqual({ ok: false, reason: 'unparseable-repository' });
  });

  it('rejects a GitLab session with no git URL', () => {
    const result = deriveCloudSessionForkFields({
      session: CLOUD_SESSION,
      runtime: runtime({ platform: 'gitlab', githubRepo: undefined, gitUrl: undefined }),
    });

    expect(result).toEqual({ ok: false, reason: 'missing-repository' });
  });

  it.each(['group/subgroup/repo', '../repo', 'owner/..', './repo'])(
    'rejects GitHub runtime repository %s',
    githubRepo => {
      const result = deriveCloudSessionForkFields({
        session: CLOUD_SESSION,
        runtime: runtime({ githubRepo }),
      });

      expect(result).toEqual({ ok: false, reason: 'unparseable-repository' });
    }
  );

  it('rejects Bitbucket sessions as unsupported for cloud-to-cloud forks', () => {
    const result = deriveCloudSessionForkFields({
      session: CLOUD_SESSION,
      runtime: runtime({
        platform: 'bitbucket',
        githubRepo: undefined,
        gitUrl: 'https://bitbucket.org/acme/widgets.git',
      }),
    });

    expect(result).toEqual({ ok: false, reason: 'unsupported-platform' });
  });

  it('rejects an unrecognized platform', () => {
    const result = deriveCloudSessionForkFields({
      session: CLOUD_SESSION,
      runtime: runtime({
        platform: 'gitea',
        githubRepo: undefined,
        gitUrl: 'https://gitea.example/a/b.git',
      }),
    });

    expect(result).toEqual({ ok: false, reason: 'unsupported-platform' });
  });

  it('caps forwarded runtime agents at the prepare schema limit', () => {
    const manyAgents = Array.from({ length: 25 }, (_, index) => ({
      slug: `agent-${index}`,
      name: `Agent ${index}`,
    }));
    const result = deriveCloudSessionForkFields({
      session: CLOUD_SESSION,
      runtime: runtime({ runtimeAgents: manyAgents }),
    });

    expect(result).toEqual({
      ok: true,
      fields: expect.objectContaining({
        runtimeAgents: manyAgents.slice(0, 20).map(agent => ({
          ...agent,
          config: {},
        })),
      }),
    });
  });

  it('skips runtime agents whose slug cannot round trip through the prepare schema', () => {
    const result = deriveCloudSessionForkFields({
      session: CLOUD_SESSION,
      runtime: runtime({
        runtimeAgents: [
          { slug: 'Invalid Slug!', name: 'Bad' },
          { slug: 'good-agent', name: 'Good' },
        ],
      }),
    });

    expect(result).toEqual({
      ok: true,
      fields: expect.objectContaining({
        runtimeAgents: [{ slug: 'good-agent', name: 'Good', config: {} }],
      }),
    });
  });
});

describe('parseGitLabProjectPath', () => {
  it.each([
    ['https://gitlab.com/group/project.git', 'group/project'],
    ['https://gitlab.com/group/project', 'group/project'],
    ['https://gitlab.com/group/project/', 'group/project'],
    ['https://gitlab.com/group/project.git/', 'group/project'],
    ['https://gitlab.com/group/proj%65ct.git/', 'group/project'],
    ['https://gitlab.example.com/group/subgroup/project.git', 'group/subgroup/project'],
    ['ssh://git@gitlab.com/group/project.git', 'group/project'],
    ['git@gitlab.com:group/project.git', 'group/project'],
  ])('parses %s into %s', (url, expected) => {
    expect(parseGitLabProjectPath(url)).toBe(expected);
  });

  it.each([
    ['https://gitlab.com/project.git', 'project name has no namespace'],
    ['not a url', 'not a URL'],
    ['https://gitlab.com/', 'empty path'],
    ['', 'empty input'],
    ['https://gitlab.com/group/../project.git', 'parent directory segment'],
    ['https://gitlab.com/group/./project.git', 'current directory segment'],
    ['https://gitlab.com/group/project%2F-%2Fissues', 'encoded separators in project path'],
    ['https://gitlab.com?x=/group/project', 'query contains the first slash'],
    ['https://gitlab.com#/group/project', 'fragment contains the first slash'],
    ['https:/gitlab.com/group/project', 'missing second scheme slash'],
    ['https:///gitlab.com/group/project', 'extra scheme slash'],
    ['https://gitlab.com\\ignored/group/project', 'backslash separator'],
  ])('returns null for %s (%s)', url => {
    expect(parseGitLabProjectPath(url)).toBeNull();
  });

  it('ignores a query or fragment after a valid repository path', () => {
    expect(parseGitLabProjectPath('https://gitlab.com/group/project?ref=main')).toBe(
      'group/project'
    );
    expect(parseGitLabProjectPath('https://gitlab.com/group/project#readme')).toBe('group/project');
  });

  it.each([
    ['https://github.com/owner/repo.git/', 'owner/repo'],
    ['git@github.com:owner/repo.git/', 'owner/repo'],
    ['https://github.com/owner/%72epo.git', 'owner/repo'],
  ])('parses GitHub URL %s into %s', (url, expected) => {
    expect(parseGitHubRepoFromGitUrl(url)).toBe(expected);
  });

  it.each([
    'https://github.com/group/subgroup/repo.git',
    'https://github.com/owner/..',
    'https://github.com/./repo',
    'https://github.com/owner/%2e%2e',
    'https://github.com?x=/owner/repo',
    'https://github.com#/owner/repo',
    'https:/github.com/owner/repo',
    'https:///github.com/owner/repo',
    'https://github.com\\ignored/owner/repo',
  ])('rejects GitHub URL %s', url => {
    expect(parseGitHubRepoFromGitUrl(url)).toBeNull();
  });
});

describe('cloudForkRejectionMessage', () => {
  const expected: Record<CloudForkRejectionReason, string> = {
    'not-a-cloud-session': 'Only Cloud Agent sessions can be forked to a new Cloud Agent session.',
    'runtime-unavailable': 'This session has no saved Cloud Agent configuration to copy.',
    'missing-model': 'This session has no model selected to copy.',
    'missing-mode': 'This session has no agent mode selected to copy.',
    'invalid-mode': "This session's agent mode cannot be reused.",
    'missing-repository': 'This session has no repository to copy.',
    'unsupported-platform':
      "Forking this session's repository to a new Cloud Agent session is not supported yet.",
    'unparseable-repository': "This session's repository cannot be reused.",
    'organization-mismatch': 'You can only fork this session inside its own organization.',
  };

  it('maps every rejection reason to a user-facing message', () => {
    for (const reason of Object.keys(expected) as CloudForkRejectionReason[]) {
      expect(cloudForkRejectionMessage(reason)).toBe(expected[reason]);
    }
  });
});

describe('continueInNewCloudSession', () => {
  const createDeps = (
    overrides: {
      session?: CloudSessionForkRuntimeStateResult['session'];
      runtimeState?: CloudRuntimeConfig | null;
    } = {}
  ) => {
    const getRuntimeState = jest.fn().mockResolvedValue({
      session: overrides.session ?? {
        session_id: CLOUD_SESSION.session_id,
        cloud_agent_session_id: CLOUD_SESSION.cloud_agent_session_id,
        organization_id: null,
      },
      runtimeState: overrides.runtimeState === undefined ? githubRuntime : overrides.runtimeState,
    });
    const createSession = jest
      .fn()
      .mockResolvedValue({ kiloSessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaa' });
    return { getRuntimeState, createSession };
  };

  const readOnlySource = {
    ...CLI_SESSION,
    session_id: 'ses_12345678901234567890123456',
    git_url: 'git@github.com:example/project.git',
  };
  const operationKey = '00000000-0000-4000-8000-000000000000';

  it('clones a read-only CLI session using a destination model without starting a turn', async () => {
    const deps = createDeps({ session: readOnlySource, runtimeState: null });

    await expect(
      continueInNewCloudSession({
        sessionId: readOnlySource.session_id,
        operationKey,
        getReadOnlySettings: async () => ({
          mode: 'plan',
          model: 'kilo/test-model',
          variant: 'high',
        }),
        deps,
      })
    ).resolves.toEqual({ ok: true, kiloSessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaa' });
    expect(deps.createSession).toHaveBeenCalledWith({
      mode: 'plan',
      model: 'kilo/test-model',
      variant: 'high',
      githubRepo: 'example/project',
      autoCommit: false,
      autoInitiate: true,
      operationKey,
      cloneFromKiloSessionId: readOnlySource.session_id,
      workspaceContinuation: true,
    });
  });

  it.each([
    { git_url: null, reason: 'missing-repository' },
    { git_url: readOnlySource.git_url, reason: 'missing-model' },
  ])('rejects a read-only clone with $reason', async ({ git_url, reason }) => {
    const deps = createDeps({ session: { ...readOnlySource, git_url }, runtimeState: null });

    await expect(
      continueInNewCloudSession({
        sessionId: readOnlySource.session_id,
        operationKey,
        getReadOnlySettings: async () => ({ mode: 'code' }),
        deps,
      })
    ).resolves.toEqual({ ok: false, reason });
    expect(deps.createSession).not.toHaveBeenCalled();
  });

  it('replays the stored request and key after the response is lost', async () => {
    const deps = createDeps({ session: readOnlySource, runtimeState: null });
    let stored = '';
    deps.createSession.mockImplementationOnce(async (input: CloudSessionForkCreateInput) => {
      stored = JSON.stringify(input);
      throw new Error('Connection closed');
    });
    const getReadOnlySettings = jest
      .fn()
      .mockResolvedValueOnce({ mode: 'plan', model: 'kilo/first-model' })
      .mockResolvedValueOnce({ mode: 'code', model: 'kilo/second-model' });
    const request = {
      sessionId: readOnlySource.session_id,
      operationKey,
      getReadOnlySettings,
      deps,
    };

    await expect(continueInNewCloudSession(request)).rejects.toThrow('Connection closed');
    await expect(
      continueInNewCloudSession({
        ...request,
        pendingInput: parsePendingCloudClone(stored, readOnlySource.session_id),
      })
    ).resolves.toMatchObject({ ok: true });

    expect(getReadOnlySettings).toHaveBeenCalledTimes(1);
    expect(deps.createSession.mock.calls[1][0]).toEqual(deps.createSession.mock.calls[0][0]);
  });

  it('checks the GitLab instance before deriving its relative project path', async () => {
    const deps = createDeps({
      session: { ...readOnlySource, git_url: 'https://gitlab.example.com/scm/group/Project.git' },
      runtimeState: null,
    });
    const request = { sessionId: readOnlySource.session_id, operationKey, deps };
    const settings = { mode: 'code', model: 'kilo/test-model' };
    await expect(
      continueInNewCloudSession({
        ...request,
        getReadOnlySettings: async () => ({ ...settings, gitLabInstanceUrl: 'https://gitlab.com' }),
      })
    ).resolves.toEqual({ ok: false, reason: 'unparseable-repository' });
    expect(deps.createSession).not.toHaveBeenCalled();

    await continueInNewCloudSession({
      ...request,
      getReadOnlySettings: async () => ({
        ...settings,
        gitLabInstanceUrl: 'https://gitlab.example.com/scm',
      }),
    });
    expect(deps.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        gitlabProject: 'group/Project',
        expectedGitLabInstanceUrl: 'https://gitlab.example.com/scm',
      })
    );
  });

  it('rebuilds an SSH remote on a path-prefixed GitLab instance', async () => {
    const deps = createDeps({
      session: { ...readOnlySource, git_url: 'git@gitlab.example.com:group/Project.git' },
      runtimeState: null,
    });

    await expect(
      continueInNewCloudSession({
        sessionId: readOnlySource.session_id,
        operationKey,
        getReadOnlySettings: async () => ({
          mode: 'code',
          model: 'kilo/test-model',
          gitLabInstanceUrl: 'https://gitlab.example.com/scm',
        }),
        deps,
      })
    ).resolves.toMatchObject({ ok: true });
    expect(deps.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        gitlabProject: 'group/Project',
        expectedGitLabInstanceUrl: 'https://gitlab.example.com/scm',
      })
    );
  });

  it('accepts a read-only HTTPS remote with a trailing slash', async () => {
    const deps = createDeps({
      session: { ...readOnlySource, git_url: 'https://gitlab.example.com/scm/group/Project/' },
      runtimeState: null,
    });

    await expect(
      continueInNewCloudSession({
        sessionId: readOnlySource.session_id,
        operationKey,
        getReadOnlySettings: async () => ({
          mode: 'code',
          model: 'kilo/test-model',
          gitLabInstanceUrl: 'https://gitlab.example.com/scm',
        }),
        deps,
      })
    ).resolves.toMatchObject({ ok: true });
    expect(deps.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ gitlabProject: 'group/Project' })
    );
  });

  it('forks a personal GitHub cloud session through the caller-provided create mutation', async () => {
    const { getRuntimeState, createSession } = createDeps();

    const result = await continueInNewCloudSession({
      sessionId: CLOUD_SESSION.session_id,
      operationKey: '6b2c3e10-0000-4000-8000-000000000000',
      deps: { getRuntimeState, createSession },
    });

    expect(result).toEqual({ ok: true, kiloSessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaa' });
    expect(getRuntimeState).toHaveBeenCalledWith(CLOUD_SESSION.session_id);
    expect(createSession).toHaveBeenCalledWith({
      mode: 'code',
      model: 'kilocode/claude-sonnet-4',
      variant: undefined,
      autoCommit: true,
      cloneFromKiloSessionId: CLOUD_SESSION.session_id,
      autoInitiate: true,
      operationKey: '6b2c3e10-0000-4000-8000-000000000000',
      githubRepo: 'kilocode/kilo',
    });
  });

  it('maps a GitLab repository to a gitlabProject field', async () => {
    const { getRuntimeState, createSession } = createDeps({
      runtimeState: runtime({
        platform: 'gitlab',
        githubRepo: undefined,
        gitUrl: 'https://gitlab.com/acme/widgets.git',
      }),
    });

    const result = await continueInNewCloudSession({
      sessionId: CLOUD_SESSION.session_id,
      operationKey: '6b2c3e10-0000-4000-8000-000000000000',
      deps: { getRuntimeState, createSession },
    });

    expect(result).toEqual({ ok: true, kiloSessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaa' });
    expect(createSession).toHaveBeenCalledWith(
      expect.objectContaining({ gitlabProject: 'acme/widgets' })
    );
  });

  it('allows an org-scoped fork when the caller organization matches the session organization', async () => {
    const { getRuntimeState, createSession } = createDeps({
      session: {
        session_id: CLOUD_SESSION.session_id,
        cloud_agent_session_id: CLOUD_SESSION.cloud_agent_session_id,
        organization_id: '11111111-1111-4111-8111-111111111111',
      },
    });

    const result = await continueInNewCloudSession({
      sessionId: CLOUD_SESSION.session_id,
      organizationId: '11111111-1111-4111-8111-111111111111',
      operationKey: '6b2c3e10-0000-4000-8000-000000000000',
      deps: { getRuntimeState, createSession },
    });

    expect(result).toEqual({ ok: true, kiloSessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaa' });
    expect(createSession).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: '11111111-1111-4111-8111-111111111111' })
    );
  });

  it('rejects forking an org session from a personal context', async () => {
    const { getRuntimeState, createSession } = createDeps({
      session: {
        session_id: CLOUD_SESSION.session_id,
        cloud_agent_session_id: CLOUD_SESSION.cloud_agent_session_id,
        organization_id: '11111111-1111-4111-8111-111111111111',
      },
    });

    const result = await continueInNewCloudSession({
      sessionId: CLOUD_SESSION.session_id,
      operationKey: '6b2c3e10-0000-4000-8000-000000000000',
      deps: { getRuntimeState, createSession },
    });

    expect(result).toEqual({ ok: false, reason: 'organization-mismatch' });
    expect(createSession).not.toHaveBeenCalled();
  });

  it('rejects forking an org session from a different organization context', async () => {
    const { getRuntimeState, createSession } = createDeps({
      session: {
        session_id: CLOUD_SESSION.session_id,
        cloud_agent_session_id: CLOUD_SESSION.cloud_agent_session_id,
        organization_id: '11111111-1111-4111-8111-111111111111',
      },
    });

    const result = await continueInNewCloudSession({
      sessionId: CLOUD_SESSION.session_id,
      organizationId: '22222222-2222-4222-8222-222222222222',
      operationKey: '6b2c3e10-0000-4000-8000-000000000000',
      deps: { getRuntimeState, createSession },
    });

    expect(result).toEqual({ ok: false, reason: 'organization-mismatch' });
    expect(createSession).not.toHaveBeenCalled();
  });

  it('rejects a personal fork into an organization context', async () => {
    const { getRuntimeState, createSession } = createDeps();

    const result = await continueInNewCloudSession({
      sessionId: CLOUD_SESSION.session_id,
      organizationId: '11111111-1111-4111-8111-111111111111',
      operationKey: '6b2c3e10-0000-4000-8000-000000000000',
      deps: { getRuntimeState, createSession },
    });

    expect(result).toEqual({ ok: false, reason: 'organization-mismatch' });
    expect(createSession).not.toHaveBeenCalled();
  });

  it('does not call createSession when the source session cannot be derived', async () => {
    const { getRuntimeState, createSession } = createDeps({
      session: { ...CLOUD_SESSION, cloud_agent_session_id: null },
    });

    const result = await continueInNewCloudSession({
      sessionId: CLOUD_SESSION.session_id,
      operationKey: '6b2c3e10-0000-4000-8000-000000000000',
      deps: { getRuntimeState, createSession },
    });

    expect(result).toEqual({ ok: false, reason: 'not-a-cloud-session' });
    expect(createSession).not.toHaveBeenCalled();
  });
});

describe('buildCloudChatSessionPath', () => {
  it('builds a personal chat path from a session id', () => {
    expect(buildCloudChatSessionPath(undefined, 'ses_1234567890abcdef')).toBe(
      '/cloud/chat?sessionId=ses_1234567890abcdef'
    );
  });

  it('builds an organization chat path from a session id', () => {
    expect(
      buildCloudChatSessionPath('11111111-1111-4111-8111-111111111111', 'ses_1234567890abcdef')
    ).toBe(
      '/organizations/11111111-1111-4111-8111-111111111111/cloud/chat?sessionId=ses_1234567890abcdef'
    );
  });
});

describe('runCloudForkFlow', () => {
  const baseDeps = () => {
    const getRuntimeState = jest.fn().mockResolvedValue({
      session: {
        session_id: CLOUD_SESSION.session_id,
        cloud_agent_session_id: CLOUD_SESSION.cloud_agent_session_id,
        organization_id: null,
      },
      runtimeState: githubRuntime,
    });
    const createSession = jest
      .fn()
      .mockResolvedValue({ kiloSessionId: 'ses_bbbbbbbbbbbbbbbbbbbbbbbb' });
    const invalidateSessionQueries = jest.fn().mockResolvedValue(undefined);
    const navigateToSession = jest.fn();
    const notifyError = jest.fn();
    return {
      getRuntimeState,
      createSession,
      invalidateSessionQueries,
      navigateToSession,
      notifyError,
    };
  };

  it('navigates to the new session after a successful fork', async () => {
    const deps = baseDeps();

    const ok = await runCloudForkFlow({
      sessionId: CLOUD_SESSION.session_id,
      operationKey: '6b2c3e10-0000-4000-8000-000000000000',
      deps,
    });

    expect(ok).toBe(true);
    expect(deps.invalidateSessionQueries).toHaveBeenCalled();
    expect(deps.navigateToSession).toHaveBeenCalledWith('ses_bbbbbbbbbbbbbbbbbbbbbbbb');
    expect(deps.notifyError).not.toHaveBeenCalled();
  });

  it('notifies the mapped reason and does not navigate on a rejection', async () => {
    const deps = baseDeps();
    deps.getRuntimeState.mockResolvedValue({
      session: { ...CLOUD_SESSION, cloud_agent_session_id: null },
      runtimeState: githubRuntime,
    });

    const ok = await runCloudForkFlow({
      sessionId: CLOUD_SESSION.session_id,
      operationKey: '6b2c3e10-0000-4000-8000-000000000000',
      deps,
    });

    expect(ok).toBe(false);
    expect(deps.notifyError).toHaveBeenCalledWith(
      'Only Cloud Agent sessions can be forked to a new Cloud Agent session.'
    );
    expect(deps.navigateToSession).not.toHaveBeenCalled();
  });

  it('still navigates when cache invalidation fails', async () => {
    const deps = baseDeps();
    deps.invalidateSessionQueries.mockRejectedValue(new Error('invalidate boom'));

    const ok = await runCloudForkFlow({
      sessionId: CLOUD_SESSION.session_id,
      operationKey: '6b2c3e10-0000-4000-8000-000000000000',
      deps,
    });

    expect(ok).toBe(true);
    expect(deps.navigateToSession).toHaveBeenCalledWith('ses_bbbbbbbbbbbbbbbbbbbbbbbb');
  });
});

describe('continueInNewCloudSession configuration forwarding', () => {
  const depsFor = (runtimeState: CloudRuntimeConfig) => {
    const getRuntimeState = jest.fn().mockResolvedValue({
      session: CLOUD_SESSION,
      runtimeState,
    });
    const createSession = jest
      .fn()
      .mockResolvedValue({ kiloSessionId: 'ses_cccccccccccccccccccccccc' });
    return { getRuntimeState, createSession };
  };

  it('forwards runtime agents so a custom agent mode stays forkable', async () => {
    const { getRuntimeState, createSession } = depsFor(
      runtime({
        mode: 'security-review',
        runtimeAgents: [
          {
            slug: 'security-review',
            name: 'Security Review',
            model: 'a-model',
            variant: 'thinking',
          },
        ],
      })
    );

    const result = await continueInNewCloudSession({
      sessionId: CLOUD_SESSION.session_id,
      operationKey: '6b2c3e10-0000-4000-8000-000000000000',
      deps: { getRuntimeState, createSession },
    });

    expect(result).toEqual({ ok: true, kiloSessionId: 'ses_cccccccccccccccccccccccc' });
    expect(createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: 'security-review',
        runtimeAgents: [
          {
            slug: 'security-review',
            name: 'Security Review',
            config: { model: 'a-model', variant: 'thinking' },
          },
        ],
      })
    );
  });

  it('carries a model-specific runtime variant into the create request', async () => {
    const { getRuntimeState, createSession } = depsFor(runtime({ variant: 'thinking-v2' }));

    const result = await continueInNewCloudSession({
      sessionId: CLOUD_SESSION.session_id,
      operationKey: '6b2c3e10-0000-4000-8000-000000000000',
      deps: { getRuntimeState, createSession },
    });

    expect(result).toEqual({ ok: true, kiloSessionId: 'ses_cccccccccccccccccccccccc' });
    expect(createSession).toHaveBeenCalledWith(expect.objectContaining({ variant: 'thinking-v2' }));
  });
});

describe('readOnly continuation storage', () => {
  const sessionId = 'ses_12345678901234567890123456';
  const operationKey = '00000000-0000-4000-8000-000000000000';
  const stored = JSON.stringify({
    mode: 'code',
    model: 'kilo/test-model',
    autoCommit: false,
    autoInitiate: true,
    workspaceContinuation: true,
    operationKey,
    cloneFromKiloSessionId: sessionId,
    githubRepo: 'example/project',
  });

  function storage(initial: Record<string, string> = {}) {
    const entries = new Map(Object.entries(initial));
    return {
      getItem: (key: string) => entries.get(key) ?? null,
      setItem: (key: string, value: string) => {
        entries.set(key, value);
      },
      removeItem: (key: string) => {
        entries.delete(key);
      },
    };
  }

  it('returns a stored request that still matches the schema', () => {
    expect(readPendingCloudClone(storage({ key: stored }), 'key', sessionId)).toMatchObject({
      operationKey,
      workspaceContinuation: true,
    });
  });

  it.each([
    ['no longer matches the schema', JSON.stringify({ mode: 'code' })],
    ['is unreadable JSON', '{'],
  ])('drops a stored request that %s', (_label, value) => {
    const memory = storage({ key: value });
    expect(readPendingCloudClone(memory, 'key', sessionId)).toBeUndefined();
    expect(memory.getItem('key')).toBeNull();
  });

  it('reports a storage failure instead of starting a create', () => {
    const unavailable = {
      getItem: () => {
        throw new Error('denied');
      },
      setItem: () => undefined,
      removeItem: () => undefined,
    };
    expect(() => readPendingCloudClone(unavailable, 'key', sessionId)).toThrow(
      PendingCloneStorageError
    );
  });
});

describe('readOnly destination model', () => {
  it('matches the saved model across the gateway prefix', () => {
    const options = [{ id: 'kilo/test-model' }, { id: 'other-model' }];
    expect(findModelOption(options, 'test-model')).toEqual({ id: 'kilo/test-model' });
    expect(findModelOption(options, 'kilo/test-model')).toEqual({ id: 'kilo/test-model' });
  });

  it('does not substitute another model when the saved one is gone', () => {
    expect(findModelOption([{ id: 'other-model' }], 'retired-model')).toBeUndefined();
  });
});

describe('pendingCloneDisposition', () => {
  it.each([
    {
      label: 'an untracked attempt',
      input: {
        tracked: false,
        attemptedCreate: false,
        settledFailure: false,
        code: undefined,
      },
      expected: 'keep',
    },
    {
      label: 'a refusal before any create was dispatched',
      input: { tracked: true, attemptedCreate: false, settledFailure: false, code: 'NOT_FOUND' },
      expected: 'keep',
    },
    {
      label: 'an ambiguous transport failure',
      input: { tracked: true, attemptedCreate: true, settledFailure: false, code: undefined },
      expected: 'keep',
    },
    {
      label: 'a definite refusal of the dispatched create',
      input: {
        tracked: true,
        attemptedCreate: true,
        settledFailure: false,
        code: 'PRECONDITION_FAILED',
      },
      expected: 'clear',
    },
    {
      label: 'a settled creation failure',
      input: { tracked: true, attemptedCreate: true, settledFailure: true, code: 'BAD_REQUEST' },
      expected: 'clear',
    },
  ])('keeps or clears on %s', ({ input, expected }) => {
    expect(pendingCloneDisposition(input)).toBe(expected);
  });
});
