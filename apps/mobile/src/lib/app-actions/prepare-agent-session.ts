/* eslint-disable max-lines -- the shared prepare core keeps the retry fingerprint, safe-retry persistence, request dispatch, and caller transition accounting together. */
// The React-free core of the two in-app create controls: the new-session form
// (`useNewSessionCreator`) and the Continue clone (`useContinueCloudCreate`).
//
// It owns the retry fingerprint, the hoisted/persisted operation key, the
// safe-retry row written before the mutate, the `prepareSession` call, and the
// key/row cleanup on settle. The callers keep every UI concern (spinner,
// toasts, haptics, navigation) and hand in their hook-owned pieces.
//
// `start-agent.ts` reuses the same core for the OS-surface action path, so a
// session an action starts is the same session the form would start.

import { generateMessageId } from '@kilocode/cloud-agent-sdk/message-id';
import { type CloudAgentWorktreeId } from '@kilocode/session-ingest-contracts';

import { type AgentMode } from '@/components/agents/mode-normalize';
import { cloudPrepareFailureMessage } from '@/components/agents/cloud-prepare-error-display';
import { isCloudPrepareRetryableError } from '@/components/agents/mobile-session-manager';
import {
  getSelectedBranchOverride,
  type NewSessionRepository,
} from '@/components/agents/new-session-repository-state';
import {
  type PrepareSessionRepositoryFields,
  resolveRepoFingerprint,
  setRepositoryField,
} from '@/components/agents/prepare-session-repository';
import { i18n } from '@/i18n';
import { type AgentAttachmentWire } from '@/lib/agent-attachments/use-agent-attachment-upload';
import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { isSignOutActive } from '@/lib/auth/sign-out-state';
import { isTrialExpiredRefusal } from '@/lib/server-error-copy';
import { trpcClient } from '@/lib/trpc';

/**
 * One intent to prepare: the new-session form's draft, or the Continue
 * control's clone. `organizationId` scopes the create to the screen's
 * organization; an OS-surface run never carries one.
 */
export type PrepareAgentSessionInput =
  | {
      kind: 'new';
      prompt: string;
      /** Omitted, a fresh message id is generated for the create body. */
      initialMessageId?: string;
      repository?: NewSessionRepository | null;
      mode: AgentMode;
      model: string;
      variant?: string;
      profileId?: string | null;
      /**
       * The cloud environment the form's picker chose. Omitted, the server
       * resolves the repository's single match; with none there, the session
       * runs without one.
       */
      requestedEnvironment?: { id: string };
      /**
       * Set by the form's environment picker. A repository with several
       * environments and no choice then fails the start and names them, as the
       * web form does, instead of silently running without one.
       */
      requireEnvironmentChoice?: true;
      /** Manual env vars layered over the profile; omitted from the body when empty. */
      envVars?: Record<string, string>;
      /** Manual setup commands layered over the profile; omitted from the body when empty. */
      setupCommands?: string[];
      /** Commit and push the agent's changes (true) or leave them uncommitted. */
      autoCommit?: boolean;
      attachments?: AgentAttachmentWire;
      organizationId?: string;
      /**
       * A recent personal workspace branch to stack this session on. The
       * server derives the repository, platform and integration from the parent
       * worktree, so the create body carries neither repository fields nor
       * `upstreamBranch`.
       */
      stackedWorkspace?: { worktreeId: CloudAgentWorktreeId; baseBranch: string };
    }
  | {
      kind: 'continue';
      cloneFromKiloSessionId: string;
      /** Inclusive fork cut ("Fork from here"); absent clones the whole session. */
      cloneUpToMessageId?: string;
      repository?: NewSessionRepository | null;
      mode: AgentMode;
      model: string;
      variant?: string;
      organizationId?: string;
    };

/** A safe-retry row, matching `OutboxRowInput` in `use-mutation-outbox`. */
type SafeRetryRowInput = {
  operationKey: string;
  fingerprint: string;
  input: unknown;
};

/** The caller-owned pieces `prepareAgentSession` needs. */
export type PrepareAgentSessionDeps = {
  /** One key per submit intent; the in-app creators hoist it, the action path mints it. */
  getKey: (fingerprint: string) => string;
  /** Ends the current intent so the next submit mints a fresh key. */
  rotateKey: () => void;
  getStoredOperationKey: (fingerprint: string) => string | null;
  /**
   * Persists the safe-retry row and resolves the row's own `operationKey`
   * (preserving a stored key when a concurrent writer already won).
   */
  writeSafeRetry: (row: SafeRetryRowInput) => Promise<string>;
  removeOutboxRow: (fingerprint: string) => Promise<boolean>;
  /**
   * Resolves after the launch load settled. `false` means the stored rows
   * could not be read, and the intent must refuse rather than mint a key over
   * a row whose POST the server may already have accepted.
   */
  whenLoaded: () => Promise<boolean>;
  /** Post-success cache invalidation; the in-app callers own their query client. */
  invalidate?: () => Promise<void>;
  /**
   * Re-checked after the safe-retry row is persisted and immediately before
   * the `prepareSession` mutate, while the request is still unsent. `true`
   * abandons the intent: the caller's editable draft changed after the
   * snapshot was taken, so the request must not create a session from stale
   * text. The row and key stay as a retryable refusal leaves them. Only the
   * new-session form supplies this — its composer stays editable while a
   * create is in flight; the OS action path and the Continue clone cannot
   * change under the call and omit it.
   */
  shouldAbort?: () => boolean;
  /**
   * Whether this caller's reader may change the organization's plan. Prepare is
   * headless and cannot read a role, and only the trial refusal's sentence
   * depends on one (`cloudPrepareFailureMessage`), so a caller whose toast can
   * offer the billing step passes the same read it offers the step from. Every
   * other caller leaves the default: the copy then names the person who can
   * change the plan, which is true for a reader the step would refuse.
   */
  canManageBilling?: boolean;
  /**
   * The auth epoch the caller captured before it started resolving this
   * intent. Omitted, the prepare captures the current epoch itself. A changed
   * epoch or an active sign-out aborts the intent silently while preserving
   * the operation key and safe-retry row a retry needs to dedupe.
   */
  authEpoch?: number;
};

/**
 * What a prepare did. `outbox-unreadable` is its own reason (not a prepare
 * rejection) because the callers' failure feedback differs: the in-app form
 * toasts its own "could not read pending sessions" and never offers the
 * server's message, while the action path reports a retryable start failure.
 * `aborted` is not a failure at all: the caller's `shouldAbort` predicate
 * cancelled the intent, or the auth epoch changed / sign-out became active
 * for the intent's account. Any caller can receive it, with or without
 * supplying `shouldAbort`, and it can arrive after `prepareSession` was
 * dispatched or even accepted a session; the operation key and safe-retry
 * row are left intact so a later retry dedupes against the same session.
 * There is no rejection to report and `message` is empty — the caller stays
 * silent and keeps the draft.
 *
 * `trialRefusal` says the organization subscription gate refused the create,
 * so a caller whose toast can carry the plan step offers it to the role that
 * can take it; every other reason is false.
 */
export type PrepareAgentSessionOutcome =
  | { ok: true; sessionId: string }
  | {
      ok: false;
      reason: 'outbox-unreadable' | 'prepare-failed' | 'aborted';
      retryable: boolean;
      message: string;
      /** Whether this rejection is the organization trial refusal. */
      trialRefusal: boolean;
      /**
       * The prepare rejection, when it was an `Error`. A caller that
       * classifies rejections itself (the Continue route) rethrows it, so its
       * retryable/terminal split and copy stay what they were before the
       * shared core owned the call.
       */
      error?: Error;
    };

/**
 * Prepare one session: reuse or mint the intent's `operationKey`, persist the
 * safe-retry row before the mutate, and settle the key and the row on the
 * result. Never throws — a rejection is classified with
 * `isCloudPrepareRetryableError` and returned.
 */
export async function prepareAgentSession(
  input: PrepareAgentSessionInput,
  deps: PrepareAgentSessionDeps
): Promise<PrepareAgentSessionOutcome> {
  const authEpoch = deps.authEpoch ?? currentAuthEpoch();
  const isStale = (): boolean => !isCurrentAuthEpoch(authEpoch) || isSignOutActive();
  const aborted = (): PrepareAgentSessionOutcome => ({
    ok: false,
    reason: 'aborted',
    retryable: false,
    message: '',
    trialRefusal: false,
  });

  if (isStale()) {
    return aborted();
  }
  const fingerprint = intentFingerprint(input);
  // Gate on the outbox load first: a prepare that races the launch load would
  // read empty rows and mint a duplicate. A failed read reads as no stored
  // rows, so refuse instead of minting a fresh key over a row whose POST the
  // server may already have accepted.
  let loaded = false;
  try {
    loaded = await deps.whenLoaded();
  } catch (error) {
    // A load rejected after the account changed is stale work, not a failure
    // the old account should surface. Same-account rejections still propagate.
    if (isStale()) {
      return aborted();
    }
    throw error;
  }
  if (isStale()) {
    return aborted();
  }
  if (!loaded) {
    return {
      ok: false,
      reason: 'outbox-unreadable',
      retryable: false,
      message: i18n.t('agentChat.newSession.couldNotReadPendingSessions'),
      trialRefusal: false,
    };
  }
  // Reuse a stored safe-retry key for this fingerprint on relaunch; mint a
  // fresh key only when no stored row exists. A stored row must never be
  // replaced by a new in-memory key.
  let operationKey = deps.getStoredOperationKey(fingerprint);
  // Pre-fix safe-retry rows persisted the bare `fullName` as `repo`. A GitHub
  // `owner/repo` is inherently a single-provider identity, so only GitHub
  // intents fall back to the legacy bare-name lookup: two same-named
  // GitLab/Bitbucket rows must never share the stale retry key.
  let legacyRowToDrop: string | null = null;
  if (input.kind === 'new') {
    const legacyFingerprint = legacyIntentFingerprint(input);
    if (operationKey === null && legacyFingerprint !== null) {
      operationKey = deps.getStoredOperationKey(legacyFingerprint);
      if (operationKey !== null) {
        legacyRowToDrop = legacyFingerprint;
      }
    }
  }
  operationKey ??= deps.getKey(fingerprint);

  const body = prepareSessionBody(input, operationKey);
  try {
    // Persist the safe-retry row BEFORE the mutate so a crash mid-flight
    // reuses the same key on relaunch instead of minting a duplicate. The
    // consumed legacy row migrates to the scoped fingerprint only after the
    // scoped row exists: a crash between the two writes would otherwise lose
    // the key and mint a duplicate session on relaunch.
    if (isStale()) {
      return aborted();
    }
    const persistedKey = await deps.writeSafeRetry({ operationKey, fingerprint, input: body });
    if (isStale()) {
      return aborted();
    }
    if (persistedKey !== operationKey) {
      // A concurrent writer committed this fingerprint first, so storage owns
      // its key. Dispatch with that key and re-persist the body carrying it so
      // a replay matches the request that was actually sent.
      operationKey = persistedKey;
      body.operationKey = operationKey;
      await deps.writeSafeRetry({ operationKey, fingerprint, input: body });
      if (isStale()) {
        return aborted();
      }
    }
    if (legacyRowToDrop !== null) {
      await deps.removeOutboxRow(legacyRowToDrop);
      if (isStale()) {
        return aborted();
      }
    }

    // The in-app form's composer keeps taking edits while a create is in
    // flight (locking a focused Android input would drop the IME and collapse
    // the pinned footer), so the draft can change after the snapshot the
    // caller took. Re-check the caller's predicate here, with the request
    // still unsent: an edit is a request for different text, so abandon the
    // intent without dispatching. The caller keeps the edited draft for the
    // next Start. The safe-retry row and key are left exactly as a retryable
    // refusal leaves them — nothing reached the server, and a relaunch that
    // still holds a row from an earlier same-intent attempt must keep its
    // dedupe key.
    if (deps.shouldAbort?.() === true) {
      return aborted();
    }
    // The intent belongs to the account that started it: once the epoch moves
    // or sign-out becomes active, never send its body under the new account.
    if (isStale()) {
      return aborted();
    }

    const result = input.organizationId
      ? await trpcClient.organizations.cloudAgentNext.prepareSession.mutate({
          ...body,
          organizationId: input.organizationId,
        })
      : await trpcClient.cloudAgentNext.prepareSession.mutate(body);
    if (isStale()) {
      return aborted();
    }

    // The session exists from here on, so no post-success work may report the
    // create as failed. Refresh the caller's caches first, while the intent's
    // key and safe-retry row are still intact: if the account changes during
    // the refresh, aborting here leaves the dedupe state for the next attempt.
    // A post-success invalidation failure is cosmetic and must not report the
    // create as failed or invite a duplicate retry.
    try {
      await deps.invalidate?.();
    } catch {
      // Cosmetic; the caller still signals success.
    }
    if (isStale()) {
      return aborted();
    }

    // Rotate before the cleanup so a cleanup failure cannot keep the successful
    // key for a retry; the local outbox delete is best-effort. A row left
    // behind is harmless: a relaunch reuses its stored operation key, and the
    // server dedupes that key to this same session. Cleanup runs only after the
    // last staleness check, so an auth transition during it cannot turn the
    // succeeded create into an abort whose dedupe state is already erased.
    try {
      deps.rotateKey();
      await deps.removeOutboxRow(fingerprint);
    } catch {
      // Cosmetic; the caller still signals success.
    }
    return { ok: true, sessionId: result.kiloSessionId };
  } catch (error) {
    if (isStale()) {
      return aborted();
    }
    const retryable = isCloudPrepareRetryableError(error);
    // The refusal's sentence follows the reader the caller resolved; the flag
    // travels with it so the caller's toast can add the plan step the copy
    // promises.
    const message = cloudPrepareFailureMessage(error, deps.canManageBilling ?? false);
    // A typed terminal rejection ends the intent; a retryable one keeps the key.
    if (!retryable) {
      // The handler must never reject: a cleanup failure here cannot change
      // the classified create failure it is reporting.
      try {
        deps.rotateKey();
        await deps.removeOutboxRow(fingerprint);
      } catch {
        // The intent is already over; the rejection changes nothing it reports.
      }
    }
    return {
      ok: false,
      reason: 'prepare-failed',
      retryable,
      message,
      trialRefusal: isTrialExpiredRefusal(error),
      ...(error instanceof Error ? { error } : {}),
    };
  }
}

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
  stackOnWorktreeId?: CloudAgentWorktreeId;
  baseBranch?: string;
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
function intentFingerprint(input: PrepareAgentSessionInput): string {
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
  // A stacked intent's repository comes from the parent worktree, so its
  // fingerprint carries no repository identity and cannot collide with a
  // non-stacked create of the same selected row.
  return newIntentFingerprint(
    input,
    input.stackedWorkspace ? null : resolveRepoFingerprint(input.repository ?? null)
  );
}

/**
 * The pre-fix fingerprint of a new-session intent, which stored the bare
 * `fullName` as `repo`. Only GitHub intents have a legacy form; a GitLab or
 * Bitbucket intent never looks one up.
 */
function legacyIntentFingerprint(
  input: Extract<PrepareAgentSessionInput, { kind: 'new' }>
): string | null {
  if (input.stackedWorkspace) {
    return null;
  }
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
  // A stacked workspace is part of the intent only when present, so every
  // non-stacked fingerprint stays byte-identical to the stored shape.
  const stackedWorkspace = input.stackedWorkspace
    ? {
        stackOnWorktreeId: input.stackedWorkspace.worktreeId,
        baseBranch: input.stackedWorkspace.baseBranch,
      }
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
    ...stackedWorkspace,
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
function prepareSessionBody(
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
  if (input.stackedWorkspace) {
    // A stacked create derives its repository, platform and integration from
    // the parent worktree; the server rejects repository fields or an
    // `upstreamBranch` beside `stackOnWorktreeId`, so none are written.
    body.stackOnWorktreeId = input.stackedWorkspace.worktreeId;
    body.baseBranch = input.stackedWorkspace.baseBranch;
  } else if (setRepositoryField(body, input.repository ?? null)) {
    // Carry the branch only when the shared writer actually wrote a repository
    // field, so a Bitbucket row missing its uuids sends neither field nor branch.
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
