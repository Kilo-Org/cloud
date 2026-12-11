import { byocVercelOwnerFields, VERCEL_BYOC_REQUIRED_MESSAGE } from '../byoc/vercel-owner.js';
/**
 * Worker-side projections from the public grouped create/send inputs onto the
 * control-plane V2 Durable Object RPCs.
 *
 * The Worker owns sandbox selection and materializes the canonical prompt
 * payload (plan H2, `docs/control-plane.md` §5); the DO records what it is
 * given rather than re-deriving it. This module is the single place those
 * projections live, so the handler boundary never spreads V2 protocol fields
 * across call sites.
 */
import {
  getAwsEc2AllocationInstanceType,
  getSandboxAllocationInstance,
  getSandboxAllocationResources,
} from '@kilocode/worker-utils/sandbox-allocation';
import { AWS_EC2_INSTANCE_TYPE } from '@kilocode/worker-utils/aws-ec2';
import type { ControlPlanePromptPayload } from '../shared/control-plane-protocol.js';
import type { ControlPlaneSandboxSelection } from '../control-plane/session/sandbox-selection.js';
import type {
  AcceptedExecutionTurn,
  ExecutionTurnSubmission,
  SessionFinalization,
} from '../execution/types.js';
import type { SessionMetadata } from '../persistence/session-metadata.js';
import type { Env, SandboxId } from '../types.js';
import type { SessionId } from '../types/ids.js';
import { buildSandboxBillingInput } from '../container-usage-context.js';
import { buildSignedPromptAttachments } from '../execution/attachment-prompt-parts.js';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { dispatchedKilocodeModelId } from '../persistence/model-utils.js';
import { CODE_REVIEW_CONTAINERS_INSTANCE } from '../sandbox-containers/instance-size.js';
import { createMessageId } from './message-id.js';
import { isMappedAgentMode } from '../shared/agent-modes.js';
import { logger } from '../logger.js';
import {
  buildSessionMetadataFromRegistration,
  type GroupedRegisterSessionInput,
} from './session-registration-metadata.js';

/** Materialized prompt attachment (`buildSignedPromptAttachments` output). */
export type MaterializedPromptAttachment = {
  filename: string;
  signedUrl: string;
  localPath: string;
  mime: string;
};

export class ControlPlaneRegistrationError extends Error {
  constructor(readonly detail: string) {
    super(detail);
    this.name = 'ControlPlaneRegistrationError';
  }
}

/** A control-plane message could not be projected from the public input. */
export class ControlPlaneMessageInputError extends Error {
  constructor(readonly detail: string) {
    super(detail);
    this.name = 'ControlPlaneMessageInputError';
  }
}

/**
 * Builds the V2 prompt payload for a submitted turn: resolves the effective
 * agent (override over the registered defaults) and materializes attachments,
 * so every control-plane send path (queue, facade, answers) admits the same
 * fully-resolved intent.
 */
export async function buildControlPlaneMessagePayload(input: {
  env: Env;
  /** The invocation's context, for a secret read's bundle revalidation. */
  ctx?: SecretsExecutionContext;
  userId: string;
  sessionId: SessionId;
  metadata: SessionMetadata;
  turn: ExecutionTurnSubmission | AcceptedExecutionTurn;
  finalization?: SessionFinalization;
  agentOverride?: { mode?: string; model?: string; variant?: string };
  messageId?: string;
}): Promise<ControlPlanePromptPayload> {
  const messageId =
    input.messageId ?? ('id' in input.turn ? input.turn.id : undefined) ?? createMessageId();
  const attachments =
    input.turn.type === 'prompt'
      ? await buildSignedPromptAttachments({
          env: input.env,
          ctx: input.ctx,
          userId: input.userId,
          sessionId: input.sessionId,
          attachments: input.turn.attachments,
          createdOnPlatform: input.metadata.identity.createdOnPlatform,
        })
      : [];
  const mode = input.agentOverride?.mode ?? input.metadata.agent?.mode;
  const modelOverride = input.agentOverride?.model;
  const model = modelOverride ?? input.metadata.agent?.model;
  if (mode === undefined || (input.turn.type === 'prompt' && model === undefined)) {
    throw new ControlPlaneMessageInputError('Session is missing a valid agent selection');
  }
  // `custom` mode runs the session's own appended system prompt, so it is only
  // valid on a session created in it: that create is what proved the prompt
  // exists, and a message cannot add one. Repeating the stored mode is the
  // normal case — a client that resumes the session sends the mode it stored.
  if (mode === 'custom' && input.metadata.agent?.mode !== 'custom') {
    throw new ControlPlaneMessageInputError('Custom mode requires a system prompt on the session');
  }
  // Variants are model-specific. Only inherit the stored variant when the turn
  // keeps the stored model; an override that switches models must not pair the
  // new model with a variant meant for the old one.
  const keepsStoredModel =
    modelOverride === undefined ||
    dispatchedKilocodeModelId(modelOverride) ===
      dispatchedKilocodeModelId(input.metadata.agent?.model);
  const variant =
    input.agentOverride?.variant ?? (keepsStoredModel ? input.metadata.agent?.variant : undefined);
  // The automatic git defaults are recorded at creation and apply to every
  // later turn of that session. A turn that names a value still wins, so a
  // client can opt out of auto-commit or auto-push for one message.
  const storedFinalization = input.metadata.finalization;
  const finalization = {
    autoCommit: input.finalization?.autoCommit ?? storedFinalization?.autoCommit,
    autoPush: input.finalization?.autoPush ?? storedFinalization?.autoPush,
    condenseOnComplete: input.finalization?.condenseOnComplete,
  };
  return buildControlPlanePromptPayload({
    messageId,
    turn: input.turn,
    attachments,
    finalization:
      finalization.autoCommit === undefined &&
      finalization.autoPush === undefined &&
      finalization.condenseOnComplete === undefined
        ? undefined
        : finalization,
    agent: {
      mode,
      ...(model === undefined ? {} : { model }),
      ...(variant === undefined ? {} : { variant }),
    },
  });
}

/**
 * Builds the V2 prompt payload from a submitted or canonical turn. `agent` is
 * resolved by the caller (override merged over registered defaults) because the
 * V2 protocol admits fully-resolved selections only. The wrapper-facing
 * `agent.model` is the dispatched id (provider prefix stripped, exactly as the
 * legacy `dispatchedKilocodeModelId` does for prompt/command/compact); the full
 * id stays in stored metadata and preflight. The payload is validated by the
 * DO's strict schema; the cast only bridges the schema's non-discriminated
 * union to its inferred type.
 */
export function buildControlPlanePromptPayload(input: {
  messageId: string;
  turn: ExecutionTurnSubmission | AcceptedExecutionTurn;
  attachments: MaterializedPromptAttachment[];
  finalization?: SessionFinalization;
  agent: { mode: string; model?: string; variant?: string };
}): ControlPlanePromptPayload {
  const turn =
    input.turn.type === 'prompt'
      ? { type: 'prompt' as const, prompt: input.turn.prompt }
      : {
          type: 'command' as const,
          command: input.turn.command,
          arguments: input.turn.arguments,
        };
  const dispatchedModel = dispatchedKilocodeModelId(input.agent.model);
  // Keep the mode the caller selected. The v2 harness maps the agent-less
  // `custom` mode to Code; a v1 session still receives the original slug, where
  // a repository agent named `custom` can run.
  if (isMappedAgentMode(input.agent.mode)) {
    logger
      .withFields({
        logTag: 'cloud_agent_mode_mapped',
        mode: input.agent.mode,
      })
      .info('Cloud Agent custom mode selected');
  }
  return {
    messageId: input.messageId,
    ...(input.attachments.length > 0 ? { attachments: input.attachments } : {}),
    ...(input.finalization
      ? {
          finalization: {
            ...(input.finalization.autoCommit === undefined
              ? {}
              : { autoCommit: input.finalization.autoCommit }),
            ...(input.finalization.autoPush === undefined
              ? {}
              : { autoPush: input.finalization.autoPush }),
            ...(input.finalization.condenseOnComplete === undefined
              ? {}
              : { condenseOnComplete: input.finalization.condenseOnComplete }),
          },
        }
      : {}),
    turn,
    agent: {
      mode: input.agent.mode,
      ...(dispatchedModel === undefined ? {} : { model: dispatchedModel }),
      ...(input.agent.variant === undefined ? {} : { variant: input.agent.variant }),
    },
  } as ControlPlanePromptPayload;
}

/**
 * The provider pin for a registered session. Derives the selection from the
 * already-chosen metadata, exactly as the legacy DO did at sandbox creation:
 * the provider names the adapter, the allocation names its configuration, and
 * billing attribution is always present so enforcement is not silently skipped.
 */
export function buildControlPlaneSandboxSelection(
  metadata: SessionMetadata,
  _env: Env,
  sandboxId: SandboxId
): ControlPlaneSandboxSelection {
  const provider = metadata.workspace?.sandboxProvider ?? 'cloudflare';
  const allocation = metadata.workspace?.sandboxAllocation;
  const sandboxKind = metadata.workspace?.sandboxKind;
  const binding = metadata.workspace?.sandboxProviderBinding;
  const byoc =
    binding && 'source' in binding && binding.source.kind === 'byoc'
      ? { ...byocVercelOwnerFields(binding.source), credentialId: binding.source.credentialId }
      : undefined;
  const egress = {
    ...(metadata.workspace?.egressMode === undefined
      ? {}
      : { egressMode: metadata.workspace.egressMode }),
    ...(metadata.workspace?.egressAllowlist === undefined
      ? {}
      : { egressAllowlist: metadata.workspace.egressAllowlist }),
    ...(metadata.workspace?.egressAudit === undefined
      ? {}
      : { egressAudit: metadata.workspace.egressAudit }),
  };
  if (provider === 'vercel') {
    if (!byoc) throw new ControlPlaneRegistrationError(VERCEL_BYOC_REQUIRED_MESSAGE);
    const resources = getSandboxAllocationResources(allocation ?? 'vercel-small');
    return {
      provider,
      configuration: resources === undefined ? { provider } : { provider, resources },
      byoc,
      ...(sandboxKind ? { sandboxKind } : {}),
      ...egress,
    };
  }
  if (provider === 'aws-ec2') {
    if (!byoc) throw new ControlPlaneRegistrationError('AWS requires a customer connection');
    const instanceType = getAwsEc2AllocationInstanceType(allocation);
    // The legacy size is the launch template default. Omitting it keeps a stored
    // selection and a retry after a rolling deploy on the same registration intent.
    return {
      provider,
      configuration:
        instanceType === undefined || instanceType === AWS_EC2_INSTANCE_TYPE
          ? { provider }
          : { provider, instanceType },
      byoc,
      ...(sandboxKind ? { sandboxKind } : {}),
      ...egress,
    };
  }
  const billing = buildSandboxBillingInput(metadata, sandboxId);
  const pinned = {
    billing,
    ...(sandboxKind ? { sandboxKind } : {}),
    ...egress,
  };
  switch (provider) {
    case 'cloudflare-containers': {
      const instance =
        sandboxKind === 'code-review'
          ? CODE_REVIEW_CONTAINERS_INSTANCE
          : getSandboxAllocationInstance(allocation);
      return {
        provider,
        configuration: instance === undefined ? { provider } : { provider, instance },
        ...pinned,
      };
    }
    case 'cloudflare':
      return { provider, configuration: { provider }, ...pinned };
    default: {
      const exhaustive: never = provider;
      throw new ControlPlaneRegistrationError(`Unsupported sandbox provider ${String(exhaustive)}`);
    }
  }
}

async function buildMetadata(
  command: GroupedRegisterSessionInput
): Promise<{ metadata: SessionMetadata; sandboxId: SandboxId }> {
  const built = await buildSessionMetadataFromRegistration(command);
  if (!built.ok) {
    throw new ControlPlaneRegistrationError(built.error);
  }
  const sandboxId = built.metadata.workspace?.sandboxId;
  if (sandboxId === undefined || sandboxId.length === 0) {
    throw new ControlPlaneRegistrationError('Session metadata requires a sandboxId');
  }
  return { metadata: built.metadata, sandboxId: sandboxId };
}

/**
 * The V2 `createSessionWithInitialAdmission` input. `command.message` carries
 * the canonical initial turn built by `buildSessionRegistrationCommand`; the
 * Worker materializes its attachments before the RPC because the DO does not
 * read R2.
 */
export async function buildControlPlaneCreateInput(input: {
  command: GroupedRegisterSessionInput;
  env: Env;
  attachments: MaterializedPromptAttachment[];
  agent: { mode: string; model?: string; variant?: string };
}): Promise<{
  metadata: SessionMetadata;
  message: ControlPlanePromptPayload;
  sandboxSelection: ControlPlaneSandboxSelection;
  runtimeAuthorizationSeal?: string;
}> {
  const { metadata, sandboxId } = await buildMetadata(input.command);
  const message = input.command.message;
  const initialMessageId = message?.initialMessageId ?? message?.turn.id ?? undefined;
  if (message === undefined || initialMessageId === undefined) {
    throw new ControlPlaneRegistrationError('Initial admission requires an initial turn');
  }
  return {
    metadata,
    message: buildControlPlanePromptPayload({
      messageId: initialMessageId,
      turn: message.turn,
      attachments: input.attachments,
      finalization: input.command.finalization,
      agent: input.agent,
    }),
    sandboxSelection: buildControlPlaneSandboxSelection(metadata, input.env, sandboxId),
    ...(input.command.runtimeAuthorizationSeal === undefined
      ? {}
      : { runtimeAuthorizationSeal: input.command.runtimeAuthorizationSeal }),
  };
}

/** The V2 `registerSessionFromMetadata` input (clone-only / lazy preparation). */
export async function buildControlPlaneRegisterInput(input: {
  command: GroupedRegisterSessionInput;
  env: Env;
}): Promise<{
  metadata: SessionMetadata;
  sandboxSelection: ControlPlaneSandboxSelection;
  runtimeAuthorizationSeal?: string;
}> {
  const { metadata, sandboxId } = await buildMetadata(input.command);
  return {
    metadata,
    sandboxSelection: buildControlPlaneSandboxSelection(metadata, input.env, sandboxId),
    ...(input.command.runtimeAuthorizationSeal === undefined
      ? {}
      : { runtimeAuthorizationSeal: input.command.runtimeAuthorizationSeal }),
  };
}
