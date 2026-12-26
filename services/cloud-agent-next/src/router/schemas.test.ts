import { describe, expect, it } from 'vitest';
import {
  getSandboxAllocationRequest,
  sandboxAllocationSchema,
} from '@kilocode/worker-utils/sandbox-allocation';
import {
  AdoptWorktreeBaseInput,
  ExecutionResponse,
  GetMessageResultInput,
  GetMessageResultOutput,
  GetSessionOutput,
  InitiateFromPreparedSessionInput,
  LegacyExecutionResponse,
  Limits,
  PrepareSessionInput,
  SendMessageInput,
  SendMessageV2Input,
  StartSessionOutput,
  StartSessionInput,
  SyncWorktreeBranchInput,
  TransientErrorResponse,
  branchNameSchema,
  PtyIdSchema,
  TerminalSizeSchema,
  TerminalPtySchema,
  CreateTerminalInput,
  CreateTerminalOutput,
  ResizeTerminalInput,
  ResizeTerminalOutput,
  CloseTerminalInput,
  CloseTerminalOutput,
} from './schemas.js';
import { RETRYABLE_RESULT_CODES } from '../shared/retryable-result-codes.js';
import { parseCanonicalBitbucketCloneUrl } from '../types.js';
import { SAFE_FAILURE_MESSAGE_MAX_LENGTH } from '../session/safe-failure-projection.js';
import {
  CLOUD_AGENT_MESSAGE_RESULT_STATUSES,
  CloudAgentExecutionStatusProjectionSchema,
} from '@kilocode/session-ingest-contracts';

const validMessageId = 'msg_018f1e2d3c4bAbCdEfGhIjKlMn';
const validSessionId = 'workspace_12345678-1234-1234-1234-123456789012';
const validKiloSessionId = 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa';
const validAttachments = {
  path: '123e4567-e89b-12d3-a456-426614174000',
  files: ['123e4567-e89b-12d3-a456-426614174001.csv'],
};
const basePromptInput = {
  prompt: 'continue',
  mode: 'code' as const,
  model: 'claude-sonnet-4-5-20250929',
  variant: 'thinking',
};
const baseSendMessageInput = {
  cloudAgentSessionId: validSessionId,
  ...basePromptInput,
};

const baseStartInput = {
  message: { prompt: 'continue' },
  agent: {
    mode: 'code' as const,
    model: 'claude-sonnet-4-5-20250929',
    variant: 'thinking',
  },
  repository: { type: 'github' as const, repo: 'acme/repo' },
};

describe('GetSessionOutput runtime agents', () => {
  it('preserves picker visibility without removing agents used for delegation', () => {
    const runtimeAgents = [
      { slug: 'primary', name: 'Primary', mode: 'primary', hidden: false, disable: false },
      { slug: 'subagent', name: 'Subagent', mode: 'subagent' },
      { slug: 'hidden', name: 'Hidden', mode: 'all', hidden: true },
      { slug: 'disabled', name: 'Disabled', disable: true },
      { slug: 'legacy', name: 'Legacy' },
    ];

    const response = GetSessionOutput.parse({
      sessionId: validSessionId,
      userId: 'user_test',
      execution: null,
      timestamp: 1,
      version: 1,
      runtimeAgents,
    });

    expect(response.runtimeAgents).toEqual(runtimeAgents);
  });
});

describe('GetSessionOutput shared contract', () => {
  const baseSession = {
    sessionId: validSessionId,
    userId: 'user_test',
    execution: null,
    timestamp: 1,
    version: 1,
  };

  it('derives execution status from the canonical shared projection', () => {
    expect(GetSessionOutput.shape.execution).toBe(CloudAgentExecutionStatusProjectionSchema);
  });

  it('preserves the canonical event-log watermark and worker-only cursor', () => {
    const response = { ...baseSession, latestEventId: 5, updateCursor: 9 };

    expect(GetSessionOutput.parse(response)).toEqual(response);
  });

  it.each(['healthy', 'stale', 'unknown'] as const)(
    'accepts canonical execution health %s',
    health => {
      const execution = {
        id: validMessageId,
        status: 'running' as const,
        startedAt: 1,
        lastHeartbeat: 2,
        processId: null,
        error: null,
        health,
      };

      expect(GetSessionOutput.parse({ ...baseSession, execution }).execution).toEqual(execution);
    }
  );

  it('rejects non-canonical execution health statuses', () => {
    expect(
      GetSessionOutput.safeParse({
        ...baseSession,
        execution: {
          id: validMessageId,
          status: 'running',
          startedAt: 1,
          lastHeartbeat: 2,
          processId: null,
          error: null,
          health: 'none',
        },
      }).success
    ).toBe(false);
  });
});

describe('grouped unified session input contracts', () => {
  it('accepts an optional operation key on start for any client origin', () => {
    const valid = {
      ...baseStartInput,
      operationKey: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
      options: {
        kilocodeOrganizationId: '123e4567-e89b-12d3-a456-426614174011',
        createdOnPlatform: 'desktop',
      },
    };
    expect(StartSessionInput.parse(valid)).toEqual(valid);
    expect(StartSessionInput.parse(baseStartInput)).toEqual(baseStartInput);
    for (const input of [
      { ...valid, operationKey: 'not-a-uuid' },
      { ...valid, operationKey: null },
      { ...valid, options: { ...valid.options, clientProvenance: 'browser' } },
      { ...valid, options: { ...valid.options, skipBalanceCheck: true } },
    ]) {
      expect(StartSessionInput.safeParse(input).success).toBe(false);
    }
  });

  it('accepts replay metadata and preserves the existing start response contract', () => {
    const output = {
      cloudAgentSessionId: validSessionId,
      kiloSessionId: validKiloSessionId,
      messageId: validMessageId,
      delivery: 'queued',
    };
    expect(StartSessionOutput.safeParse(output).success).toBe(true);
    expect(
      StartSessionOutput.safeParse({
        ...output,
        replayed: true,
      }).success
    ).toBe(true);
    expect(
      StartSessionOutput.safeParse({
        ...output,
        replayed: 'true',
      }).success
    ).toBe(false);
  });

  it.each([
    { egressAudit: false },
    { egressAudit: true },
    { egressMode: 'unrestricted', egressAudit: false },
    { egressMode: 'unrestricted', egressAudit: true },
    { egressMode: 'allowlist', egressAudit: false },
    { egressMode: 'allowlist', egressAudit: true },
  ])('preserves audit settings at grouped and legacy boundaries: %j', policy => {
    expect(StartSessionInput.parse({ ...baseStartInput, runtime: policy }).runtime).toEqual(policy);
    const legacy = PrepareSessionInput.parse({
      ...basePromptInput,
      githubRepo: 'acme/repo',
      ...policy,
    });
    expect(legacy.egressAudit).toBe(policy.egressAudit);
    expect(legacy.egressMode).toBe('egressMode' in policy ? policy.egressMode : undefined);
    expect(legacy.egressAllowlist).toBeUndefined();
  });

  it.each(
    [[], ['Z.Example.COM.', 'example.com', 'EXAMPLE.COM']].map(egressAllowlist => ({
      egressAllowlist,
    }))
  )('normalizes grouped and legacy egress allowlists: %j', ({ egressAllowlist }) => {
    const expected = egressAllowlist.length === 0 ? [] : ['example.com', 'z.example.com'];
    expect(
      StartSessionInput.parse({
        ...baseStartInput,
        runtime: { egressMode: 'allowlist', egressAllowlist },
      }).runtime
    ).toEqual({ egressMode: 'allowlist', egressAllowlist: expected });
    expect(
      PrepareSessionInput.parse({
        ...basePromptInput,
        githubRepo: 'acme/repo',
        egressMode: 'allowlist',
        egressAllowlist,
      }).egressAllowlist
    ).toEqual(expected);
  });

  it.each([{}, { egressMode: 'unrestricted' }, { egressMode: 'allowlist' }])(
    'preserves omitted lists and explicit modes at both boundaries: %j',
    policy => {
      expect(StartSessionInput.parse({ ...baseStartInput, runtime: policy }).runtime).toEqual(
        policy
      );
      const parsed = PrepareSessionInput.parse({
        ...basePromptInput,
        githubRepo: 'acme/repo',
        ...policy,
      });
      expect(parsed.egressMode).toBe('egressMode' in policy ? policy.egressMode : undefined);
      expect(parsed.egressAllowlist).toBeUndefined();
      expect(StartSessionInput.parse(baseStartInput).runtime).toBeUndefined();
    }
  );

  it.each([
    { egressAllowlist: [] },
    { egressAllowlist: ['example.com'] },
    { egressMode: 'unrestricted', egressAllowlist: [] },
    { egressMode: 'unrestricted', egressAllowlist: ['example.com'] },
    { egressMode: 'deny-all' },
    { egressMode: null },
    { egressMode: 'allowlist', egressAudit: null },
    { egressMode: 'allowlist', egressAudit: 'true' },
  ])('rejects ambiguous or unsupported egress policies: %j', policy => {
    const grouped = StartSessionInput.safeParse({ ...baseStartInput, runtime: policy });
    const legacy = PrepareSessionInput.safeParse({
      ...basePromptInput,
      githubRepo: 'acme/repo',
      ...policy,
    });
    expect(grouped.success).toBe(false);
    expect(legacy.success).toBe(false);
    if ('egressAllowlist' in policy) {
      if (!grouped.success) {
        expect(grouped.error.issues).toContainEqual(
          expect.objectContaining({ path: ['runtime', 'egressAllowlist'] })
        );
      }
      if (!legacy.success) {
        expect(legacy.error.issues).toContainEqual(
          expect.objectContaining({ path: ['egressAllowlist'] })
        );
      }
    }
  });

  it('rejects invalid egress policies at both public boundaries', () => {
    for (const egressAllowlist of [null, ['*'], ['127.1'], ['https://example.com']]) {
      expect(
        StartSessionInput.safeParse({
          ...baseStartInput,
          runtime: { egressMode: 'allowlist', egressAllowlist },
        }).success
      ).toBe(false);
      expect(
        PrepareSessionInput.safeParse({
          ...basePromptInput,
          githubRepo: 'acme/repo',
          egressMode: 'allowlist',
          egressAllowlist,
        }).success
      ).toBe(false);
    }
  });

  it('rejects retired devcontainer requests at the legacy API boundary', () => {
    const input = {
      ...basePromptInput,
      githubRepo: 'acme/repo',
      autoInitiate: true,
      devcontainer: true,
    };
    const result = PrepareSessionInput.safeParse(input);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues).toContainEqual(
        expect.objectContaining({
          path: ['devcontainer'],
          message: 'Devcontainer support has been retired',
        })
      );
    }
    expect(PrepareSessionInput.safeParse({ ...input, devcontainer: false }).success).toBe(true);
  });

  it('preserves the full grouped start payload shape', () => {
    const input = {
      message: {
        prompt: 'Create the first turn',
        id: validMessageId,
      },
      agent: {
        mode: 'code',
        model: 'anthropic/claude-sonnet-4-20250514',
        variant: 'thinking',
      },
      finalization: {
        autoCommit: true,
        condenseOnComplete: false,
        gateThreshold: 'warning',
      },
      repository: {
        type: 'git',
        url: 'https://git.example.com/acme/repo.git',
        token: 'git-token',
        branch: 'feature/contracts',
      },
      profile: {
        id: '123e4567-e89b-12d3-a456-426614174010',
        overrides: {
          envVars: { API_ENDPOINT: 'https://api.example.com' },
          setupCommands: ['pnpm install'],
          appendSystemPrompt: 'Respect repository guidelines.',
        },
      },
      options: {
        kilocodeOrganizationId: '123e4567-e89b-12d3-a456-426614174011',
        createdOnPlatform: 'cloud-agent-web',
      },
    };

    expect(StartSessionInput.parse(input)).toEqual(input);
  });

  it('rejects callback targets on public grouped start options', () => {
    const result = StartSessionInput.safeParse({
      ...baseStartInput,
      options: {
        callbackTarget: {
          url: 'https://worker.example.com/callback',
          headers: { 'X-Contract': 'phase-0' },
        },
      },
    });

    expect(result.success).toBe(false);
  });

  it('rejects client provenance on the public grouped start endpoint', () => {
    expect(
      StartSessionInput.safeParse({
        ...baseStartInput,
        options: { createdOnPlatform: 'cloud-agent-web', clientProvenance: 'browser' },
      }).success
    ).toBe(false);
  });

  it('accepts document attachments on grouped start and send messages', () => {
    expect(
      StartSessionInput.parse({
        ...baseStartInput,
        message: { prompt: 'Summarize the CSV', attachments: validAttachments },
      }).message.attachments
    ).toEqual(validAttachments);
    expect(
      SendMessageInput.parse({
        cloudAgentSessionId: validSessionId,
        message: { prompt: 'Read this document', attachments: validAttachments },
      }).message.attachments
    ).toEqual(validAttachments);
  });

  it('preserves the grouped send payload shape', () => {
    const input = {
      cloudAgentSessionId: validSessionId,
      message: {
        prompt: 'Continue with the queued turn',
        attachments: validAttachments,
        id: null,
      },
      agent: {
        mode: 'code',
        model: 'anthropic/claude-sonnet-4-20250514',
        variant: 'thinking',
      },
      finalization: {
        autoCommit: false,
        condenseOnComplete: true,
      },
    };

    expect(SendMessageInput.parse(input)).toEqual(input);
  });

  it('requires stable workspace and repository UUIDs for Bitbucket starts', () => {
    const repository = {
      type: 'bitbucket' as const,
      url: 'https://bitbucket.org/acme/repo.git',
      workspaceUuid: '123e4567-e89b-12d3-a456-426614174020',
      repositoryUuid: '123e4567-e89b-12d3-a456-426614174021',
    };
    expect(StartSessionInput.safeParse({ ...baseStartInput, repository }).success).toBe(true);
    expect(
      StartSessionInput.safeParse({
        ...baseStartInput,
        repository: { type: 'bitbucket', url: repository.url },
      }).success
    ).toBe(false);
  });

  it('accepts an optional integration id on Bitbucket starts', () => {
    expect(
      StartSessionInput.safeParse({
        ...baseStartInput,
        repository: {
          type: 'bitbucket' as const,
          url: 'https://bitbucket.org/acme/repo.git',
          workspaceUuid: '123e4567-e89b-12d3-a456-426614174020',
          repositoryUuid: '123e4567-e89b-12d3-a456-426614174021',
          bitbucketIntegrationId: '123e4567-e89b-12d3-a456-426614174022',
        },
      }).success
    ).toBe(true);
  });

  it('accepts a GitHub integration id only on GitHub repository inputs', () => {
    const githubIntegrationId = '123e4567-e89b-12d3-a456-426614174022';
    expect(
      StartSessionInput.safeParse({
        ...baseStartInput,
        repository: {
          type: 'github',
          repo: 'acme/repo',
          githubIntegrationId,
        },
      }).success
    ).toBe(true);
    expect(
      StartSessionInput.safeParse({
        ...baseStartInput,
        repository: {
          type: 'gitlab',
          url: 'https://gitlab.com/acme/repo.git',
          githubIntegrationId,
        },
      }).success
    ).toBe(false);
  });
});

describe('sandbox preset input boundaries', () => {
  const prepare = { ...basePromptInput, githubRepo: 'acme/repo' };

  it.each(sandboxAllocationSchema.options)(
    'normalizes structured %s requests to the existing canonical allocation',
    allocation => {
      const sandboxAllocation = getSandboxAllocationRequest(allocation);
      expect(PrepareSessionInput.parse({ ...prepare, sandboxAllocation })).toEqual(
        PrepareSessionInput.parse({ ...prepare, sandboxAllocation: allocation })
      );
      expect(
        StartSessionInput.parse({ ...baseStartInput, runtime: { sandboxAllocation } })
      ).toEqual(
        StartSessionInput.parse({ ...baseStartInput, runtime: { sandboxAllocation: allocation } })
      );
    }
  );

  it.each(['small', 'large'] as const)(
    'rejects retired Kilo-paid Vercel %s requests',
    instanceType => {
      const sandboxAllocation = { provider: { id: 'vercel', account: 'kilo' }, instanceType };
      for (const result of [
        PrepareSessionInput.safeParse({ ...prepare, sandboxAllocation }),
        StartSessionInput.safeParse({ ...baseStartInput, runtime: { sandboxAllocation } }),
      ]) {
        expect(result.success).toBe(false);
        if (!result.success) expect(result.error.message).toContain('byoc');
      }
    }
  );

  it('keeps omitted allocations omitted', () => {
    expect(PrepareSessionInput.parse(prepare).sandboxAllocation).toBeUndefined();
    expect(StartSessionInput.parse(baseStartInput).runtime).toBeUndefined();
  });

  it('rejects a structured allocation combined with devcontainer routing', () => {
    expect(
      PrepareSessionInput.safeParse({
        ...prepare,
        sandboxAllocation: getSandboxAllocationRequest('vercel-small'),
        devcontainer: true,
      }).success
    ).toBe(false);
  });

  it('leaves code-review allocation provenance to the prepare handler', () => {
    // The schema cannot see the caller, so it admits the combination. The
    // prepare handler accepts it only from the code-review workload or bot grant.
    expect(
      PrepareSessionInput.safeParse({
        ...prepare,
        sandboxAllocation: getSandboxAllocationRequest('vercel-small'),
        createdOnPlatform: 'code-review',
      }).success
    ).toBe(true);
  });

  it.each(['cloudflare-single', 'cloudflare-shared', 'vercel-small', 'vercel-large'] as const)(
    'preserves the finite %s preset in both prepare and grouped start',
    sandboxAllocation => {
      expect(PrepareSessionInput.parse({ ...prepare, sandboxAllocation }).sandboxAllocation).toBe(
        sandboxAllocation
      );
      expect(
        StartSessionInput.parse({ ...baseStartInput, runtime: { sandboxAllocation } }).runtime
      ).toEqual({ sandboxAllocation });
    }
  );

  it('rejects invalid allocations and specialized prepare allocation combinations', () => {
    for (const override of [
      { sandboxAllocation: 'custom' },
      { sandboxAllocation: 'vercel-large', devcontainer: true },
      { sandboxAllocation: 'vercel-medium' },
      { sandboxAllocation: 'isolated-standard', devcontainer: true },
    ]) {
      expect(PrepareSessionInput.safeParse({ ...prepare, ...override }).success).toBe(false);
    }
    for (const runtime of [
      { sandboxAllocation: 'custom' },
      { sandboxAllocation: 'vercel-small', resources: { vcpus: 8, memory: 16384 } },
      { sandboxAllocation: 'cloudflare-single', devcontainer: true },
      { sandboxAllocation: 'vercel-medium' },
    ]) {
      expect(StartSessionInput.safeParse({ ...baseStartInput, runtime }).success).toBe(false);
    }
  });
});

describe('legacy live attachment input compatibility', () => {
  it('accepts only the supported isolated Standard allocation', () => {
    const input = {
      prompt: 'Update the repository',
      mode: 'code',
      model: 'claude-sonnet-4-5-20250929',
      githubRepo: 'acme/repo',
    };

    expect(
      PrepareSessionInput.safeParse({ ...input, sandboxAllocation: 'isolated-standard' }).success
    ).toBe(true);
    expect(PrepareSessionInput.safeParse({ ...input, sandboxAllocation: 'standard' }).success).toBe(
      false
    );
    expect(
      PrepareSessionInput.safeParse({
        ...input,
        devcontainer: true,
        autoInitiate: true,
        sandboxAllocation: 'isolated-standard',
      }).success
    ).toBe(false);
    expect(
      PrepareSessionInput.safeParse({
        ...input,
        createdOnPlatform: 'code-review',
        sandboxAllocation: 'isolated-standard',
      }).success
    ).toBe(true);
  });

  it('accepts a GitHub integration id only with a legacy GitHub repository', () => {
    const githubIntegrationId = '123e4567-e89b-12d3-a456-426614174022';
    const input = {
      prompt: 'Update the repository',
      mode: 'code',
      model: 'claude-sonnet-4-5-20250929',
      githubIntegrationId,
    };

    expect(PrepareSessionInput.safeParse({ ...input, githubRepo: 'acme/repo' }).success).toBe(true);
    expect(
      PrepareSessionInput.safeParse({
        ...input,
        gitUrl: 'https://gitlab.com/acme/repo.git',
        platform: 'gitlab',
      }).success
    ).toBe(false);
  });

  it.each(['browser', 'mobile'] as const)(
    'retains trusted %s provenance on prepareSession input',
    clientProvenance => {
      const result = PrepareSessionInput.parse({
        prompt: 'Create a session',
        mode: 'code',
        model: 'claude-sonnet-4-5-20250929',
        githubRepo: 'acme/repo',
        clientProvenance,
      });

      expect(result.clientProvenance).toBe(clientProvenance);
    }
  );

  it('rejects unrecognized prepareSession client provenance', () => {
    expect(
      PrepareSessionInput.safeParse({
        prompt: 'Create a session',
        mode: 'code',
        model: 'claude-sonnet-4-5-20250929',
        githubRepo: 'acme/repo',
        clientProvenance: 'automation',
      }).success
    ).toBe(false);
  });

  it('accepts shell-safe Git branch punctuation used by current-branch reviews', () => {
    const branch = 'feature/alex+metadata@v2,fix=1#manual';

    expect(branchNameSchema.safeParse(branch).success).toBe(true);
    expect(
      PrepareSessionInput.safeParse({
        prompt: 'Review the current branch',
        mode: 'code',
        model: 'claude-sonnet-4-5-20250929',
        githubRepo: 'acme/repo',
        upstreamBranch: branch,
      }).success
    ).toBe(true);
  });

  it('rejects Git-invalid or shell-unsafe branch names', () => {
    const invalidBranches = ['feature/a..b', 'feature/@{bad', "feature/unsafe'quote"];

    for (const branch of invalidBranches) {
      expect(branchNameSchema.safeParse(branch).success).toBe(false);
    }
  });

  it('requires paired Bitbucket identity fields on prepareSession', () => {
    const input = {
      prompt: 'Update the repository',
      mode: 'code',
      model: 'claude-sonnet-4-5-20250929',
      gitUrl: 'https://bitbucket.org/acme/repo.git',
      platform: 'bitbucket',
      bitbucketWorkspaceUuid: '123e4567-e89b-12d3-a456-426614174020',
      bitbucketRepositoryUuid: '123e4567-e89b-12d3-a456-426614174021',
    };
    expect(PrepareSessionInput.safeParse(input).success).toBe(true);
    expect(
      PrepareSessionInput.safeParse({ ...input, bitbucketRepositoryUuid: undefined }).success
    ).toBe(false);
    expect(PrepareSessionInput.safeParse({ ...input, platform: 'gitlab' }).success).toBe(false);
  });

  it('validates the GitHub expected head commit on prepareSession', () => {
    const input = {
      prompt: 'Review the pull request',
      mode: 'code',
      model: 'claude-sonnet-4-5-20250929',
      githubRepo: 'acme/repo',
      upstreamBranch: 'refs/pull/42/head',
    };
    expect(
      PrepareSessionInput.safeParse({ ...input, githubExpectedHeadSha: 'a'.repeat(40) }).success
    ).toBe(true);
    expect(
      PrepareSessionInput.safeParse({ ...input, githubExpectedHeadSha: 'abc123' }).success
    ).toBe(false);
    expect(
      PrepareSessionInput.safeParse({ ...input, githubExpectedHeadSha: 'A'.repeat(40) }).success
    ).toBe(false);
    expect(
      PrepareSessionInput.safeParse({
        ...input,
        githubRepo: undefined,
        gitUrl: 'https://example.com/acme/repo.git',
        githubExpectedHeadSha: 'a'.repeat(40),
      }).success
    ).toBe(false);
  });

  it('requires complete fenced context only for Bitbucket code-review sessions', () => {
    const input = {
      prompt: 'Review the pull request',
      mode: 'code',
      model: 'claude-sonnet-4-5-20250929',
      gitUrl: 'https://bitbucket.org/acme/repo.git',
      platform: 'bitbucket' as const,
      kilocodeOrganizationId: '123e4567-e89b-12d3-a456-426614174099',
      bitbucketWorkspaceUuid: '123e4567-e89b-12d3-a456-426614174020',
      bitbucketWorkspaceSlug: 'acme',
      bitbucketRepositoryUuid: '123e4567-e89b-12d3-a456-426614174021',
      bitbucketRepositorySlug: 'repo',
      bitbucketIntegrationId: '123e4567-e89b-12d3-a456-426614174022',
      bitbucketPullRequestId: 42,
      bitbucketExpectedHeadSha: '0123456789abcdef0123456789abcdef01234567',
      createdOnPlatform: 'code-review',
      callbackTarget: {
        url: 'https://kilo.example/api/internal/code-review-status/123e4567-e89b-12d3-a456-426614174023?attemptId=attempt-1',
      },
    };

    expect(PrepareSessionInput.safeParse(input).success).toBe(true);
    for (const field of [
      'kilocodeOrganizationId',
      'bitbucketWorkspaceSlug',
      'bitbucketRepositorySlug',
      'bitbucketIntegrationId',
      'bitbucketPullRequestId',
      'bitbucketExpectedHeadSha',
      'callbackTarget',
    ] as const) {
      expect(PrepareSessionInput.safeParse({ ...input, [field]: undefined }).success).toBe(false);
    }
    expect(
      PrepareSessionInput.safeParse({
        ...input,
        gitUrl: 'https://bitbucket.org/acme/repo',
      }).success
    ).toBe(false);
    expect(
      PrepareSessionInput.safeParse({
        ...input,
        bitbucketRepositorySlug: 'different-repo',
      }).success
    ).toBe(false);
    expect(
      PrepareSessionInput.safeParse({
        ...input,
        createdOnPlatform: 'cloud-agent-web',
      }).success
    ).toBe(false);
    expect(
      PrepareSessionInput.safeParse({
        ...input,
        platform: 'gitlab',
        gitUrl: 'https://gitlab.com/acme/repo.git',
        bitbucketWorkspaceUuid: undefined,
        bitbucketRepositoryUuid: undefined,
      }).success
    ).toBe(false);
  });

  it('accepts document attachments on prepareSession', () => {
    const basePrepareInput = {
      prompt: 'Summarize this document',
      mode: 'code',
      model: 'claude-sonnet-4-5-20250929',
      githubRepo: 'acme/repo',
    };

    expect(
      PrepareSessionInput.safeParse({ ...basePrepareInput, attachments: validAttachments }).success
    ).toBe(true);
  });
});

describe('prepareSession prompt rule', () => {
  const prepareInput = {
    prompt: 'Implement the task',
    mode: 'code' as const,
    model: 'claude-sonnet-4-5-20250929',
    githubRepo: 'acme/repo',
  };

  it('refuses a whitespace-only launch prompt and keeps a real one', () => {
    for (const prompt of ['   ', '\n\t ']) {
      const result = PrepareSessionInput.safeParse({ ...prepareInput, prompt });
      expect(result.success).toBe(false);
      if (!result.success) {
        const issue = result.error.issues.find(entry => entry.message === 'Prompt is required');
        expect(issue?.path).toEqual(['prompt']);
      }
    }
    expect(PrepareSessionInput.parse(prepareInput).prompt).toBe('Implement the task');
  });

  it('refuses a whitespace-only prompt-type initialPayload', () => {
    const result = PrepareSessionInput.safeParse({
      ...prepareInput,
      initialPayload: {
        type: 'prompt',
        prompt: '   ',
        mode: 'code',
        model: 'claude-sonnet-4-5-20250929',
      },
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      const issue = result.error.issues.find(entry => entry.message === 'Prompt is required');
      expect(issue?.path).toEqual(['initialPayload', 'prompt']);
    }
    expect(
      PrepareSessionInput.safeParse({
        ...prepareInput,
        initialPayload: {
          type: 'prompt',
          prompt: 'Do the work',
          mode: 'code',
          model: 'claude-sonnet-4-5-20250929',
        },
      }).success
    ).toBe(true);
  });

  it('keeps the attachment-only follow-up exemption on sendMessageV2', () => {
    expect(
      SendMessageV2Input.safeParse({
        ...baseSendMessageInput,
        prompt: '',
        attachments: validAttachments,
      }).success
    ).toBe(true);
  });

  it('refuses a blank grouped start prompt and keeps a real one', () => {
    for (const prompt of ['   ', '\n\t ', '']) {
      const result = StartSessionInput.safeParse({
        ...baseStartInput,
        message: { ...baseStartInput.message, prompt },
      });
      expect(result.success).toBe(false);
      if (!result.success) {
        const issue = result.error.issues.find(entry => entry.message === 'Prompt is required');
        expect(issue?.path).toEqual(['message', 'prompt']);
      }
    }
    expect(StartSessionInput.parse(baseStartInput).message.prompt).toBe('continue');
  });

  it('accepts a files-only grouped start message, blank or whitespace prompt', () => {
    for (const prompt of ['', '   ']) {
      expect(
        StartSessionInput.safeParse({
          ...baseStartInput,
          message: { prompt, attachments: validAttachments },
        }).success
      ).toBe(true);
    }
  });
});

describe('prepareSession clone-only variant', () => {
  const baseCloneInput = {
    mode: 'code',
    model: 'claude-sonnet-4-5-20250929',
    githubRepo: 'acme/repo',
    autoInitiate: true,
    operationKey: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
  };

  it('enforces explicit egress mode on clone-only inputs', () => {
    const input = { ...baseCloneInput, cloneFromKiloSessionId: validKiloSessionId };
    const parsed = PrepareSessionInput.parse({ ...input, egressMode: 'allowlist' });
    expect(parsed.egressMode).toBe('allowlist');
    expect(parsed.egressAllowlist).toBeUndefined();
    expect(PrepareSessionInput.safeParse({ ...input, egressAllowlist: [] }).success).toBe(false);
    expect(
      PrepareSessionInput.safeParse({
        ...input,
        egressMode: 'unrestricted',
        egressAllowlist: [],
      }).success
    ).toBe(false);
  });

  it('accepts a clone-only prepare without a prompt', () => {
    expect(
      PrepareSessionInput.safeParse({
        ...baseCloneInput,
        cloneFromKiloSessionId: validKiloSessionId,
      }).success
    ).toBe(true);
  });

  it('limits workspace continuation to a full browser clone', () => {
    const input = {
      ...baseCloneInput,
      autoInitiate: undefined,
      cloneFromKiloSessionId: validKiloSessionId,
      clientProvenance: 'browser',
      createdOnPlatform: 'cloud-agent-web',
      workspaceContinuation: true,
    };
    expect(PrepareSessionInput.parse(input)).toMatchObject({ workspaceContinuation: true });
    expect(PrepareSessionInput.safeParse({ ...input, autoInitiate: true }).success).toBe(false);
    expect(PrepareSessionInput.safeParse({ ...input, clientProvenance: 'mobile' }).success).toBe(
      false
    );
    expect(
      PrepareSessionInput.safeParse({ ...input, cloneUpToMessageId: validMessageId }).success
    ).toBe(false);
  });

  it('rejects a clone-only prepare with a prompt', () => {
    expect(
      PrepareSessionInput.safeParse({
        ...baseCloneInput,
        prompt: 'Continue from the cloned session context.',
        cloneFromKiloSessionId: validKiloSessionId,
      }).success
    ).toBe(false);
  });

  it('rejects a clone-only prepare with an initialMessageId', () => {
    expect(
      PrepareSessionInput.safeParse({
        ...baseCloneInput,
        initialMessageId: validMessageId,
        cloneFromKiloSessionId: validKiloSessionId,
      }).success
    ).toBe(false);
  });

  it('rejects a malformed cloneFromKiloSessionId', () => {
    expect(
      PrepareSessionInput.safeParse({
        ...baseCloneInput,
        cloneFromKiloSessionId: 'workspace_invalid',
      }).success
    ).toBe(false);
  });

  it('rejects an workspace_ UUID cloneFromKiloSessionId', () => {
    expect(
      PrepareSessionInput.safeParse({
        ...baseCloneInput,
        cloneFromKiloSessionId: validSessionId,
      }).success
    ).toBe(false);
  });

  it('accepts a clone cut message ID', () => {
    const result = PrepareSessionInput.safeParse({
      ...baseCloneInput,
      cloneFromKiloSessionId: validKiloSessionId,
      cloneUpToMessageId: validMessageId,
    });
    expect(result.success).toBe(true);
    if (result.success) expect(result.data.cloneUpToMessageId).toBe(validMessageId);
  });

  it('rejects a malformed clone cut message ID', () => {
    expect(
      PrepareSessionInput.safeParse({
        ...baseCloneInput,
        cloneFromKiloSessionId: validKiloSessionId,
        cloneUpToMessageId: 'not-a-message',
      }).success
    ).toBe(false);
  });

  it('rejects a clone cut without a clone source', () => {
    expect(
      PrepareSessionInput.safeParse({
        mode: 'code',
        model: 'claude-sonnet-4-5-20250929',
        githubRepo: 'acme/repo',
        prompt: 'Continue',
        cloneUpToMessageId: validMessageId,
      }).success
    ).toBe(false);
  });

  it('still requires a prompt for a non-clone prepare', () => {
    expect(
      PrepareSessionInput.safeParse({
        mode: 'code',
        model: 'claude-sonnet-4-5-20250929',
        githubRepo: 'acme/repo',
      }).success
    ).toBe(false);
    expect(
      PrepareSessionInput.safeParse({
        prompt: 'Continue from the cloned session context.',
        mode: 'code',
        model: 'claude-sonnet-4-5-20250929',
        githubRepo: 'acme/repo',
      }).success
    ).toBe(true);
  });
});

describe('sendMessageV2 input compatibility', () => {
  it('normalizes nested prompt payloads with document attachments from web callers', () => {
    const result = SendMessageV2Input.safeParse({
      cloudAgentSessionId: validSessionId,
      messageId: validMessageId,
      payload: { type: 'prompt', ...basePromptInput },
      attachments: validAttachments,
    });

    expect(result.success).toBe(true);
    if (!result.success) return;

    expect(result.data).toEqual({
      cloudAgentSessionId: validSessionId,
      messageId: validMessageId,
      attachments: validAttachments,
      ...basePromptInput,
    });
  });

  it('accepts optional command mode, model, and variant overrides', () => {
    const result = SendMessageV2Input.safeParse({
      cloudAgentSessionId: validSessionId,
      messageId: validMessageId,
      payload: {
        type: 'command',
        command: 'compact',
        arguments: '--aggressive',
        mode: 'code',
        model: 'claude-sonnet-4-5-20250929',
        variant: 'thinking',
      },
    });

    expect(result.success).toBe(true);
    if (!result.success) return;

    expect(result.data).toMatchObject({
      payload: {
        type: 'command',
        command: 'compact',
        arguments: '--aggressive',
        mode: 'code',
        model: 'claude-sonnet-4-5-20250929',
        variant: 'thinking',
      },
    });
  });

  it('accepts custom mode on a command payload', () => {
    // Whether the session has the appended system prompt `custom` runs is
    // decided against the session's stored metadata, not by this input schema:
    // a client resuming a custom-mode session sends the mode it stored.
    expect(
      SendMessageV2Input.safeParse({
        cloudAgentSessionId: validSessionId,
        payload: { type: 'command', command: 'compact', arguments: '', mode: 'custom' },
      }).success
    ).toBe(true);
  });

  it('accepts a variant key the model catalog may define', () => {
    for (const variant of ['thinking', 'high-2', 'xhigh_1']) {
      expect(
        SendMessageV2Input.safeParse({
          cloudAgentSessionId: validSessionId,
          payload: { type: 'prompt', prompt: 'Try again', mode: 'code', model: 'm', variant },
        }).success
      ).toBe(true);
    }
  });

  it('rejects attachment descriptors on nested command payloads', () => {
    for (const descriptor of [{ attachments: validAttachments }]) {
      expect(
        SendMessageV2Input.safeParse({
          cloudAgentSessionId: validSessionId,
          payload: {
            type: 'command',
            command: 'compact',
            arguments: '--aggressive',
          },
          ...descriptor,
        }).success
      ).toBe(false);
    }
  });
});

describe('follow-up length bounds', () => {
  const agent = { mode: basePromptInput.mode, model: basePromptInput.model };

  it.each([
    [Limits.MAX_PROMPT_LENGTH, true],
    [Limits.MAX_PROMPT_LENGTH + 1, false],
  ])('answers %i characters of follow-up text with %s', (length, accepted) => {
    const text = 'a'.repeat(length);
    const results = [
      SendMessageInput.safeParse({
        cloudAgentSessionId: validSessionId,
        message: { prompt: text },
      }),
      SendMessageV2Input.safeParse({ ...baseSendMessageInput, prompt: text }),
      SendMessageV2Input.safeParse({
        cloudAgentSessionId: validSessionId,
        payload: { type: 'prompt', ...agent, prompt: text },
      }),
      SendMessageV2Input.safeParse({
        cloudAgentSessionId: validSessionId,
        payload: { type: 'command', command: 'review', arguments: text },
      }),
    ];
    expect(results.map(result => result.success)).toEqual(results.map(() => accepted));
  });

  it('refuses a command name the turn schema refuses', () => {
    const send = (command: string) =>
      SendMessageV2Input.safeParse({
        cloudAgentSessionId: validSessionId,
        payload: { type: 'command', command },
      }).success;
    expect(send('c'.repeat(256))).toBe(true);
    expect(send('c'.repeat(257))).toBe(false);
  });
});

describe('attachment-only follow-up send', () => {
  it('accepts an empty prompt with document attachments on send and sendMessageV2', () => {
    expect(
      SendMessageInput.safeParse({
        cloudAgentSessionId: validSessionId,
        message: { prompt: '', attachments: validAttachments },
      }).success
    ).toBe(true);
    expect(
      SendMessageV2Input.safeParse({
        ...baseSendMessageInput,
        prompt: '',
        attachments: validAttachments,
      }).success
    ).toBe(true);
    expect(
      SendMessageV2Input.safeParse({
        cloudAgentSessionId: validSessionId,
        payload: { type: 'prompt', ...basePromptInput, prompt: '' },
        attachments: validAttachments,
      }).success
    ).toBe(true);
  });

  it('rejects an empty or whitespace-only prompt with no attachments', () => {
    for (const prompt of ['', '   ']) {
      expect(
        SendMessageInput.safeParse({
          cloudAgentSessionId: validSessionId,
          message: { prompt },
        }).success
      ).toBe(false);
      expect(
        SendMessageV2Input.safeParse({ ...baseSendMessageInput, prompt: prompt }).success
      ).toBe(false);
      expect(
        SendMessageV2Input.safeParse({
          cloudAgentSessionId: validSessionId,
          payload: { type: 'prompt', ...basePromptInput, prompt },
        }).success
      ).toBe(false);
    }
  });

  it('still accepts a command payload with no prompt and no attachments', () => {
    expect(
      SendMessageV2Input.safeParse({
        cloudAgentSessionId: validSessionId,
        payload: { type: 'command', command: 'compact', arguments: '--aggressive' },
      }).success
    ).toBe(true);
  });

  it('still rejects an empty prompt on prepareSession initialPayload', () => {
    expect(
      PrepareSessionInput.safeParse({
        prompt: 'Review the current branch',
        mode: 'code',
        model: 'claude-sonnet-4-5-20250929',
        githubRepo: 'acme/repo',
        initialPayload: {
          type: 'prompt',
          prompt: '',
          mode: 'code',
          model: 'claude-sonnet-4-5-20250929',
        },
      }).success
    ).toBe(false);
  });
});

describe('Bitbucket clone URL parsing', () => {
  it('keeps canonical Bitbucket repository identity limited to HTTPS clone URLs', () => {
    expect(parseCanonicalBitbucketCloneUrl('https://bitbucket.org/acme/repo.git')).toEqual({
      workspaceSlug: 'acme',
      repositorySlug: 'repo',
    });
    expect(parseCanonicalBitbucketCloneUrl('ssh://git@bitbucket.org/acme/repo.git')).toBeNull();
  });
});

describe('message ID schema validation', () => {
  it('accepts canonical message IDs on public schemas', () => {
    expect(
      SendMessageV2Input.safeParse({ ...baseSendMessageInput, messageId: validMessageId }).success
    ).toBe(true);
    expect(SendMessageV2Input.safeParse({ ...baseSendMessageInput, messageId: null }).success).toBe(
      true
    );
    expect(
      InitiateFromPreparedSessionInput.safeParse({
        cloudAgentSessionId: validSessionId,
      }).success
    ).toBe(true);
    expect(
      GetSessionOutput.safeParse({
        sessionId: validSessionId,
        userId: 'user_test',
        execution: null,
        initialMessageId: validMessageId,
        timestamp: Date.now(),
        version: 1,
      }).success
    ).toBe(true);
    expect(
      ExecutionResponse.safeParse({
        cloudAgentSessionId: validSessionId,
        status: 'started',
        streamUrl: 'https://example.com/stream',
        messageId: validMessageId,
        delivery: 'sent',
      }).success
    ).toBe(true);
    expect(
      StartSessionInput.safeParse({
        ...baseStartInput,
        message: { ...baseStartInput.message, id: validMessageId },
      }).success
    ).toBe(true);
  });

  it('rejects non-canonical message IDs on public schemas', () => {
    const invalidMessageIds = [
      'msg_018F1e2d3c4bAbCdEfGhIjKlMn',
      'msg_018f1e2d3c4bAbCdEfGhIjKlM-',
      'msg_018f1e2d3c4bAbCdEfGhIjKlM',
    ];

    for (const messageId of invalidMessageIds) {
      expect(SendMessageV2Input.safeParse({ ...baseSendMessageInput, messageId }).success).toBe(
        false
      );
      expect(
        InitiateFromPreparedSessionInput.safeParse({
          cloudAgentSessionId: validSessionId,
          messageId,
        }).success
      ).toBe(false);
      expect(
        GetSessionOutput.safeParse({
          sessionId: validSessionId,
          userId: 'user_test',
          execution: null,
          initialMessageId: messageId,
          timestamp: Date.now(),
          version: 1,
        }).success
      ).toBe(false);
      expect(
        ExecutionResponse.safeParse({
          cloudAgentSessionId: validSessionId,
          status: 'started',
          streamUrl: 'https://example.com/stream',
          messageId,
          delivery: 'sent',
        }).success
      ).toBe(false);
      expect(
        StartSessionInput.safeParse({
          ...baseStartInput,
          message: { ...baseStartInput.message, id: messageId },
        }).success
      ).toBe(false);
    }
  });

  it('rejects messageId on initiateFromKilocodeSessionV2 input', () => {
    const result = InitiateFromPreparedSessionInput.safeParse({
      cloudAgentSessionId: validSessionId,
      messageId: validMessageId,
    });

    expect(result.success).toBe(false);
  });
});

describe('getMessageResult contract', () => {
  const baseOutput = {
    cloudAgentSessionId: validSessionId,
    messageId: validMessageId,
    status: 'completed' as const,
    createdAt: 1,
  };
  const failure = { stage: 'agent_activity', code: 'assistant_error', retryable: false };

  it('requires an exact lookup input while rejecting invalid or unknown fields', () => {
    expect(GetMessageResultInput.safeParse({ cloudAgentSessionId: validSessionId }).success).toBe(
      false
    );
    expect(
      GetMessageResultInput.safeParse({
        cloudAgentSessionId: validSessionId,
        messageId: validMessageId,
      }).success
    ).toBe(true);
    expect(
      GetMessageResultInput.safeParse({ cloudAgentSessionId: 'workspace_invalid' }).success
    ).toBe(false);
    expect(
      GetMessageResultInput.safeParse({ cloudAgentSessionId: validSessionId, messageId: 'msg_bad' })
        .success
    ).toBe(false);
    expect(
      GetMessageResultInput.safeParse({ cloudAgentSessionId: validSessionId, unknown: true })
        .success
    ).toBe(false);
  });

  it('accepts every canonical message-result status with its required fields', () => {
    expect([...CLOUD_AGENT_MESSAGE_RESULT_STATUSES]).toEqual([
      'queued',
      'running',
      'completed',
      'failed',
      'interrupted',
    ]);

    for (const status of ['queued', 'running', 'completed', 'failed', 'interrupted'] as const) {
      const result =
        status === 'failed' || status === 'interrupted'
          ? { ...baseOutput, status, failure }
          : { ...baseOutput, status };
      expect(GetMessageResultOutput.safeParse(result).success).toBe(true);
    }
  });

  it('accepts public statuses and allowlisted structured result fields', () => {
    for (const status of ['queued', 'running', 'completed']) {
      expect(GetMessageResultOutput.safeParse({ ...baseOutput, status }).success).toBe(true);
    }
    expect(
      GetMessageResultOutput.safeParse({
        ...baseOutput,
        queuedAt: 2,
        acceptedAt: 3,
        terminalAt: 4,
        completionSource: 'assistant_message_event',
        gateResult: 'fail',
        assistant: { messageId: 'assistant_1', text: 'safe answer' },
      }).success
    ).toBe(true);
    expect(
      GetMessageResultOutput.safeParse({
        ...baseOutput,
        status: 'failed',
        queuedAt: 2,
        acceptedAt: 3,
        terminalAt: 4,
        completionSource: 'wrapper_failure',
        failure: { ...failure, attempts: 2 },
      }).success
    ).toBe(true);
    expect(
      GetMessageResultOutput.safeParse({
        ...baseOutput,
        status: 'interrupted',
        failure: { stage: 'agent_activity', code: 'user_interrupt', retryable: false },
      }).success
    ).toBe(true);
  });

  it.each(['failed', 'interrupted'])(
    'requires failure stage, code, and retryability on %s',
    status => {
      for (const incompleteFailure of [
        undefined,
        { ...failure, stage: undefined },
        { ...failure, code: undefined },
        { ...failure, retryable: undefined },
      ]) {
        expect(
          GetMessageResultOutput.safeParse({ ...baseOutput, status, failure: incompleteFailure })
            .success
        ).toBe(false);
      }
    }
  );

  it.each([
    { branch: '', preparation: { status: 'running' } },
    { branch: 'feature/example', preparation: { status: 'completed' } },
    {
      preparation: {
        status: 'failed',
        failedStepLabel: 'Clone repository',
        reason: 'x'.repeat(SAFE_FAILURE_MESSAGE_MAX_LENGTH),
      },
    },
  ])('accepts branch and safe preparation fields ($preparation.status)', fields => {
    const output = { ...baseOutput, ...fields };
    expect(GetMessageResultOutput.parse(output)).toEqual(output);
  });

  it.each([
    { status: 'queued' },
    { status: 'failed', command: 'echo test' },
    { status: 'failed', reason: 'x'.repeat(SAFE_FAILURE_MESSAGE_MAX_LENGTH + 1) },
  ])('rejects invalid preparation details ($status)', preparation => {
    expect(GetMessageResultOutput.safeParse({ ...baseOutput, preparation }).success).toBe(false);
  });

  it('fails closed on contradictory lifecycle result fields', () => {
    for (const output of [
      { ...baseOutput, status: 'queued', acceptedAt: 2 },
      { ...baseOutput, status: 'queued', terminalAt: 2 },
      { ...baseOutput, status: 'running', completionSource: 'assistant_message_event' },
      { ...baseOutput, status: 'queued', failure },
      {
        ...baseOutput,
        status: 'failed',
        failure,
        assistant: { messageId: 'assistant_1', text: 'wrong' },
      },
      { ...baseOutput, status: 'interrupted', failure, gateResult: 'fail' },
    ]) {
      expect(GetMessageResultOutput.safeParse(output).success).toBe(false);
    }
  });

  it('fails closed on extra top-level and nested fields', () => {
    for (const extra of [
      { error: 'token' },
      { failureReason: 'token' },
      { callbackTarget: { url: 'https://example.com', headers: { Authorization: 'token' } } },
    ]) {
      expect(GetMessageResultOutput.safeParse({ ...baseOutput, ...extra }).success).toBe(false);
    }
    expect(
      GetMessageResultOutput.safeParse({
        ...baseOutput,
        status: 'failed',
        failure: { ...failure, attempts: -1 },
      }).success
    ).toBe(false);
    expect(
      GetMessageResultOutput.safeParse({
        ...baseOutput,
        status: 'failed',
        failure: { ...failure, error: 'token' },
      }).success
    ).toBe(false);
    expect(
      GetMessageResultOutput.safeParse({ ...baseOutput, assistant: { text: 'missing identity' } })
        .success
    ).toBe(false);
    expect(
      GetMessageResultOutput.safeParse({ ...baseOutput, assistant: { parts: [], info: {} } })
        .success
    ).toBe(false);
  });
});

describe('API output schemas omit executionId', () => {
  it('StartSessionOutput rejects executionId', () => {
    const result = StartSessionOutput.strict().safeParse({
      cloudAgentSessionId: validSessionId,
      kiloSessionId: 'ses_test',
      executionId: 'exc_01KNSZD4EW94YSDE0WTTJYEQYH',
      messageId: validMessageId,
      delivery: 'queued',
    });
    expect(result.success).toBe(false);
  });

  it('ExecutionResponse rejects executionId', () => {
    const result = ExecutionResponse.strict().safeParse({
      cloudAgentSessionId: validSessionId,
      executionId: 'exc_01KNSZD4EW94YSDE0WTTJYEQYH',
      status: 'started',
      streamUrl: 'https://example.com/stream',
      messageId: validMessageId,
      delivery: 'sent',
    });
    expect(result.success).toBe(false);
  });
});

describe('legacy V2 output schema keeps executionId compatibility', () => {
  it('LegacyExecutionResponse accepts executionId as a messageId compatibility alias', () => {
    const result = LegacyExecutionResponse.safeParse({
      cloudAgentSessionId: validSessionId,
      executionId: validMessageId,
      status: 'started',
      streamUrl: 'https://example.com/stream',
      messageId: validMessageId,
      delivery: 'sent',
    });

    expect(result.success).toBe(true);
  });
});

describe('stacked workspace inputs', () => {
  const baseSha = 'a'.repeat(40);
  const parentWorktreeId = 'worktree_12345678-1234-4123-8123-123456789012';

  it('accepts stacked fields on the flat prepare input', () => {
    const parsed = PrepareSessionInput.parse({
      ...basePromptInput,
      githubRepo: 'acme/repo',
      baseBranch: 'feat/parent',
      baseSha,
      parentWorktreeId,
    });
    expect(parsed).toMatchObject({
      baseBranch: 'feat/parent',
      baseSha,
      parentWorktreeId,
    });
  });

  it('accepts stacked fields on the grouped start input', () => {
    const parsed = StartSessionInput.parse({
      ...baseStartInput,
      baseBranch: 'feat/parent',
      baseSha,
      parentWorktreeId,
    });
    expect(parsed).toMatchObject({ baseBranch: 'feat/parent', baseSha, parentWorktreeId });
  });

  it('rejects baseBranch combined with an upstream branch at either boundary', () => {
    expect(
      PrepareSessionInput.safeParse({
        ...basePromptInput,
        githubRepo: 'acme/repo',
        baseBranch: 'feat/parent',
        upstreamBranch: 'feat/parent',
      }).success
    ).toBe(false);
    expect(
      StartSessionInput.safeParse({
        ...baseStartInput,
        repository: { type: 'github', repo: 'acme/repo', branch: 'feat/parent' },
        baseBranch: 'feat/parent',
      }).success
    ).toBe(false);
  });

  it('requires baseBranch when baseSha or parentWorktreeId is present', () => {
    for (const input of [
      { ...basePromptInput, githubRepo: 'acme/repo', baseSha },
      { ...basePromptInput, githubRepo: 'acme/repo', parentWorktreeId },
    ]) {
      expect(PrepareSessionInput.safeParse(input).success).toBe(false);
    }
    expect(StartSessionInput.safeParse({ ...baseStartInput, baseSha }).success).toBe(false);
    expect(StartSessionInput.safeParse({ ...baseStartInput, parentWorktreeId }).success).toBe(
      false
    );
  });

  it('rejects a malformed commit SHA', () => {
    expect(
      PrepareSessionInput.safeParse({
        ...basePromptInput,
        githubRepo: 'acme/repo',
        baseBranch: 'feat/parent',
        baseSha: 'abc123',
      }).success
    ).toBe(false);
  });
});

describe('TransientErrorResponse', () => {
  it('accepts WRAPPER_FINALIZING as a retryable transient error code', () => {
    expect(
      TransientErrorResponse.parse({
        error: 'WRAPPER_FINALIZING',
        message: 'finalizing',
        retryable: true,
      })
    ).toEqual({ error: 'WRAPPER_FINALIZING', message: 'finalizing', retryable: true });
  });

  it.each(RETRYABLE_RESULT_CODES.map(code => [code] as const))(
    'accepts every canonical retryable code %s',
    code => {
      expect(
        TransientErrorResponse.safeParse({ error: code, message: 'transient', retryable: true })
          .success
      ).toBe(true);
    }
  );

  it.each([
    'SANDBOX_CONNECT_FAILED',
    'WORKSPACE_SETUP_FAILED',
    'KILO_SERVER_FAILED',
    'WRAPPER_START_FAILED',
    'WRAPPER_FINALIZING',
  ] as const)('accepts canonical literal retryable code %s', code => {
    expect(
      TransientErrorResponse.safeParse({ error: code, message: 'transient', retryable: true })
        .success
    ).toBe(true);
  });

  it.each(['INTERNAL', 'PENDING_QUEUE_FULL', 'NOT_A_RETRYABLE_CODE'])(
    'rejects non-retryable or unknown error code %s',
    code => {
      expect(
        TransientErrorResponse.safeParse({ error: code, message: 'transient', retryable: true })
          .success
      ).toBe(false);
    }
  );
});

describe('worktree branch operation additions', () => {
  const baseSha = 'a'.repeat(40);

  it('accepts the current fork point on sync as it already does on restack', () => {
    expect(
      SyncWorktreeBranchInput.parse({
        cloudAgentSessionId: validSessionId,
        baseBranch: 'main',
        upstreamSha: baseSha,
      })
    ).toEqual({
      cloudAgentSessionId: validSessionId,
      baseBranch: 'main',
      upstreamSha: baseSha,
    });
  });

  it('accepts an adoptWorktreeBase request with an exact worktree and commit', () => {
    expect(
      AdoptWorktreeBaseInput.parse({
        cloudAgentSessionId: validSessionId,
        expectedWorktreeId: 'worktree_12345678-1234-4123-8123-123456789012',
        baseBranch: 'main',
        baseSha,
      })
    ).toMatchObject({ baseBranch: 'main', baseSha });
  });

  it('rejects a malformed worktree or commit on adoptWorktreeBase', () => {
    const valid = {
      cloudAgentSessionId: validSessionId,
      expectedWorktreeId: 'worktree_12345678-1234-4123-8123-123456789012',
      baseBranch: 'main',
      baseSha,
    };
    expect(
      AdoptWorktreeBaseInput.safeParse({ ...valid, expectedWorktreeId: 'worktree_nope' }).success
    ).toBe(false);
    expect(AdoptWorktreeBaseInput.safeParse({ ...valid, baseSha: 'abc' }).success).toBe(false);
    expect(AdoptWorktreeBaseInput.safeParse({ ...valid, baseBranch: '' }).success).toBe(false);
  });
});

describe('terminal PTY schemas', () => {
  it('validates PTY ids with the shared 1..128 character pattern', () => {
    expect(PtyIdSchema.safeParse('pty-01_A').success).toBe(true);
    expect(PtyIdSchema.safeParse('a'.repeat(128)).success).toBe(true);
    expect(PtyIdSchema.safeParse('').success).toBe(false);
    expect(PtyIdSchema.safeParse('a'.repeat(129)).success).toBe(false);
    expect(PtyIdSchema.safeParse('bad id').success).toBe(false);
    expect(PtyIdSchema.safeParse('bad/id').success).toBe(false);
  });

  it('enforces the shared terminal dimension bounds', () => {
    expect(TerminalSizeSchema.safeParse({ cols: 2, rows: 2 }).success).toBe(true);
    expect(TerminalSizeSchema.safeParse({ cols: 500, rows: 200 }).success).toBe(true);
    for (const invalid of [
      { cols: 1, rows: 2 },
      { cols: 501, rows: 2 },
      { cols: 2, rows: 1 },
      { cols: 2, rows: 201 },
      { cols: 80.5, rows: 24 },
      { cols: 80, rows: 24.5 },
    ]) {
      expect(TerminalSizeSchema.safeParse(invalid).success).toBe(false);
    }
  });

  it('requires cols and rows together on create and resize inputs', () => {
    const base = { cloudAgentSessionId: validSessionId };
    expect(CreateTerminalInput.safeParse(base).success).toBe(true);
    expect(CreateTerminalInput.safeParse({ ...base, cols: 80, rows: 24 }).success).toBe(true);
    const colsOnly = CreateTerminalInput.safeParse({ ...base, cols: 80 });
    expect(colsOnly.success).toBe(false);
    expect(colsOnly.error?.issues[0]?.message).toBe('cols and rows must be provided together');
    expect(CreateTerminalInput.safeParse({ ...base, rows: 24 }).success).toBe(false);
    expect(ResizeTerminalInput.safeParse({ ...base, ptyId: 'pty-1', cols: 80 }).success).toBe(
      false
    );
    expect(CloseTerminalInput.safeParse({ ...base, ptyId: 'bad id' }).success).toBe(false);
  });

  it('validates PTY descriptors and non-strict terminal result outputs', () => {
    const pty = {
      id: 'pty-1',
      title: 'Terminal',
      command: 'bash',
      args: [],
      cwd: '/workspace',
      status: 'running',
      pid: 123,
    };
    expect(TerminalPtySchema.safeParse(pty).success).toBe(true);
    expect(TerminalPtySchema.safeParse({ ...pty, status: 'paused' }).success).toBe(false);
    expect(CreateTerminalOutput.safeParse({ pty, extra: true }).success).toBe(true);
    expect(ResizeTerminalOutput.safeParse({ pty, extra: true }).success).toBe(true);
    expect(CloseTerminalOutput.safeParse({ success: true, extra: true }).success).toBe(true);
  });
});
