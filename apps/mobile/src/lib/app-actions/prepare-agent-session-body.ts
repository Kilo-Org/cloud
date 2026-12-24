// The retry fingerprints and `prepareSession` bodies for one prepare intent.
// Kept apart from the prepare lifecycle so the auth-fenced core stays readable.

import { generateMessageId } from '@kilocode/cloud-agent-sdk/message-id';

import { type AgentMode } from '@/components/agents/mode-normalize';
import {
  getSelectedBranchOverride,
  type NewSessionRepository,
} from '@/components/agents/new-session-repository-state';
import {
  type PrepareSessionRepositoryFields,
  resolveRepoFingerprint,
  setRepositoryField,
} from '@/components/agents/prepare-session-repository';
import { type AgentAttachmentWire } from '@/lib/agent-attachments/use-agent-attachment-upload';
import { type PrepareAgentSessionInput } from './prepare-agent-session';

/**
 * The `prepareSession` body fields both variants share. The repository fields
 * come from the shared module, so exactly one of them matches the selected row
 * and the schema refines that; the create path may add `upstreamBranch`.
 */
type PrepareSessionSharedFields = PrepareSessionRepositoryFields & {
  mode: AgentMode;
  model: string;
  variant: string | undefined;
  autoCommit: boolean;
  autoInitiate: true;
  operationKey: string;
  upstreamBranch?: string;
  profileId?: string;
  requestedEnvironment?: { id: string };
  requireEnvironmentChoice?: true;
  envVars?: Record<string, string>;
  setupCommands?: string[];
  attachments?: AgentAttachmentWire;
};

/**
 * The `prepareSession` body. The schema's clone variant forbids `prompt` and
 * `initialMessageId` (`z.undefined()`), so the two intents are a discriminated
 * union here too — a loose optional `prompt` would not be assignable.
 */
type PrepareSessionBody =
  | (PrepareSessionSharedFields & { prompt: string; initialMessageId: string })
  | (PrepareSessionSharedFields & { cloneFromKiloSessionId: string; cloneUpToMessageId?: string });

/**
 * The retry fingerprint of an intent. Kept byte-identical to the shape the
 * deployed app persisted, so a relaunch reuses an existing safe-retry row
 * instead of minting a duplicate session.
 */
export function intentFingerprint(input: PrepareAgentSessionInput): string {
  if (input.kind === 'continue') {
    return JSON.stringify({
      cloneFromKiloSessionId: input.cloneFromKiloSessionId,
      repo: resolveRepoFingerprint(input.repository ?? null),
      model: input.model,
      variant: variantOrUndefined(input.variant),
      mode: input.mode,
      organizationId: input.organizationId ?? null,
      // Present only for a fork, so a full Continue keeps its stored fingerprint
      // while a different cut is a different intent.
      ...(input.cloneUpToMessageId ? { cloneUpToMessageId: input.cloneUpToMessageId } : {}),
    });
  }
  return newIntentFingerprint(input, resolveRepoFingerprint(input.repository ?? null));
}

/**
 * The pre-fix fingerprint of a new-session intent, which stored the bare
 * `fullName` as `repo`. Only GitHub intents have a legacy form; a GitLab or
 * Bitbucket intent never looks one up.
 */
export function legacyIntentFingerprint(
  input: Extract<PrepareAgentSessionInput, { kind: 'new' }>
): string | null {
  const repository = input.repository ?? null;
  if (repository?.platform !== 'github') {
    return null;
  }
  return newIntentFingerprint(input, repository.fullName);
}

/** The stored shape of a new-session fingerprint, with the given repo identity. */
function newIntentFingerprint(
  input: Extract<PrepareAgentSessionInput, { kind: 'new' }>,
  repo: ReturnType<typeof resolveRepoFingerprint> | string
): string {
  // The inline overrides are part of the intent only when present, so a session
  // with no manual config keeps the exact fingerprint the deployed app stored
  // (a relaunch reuses its safe-retry key instead of minting a duplicate).
  const inlineOverrides =
    input.envVars !== undefined && Object.keys(input.envVars).length > 0
      ? { envVars: input.envVars }
      : {};
  const setupCommands =
    input.setupCommands !== undefined && input.setupCommands.length > 0
      ? { setupCommands: input.setupCommands }
      : {};
  // A different environment is a different intent: a retry after changing the
  // pick must not replay the previous create's dedupe key. Appended, so an
  // intent without one keeps the exact stored fingerprint.
  const environment =
    input.requestedEnvironment !== undefined
      ? { environmentId: input.requestedEnvironment.id }
      : {};
  return JSON.stringify({
    prompt: input.prompt,
    mode: input.mode,
    model: input.model,
    variant: variantOrUndefined(input.variant),
    repo,
    autoCommit: input.autoCommit ?? false,
    organizationId: input.organizationId ?? null,
    profileId: input.profileId ?? null,
    attachments: input.attachments ?? null,
    ...inlineOverrides,
    ...setupCommands,
    ...environment,
  });
}

/** The model's selected effort, or undefined when the model has no variants. */
function variantOrUndefined(variant: string | undefined): string | undefined {
  if (variant === undefined || variant.length === 0) {
    return undefined;
  }
  return variant;
}

/** Assemble the create body for one intent. */
export function prepareSessionBody(
  input: PrepareAgentSessionInput,
  operationKey: string
): PrepareSessionBody {
  if (input.kind === 'continue') {
    // The clone-only prepare schema forbids `prompt` and `initialMessageId`;
    // the clone carries no synthetic turn.
    const body: PrepareSessionBody = {
      mode: input.mode,
      model: input.model,
      variant: variantOrUndefined(input.variant),
      autoCommit: false,
      autoInitiate: true,
      operationKey,
      cloneFromKiloSessionId: input.cloneFromKiloSessionId,
      ...(input.cloneUpToMessageId ? { cloneUpToMessageId: input.cloneUpToMessageId } : {}),
    };
    // The clone variant has no branch: the Continue control clones a session,
    // not a checkout, so no `upstreamBranch` is written.
    setRepositoryField(body, input.repository ?? null);
    return body;
  }
  const body: PrepareSessionBody = {
    prompt: input.prompt,
    initialMessageId: input.initialMessageId ?? generateMessageId(),
    mode: input.mode,
    model: input.model,
    variant: variantOrUndefined(input.variant),
    autoCommit: input.autoCommit ?? false,
    autoInitiate: true,
    operationKey,
  };
  // Carry the branch only when the shared writer actually wrote a repository
  // field, so a Bitbucket row missing its uuids sends neither field nor branch.
  if (setRepositoryField(body, input.repository ?? null)) {
    setUpstreamBranch(body, input.repository ?? null);
  }
  if (input.profileId) {
    body.profileId = input.profileId;
  }
  // The environment the picker chose, and the picker's own admission that a
  // repository with several environments and no choice must fail the start:
  // only the form that shows a picker sends the latter.
  if (input.requestedEnvironment) {
    body.requestedEnvironment = input.requestedEnvironment;
  }
  if (input.requireEnvironmentChoice) {
    body.requireEnvironmentChoice = true;
  }
  // Inline overrides the server layers over the resolved profile. Omitted when
  // empty so the body is byte-identical to what the deployed app sent before
  // the advanced config carried manual values.
  if (input.envVars !== undefined && Object.keys(input.envVars).length > 0) {
    body.envVars = input.envVars;
  }
  if (input.setupCommands !== undefined && input.setupCommands.length > 0) {
    body.setupCommands = input.setupCommands;
  }
  if (input.attachments) {
    body.attachments = input.attachments;
  }
  return body;
}

/**
 * Carry the branch only when a repository field was written for it. The clone
 * variant has no branch: the Continue control clones a session, not a
 * checkout. Deliberately absent from the retry fingerprint: the retry key
 * stays repository-scoped, and changing the branch must not fork it.
 */
function setUpstreamBranch(
  body: PrepareSessionSharedFields,
  repository: NewSessionRepository | null
): void {
  if (repository === null) {
    return;
  }
  const branch = getSelectedBranchOverride(repository);
  if (branch !== null) {
    body.upstreamBranch = branch;
  }
}
