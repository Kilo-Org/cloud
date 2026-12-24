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

import { type AgentMode } from '@/components/agents/mode-normalize';
import { cloudPrepareFailureMessage } from '@/components/agents/cloud-prepare-error-display';
import { isCloudPrepareRetryableError } from '@/components/agents/mobile-session-manager';
import { type NewSessionRepository } from '@/components/agents/new-session-repository-state';
import { i18n } from '@/i18n';
import { type AgentAttachmentWire } from '@/lib/agent-attachments/use-agent-attachment-upload';
import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { isSignOutActive } from '@/lib/auth/sign-out-state';
import { isTrialExpiredRefusal } from '@/lib/server-error-copy';
import { trpcClient } from '@/lib/trpc';
import {
  intentFingerprint,
  legacyIntentFingerprint,
  prepareSessionBody,
} from './prepare-agent-session-body';

/** Whether an intent that captured `authEpoch` may still act on the current account. */
export function isAuthCurrent(authEpoch: number): boolean {
  return isCurrentAuthEpoch(authEpoch) && !isSignOutActive();
}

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
  writeSafeRetry: (row: SafeRetryRowInput) => Promise<void>;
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
};

/**
 * What a prepare did. `outbox-unreadable` is its own reason (not a prepare
 * rejection) because the callers' failure feedback differs: the in-app form
 * toasts its own "could not read pending sessions" and never offers the
 * server's message, while the action path reports a retryable start failure.
 * `aborted` is not a failure at all: the caller's `shouldAbort` predicate
 * cancelled the intent before any request was sent, so there is no rejection
 * to report and `message` is empty — the caller stays silent and keeps the
 * draft. Only a caller that supplied `shouldAbort` can receive it.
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

/** Classify one prepare rejection into the outcome its caller reports. */
function prepareFailureOutcome(
  error: unknown,
  canManageBilling: boolean
): Extract<PrepareAgentSessionOutcome, { ok: false }> {
  const retryable = isCloudPrepareRetryableError(error);
  return {
    ok: false,
    reason: 'prepare-failed',
    retryable,
    // The refusal's sentence follows the reader the caller resolved; the flag
    // travels with it so the caller's toast can add the plan step the copy
    // promises.
    message: cloudPrepareFailureMessage(error, canManageBilling),
    trialRefusal: isTrialExpiredRefusal(error),
    ...(error instanceof Error ? { error } : {}),
  };
}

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
  const authEpoch = currentAuthEpoch();
  const aborted = (): PrepareAgentSessionOutcome => ({
    ok: false,
    reason: 'aborted',
    retryable: false,
    message: '',
    trialRefusal: false,
  });
  if (!isAuthCurrent(authEpoch)) {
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
    // An auth transition that landed while the read was pending owns the
    // outcome: the stale rejection aborts silently instead of surfacing as a
    // failure on the account that is now signed in. Every other rejection is
    // classified and returned like any other prepare failure: this core never
    // throws.
    if (!isAuthCurrent(authEpoch)) {
      return aborted();
    }
    return prepareFailureOutcome(error, deps.canManageBilling ?? false);
  }
  if (!isAuthCurrent(authEpoch)) {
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
    await deps.writeSafeRetry({ operationKey, fingerprint, input: body });
    if (!isAuthCurrent(authEpoch)) {
      return aborted();
    }
    if (legacyRowToDrop !== null) {
      await deps.removeOutboxRow(legacyRowToDrop);
      if (!isAuthCurrent(authEpoch)) {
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
      return {
        ok: false,
        reason: 'aborted',
        retryable: false,
        message: '',
        trialRefusal: false,
      };
    }

    const result = input.organizationId
      ? await trpcClient.organizations.cloudAgentNext.prepareSession.mutate({
          ...body,
          organizationId: input.organizationId,
        })
      : await trpcClient.cloudAgentNext.prepareSession.mutate(body);
    if (!isAuthCurrent(authEpoch)) {
      return aborted();
    }

    // The session exists from here on, so no post-success work may report the
    // create as failed. Rotate before the cleanup so a cleanup failure cannot
    // keep the successful key for a retry; the local outbox delete is
    // best-effort like the invalidation below. A row left behind is harmless:
    // a relaunch reuses its stored operation key, and the server dedupes that
    // key to this same session.
    try {
      deps.rotateKey();
      await deps.removeOutboxRow(fingerprint);
    } catch {
      // Cosmetic; the caller still signals success.
    }
    if (!isAuthCurrent(authEpoch)) {
      return aborted();
    }

    // The cloud session already exists, so a post-success invalidation failure
    // is cosmetic and must not report the create as failed or invite a
    // duplicate retry.
    try {
      await deps.invalidate?.();
    } catch {
      // Cosmetic; the caller still signals success.
    }
    if (!isAuthCurrent(authEpoch)) {
      return aborted();
    }
    return { ok: true, sessionId: result.kiloSessionId };
  } catch (error) {
    if (!isAuthCurrent(authEpoch)) {
      return aborted();
    }
    const outcome = prepareFailureOutcome(error, deps.canManageBilling ?? false);
    // A typed terminal rejection ends the intent; a retryable one keeps the key.
    if (!outcome.retryable) {
      // The handler must never reject: a cleanup failure here cannot change
      // the classified create failure it is reporting.
      try {
        deps.rotateKey();
        await deps.removeOutboxRow(fingerprint);
      } catch {
        // The intent is already over; the rejection changes nothing it reports.
      }
    }
    if (!isAuthCurrent(authEpoch)) {
      return aborted();
    }
    return outcome;
  }
}
