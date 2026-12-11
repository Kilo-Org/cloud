import { describe, expect, it } from 'vitest';
import type { Env } from '../types.js';
import type { SessionMetadata } from '../persistence/session-metadata.js';
import {
  buildControlPlaneCreateInput,
  buildControlPlaneMessagePayload,
  buildControlPlaneRegisterInput,
  buildControlPlanePromptPayload,
  buildControlPlaneSandboxSelection,
} from './control-plane-session-input.js';
import { buildControlPlaneSessionRegistration } from '../control-plane/session/registration.js';
import { controlPlaneSandboxSelectionSchema } from '../control-plane/session/sandbox-selection.js';

const FULL_MODEL = 'kilo/fake-deterministic';
const MODERN_KILO_TOKEN =
  'eyJhbGciOiJub25lIn0.eyJydW50aW1lQXV0aG9yaXphdGlvbiI6eyJpZCI6InJhXzEifX0.c2ln';

describe('buildControlPlanePromptPayload', () => {
  it('preserves a repository agent slug without runtimeAgents', () => {
    const payload = buildControlPlanePromptPayload({
      messageId: 'msg_018f1e2d3c4bAbCdEfGhIjKlMn',
      turn: { type: 'prompt', prompt: 'Use foreman' },
      attachments: [],
      agent: { mode: 'foreman', model: FULL_MODEL },
    });
    expect(payload.agent).toEqual({ mode: 'foreman', model: 'fake-deterministic' });
  });

  it('strips the kilo provider prefix from the wrapper-facing model', () => {
    const payload = buildControlPlanePromptPayload({
      messageId: 'msg_018f1e2d3c4bAbCdEfGhIjKlMn',
      turn: { type: 'prompt', prompt: 'hi' },
      attachments: [],
      agent: { mode: 'code', model: FULL_MODEL },
    });
    expect(payload.agent.model).toBe('fake-deterministic');
  });

  it('leaves a bare model id unchanged', () => {
    const payload = buildControlPlanePromptPayload({
      messageId: 'msg_018f1e2d3c4bAbCdEfGhIjKlMn',
      turn: { type: 'prompt', prompt: 'hi' },
      attachments: [],
      agent: { mode: 'code', model: 'claude-sonnet-4' },
    });
    expect(payload.agent.model).toBe('claude-sonnet-4');
  });

  it('strips the prefix for a command turn, matching legacy dispatch', () => {
    const payload = buildControlPlanePromptPayload({
      messageId: 'msg_018f1e2d3c4bAbCdEfGhIjKlMn',
      turn: { type: 'command', command: 'compact', arguments: '' },
      attachments: [],
      agent: { mode: 'code', model: FULL_MODEL },
    });
    expect(payload.agent.model).toBe('fake-deterministic');
  });
});

describe('buildControlPlanePromptPayload finalization', () => {
  it('carries autoCommit and autoPush into the wrapper payload', () => {
    const payload = buildControlPlanePromptPayload({
      messageId: 'message-1',
      turn: { type: 'prompt', prompt: 'hi' },
      attachments: [],
      finalization: { autoCommit: true, autoPush: false },
      agent: { mode: 'code', model: FULL_MODEL },
    });
    expect(payload.finalization).toEqual({ autoCommit: true, autoPush: false });
  });

  it('omits finalization when the turn names no behavior', () => {
    const payload = buildControlPlanePromptPayload({
      messageId: 'message-1',
      turn: { type: 'prompt', prompt: 'hi' },
      attachments: [],
      agent: { mode: 'code', model: FULL_MODEL },
    });
    expect(payload.finalization).toBeUndefined();
  });

  it('accepts the new field in the strict control-plane contract', async () => {
    const { controlPlanePromptPayloadSchema } = await import('../shared/control-plane-protocol.js');
    const payload = buildControlPlanePromptPayload({
      messageId: 'message-1',
      turn: { type: 'prompt', prompt: 'hi' },
      attachments: [],
      finalization: { autoCommit: true, autoPush: false },
      agent: { mode: 'code', model: FULL_MODEL },
    });
    expect(controlPlanePromptPayloadSchema.safeParse(payload).success).toBe(true);
    expect(
      controlPlanePromptPayloadSchema.safeParse({
        ...payload,
        finalization: { autoCommit: true, autoPush: false, unknown: true },
      }).success
    ).toBe(false);
  });
});

describe('buildControlPlaneMessagePayload automatic git defaults', () => {
  const metadata = {
    identity: { createdOnPlatform: 'cloud-agent-web' },
    agent: { mode: 'code', model: 'kilo/anthropic/claude-sonnet-4' },
    finalization: { autoCommit: false, autoPush: false },
  } as SessionMetadata;

  function build(finalization?: { autoCommit?: boolean; autoPush?: boolean }) {
    return buildControlPlaneMessagePayload({
      env: {} as Env,
      userId: 'user-1',
      sessionId: 'workspace_12345678-1234-4234-8234-123456789012' as never,
      metadata,
      turn: { type: 'prompt', prompt: 'Continue' },
      ...(finalization === undefined ? {} : { finalization }),
    });
  }

  it('uses the stored session finalization when the turn names none', async () => {
    expect((await build()).finalization).toEqual({ autoCommit: false, autoPush: false });
  });

  it('lets one turn override the stored choice', async () => {
    expect((await build({ autoCommit: true, autoPush: true })).finalization).toEqual({
      autoCommit: true,
      autoPush: true,
    });
  });

  it('merges each field separately', async () => {
    expect((await build({ autoPush: true })).finalization).toEqual({
      autoCommit: false,
      autoPush: true,
    });
  });
});

describe('buildControlPlaneMessagePayload variant inheritance', () => {
  const storedMetadata = {
    agent: { mode: 'code', model: 'kilo/anthropic/claude-sonnet-4', variant: 'high' },
  } as SessionMetadata;

  function buildCommandPayload(agentOverride?: {
    mode?: string;
    model?: string;
    variant?: string;
  }) {
    return buildControlPlaneMessagePayload({
      env: {} as Env,
      userId: 'user-1',
      sessionId: 'workspace_12345678-1234-4234-8234-123456789012' as never,
      metadata: storedMetadata,
      turn: { type: 'command', command: 'compact', arguments: '' },
      ...(agentOverride ? { agentOverride } : {}),
    });
  }

  it('does not pair a new model with the stored model variant', async () => {
    const payload = await buildCommandPayload({ model: 'kilo/anthropic/claude-opus-4' });
    expect(payload.agent).toEqual({ mode: 'code', model: 'anthropic/claude-opus-4' });
  });

  it('inherits the stored variant when the override keeps the stored model', async () => {
    const payload = await buildCommandPayload({ model: 'anthropic/claude-sonnet-4' });
    expect(payload.agent).toEqual({
      mode: 'code',
      model: 'anthropic/claude-sonnet-4',
      variant: 'high',
    });
  });

  it('inherits the stored model and variant when the model is not overridden', async () => {
    const payload = await buildCommandPayload({ mode: 'code' });
    expect(payload.agent).toEqual({
      mode: 'code',
      model: 'anthropic/claude-sonnet-4',
      variant: 'high',
    });
  });

  it('uses an explicit variant alongside a model override', async () => {
    const payload = await buildCommandPayload({
      model: 'kilo/anthropic/claude-opus-4',
      variant: 'low',
    });
    expect(payload.agent).toEqual({
      mode: 'code',
      model: 'anthropic/claude-opus-4',
      variant: 'low',
    });
  });
});

describe('buildControlPlaneMessagePayload custom mode', () => {
  function buildWithStoredMode(storedMode: string, overrideMode?: string) {
    const metadata = {
      identity: { createdOnPlatform: 'web' },
      agent: {
        mode: storedMode,
        model: 'kilo/anthropic/claude-sonnet-4',
        appendSystemPrompt: 'Answer in verse.',
      },
    } as SessionMetadata;
    return buildControlPlaneMessagePayload({
      env: {} as Env,
      userId: 'user-1',
      sessionId: 'workspace_12345678-1234-4234-8234-123456789012' as never,
      metadata,
      turn: { type: 'prompt', prompt: 'Continue' },
      ...(overrideMode === undefined ? {} : { agentOverride: { mode: overrideMode } }),
    });
  }

  it('keeps a stored custom-mode session in the payload for the runtime', async () => {
    // The v2 harness has no synthetic `custom` agent and runs the mode as Code.
    // A v1 session still receives the slug, so the payload keeps the selection.
    const payload = await buildWithStoredMode('custom');
    expect(payload.agent.mode).toBe('custom');
  });

  it('keeps an override that repeats the stored custom mode', async () => {
    const payload = await buildWithStoredMode('custom', 'custom');
    expect(payload.agent.mode).toBe('custom');
  });

  it.each(['architect', 'build'])(
    'keeps the %s mode for the runtime boundary to resolve',
    async mode => {
      // A repository or profile agent can carry these names; only the runtime
      // knows which agents it registers, so the payload keeps the selected mode.
      const payload = await buildWithStoredMode(mode);
      expect(payload.agent.mode).toBe(mode);
    }
  );

  it('refuses custom mode on a session created without it', async () => {
    // A message cannot add the appended system prompt `custom` runs, so only
    // the create can establish it.
    await expect(buildWithStoredMode('code', 'custom')).rejects.toThrow(
      'Custom mode requires a system prompt on the session'
    );
  });
});

describe('buildControlPlaneCreateInput', () => {
  it.each([
    { organizationId: '11111111-1111-4111-8111-111111111111' },
    { userId: 'oauth/google/personal-owner' },
  ])('pins the customer credential without Kilo compute billing for %j', async owner => {
    const source = {
      kind: 'byoc' as const,
      ...owner,
      credentialId: '22222222-2222-4222-8222-222222222222',
    };
    const input = await buildControlPlaneCreateInput({
      env: {} as Env,
      command: {
        generatedBranch: 'kilo/eager-hub-j9o',
        identity: {
          sessionId: 'workspace_12345678-1234-1234-1234-123456789abc',
          userId: 'usr_1',
          orgId: source.organizationId,
        },
        auth: { kiloSessionId: 'ses_12345678901234567890123456', kilocodeToken: MODERN_KILO_TOKEN },
        message: {
          initialMessageId: 'msg_018f1e2d3c4bAbCdEfGhIjKlMn',
          turn: { type: 'prompt', prompt: 'hi' },
        },
        agent: { mode: 'code', model: FULL_MODEL },
        workspace: {
          sandboxId: 'ses-0123456789abcdef',
          sandboxProvider: 'vercel',
          sandboxProviderBinding: { kind: 'vercel', source },
        },
      },
      attachments: [],
      agent: { mode: 'code', model: FULL_MODEL },
    });
    expect(input.sandboxSelection).toEqual({
      provider: 'vercel',
      configuration: { provider: 'vercel', resources: { vcpus: 2, memory: 4096 } },
      byoc: { ...owner, credentialId: source.credentialId },
    });
  });

  it.each([false, true])(
    'selects the Vercel egress policy that registration checks (audit %s)',
    async egressAudit => {
      const source = {
        kind: 'byoc' as const,
        userId: 'usr_1',
        credentialId: '22222222-2222-4222-8222-222222222222',
      };
      const command = {
        generatedBranch: 'kilo/eager-hub-j9o',
        identity: { sessionId: 'workspace_12345678-1234-1234-1234-123456789abc', userId: 'usr_1' },
        auth: { kiloSessionId: 'ses_12345678901234567890123456', kilocodeToken: MODERN_KILO_TOKEN },
        message: {
          initialMessageId: 'msg_018f1e2d3c4bAbCdEfGhIjKlMn',
          turn: { type: 'prompt' as const, prompt: 'hi' },
        },
        agent: { mode: 'code', model: FULL_MODEL },
        workspace: {
          sandboxId: 'ses-0123456789abcdef' as const,
          sandboxProvider: 'vercel' as const,
          sandboxProviderBinding: { kind: 'vercel' as const, source },
          egressMode: 'allowlist' as const,
          egressAllowlist: ['example.com'],
          egressAudit,
        },
      };
      const created = await buildControlPlaneCreateInput({
        command,
        env: {} as Env,
        attachments: [],
        agent: command.agent,
      });
      const registered = await buildControlPlaneRegisterInput({ command, env: {} as Env });
      for (const input of [created, registered]) {
        const selection = controlPlaneSandboxSelectionSchema.parse(input.sandboxSelection);
        expect(selection).toMatchObject({
          provider: 'vercel',
          egressMode: 'allowlist',
          egressAllowlist: ['example.com'],
          egressAudit,
        });
        expect(
          buildControlPlaneSessionRegistration(input.metadata, selection).sandboxSelection
        ).toMatchObject(selection);
      }
    }
  );

  it.each(
    [
      { egressMode: undefined, egressAllowlist: undefined },
      { egressMode: 'unrestricted' as const, egressAllowlist: undefined },
      { egressMode: 'allowlist' as const, egressAllowlist: undefined },
      { egressMode: 'allowlist' as const, egressAllowlist: [] },
      { egressMode: 'allowlist' as const, egressAllowlist: ['Z.Example.COM.', 'example.com'] },
    ].flatMap(policy =>
      [undefined, false, true].map(egressAudit => ({
        ...policy,
        egressAudit,
      }))
    )
  )(
    'persists and selects the same policy for start and registration: %j',
    async ({ egressMode, egressAllowlist, egressAudit }) => {
      const command = {
        generatedBranch: 'kilo/eager-hub-j9o',
        identity: { sessionId: 'workspace_12345678-1234-1234-1234-123456789abc', userId: 'usr_1' },
        auth: { kiloSessionId: 'ses_12345678901234567890123456', kilocodeToken: MODERN_KILO_TOKEN },
        message: {
          initialMessageId: 'msg_018f1e2d3c4bAbCdEfGhIjKlMn',
          turn: { type: 'prompt' as const, prompt: 'hi' },
        },
        agent: { mode: 'code', model: FULL_MODEL },
        workspace: {
          sandboxId: 'ses-0123456789abcdef' as const,
          sandboxProvider: 'cloudflare-containers' as const,
          egressMode,
          egressAllowlist,
          egressAudit,
        },
      };
      const created = await buildControlPlaneCreateInput({
        command,
        env: {} as Env,
        attachments: [],
        agent: command.agent,
      });
      const registered = await buildControlPlaneRegisterInput({ command, env: {} as Env });
      const expected =
        egressAllowlist === undefined
          ? undefined
          : egressAllowlist.length === 0
            ? []
            : ['example.com', 'z.example.com'];
      for (const input of [created, registered]) {
        expect(input.metadata.workspace?.egressMode).toBe(egressMode);
        expect(input.sandboxSelection.egressMode).toBe(egressMode);
        expect(input.metadata.workspace?.egressAllowlist).toEqual(expected);
        expect(input.sandboxSelection.egressAllowlist).toEqual(expected);
        expect(input.metadata.workspace?.egressAudit).toBe(egressAudit);
        expect(input.sandboxSelection.egressAudit).toBe(egressAudit);
        expect(
          buildControlPlaneSessionRegistration(input.metadata, input.sandboxSelection)
            .sandboxSelection?.egressAudit
        ).toBe(egressAudit);
        expect(
          buildControlPlaneSessionRegistration(input.metadata, input.sandboxSelection)
            .sandboxSelection?.egressAllowlist
        ).toEqual(expected);
      }
    }
  );

  it.each([
    [undefined, { vcpus: 2, memory: 4096 }, 'SandboxVercelSmall'],
    ['vercel-large', { vcpus: 4, memory: 8192 }, 'SandboxVercelLarge'],
  ] as const)(
    'rejects retired platform Vercel selection %s',
    async (allocation, _resources, _className) => {
      await expect(
        buildControlPlaneCreateInput({
          command: {
            generatedBranch: 'kilo/eager-hub-j9o',
            identity: {
              sessionId: 'workspace_12345678-1234-1234-1234-123456789abc',
              userId: 'usr_1',
            },
            auth: {
              kiloSessionId: 'ses_12345678901234567890123456',
              kilocodeToken: MODERN_KILO_TOKEN,
            },
            message: {
              initialMessageId: 'msg_018f1e2d3c4bAbCdEfGhIjKlMn',
              turn: { type: 'prompt', prompt: 'hi' },
            },
            agent: { mode: 'code', model: FULL_MODEL },
            workspace: {
              sandboxId: 'ses-0123456789abcdef',
              sandboxProvider: 'vercel',
              ...(allocation === undefined ? {} : { sandboxAllocation: allocation }),
            },
          },
          env: {} as Env,
          attachments: [],
          agent: { mode: 'code', model: FULL_MODEL },
        })
      ).rejects.toThrow('Kilo-paid Vercel compute is retired');
    }
  );

  it('carries the isolated kind into the pin and its billing input', async () => {
    const sandboxKind = 'isolated';
    const sandboxId = `sbx-${'a'.repeat(48)}` as const;
    const input = await buildControlPlaneCreateInput({
      command: {
        generatedBranch: 'kilo/eager-hub-j9o',
        identity: {
          sessionId: 'workspace_12345678-1234-1234-1234-123456789abc',
          userId: 'usr_1',
        },
        auth: {
          kiloSessionId: 'ses_12345678901234567890123456',
          kilocodeToken: MODERN_KILO_TOKEN,
        },
        message: {
          initialMessageId: 'msg_018f1e2d3c4bAbCdEfGhIjKlMn',
          turn: { type: 'prompt', prompt: 'hi' },
        },
        agent: { mode: 'code', model: FULL_MODEL },
        workspace: { sandboxId, sandboxProvider: 'cloudflare', sandboxKind: 'isolated' },
      },
      env: {} as Env,
      attachments: [],
      agent: { mode: 'code', model: FULL_MODEL },
    });

    expect(input.metadata.workspace?.sandboxKind).toBe(sandboxKind);
    expect(input.sandboxSelection.sandboxKind).toBe(sandboxKind);
    expect(input.sandboxSelection.billing).toMatchObject({ sandboxId, sandboxKind });
    expect(input.sandboxSelection.billing?.sessionId).toBe(
      'workspace_12345678-1234-1234-1234-123456789abc'
    );
    // The Session DO accepts the Worker's selection as built.
    expect(
      buildControlPlaneSessionRegistration(input.metadata, input.sandboxSelection).sandboxSelection
        ?.sandboxKind
    ).toBe(sandboxKind);
  });

  it('rejects a retired shared kind', async () => {
    const sandboxId = `sbx-${'a'.repeat(48)}` as const;
    await expect(
      buildControlPlaneCreateInput({
        command: {
          generatedBranch: 'kilo/eager-hub-j9o',
          identity: {
            sessionId: 'workspace_12345678-1234-1234-1234-123456789abc',
            userId: 'usr_1',
          },
          auth: {
            kiloSessionId: 'ses_12345678901234567890123456',
            kilocodeToken: MODERN_KILO_TOKEN,
          },
          message: {
            initialMessageId: 'msg_018f1e2d3c4bAbCdEfGhIjKlMn',
            turn: { type: 'prompt', prompt: 'hi' },
          },
          agent: { mode: 'code', model: FULL_MODEL },
          workspace: { sandboxId, sandboxProvider: 'cloudflare', sandboxKind: 'shared' },
        },
        env: {} as Env,
        attachments: [],
        agent: { mode: 'code', model: FULL_MODEL },
      })
    ).rejects.toThrow('shared sandboxes are retired');
  });

  it.each([
    ['cloudflare-containers-standard-3', 'standard-3'],
    ['cloudflare-containers-standard-4', 'standard-4'],
  ] as const)(
    'pins %s selection to its Cloudflare container instance',
    async (allocation, instance) => {
      const input = await buildControlPlaneCreateInput({
        command: {
          generatedBranch: 'kilo/eager-hub-j9o',
          identity: {
            sessionId: 'workspace_12345678-1234-1234-1234-123456789abc',
            userId: 'usr_1',
          },
          auth: {
            kiloSessionId: 'ses_12345678901234567890123456',
            kilocodeToken: MODERN_KILO_TOKEN,
          },
          message: {
            initialMessageId: 'msg_018f1e2d3c4bAbCdEfGhIjKlMn',
            turn: { type: 'prompt', prompt: 'hi' },
          },
          agent: { mode: 'code', model: FULL_MODEL },
          workspace: {
            sandboxId: 'ses-0123456789abcdef',
            sandboxProvider: 'cloudflare-containers',
            sandboxAllocation: allocation,
          },
        },
        env: {} as Env,
        attachments: [],
        agent: { mode: 'code', model: FULL_MODEL },
      });
      expect(input.sandboxSelection.configuration).toEqual({
        provider: 'cloudflare-containers',
        instance,
      });
    }
  );

  it('pins code review on Cloudflare Containers to the code-review instance size', async () => {
    const input = await buildControlPlaneCreateInput({
      command: {
        generatedBranch: 'kilo/eager-hub-j9o',
        identity: {
          sessionId: 'workspace_12345678-1234-1234-1234-123456789abc',
          userId: 'usr_1',
        },
        auth: { kiloSessionId: 'ses_12345678901234567890123456', kilocodeToken: MODERN_KILO_TOKEN },
        message: {
          initialMessageId: 'msg_018f1e2d3c4bAbCdEfGhIjKlMn',
          turn: { type: 'prompt', prompt: 'hi' },
        },
        agent: { mode: 'code', model: FULL_MODEL },
        workspace: {
          sandboxId: 'sbx-0123456789abcdef0123456789abcdef0123456789abcdef',
          sandboxProvider: 'cloudflare-containers',
          sandboxKind: 'code-review',
        },
      },
      env: {} as Env,
      attachments: [],
      agent: { mode: 'code', model: FULL_MODEL },
    });
    expect(input.sandboxSelection.configuration).toEqual({
      provider: 'cloudflare-containers',
      instance: 'code-review',
    });
  });

  it('keeps the full model in stored metadata while dispatching the stripped id', async () => {
    const input = await buildControlPlaneCreateInput({
      command: {
        generatedBranch: 'kilo/eager-hub-j9o',
        identity: {
          sessionId: 'workspace_12345678-1234-1234-1234-123456789abc',
          userId: 'usr_1',
        },
        auth: { kiloSessionId: 'ses_12345678901234567890123456', kilocodeToken: MODERN_KILO_TOKEN },
        message: {
          initialMessageId: 'msg_018f1e2d3c4bAbCdEfGhIjKlMn',
          turn: { type: 'prompt', prompt: 'hi' },
        },
        agent: { mode: 'code', model: FULL_MODEL },
        workspace: { sandboxId: 'ses-0123456789abcdef', sandboxProvider: 'cloudflare' },
      },
      env: {} as Env,
      attachments: [],
      agent: { mode: 'code', model: FULL_MODEL },
    });

    expect(input.metadata.agent?.model).toBe(FULL_MODEL);
    expect(input.message.agent.model).toBe('fake-deterministic');
  });
});

describe('buildControlPlaneSandboxSelection AWS size', () => {
  function metadataFor(allocation: 'aws-ec2-8g' | 'aws-ec2-8g-4vcpu' | 'aws-ec2-16g') {
    return {
      workspace: {
        sandboxProvider: 'aws-ec2',
        sandboxAllocation: allocation,
        sandboxProviderBinding: {
          kind: 'aws-ec2',
          source: { kind: 'byoc', userId: 'user-1', credentialId: 'cred-1' },
        },
      },
    } as unknown as SessionMetadata;
  }

  const selection = (allocation: 'aws-ec2-8g' | 'aws-ec2-8g-4vcpu' | 'aws-ec2-16g') =>
    buildControlPlaneSandboxSelection(metadataFor(allocation), {} as Env, 'sbx-test' as never);

  it('omits the legacy template default so a stored selection and a retry agree', () => {
    expect(selection('aws-ec2-8g').configuration).toEqual({ provider: 'aws-ec2' });
  });

  it('pins a non-default size', () => {
    expect(selection('aws-ec2-8g-4vcpu').configuration).toEqual({
      provider: 'aws-ec2',
      instanceType: 'c7i.xlarge',
    });
    expect(selection('aws-ec2-16g').configuration).toEqual({
      provider: 'aws-ec2',
      instanceType: 'm7i.xlarge',
    });
  });
});
