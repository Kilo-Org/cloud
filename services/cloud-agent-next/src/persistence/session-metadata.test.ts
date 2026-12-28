import { describe, expect, it } from 'vitest';

import { getSandboxAllocationProvider } from '@kilocode/worker-utils/sandbox-allocation';
import {
  CLOUDFLARE_RUNTIME_RETIRED_MESSAGE,
  VERCEL_RUNTIME_RETIRED_MESSAGE,
  CurrentSessionMetadataSchema,
  DEVCONTAINER_RETIRED_MESSAGE,
  getEffectiveCredentialContainment,
  getSandboxProvider,
  hasCredentialContainment,
  parseSessionMetadata,
  requiresContainmentSandbox,
  retiredRuntimeMessage,
  serializeSessionMetadata,
} from './session-metadata.js';

const callbackTarget = {
  url: 'https://example.com/callback',
  headers: { 'X-Test': '1' },
};

const profile = {
  envVars: { NODE_ENV: 'test' },
  setupCommands: ['pnpm install'],
  runtimeAgents: [
    {
      slug: 'reviewer',
      name: 'Reviewer',
      config: { mode: 'primary' as const, model: 'kilo/gpt-5' },
    },
  ],
};

describe('session metadata boundary', () => {
  it.each(
    [
      { egressMode: undefined, egressAllowlist: undefined },
      { egressMode: 'unrestricted' as const, egressAllowlist: undefined },
      ...[undefined, [], ['Z.Example.COM.', 'EXAMPLE.COM', 'example.com']].map(egressAllowlist => ({
        egressMode: 'allowlist' as const,
        egressAllowlist,
      })),
    ].flatMap(policy => [undefined, false, true].map(egressAudit => ({ ...policy, egressAudit })))
  )(
    'preserves canonical egress policy through serialization: %j',
    ({ egressMode, egressAllowlist, egressAudit }) => {
      const metadata = parseSessionMetadata({
        metadataSchemaVersion: 2,
        identity: { sessionId: 'workspace_test', userId: 'user' },
        auth: {},
        workspace: {
          sandboxId: 'ses-0123456789abcdef',
          sandboxProvider: 'cloudflare-containers',
          egressMode,
          egressAllowlist,
          egressAudit,
        },
        lifecycle: { version: 1, timestamp: 1 },
      });
      const expected =
        egressAllowlist === undefined
          ? undefined
          : egressAllowlist.length === 0
            ? []
            : ['example.com', 'z.example.com'];
      expect(metadata.workspace?.egressAllowlist).toEqual(expected);
      expect(metadata.workspace?.egressMode).toBe(egressMode);
      expect(metadata.workspace?.egressAudit).toBe(egressAudit);
      expect(parseSessionMetadata(serializeSessionMetadata(metadata)).workspace?.egressAudit).toBe(
        egressAudit
      );
      expect(parseSessionMetadata(serializeSessionMetadata(metadata)).workspace?.egressMode).toBe(
        egressMode
      );
      expect(
        parseSessionMetadata(serializeSessionMetadata(metadata)).workspace?.egressAllowlist
      ).toEqual(expected);
    }
  );

  it.each([
    {
      sessionId: 'agent_test',
      provider: 'cloudflare-containers',
      sandboxId: 'ses-0123456789abcdef',
    },
    { sessionId: 'workspace_test', provider: 'cloudflare', sandboxId: 'ses-0123456789abcdef' },
    {
      sessionId: 'workspace_test',
      provider: 'cloudflare-containers',
      sandboxId: 'usr-0123456789abcdef',
    },
    {
      sessionId: 'workspace_test',
      provider: 'cloudflare-containers',
      sandboxId: `sbx-${'a'.repeat(48)}`,
      sandboxKind: 'shared',
    },
  ])(
    'rejects unsupported egress placement %j',
    ({ sessionId, provider, sandboxId, ...workspace }) => {
      for (const policy of [
        { egressMode: 'allowlist', egressAllowlist: undefined },
        { egressMode: 'allowlist', egressAllowlist: [] },
        { egressAudit: true },
        { egressMode: 'unrestricted', egressAudit: true },
      ]) {
        expect(
          CurrentSessionMetadataSchema.safeParse({
            metadataSchemaVersion: 2,
            identity: { sessionId, userId: 'user' },
            auth: {},
            workspace: {
              ...workspace,
              sandboxId,
              sandboxProvider: provider,
              ...policy,
            },
            lifecycle: { version: 1, timestamp: 1 },
          }).success
        ).toBe(false);
      }
    }
  );

  it('accepts an allowlist on a Vercel sandbox, but no audit without one', () => {
    const parses = (policy: object) =>
      CurrentSessionMetadataSchema.safeParse({
        metadataSchemaVersion: 2,
        identity: { sessionId: 'workspace_test', userId: 'user' },
        auth: {},
        workspace: { sandboxId: 'ses-0123456789abcdef', sandboxProvider: 'vercel', ...policy },
        lifecycle: { version: 1, timestamp: 1 },
      }).success;
    expect(parses({ egressMode: 'allowlist', egressAllowlist: ['example.com'] })).toBe(true);
    expect(parses({ egressMode: 'allowlist', egressAllowlist: [], egressAudit: true })).toBe(true);
    expect(parses({ egressAudit: true })).toBe(false);
    expect(parses({ egressMode: 'unrestricted', egressAudit: true })).toBe(false);
  });

  it.each(['cloudflare', 'vercel', 'cloudflare-containers'] as const)(
    'preserves explicit unrestricted for provider %s without adding a list',
    sandboxProvider => {
      const metadata = parseSessionMetadata({
        metadataSchemaVersion: 2,
        identity: { sessionId: 'workspace_test', userId: 'user' },
        auth: {},
        workspace: {
          sandboxId: 'ses-0123456789abcdef',
          sandboxProvider,
          egressMode: 'unrestricted',
          egressAudit: false,
        },
        lifecycle: { version: 1, timestamp: 1 },
      });
      expect(metadata.workspace?.egressMode).toBe('unrestricted');
      expect(metadata.workspace?.egressAllowlist).toBeUndefined();
      expect(metadata.workspace?.egressAudit).toBe(false);
      expect(parseSessionMetadata(serializeSessionMetadata(metadata)).workspace).toEqual(
        metadata.workspace
      );
    }
  );

  it('accepts explicit unrestricted in legacy shared metadata', () => {
    const metadata = parseSessionMetadata({
      metadataSchemaVersion: 2,
      identity: { sessionId: 'agent_test', userId: 'user' },
      auth: {},
      workspace: {
        sandboxId: 'usr-0123456789abcdef',
        egressMode: 'unrestricted',
      },
      lifecycle: { version: 1, timestamp: 1 },
    });
    expect(metadata.workspace?.egressMode).toBe('unrestricted');
    expect(metadata.workspace?.egressAllowlist).toBeUndefined();
  });

  it.each([
    { egressAllowlist: [] },
    { egressAllowlist: ['example.com'] },
    { egressMode: 'unrestricted', egressAllowlist: [] },
    { egressMode: 'unrestricted', egressAllowlist: ['example.com'] },
    { egressMode: 'invalid' },
    { egressMode: null },
    { egressMode: 'allowlist', egressAudit: null },
  ])('rejects invalid persisted egress policy %j', policy => {
    expect(
      CurrentSessionMetadataSchema.safeParse({
        metadataSchemaVersion: 2,
        identity: { sessionId: 'workspace_test', userId: 'user' },
        auth: {},
        workspace: {
          sandboxId: 'ses-0123456789abcdef',
          sandboxProvider: 'cloudflare-containers',
          ...policy,
        },
        lifecycle: { version: 1, timestamp: 1 },
      }).success
    ).toBe(false);
  });

  it.each(['github', 'gitlab', 'bitbucket', 'kilocode'] as const)(
    'uses the same containment predicate for computed and persisted %s flags',
    flag => {
      const disabled = { github: false, gitlab: false, bitbucket: false, kilocode: false };
      expect(hasCredentialContainment(disabled)).toBe(false);
      const enabled = { ...disabled, [flag]: true };
      expect(hasCredentialContainment(enabled)).toBe(true);
      expect(
        requiresContainmentSandbox({
          metadataSchemaVersion: 2,
          identity: { sessionId: 'agent_containment', userId: 'user_containment' },
          auth: {},
          workspace: { credentialContainment: enabled },
          lifecycle: { version: 1, timestamp: 1 },
        })
      ).toBe(true);
    }
  );

  it('maps legacy managed SCM containment to GitHub and Kilo only', () => {
    const metadata = parseSessionMetadata({
      metadataSchemaVersion: 2,
      identity: { sessionId: 'agent_legacy_containment', userId: 'user_containment' },
      auth: {},
      workspace: { managedScmContainment: true },
      lifecycle: { version: 1, timestamp: 1 },
    });

    expect(getEffectiveCredentialContainment(metadata)).toEqual({
      github: true,
      gitlab: false,
      kilocode: true,
    });
    expect(requiresContainmentSandbox(metadata)).toBe(true);
  });

  it('prefers an explicit grouped policy over legacy containment metadata', () => {
    const metadata = parseSessionMetadata({
      metadataSchemaVersion: 2,
      identity: { sessionId: 'agent_migrated_containment', userId: 'user_containment' },
      auth: {},
      workspace: {
        credentialContainment: { github: false, gitlab: false, kilocode: false },
        managedScmContainment: true,
      },
      lifecycle: { version: 1, timestamp: 1 },
    });

    expect(getEffectiveCredentialContainment(metadata)).toEqual({
      github: false,
      gitlab: false,
      kilocode: false,
    });
    expect(requiresContainmentSandbox(metadata)).toBe(false);
  });

  it('defaults missing credential containment to uncontained', () => {
    const metadata = parseSessionMetadata({
      metadataSchemaVersion: 2,
      identity: { sessionId: 'agent_no_containment', userId: 'user_containment' },
      auth: {},
      lifecycle: { version: 1, timestamp: 1 },
    });

    expect(getEffectiveCredentialContainment(metadata)).toEqual({
      github: false,
      gitlab: false,
      kilocode: false,
    });
    expect(requiresContainmentSandbox(metadata)).toBe(false);
  });

  describe.each(['cloudflare', 'vercel'] as const)(
    '%s control-plane containment',
    sandboxProvider => {
      it.each([
        {
          name: 'GitHub',
          repository: { type: 'github', repo: 'acme/repo' },
          expected: { github: true, gitlab: false, bitbucket: false, kilocode: true },
        },
        {
          name: 'GitLab',
          repository: { type: 'gitlab', url: 'https://gitlab.com/acme/repo.git' },
          expected: { github: false, gitlab: true, bitbucket: false, kilocode: true },
        },
        {
          name: 'Bitbucket',
          repository: {
            type: 'bitbucket',
            url: 'https://bitbucket.org/acme/repo.git',
            workspaceUuid: '123e4567-e89b-12d3-a456-426614174000',
            repositoryUuid: '123e4567-e89b-12d3-a456-426614174001',
          },
          expected: { github: false, gitlab: false, bitbucket: true, kilocode: true },
        },
        {
          name: 'generic Git with a GitHub platform alias',
          repository: { type: 'git', url: 'https://github.com/acme/repo.git', platform: 'github' },
          expected: { github: false, gitlab: false, bitbucket: false, kilocode: true },
        },
        {
          name: 'generic Git with a GitLab platform alias',
          repository: { type: 'git', url: 'https://gitlab.com/acme/repo.git', platform: 'gitlab' },
          expected: { github: false, gitlab: false, bitbucket: false, kilocode: true },
        },
        {
          name: 'no repository',
          repository: undefined,
          expected: { github: false, gitlab: false, bitbucket: false, kilocode: true },
        },
      ])(
        'defaults missing policy to Kilo and the typed $name repository',
        ({ repository, expected }) => {
          const workspace = {
            sandboxId: 'ses-abcdef',
            sandboxProvider,
            managedScmContainment: true,
          };
          const metadata = parseSessionMetadata({
            metadataSchemaVersion: 2,
            identity: { sessionId: 'workspace_containment', userId: 'user_containment' },
            auth: {},
            repository,
            workspace,
            lifecycle: { version: 1, timestamp: 1 },
          });

          expect(getEffectiveCredentialContainment(metadata)).toEqual(expected);
          expect(requiresContainmentSandbox(metadata)).toBe(true);
          expect(serializeSessionMetadata(metadata).workspace).toEqual(workspace);
        }
      );

      it.each([
        { github: false, gitlab: false, bitbucket: false, kilocode: false },
        { github: true, gitlab: true, bitbucket: true, kilocode: true },
        { github: false, gitlab: true, bitbucket: true, kilocode: false },
      ])('honors historical explicit flags without rewriting them: %j', credentialContainment => {
        const metadata = parseSessionMetadata({
          metadataSchemaVersion: 2,
          identity: { sessionId: 'workspace_containment', userId: 'user_containment' },
          auth: {},
          repository: { type: 'github', repo: 'acme/repo' },
          workspace: {
            sandboxId: 'ses-abcdef',
            sandboxProvider,
            credentialContainment,
            managedScmContainment: true,
          },
          lifecycle: { version: 1, timestamp: 1 },
        });

        expect(getEffectiveCredentialContainment(metadata)).toEqual(credentialContainment);
        expect(requiresContainmentSandbox(metadata)).toBe(
          Object.values(credentialContainment).some(Boolean)
        );
        expect(serializeSessionMetadata(metadata).workspace?.credentialContainment).toEqual(
          credentialContainment
        );
      });

      it.each([
        { name: 'missing policy', fields: {} },
        { name: 'disabled legacy alias', fields: { managedScmContainment: false } },
        { name: 'enabled legacy alias', fields: { managedScmContainment: true } },
      ])('defaults $name without rewriting stored fields', ({ fields }) => {
        const workspace = { sandboxId: 'ses-abcdef', sandboxProvider, ...fields };
        const metadata = parseSessionMetadata({
          metadataSchemaVersion: 2,
          identity: { sessionId: 'workspace_containment', userId: 'user_containment' },
          auth: {},
          repository: { type: 'gitlab', url: 'https://gitlab.com/acme/repo.git' },
          workspace,
          lifecycle: { version: 1, timestamp: 1 },
        });

        expect(getEffectiveCredentialContainment(metadata)).toEqual({
          github: false,
          gitlab: true,
          bitbucket: false,
          kilocode: true,
        });
        expect(requiresContainmentSandbox(metadata)).toBe(true);
        expect(serializeSessionMetadata(metadata).workspace).toEqual(workspace);
      });
    }
  );

  it('requires Kilo containment for a control-plane session without workspace metadata', () => {
    const metadata = parseSessionMetadata({
      metadataSchemaVersion: 2,
      identity: { sessionId: 'workspace_no_workspace', userId: 'user_containment' },
      auth: {},
      lifecycle: { version: 1, timestamp: 1 },
    });

    expect(getEffectiveCredentialContainment(metadata)).toEqual({
      github: false,
      gitlab: false,
      bitbucket: false,
      kilocode: true,
    });
    expect(requiresContainmentSandbox(metadata)).toBe(true);
    expect(metadata.workspace).toBeUndefined();
  });

  it('preserves legacy policy even when its SCM flags do not match the repository', () => {
    const metadata = parseSessionMetadata({
      metadataSchemaVersion: 2,
      identity: { sessionId: 'agent_mixed_containment', userId: 'user_containment' },
      auth: {},
      repository: { type: 'github', repo: 'acme/repo' },
      workspace: {
        credentialContainment: { github: false, gitlab: true, bitbucket: true, kilocode: false },
        managedScmContainment: true,
      },
      lifecycle: { version: 1, timestamp: 1 },
    });

    expect(getEffectiveCredentialContainment(metadata)).toEqual({
      github: false,
      gitlab: true,
      bitbucket: true,
      kilocode: false,
    });
    expect(requiresContainmentSandbox(metadata)).toBe(true);
  });

  it('parses and serializes current grouped metadata with canonical attachments', () => {
    const current = {
      metadataSchemaVersion: 2 as const,
      identity: {
        sessionId: 'agent_123',
        userId: 'user_123',
        orgId: 'org_123',
        botId: 'bot_123',
        createdOnPlatform: 'cloud-agent-web',
      },
      auth: {
        kiloSessionId: 'cli_123',
        kilocodeToken: 'kilo-token',
      },
      repository: {
        type: 'github' as const,
        repo: 'acme/repo',
        token: 'github-token',
        githubIntegrationId: '123e4567-e89b-12d3-a456-426614174022',
        githubInstallationId: '987',
        githubAppType: 'standard' as const,
        upstreamBranch: 'main',
      },
      initialMessage: {
        id: 'msg_018f1e2d3c4bAbCdEfGhIjKlMn',
        prompt: 'Build the thing',
        attachments: {
          path: '123e4567-e89b-12d3-a456-426614174000',
          files: ['123e4567-e89b-12d3-a456-426614174001.pdf'],
        },
      },
      agent: {
        mode: 'reviewer',
        model: 'kilo/gpt-5',
        variant: 'thinking',
        appendSystemPrompt: 'Extra context',
      },
      finalization: {
        autoCommit: true,
        condenseOnComplete: false,
        gateThreshold: 'warning' as const,
      },
      profile,
      callback: { target: callbackTarget },
      workspace: {
        sandboxId: 'usr-b4593afcaf2e9e1dfb1611150b786cfe8aeba3c77352a3df' as const,
        sandboxRoute: {
          kind: 'shared' as const,
          routeKey: 'usr-000000000000000000000000000000000000000000000000' as const,
          suffix: 'shared-slot-v1' as const,
        },
        sandboxProvider: 'cloudflare' as const,
        workspacePath: '/workspace',
        sessionHome: '/home/kilo',
        branchName: 'session/agent_123',
        shallow: true,
      },
      lifecycle: {
        version: 1234,
        timestamp: 1234,
        preparedAt: 1235,
        initiatedAt: 1236,
        kiloServerLastActivity: 1237,
      },
    };

    expect(parseSessionMetadata(current)).toEqual(current);
    expect(serializeSessionMetadata(current)).toEqual(current);
    expect(CurrentSessionMetadataSchema.parse(current)).toEqual(current);
  });

  it('keeps existing GitHub metadata valid when the integration id is omitted', () => {
    const current = {
      metadataSchemaVersion: 2 as const,
      identity: { sessionId: 'agent_legacy_github', userId: 'user_legacy_github' },
      auth: {},
      repository: { type: 'github' as const, repo: 'acme/repo' },
      lifecycle: { version: 1, timestamp: 1 },
    };

    expect(parseSessionMetadata(current)).toEqual(current);
    expect(serializeSessionMetadata(current)).toEqual(current);
    expect(parseSessionMetadata(current).repository).not.toHaveProperty('githubIntegrationId');
  });

  it('preserves the GitHub pull request number for a review session', () => {
    const current = {
      metadataSchemaVersion: 2 as const,
      identity: { sessionId: 'agent_github_review', userId: 'user_github_review' },
      auth: {},
      repository: { type: 'github' as const, repo: 'acme/repo', pullRequestNumber: 17 },
      lifecycle: { version: 1, timestamp: 1 },
    };

    expect(parseSessionMetadata(current)).toEqual(current);
    expect(serializeSessionMetadata(current)).toEqual(current);
    expect(parseSessionMetadata(current).repository).toMatchObject({ pullRequestNumber: 17 });
  });

  it('rejects a non-positive GitHub pull request number', () => {
    const current = {
      metadataSchemaVersion: 2 as const,
      identity: { sessionId: 'agent_github_review', userId: 'user_github_review' },
      auth: {},
      repository: { type: 'github' as const, repo: 'acme/repo', pullRequestNumber: 0 },
      lifecycle: { version: 1, timestamp: 1 },
    };

    expect(() => parseSessionMetadata(current)).toThrow();
  });

  it('preserves a validated worktree ID and its canonical workspace path', () => {
    const worktreeId = 'worktree_420ae020-e3c4-4e67-878b-66672c3d997e';
    const current = {
      metadataSchemaVersion: 2 as const,
      identity: {
        sessionId: 'workspace_420ae020-e3c4-4e67-878b-66672c3d997e',
        userId: 'oauth/google:1234',
      },
      auth: {},
      workspace: {
        worktreeId,
        workspacePath: `/workspace/oauth-google-1234/worktrees/${worktreeId}`,
      },
      lifecycle: { version: 1, timestamp: 1 },
    };

    expect(parseSessionMetadata(current)).toEqual(current);
    expect(serializeSessionMetadata(parseSessionMetadata(current))).toEqual(current);
  });

  it.each([
    'worktree_invalid',
    'worktree_../outside',
    'workspace_420ae020-e3c4-4e67-878b-66672c3d997e',
  ])('rejects malformed persisted worktree ID %s', worktreeId => {
    expect(() =>
      parseSessionMetadata({
        metadataSchemaVersion: 2,
        identity: { sessionId: 'workspace_test', userId: 'user_test' },
        auth: {},
        workspace: { worktreeId },
        lifecycle: { version: 1, timestamp: 1 },
      })
    ).toThrow('Invalid current session metadata');
  });

  it.each([undefined, '2026-08-29T10:00:00.000Z'])(
    'round-trips clone metadata without inventing a reporting creation time (%s)',
    reportingCreatedAt => {
      const current = {
        metadataSchemaVersion: 2 as const,
        identity: { sessionId: 'agent_clone', userId: 'user_clone' },
        auth: {},
        clone: {
          cloneFromKiloSessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa',
          ...(reportingCreatedAt ? { reportingCreatedAt } : {}),
        },
        lifecycle: { version: 1, timestamp: 1 },
      };

      expect(parseSessionMetadata(current)).toEqual(current);
      expect(serializeSessionMetadata(current)).toEqual(current);
      expect(CurrentSessionMetadataSchema.parse(current)).toEqual(current);
    }
  );

  it.each(['invalid', '2026-08-29', '2026-02-30T10:00:00.000Z', 1_700_000_000_000, null])(
    'rejects an invalid clone reporting creation time (%s)',
    reportingCreatedAt => {
      expect(() =>
        parseSessionMetadata({
          metadataSchemaVersion: 2,
          identity: { sessionId: 'agent_clone', userId: 'user_clone' },
          auth: {},
          clone: { cloneFromKiloSessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa', reportingCreatedAt },
          lifecycle: { version: 1, timestamp: 1 },
        })
      ).toThrow('Invalid current session metadata');
    }
  );

  it('round-trips a clone cut and rejects a malformed one', () => {
    const current = {
      metadataSchemaVersion: 2 as const,
      identity: { sessionId: 'agent_clone', userId: 'user_clone' },
      auth: {},
      clone: {
        cloneFromKiloSessionId: 'ses_aaaaaaaaaaaaaaaaaaaaaaaaaa',
        cloneUpToMessageId: 'msg_018f1e2d3c4bAbCdEfGhIjKlMn',
      },
      lifecycle: { version: 1, timestamp: 1 },
    };

    expect(parseSessionMetadata(current)).toEqual(current);
    expect(() =>
      parseSessionMetadata({ ...current, clone: { ...current.clone, cloneUpToMessageId: 'x' } })
    ).toThrow('Invalid current session metadata');
  });

  it('keeps metadata without clone as an empty-session bootstrap', () => {
    const current = {
      metadataSchemaVersion: 2 as const,
      identity: { sessionId: 'agent_no_clone', userId: 'user_no_clone' },
      auth: {},
      lifecycle: { version: 1, timestamp: 1 },
    };

    expect(parseSessionMetadata(current)).toEqual(current);
    expect(parseSessionMetadata(current)).not.toHaveProperty('clone');
  });

  it('round-trips the environment setup binding and rejects an unknown key', () => {
    const current = {
      metadataSchemaVersion: 2 as const,
      identity: { sessionId: 'agent_setup', userId: 'user_setup' },
      auth: {},
      environmentSetup: {
        runId: '22222222-2222-4222-8222-222222222222',
        environmentId: '33333333-3333-4333-8333-333333333333',
        role: 'verification' as const,
      },
      lifecycle: { version: 1, timestamp: 1 },
    };

    expect(parseSessionMetadata(current)).toEqual(current);
    expect(serializeSessionMetadata(current)).toEqual(current);
    expect(CurrentSessionMetadataSchema.parse(current)).toEqual(current);
    expect(() =>
      CurrentSessionMetadataSchema.parse({
        ...current,
        environmentSetup: { ...current.environmentSetup, extra: true },
      })
    ).toThrow();
  });

  describe('placed sandbox metadata', () => {
    const placedId = `sbx-${'a'.repeat(48)}`;
    const base = {
      metadataSchemaVersion: 2 as const,
      identity: { sessionId: 'workspace_placed', userId: 'user_placed', orgId: 'org-id' },
      auth: {},
      lifecycle: { version: 1, timestamp: 1 },
    };
    const withWorkspace = (workspace: Record<string, unknown>) => ({ ...base, workspace });

    it.each([
      ['isolated Cloudflare', 'cloudflare', 'isolated'],
      ['isolated Standard Cloudflare', 'cloudflare', 'isolated-standard'],
      ['code-review Cloudflare', 'cloudflare', 'code-review'],
      ['shared Cloudflare', 'cloudflare', 'shared'],
      ['isolated Vercel', 'vercel', 'isolated'],
      ['isolated Containers', 'cloudflare-containers', 'isolated'],
    ] as const)('round-trips a placed %s sandbox', (_label, sandboxProvider, sandboxKind) => {
      const current = withWorkspace({ sandboxId: placedId, sandboxProvider, sandboxKind });

      expect(serializeSessionMetadata(parseSessionMetadata(current))).toEqual(current);
    });

    it.each([
      ['a placed key without its kind', { sandboxId: placedId }],
      [
        'a kind on a legacy prefixed key',
        { sandboxId: `ses-${'a'.repeat(48)}`, sandboxKind: 'isolated' },
      ],
      ['a kind without a key', { sandboxKind: 'isolated' }],
      [
        'a shared Vercel sandbox',
        { sandboxId: placedId, sandboxProvider: 'vercel', sandboxKind: 'shared' },
      ],
      [
        'a shared failover route on a placed key',
        {
          sandboxId: placedId,
          sandboxKind: 'shared',
          sandboxRoute: { kind: 'shared', routeKey: `usr-${'a'.repeat(48)}` },
        },
      ],
      ['an unknown kind', { sandboxId: placedId, sandboxKind: 'devcontainer' }],
    ])('rejects %s', (_label, workspace) => {
      expect(() => parseSessionMetadata(withWorkspace(workspace))).toThrow();
    });

    it('rejects a kind on a legacy-plane session', () => {
      expect(() =>
        parseSessionMetadata({
          ...withWorkspace({ sandboxId: placedId, sandboxKind: 'isolated' }),
          identity: { sessionId: 'agent_placed', userId: 'user_placed' },
        })
      ).toThrow();
    });

    it.each([
      ['cloudflare-single', 'isolated', true],
      ['isolated-standard', 'isolated-standard', true],
      ['isolated-standard', 'isolated', false],
      ['cloudflare-single', 'isolated-standard', false],
      ['cloudflare-single', 'shared', false],
      ['cloudflare-single', 'code-review', false],
      ['cloudflare-shared', 'shared', true],
      ['cloudflare-shared', 'isolated', false],
    ] as const)(
      'checks a %s allocation against kind %s',
      (sandboxAllocation, sandboxKind, valid) => {
        const current = withWorkspace({
          sandboxId: placedId,
          sandboxProvider: 'cloudflare',
          sandboxAllocation,
          sandboxKind,
        });
        if (valid) {
          expect(serializeSessionMetadata(parseSessionMetadata(current))).toEqual(current);
        } else {
          expect(() => parseSessionMetadata(current)).toThrow();
        }
      }
    );
  });

  it('rejects shared route metadata without a compatible assigned sandbox', () => {
    const base = {
      metadataSchemaVersion: 2 as const,
      identity: { sessionId: 'agent_invalid_route', userId: 'user_invalid_route' },
      auth: {},
      lifecycle: { version: 1, timestamp: 1 },
    };
    const route = {
      kind: 'shared' as const,
      routeKey: 'usr-000000000000000000000000000000000000000000000000' as const,
    };

    expect(() =>
      serializeSessionMetadata({ ...base, workspace: { sandboxRoute: route } })
    ).toThrow();
    expect(() =>
      serializeSessionMetadata({
        ...base,
        workspace: {
          sandboxId: 'usr-111111111111111111111111111111111111111111111111',
          sandboxRoute: route,
        },
      })
    ).toThrow();
  });

  it.each([
    'cloudflare-single',
    'cloudflare-shared',
    'cloudflare-containers-standard-4',
    'vercel-small',
    'vercel-large',
  ] as const)(
    'round-trips the immutable %s preset and rejects inconsistent allocations',
    sandboxAllocation => {
      const sandboxId = `${sandboxAllocation === 'cloudflare-shared' ? 'org' : 'ses'}-${'a'.repeat(48)}`;
      const provider = getSandboxAllocationProvider(sandboxAllocation);
      const current = {
        metadataSchemaVersion: 2,
        identity: { sessionId: 'workspace_preset', userId: 'oauth/user', orgId: 'org-id' },
        auth: {},
        workspace: {
          sandboxId,
          sandboxAllocation,
          sandboxProvider: provider,
          ...(sandboxAllocation === 'cloudflare-shared'
            ? { sandboxRoute: { kind: 'shared', routeKey: sandboxId } }
            : {}),
        },
        lifecycle: { version: 1, timestamp: 1 },
      };
      expect(serializeSessionMetadata(parseSessionMetadata(current))).toEqual(current);
      const controlPlaneOnly = provider !== 'cloudflare';
      for (const workspace of [
        { ...current.workspace, sandboxId: `dind-${'a'.repeat(48)}` },
        {
          ...current.workspace,
          sandboxProvider: provider === 'vercel' ? 'cloudflare' : 'vercel',
        },
        { ...current.workspace, devcontainerRequested: true },
        // `istd-` is the only identity Isolated Standard accepts.
        { ...current.workspace, sandboxAllocation: 'isolated-standard' },
        { ...current.workspace, sandboxAllocation: 'custom' },
        ...(controlPlaneOnly ? [{ ...current.workspace, sandboxProvider: undefined }] : []),
      ]) {
        expect(() => parseSessionMetadata({ ...current, workspace })).toThrow();
      }
      if (!controlPlaneOnly) {
        // Metadata written before the explicit provider field defaults to Cloudflare.
        const implicit = {
          ...current,
          workspace: { ...current.workspace, sandboxProvider: undefined },
        };
        expect(parseSessionMetadata(implicit).workspace?.sandboxAllocation).toBe(sandboxAllocation);
      }
      // An internally selected allocation keeps its normal identity for a Code
      // Reviewer session, so a matching allocation/id-class is accepted.
      for (const identity of [{ ...current.identity, billingOrigin: 'code-review' }]) {
        expect(parseSessionMetadata({ ...current, identity }).workspace?.sandboxAllocation).toBe(
          sandboxAllocation
        );
      }
      // The trusted Code Reviewer namespace cannot carry a selectable allocation.
      expect(() =>
        parseSessionMetadata({
          ...current,
          workspace: { ...current.workspace, sandboxId: `crv-${'a'.repeat(48)}` },
        })
      ).toThrow();
      // Selectable allocations are authorized per owner (user or organization) at
      // creation, so a personal session without an org is valid metadata.
      expect(
        parseSessionMetadata({
          ...current,
          identity: { ...current.identity, orgId: undefined },
        }).workspace?.sandboxAllocation
      ).toBe(sandboxAllocation);
      // Cloudflare presets keep the owner's plane; the other providers exist only on control.
      const legacy = { ...current, identity: { ...current.identity, sessionId: 'agent_legacy' } };
      if (controlPlaneOnly) {
        expect(() => parseSessionMetadata(legacy)).toThrow('control-plane session');
      } else {
        expect(serializeSessionMetadata(parseSessionMetadata(legacy))).toEqual(legacy);
      }
      expect(() =>
        parseSessionMetadata({
          ...current,
          devcontainer: {
            workspacePath: '/repo',
            innerWorkspaceFolder: '/repo',
            wrapperPort: 3000,
            configPath: '/repo/devcontainer.json',
          },
        })
      ).toThrow();
    }
  );

  it('accepts legacy current metadata without an explicit sandbox provider as Cloudflare', () => {
    const current = {
      metadataSchemaVersion: 2 as const,
      identity: {
        sessionId: 'agent_legacy_provider',
        userId: 'user_legacy_provider',
      },
      auth: {},
      workspace: {
        sandboxId: 'ses-abcdef' as const,
      },
      lifecycle: {
        version: 1,
        timestamp: 1,
      },
    };

    expect(parseSessionMetadata(current)).toEqual(current);
    expect(getSandboxProvider(parseSessionMetadata(current))).toBe('cloudflare');
  });

  it('reports devcontainer retirement before a retired provider and ignores a missing workspace', () => {
    const devcontainer = parseSessionMetadata({
      metadataSchemaVersion: 2,
      identity: { sessionId: 'agent_retired_devcontainer', userId: 'user_retired' },
      auth: {},
      workspace: {
        sandboxId: 'dind-abcdef',
        sandboxProvider: 'cloudflare',
        devcontainerRequested: true,
      },
      lifecycle: { version: 1, timestamp: 1 },
    });
    expect(retiredRuntimeMessage(devcontainer)).toBe(DEVCONTAINER_RETIRED_MESSAGE);

    const retiredProvider = parseSessionMetadata({
      metadataSchemaVersion: 2,
      identity: { sessionId: 'agent_retired_provider', userId: 'user_retired' },
      auth: {},
      workspace: { sandboxId: 'ses-abcdef', sandboxProvider: 'cloudflare' },
      lifecycle: { version: 1, timestamp: 1 },
    });
    expect(retiredRuntimeMessage(retiredProvider)).toBe(CLOUDFLARE_RUNTIME_RETIRED_MESSAGE);

    const retiredVercel = parseSessionMetadata({
      metadataSchemaVersion: 2,
      identity: {
        sessionId: 'workspace_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        userId: 'user_retired',
      },
      auth: {},
      workspace: {
        sandboxId: 'ses-abcdef',
        sandboxProvider: 'vercel',
        sandboxAllocation: 'vercel-large',
        sandboxProviderBinding: {
          kind: 'vercel',
          source: { kind: 'byoc', organizationId: 'org-1', credentialId: 'credential-1' },
        },
        providerRuntime: { provider: 'vercel', sessionId: 'vercel-session-1' },
      },
      lifecycle: { version: 1, timestamp: 1 },
    });
    expect(getSandboxProvider(retiredVercel)).toBe('vercel');
    expect(retiredRuntimeMessage(retiredVercel)).toBe(VERCEL_RUNTIME_RETIRED_MESSAGE);

    const activeProvider = parseSessionMetadata({
      metadataSchemaVersion: 2,
      identity: {
        sessionId: 'workspace_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        userId: 'user_active',
      },
      auth: {},
      workspace: {
        sandboxId: 'ses-abcdef',
        sandboxProvider: 'cloudflare-containers',
      },
      lifecycle: { version: 1, timestamp: 1 },
    });
    expect(retiredRuntimeMessage(activeProvider)).toBeNull();

    const noWorkspace = parseSessionMetadata({
      metadataSchemaVersion: 2,
      identity: { sessionId: 'agent_no_workspace', userId: 'user_no_workspace' },
      auth: {},
      lifecycle: { version: 1, timestamp: 1 },
    });
    expect(retiredRuntimeMessage(noWorkspace)).toBeNull();
  });

  it.each(['agent_isolated_standard', 'workspace_isolated_standard'])(
    'round-trips isolated Standard allocation metadata as Cloudflare for %s',
    sessionId => {
      const current = {
        metadataSchemaVersion: 2 as const,
        identity: {
          sessionId,
          userId: 'user_isolated_standard',
        },
        auth: {},
        workspace: {
          sandboxId: 'istd-abcdef' as const,
          sandboxAllocation: 'isolated-standard' as const,
        },
        lifecycle: {
          version: 1,
          timestamp: 1,
        },
      };

      const parsed = parseSessionMetadata(current);
      expect(parsed).toEqual(current);
      expect(getSandboxProvider(parsed)).toBe('cloudflare');
      expect(parseSessionMetadata(serializeSessionMetadata(parsed))).toEqual(current);
    }
  );

  it('accepts Vercel metadata only for an isolated non-devcontainer sandbox', () => {
    const current = {
      metadataSchemaVersion: 2 as const,
      identity: {
        sessionId: 'agent_vercel_provider',
        userId: 'user_vercel_provider',
      },
      auth: {},
      workspace: {
        sandboxId: 'ses-abcdef' as const,
        sandboxProvider: 'vercel' as const,
      },
      lifecycle: {
        version: 1,
        timestamp: 1,
      },
    };

    expect(parseSessionMetadata(current)).toEqual(current);
    expect(getSandboxProvider(parseSessionMetadata(current))).toBe('vercel');
  });

  it('still decodes a stored Vercel session locator', () => {
    const providerRuntime = {
      provider: 'vercel' as const,
      sessionId: 'session-1',
      projectId: 'project-1',
      snapshotId: 'snapshot-1',
      runtimeBuildId: 'build-1',
      runtime: 'node24' as const,
      wrapper: {
        launchId: 'launch-1',
        commandId: 'command-1',
        instanceId: 'instance-1',
        instanceGeneration: 2,
      },
    };
    const metadata = parseSessionMetadata({
      metadataSchemaVersion: 2,
      identity: { sessionId: 'agent_vercel_runtime', userId: 'user_vercel_runtime' },
      auth: {},
      workspace: { sandboxId: 'ses-abcdef', sandboxProvider: 'vercel', providerRuntime },
      lifecycle: { version: 1, timestamp: 1 },
    });

    expect(serializeSessionMetadata(metadata).workspace?.providerRuntime).toEqual(providerRuntime);
  });

  it('rejects provider runtime mismatches and devcontainers', () => {
    const base = {
      metadataSchemaVersion: 2,
      identity: { sessionId: 'agent_runtime_mismatch', userId: 'user_runtime_mismatch' },
      auth: {},
      lifecycle: { version: 1, timestamp: 1 },
    };

    expect(() =>
      parseSessionMetadata({
        ...base,
        workspace: {
          sandboxId: 'ses-abcdef',
          sandboxProvider: 'cloudflare',
          providerRuntime: { provider: 'vercel', sessionId: 'session-1' },
        },
      })
    ).toThrow('Invalid current session metadata');
    expect(() =>
      parseSessionMetadata({
        ...base,
        workspace: {
          sandboxId: 'ses-abcdef',
          sandboxProvider: 'vercel',
          providerRuntime: { provider: 'vercel', sessionId: 'session-1' },
          devcontainerRequested: true,
        },
      })
    ).toThrow('Invalid current session metadata');
  });

  it('rejects Vercel metadata pinned to a shared sandbox identity', () => {
    expect(() =>
      parseSessionMetadata({
        metadataSchemaVersion: 2,
        identity: { sessionId: 'agent_vercel_shared', userId: 'user_vercel_shared' },
        auth: {},
        workspace: { sandboxId: 'org-abcdef', sandboxProvider: 'vercel' },
        lifecycle: { version: 1, timestamp: 1 },
      })
    ).toThrow('Invalid current session metadata');
  });

  it('rejects Vercel metadata requesting a devcontainer runtime', () => {
    expect(() =>
      parseSessionMetadata({
        metadataSchemaVersion: 2,
        identity: { sessionId: 'agent_vercel_dind', userId: 'user_vercel_dind' },
        auth: {},
        workspace: {
          sandboxId: 'ses-abcdef',
          sandboxProvider: 'vercel',
          devcontainerRequested: true,
        },
        lifecycle: { version: 1, timestamp: 1 },
      })
    ).toThrow('Invalid current session metadata');
  });

  it('rejects Vercel metadata carrying an already prepared devcontainer', () => {
    expect(() =>
      parseSessionMetadata({
        metadataSchemaVersion: 2,
        identity: { sessionId: 'agent_vercel_prepared_dind', userId: 'user_vercel_dind' },
        auth: {},
        workspace: { sandboxId: 'ses-abcdef', sandboxProvider: 'vercel' },
        devcontainer: {
          workspacePath: '/workspace/user/sessions/agent_vercel_prepared_dind',
          innerWorkspaceFolder: '/workspaces/repo',
          wrapperPort: 4173,
          configPath: '.devcontainer/devcontainer.json',
        },
        lifecycle: { version: 1, timestamp: 1 },
      })
    ).toThrow('Invalid current session metadata');
  });

  it('round-trips cloudflare-containers metadata on the control plane', () => {
    const current = {
      metadataSchemaVersion: 2 as const,
      identity: {
        sessionId: 'workspace_containers_provider',
        userId: 'user_containers_provider',
      },
      auth: {},
      workspace: {
        sandboxId: 'ses-abcdef' as const,
        sandboxProvider: 'cloudflare-containers' as const,
      },
      lifecycle: {
        version: 1,
        timestamp: 1,
      },
    };

    const parsed = parseSessionMetadata(current);
    expect(parsed).toEqual(current);
    expect(getSandboxProvider(parsed)).toBe('cloudflare-containers');
    expect(parseSessionMetadata(serializeSessionMetadata(parsed))).toEqual(current);
  });

  it('rejects cloudflare-containers metadata on a legacy session', () => {
    expect(() =>
      parseSessionMetadata({
        metadataSchemaVersion: 2,
        identity: { sessionId: 'agent_containers_legacy', userId: 'user_containers_legacy' },
        auth: {},
        workspace: { sandboxId: 'ses-abcdef', sandboxProvider: 'cloudflare-containers' },
        lifecycle: { version: 1, timestamp: 1 },
      })
    ).toThrow('Invalid current session metadata');
  });

  it('rejects cloudflare-containers metadata pinned to a shared sandbox identity', () => {
    expect(() =>
      parseSessionMetadata({
        metadataSchemaVersion: 2,
        identity: { sessionId: 'workspace_containers_shared', userId: 'user_containers_shared' },
        auth: {},
        workspace: { sandboxId: 'org-abcdef', sandboxProvider: 'cloudflare-containers' },
        lifecycle: { version: 1, timestamp: 1 },
      })
    ).toThrow('Invalid current session metadata');
  });

  it('rejects cloudflare-containers metadata requesting a devcontainer runtime', () => {
    expect(() =>
      parseSessionMetadata({
        metadataSchemaVersion: 2,
        identity: { sessionId: 'workspace_containers_dind', userId: 'user_containers_dind' },
        auth: {},
        workspace: {
          sandboxId: 'ses-abcdef',
          sandboxProvider: 'cloudflare-containers',
          devcontainerRequested: true,
        },
        lifecycle: { version: 1, timestamp: 1 },
      })
    ).toThrow('Invalid current session metadata');
  });

  it('parses and serializes current grouped DIND workspace metadata', () => {
    const current = {
      metadataSchemaVersion: 2 as const,
      identity: {
        sessionId: 'agent_dind',
        userId: 'user_dind',
      },
      auth: {},
      workspace: {
        sandboxId: 'dind-abcdef' as const,
      },
      lifecycle: {
        version: 1,
        timestamp: 1,
      },
    };

    expect(parseSessionMetadata(current)).toEqual(current);
    expect(serializeSessionMetadata(current)).toEqual(current);
  });

  it('parses and serializes current grouped initial command metadata', () => {
    const current = {
      metadataSchemaVersion: 2 as const,
      identity: {
        sessionId: 'agent_command',
        userId: 'user_command',
      },
      auth: {
        kiloSessionId: 'cli_command',
      },
      initialMessage: {
        id: 'msg_018f1e2d3c4bCmdMetaAbCdEfG',
        prompt: '/compact --aggressive',
        turn: {
          type: 'command' as const,
          command: 'compact',
          arguments: '--aggressive',
        },
      },
      lifecycle: {
        version: 1,
        timestamp: 1,
      },
    };

    expect(parseSessionMetadata(current)).toEqual(current);
    expect(serializeSessionMetadata(current)).toEqual(current);
  });

  it('maps legacy flat metadata into grouped current metadata', () => {
    const legacy = {
      version: 1234,
      timestamp: 1234,
      sessionId: 'agent_123',
      userId: 'user_123',
      orgId: 'org_123',
      botId: 'bot_123',
      createdOnPlatform: 'cloud-agent-web',
      kiloSessionId: 'cli_123',
      kilocodeToken: 'kilo-token',
      githubRepo: 'acme/repo',
      githubToken: 'github-token',
      githubInstallationId: '987',
      githubAppType: 'standard' as const,
      upstreamBranch: 'main',
      prompt: 'Build the thing',
      initialMessageId: 'msg_018f1e2d3c4bAbCdEfGhIjKlMn',
      mode: 'reviewer',
      model: 'kilo/gpt-5',
      variant: 'thinking',
      appendSystemPrompt: 'Extra context',
      autoCommit: true,
      condenseOnComplete: false,
      gateThreshold: 'warning' as const,
      callbackTarget,
      workspacePath: '/workspace',
      sessionHome: '/home/kilo',
      branchName: 'session/agent_123',
      sandboxId: 'usr-abcdef',
      shallow: true,
      preparedAt: 1235,
      initiatedAt: 1236,
      kiloServerLastActivity: 1237,
      profile,
    };

    expect(parseSessionMetadata(legacy)).toEqual({
      metadataSchemaVersion: 2,
      identity: {
        sessionId: 'agent_123',
        userId: 'user_123',
        orgId: 'org_123',
        botId: 'bot_123',
        createdOnPlatform: 'cloud-agent-web',
      },
      auth: {
        kiloSessionId: 'cli_123',
        kilocodeToken: 'kilo-token',
      },
      repository: {
        type: 'github',
        repo: 'acme/repo',
        githubInstallationId: '987',
        githubAppType: 'standard',
        upstreamBranch: 'main',
      },
      initialMessage: {
        id: 'msg_018f1e2d3c4bAbCdEfGhIjKlMn',
        prompt: 'Build the thing',
      },
      agent: {
        mode: 'reviewer',
        model: 'kilo/gpt-5',
        variant: 'thinking',
        appendSystemPrompt: 'Extra context',
      },
      finalization: {
        autoCommit: true,
        condenseOnComplete: false,
        gateThreshold: 'warning',
      },
      profile,
      callback: { target: callbackTarget },
      workspace: {
        sandboxId: 'usr-abcdef',
        workspacePath: '/workspace',
        sessionHome: '/home/kilo',
        branchName: 'session/agent_123',
        shallow: true,
      },
      lifecycle: {
        version: 1234,
        timestamp: 1234,
        preparedAt: 1235,
        initiatedAt: 1236,
        kiloServerLastActivity: 1237,
      },
    });
  });

  it('ignores unknown fields in current grouped metadata', () => {
    expect(
      parseSessionMetadata({
        metadataSchemaVersion: 2,
        unknownRootField: 'from-newer-writer',
        identity: { sessionId: 'agent_grouped_legacy', userId: 'user_123' },
        auth: {},
        initialMessage: {
          id: 'msg_018f1e2d3c4bAbCdEfGhIjKlMn',
          prompt: 'old image turn',
          images: {
            path: '123e4567-e89b-12d3-a456-426614174000',
            files: ['123e4567-e89b-12d3-a456-426614174001.png'],
          },
          turn: {
            type: 'prompt',
            prompt: 'old image turn',
            images: {
              path: '123e4567-e89b-12d3-a456-426614174000',
              files: ['123e4567-e89b-12d3-a456-426614174001.png'],
            },
          },
        },
        lifecycle: { version: 1, timestamp: 1 },
      })
    ).toEqual({
      metadataSchemaVersion: 2,
      identity: { sessionId: 'agent_grouped_legacy', userId: 'user_123' },
      auth: {},
      initialMessage: {
        id: 'msg_018f1e2d3c4bAbCdEfGhIjKlMn',
        prompt: 'old image turn',
        turn: { type: 'prompt', prompt: 'old image turn' },
      },
      lifecycle: { version: 1, timestamp: 1 },
    });
  });

  it('maps legacy DIND devcontainer metadata into grouped current metadata', () => {
    const metadata = parseSessionMetadata({
      version: 1,
      timestamp: 1,
      sessionId: 'agent_legacy_dind',
      userId: 'user_legacy_dind',
      sandboxId: 'dind-abcdef',
      devcontainer: {
        workspacePath: '/workspace/user/sessions/agent_legacy_dind',
        innerWorkspaceFolder: '/workspaces/repo',
        wrapperPort: 4173,
        configPath: '.devcontainer/devcontainer.json',
      },
    });

    expect(metadata.workspace?.sandboxId).toBe('dind-abcdef');
    expect(getSandboxProvider(metadata)).toBe('cloudflare');
    expect(metadata.devcontainer).toEqual({
      workspacePath: '/workspace/user/sessions/agent_legacy_dind',
      innerWorkspaceFolder: '/workspaces/repo',
      wrapperPort: 4173,
      configPath: '.devcontainer/devcontainer.json',
    });
    expect(serializeSessionMetadata(metadata)).toEqual(metadata);
  });

  it('maps legacy gitlab metadata into grouped repository metadata', () => {
    const metadata = parseSessionMetadata({
      version: 1,
      timestamp: 1,
      sessionId: 'agent_gitlab',
      userId: 'user_123',
      gitUrl: 'https://gitlab.com/acme/repo.git',
      gitToken: 'gitlab-token',
      platform: 'gitlab' as const,
      gitlabTokenManaged: true,
      mode: 'code',
      model: 'kilo/gpt-5',
    });

    expect(metadata.repository).toEqual({
      type: 'gitlab',
      url: 'https://gitlab.com/acme/repo.git',
      platform: 'gitlab',
      gitlabTokenManaged: true,
    });
  });

  it('parses review-origin GitLab metadata using generic repository context', () => {
    const current = {
      metadataSchemaVersion: 2 as const,
      identity: {
        sessionId: 'agent_gitlab_review',
        userId: 'user_123',
        createdOnPlatform: 'code-review',
      },
      auth: {},
      repository: {
        type: 'gitlab' as const,
        url: 'https://gitlab.com/acme/repo.git',
        platform: 'gitlab' as const,
      },
      lifecycle: { version: 1, timestamp: 1 },
    };

    expect(parseSessionMetadata(current)).toEqual(current);
    expect(serializeSessionMetadata(current)).toEqual(current);
  });

  it('serializes captured current branches with shell-safe Git punctuation', () => {
    const current = {
      metadataSchemaVersion: 2 as const,
      identity: {
        sessionId: 'agent_current_branch',
        userId: 'user_123',
      },
      auth: {},
      repository: {
        type: 'github' as const,
        repo: 'acme/repo',
        upstreamBranch: 'feature/alex+metadata@v2,fix=1#manual',
      },
      lifecycle: { version: 1, timestamp: 1 },
    };

    expect(parseSessionMetadata(current)).toEqual(current);
    expect(serializeSessionMetadata(current)).toEqual(current);
  });

  it('normalizes current GitHub repository metadata written without a type', () => {
    expect(
      parseSessionMetadata({
        metadataSchemaVersion: 2,
        identity: { sessionId: 'agent_current_github_repo', userId: 'user_123' },
        auth: {},
        repository: {
          repo: 'Kilo-Org/cloud',
          platform: 'github',
          upstreamBranch: 'refs/pull/4273/head',
        },
        lifecycle: { version: 1, timestamp: 1 },
      }).repository
    ).toEqual({
      type: 'github',
      repo: 'Kilo-Org/cloud',
      platform: 'github',
      upstreamBranch: 'refs/pull/4273/head',
    });
  });

  it('parses and serializes the GitHub expected head commit', () => {
    const expectedHeadSha = '0123456789abcdef0123456789abcdef01234567';
    const current = {
      metadataSchemaVersion: 2 as const,
      identity: { sessionId: 'agent_review_head', userId: 'user_123' },
      auth: {},
      repository: {
        type: 'github' as const,
        repo: 'acme/repo',
        upstreamBranch: 'refs/pull/42/head',
        expectedHeadSha,
      },
      lifecycle: { version: 1, timestamp: 1 },
    };

    expect(parseSessionMetadata(current)).toEqual(current);
    expect(serializeSessionMetadata(current)).toEqual(current);
  });

  it('normalizes current git URL repository metadata written without a type', () => {
    expect(
      parseSessionMetadata({
        metadataSchemaVersion: 2,
        identity: { sessionId: 'agent_current_git_url', userId: 'user_123' },
        auth: {},
        repository: {
          url: 'https://github.com/Kilo-Org/cloud.git',
          platform: 'github',
          upstreamBranch: 'chore/local-testing-code-reviews',
        },
        lifecycle: { version: 1, timestamp: 1 },
      }).repository
    ).toEqual({
      type: 'git',
      url: 'https://github.com/Kilo-Org/cloud.git',
      platform: 'github',
      upstreamBranch: 'chore/local-testing-code-reviews',
    });
  });

  it('drops a current repository with an unknown type so the reaper can still read metadata', () => {
    expect(
      parseSessionMetadata({
        metadataSchemaVersion: 2,
        identity: { sessionId: 'agent_empty_local_repo', userId: 'user_123' },
        auth: {},
        repository: { type: 'empty-local' },
        lifecycle: { version: 1, timestamp: 1, kiloServerLastActivity: 5 },
      }).repository
    ).toBeUndefined();
  });

  it('drops current repository metadata without enough repository identity', () => {
    expect(
      parseSessionMetadata({
        metadataSchemaVersion: 2,
        identity: { sessionId: 'agent_invalid_repository', userId: 'user_123' },
        auth: {},
        repository: { upstreamBranch: 'main' },
        lifecycle: { version: 1, timestamp: 1 },
      }).repository
    ).toBeUndefined();
  });

  it('persists Bitbucket identity and managed status without a token', () => {
    const metadata = parseSessionMetadata({
      metadataSchemaVersion: 2,
      identity: { sessionId: 'agent_bitbucket', userId: 'user_123' },
      auth: {},
      repository: {
        type: 'bitbucket',
        url: 'https://bitbucket.org/acme/repo.git',
        platform: 'bitbucket',
        workspaceUuid: '123e4567-e89b-12d3-a456-426614174020',
        repositoryUuid: '123e4567-e89b-12d3-a456-426614174021',
        bitbucketIntegrationId: '123e4567-e89b-12d3-a456-426614174022',
        bitbucketTokenManaged: true,
        token: 'must-not-persist',
      },
      lifecycle: { version: 1, timestamp: 1 },
    });

    expect(metadata.repository).toEqual({
      type: 'bitbucket',
      url: 'https://bitbucket.org/acme/repo.git',
      platform: 'bitbucket',
      workspaceUuid: '123e4567-e89b-12d3-a456-426614174020',
      repositoryUuid: '123e4567-e89b-12d3-a456-426614174021',
      bitbucketIntegrationId: '123e4567-e89b-12d3-a456-426614174022',
      bitbucketTokenManaged: true,
    });
    expect(JSON.stringify(serializeSessionMetadata(metadata))).not.toContain('must-not-persist');
  });

  it('persists Bitbucket code-review sessions with generic repository and callback metadata only', () => {
    const current = {
      metadataSchemaVersion: 2 as const,
      identity: {
        sessionId: 'agent_bitbucket_review',
        userId: 'user_123',
        orgId: '123e4567-e89b-12d3-a456-426614174099',
        createdOnPlatform: 'code-review',
      },
      auth: {},
      repository: {
        type: 'bitbucket' as const,
        url: 'https://bitbucket.org/acme/repo.git',
        platform: 'bitbucket' as const,
        workspaceUuid: '123e4567-e89b-12d3-a456-426614174020',
        repositoryUuid: '123e4567-e89b-12d3-a456-426614174021',
        codeReview: {
          integrationId: '123e4567-e89b-12d3-a456-426614174022',
          pullRequestId: 42,
          expectedHeadSha: '0123456789abcdef0123456789abcdef01234567',
          reviewId: '123e4567-e89b-12d3-a456-426614174023',
        },
      },
      callback: {
        target: {
          url: 'https://kilo.example/api/internal/code-review-status/123e4567-e89b-12d3-a456-426614174023',
        },
      },
      lifecycle: { version: 1, timestamp: 1 },
    };

    const metadata = parseSessionMetadata(current);
    expect(metadata.repository).toEqual({
      type: 'bitbucket',
      url: 'https://bitbucket.org/acme/repo.git',
      platform: 'bitbucket',
      workspaceUuid: '123e4567-e89b-12d3-a456-426614174020',
      repositoryUuid: '123e4567-e89b-12d3-a456-426614174021',
    });
    expect(metadata.callback).toEqual(current.callback);
    expect(JSON.stringify(serializeSessionMetadata(metadata))).not.toContain('codeReview');
  });

  it('preserves legacy generic git tokens in grouped repository metadata', () => {
    const metadata = parseSessionMetadata({
      version: 1,
      timestamp: 1,
      sessionId: 'agent_git',
      userId: 'user_123',
      gitUrl: 'https://git.example.com/acme/repo.git',
      gitToken: 'generic-git-token',
      mode: 'code',
      model: 'kilo/gpt-5',
    });

    expect(metadata.repository).toEqual({
      type: 'git',
      url: 'https://git.example.com/acme/repo.git',
      token: 'generic-git-token',
    });
  });

  it('falls back to legacy flat profile fields only inside the parser boundary', () => {
    const metadata = parseSessionMetadata({
      version: 1,
      timestamp: 1,
      sessionId: 'agent_profile',
      userId: 'user_123',
      envVars: { A: 'B' },
      setupCommands: ['echo ok'],
      mode: 'code',
      model: 'kilo/gpt-5',
    });

    expect(metadata.profile).toEqual({
      envVars: { A: 'B' },
      setupCommands: ['echo ok'],
    });
  });

  it('does not parse invalid current metadata as legacy', () => {
    expect(() =>
      parseSessionMetadata({
        metadataSchemaVersion: 2,
        version: 1,
        timestamp: 1,
        sessionId: 'agent_flat',
        userId: 'user_123',
      })
    ).toThrow('Invalid current session metadata');
  });
});

describe('continuation agent variant', () => {
  const base = {
    metadataSchemaVersion: 2 as const,
    identity: { sessionId: 'agent_variant', userId: 'user_variant' },
    auth: {},
    lifecycle: { version: 1, timestamp: 1 },
  };

  it('keeps an empty variant distinct from an absent variant', () => {
    expect(parseSessionMetadata({ ...base, agent: { variant: '' } }).agent?.variant).toBe('');
    expect(parseSessionMetadata({ ...base, agent: {} }).agent?.variant).toBeUndefined();
  });

  it('accepts a long provider variant such as budget-32768', () => {
    expect(
      parseSessionMetadata({ ...base, agent: { variant: 'budget-32768' } }).agent?.variant
    ).toBe('budget-32768');
  });

  it('rejects a variant longer than 50 characters', () => {
    expect(() => parseSessionMetadata({ ...base, agent: { variant: 'x'.repeat(51) } })).toThrow();
  });
});

describe('stored skill companion paths', () => {
  const stored = {
    metadataSchemaVersion: 2 as const,
    identity: { sessionId: 'workspace_stored_skill', userId: 'user_stored_skill' },
    auth: {},
    lifecycle: { version: 1, timestamp: 1 },
    profile: {
      runtimeSkills: [
        {
          name: 'review',
          rawMarkdown: '# Review',
          files: { 'legacy/./notes.md': 'legacy', 'scripts/run.sh': 'echo ok' },
        },
      ],
    },
  };

  it('drops only the companion entries the current path rule rejects', () => {
    const parsed = parseSessionMetadata(stored);
    expect(parsed.identity).toEqual(stored.identity);
    expect(parsed.profile?.runtimeSkills).toEqual([
      { name: 'review', rawMarkdown: '# Review', files: { 'scripts/run.sh': 'echo ok' } },
    ]);
  });

  it('still rejects a stored companion map that is not a record', () => {
    expect(() =>
      parseSessionMetadata({
        ...stored,
        profile: { runtimeSkills: [{ name: 'review', rawMarkdown: '# Review', files: 'nope' }] },
      })
    ).toThrow();
  });
});

describe('stored MCP timeout tolerance', () => {
  it('keeps parsing metadata whose server carries a legacy fractional timeout', () => {
    const server = { type: 'remote' as const, url: 'https://example.test/mcp', timeout: 1.5 };
    const parsed = parseSessionMetadata({
      metadataSchemaVersion: 2 as const,
      identity: { sessionId: 'workspace_stored_mcp', userId: 'user_stored_mcp' },
      auth: {},
      lifecycle: { version: 1, timestamp: 1 },
      profile: { mcpServers: { remote: server } },
    });
    expect(parsed.profile?.mcpServers?.remote).toEqual(server);
  });
});
