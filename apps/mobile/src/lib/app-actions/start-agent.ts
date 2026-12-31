// The `StartAgent` action path: the same prepare the in-app create controls
// run, resolved end to end with no React tree, router, or screen, so an
// OS-surface run (Siri, Spotlight, Shortcuts, the Action button, Control
// Center, widget buttons) can start the session with the app closed.
//
// The shared core lives in `prepare-agent-session.ts`; this module resolves
// what only the action path has to resolve for itself —
// the target repository, the model, and the signed-in user's persisted
// safe-retry outbox. It never throws: every failure is a classified
// `AppActionResult` the caller reports back to the OS.

import { normalizeAgentMode } from '@/components/agents/mode-normalize';
import { type NewSessionRepository } from '@/components/agents/new-session-repository-state';
import { getAgentSessionPath } from '@/components/agents/session-detail-routes';
import { i18n } from '@/i18n';
import {
  type AppActionResult,
  type ParsedActionRepository,
} from '@/lib/app-actions/app-action-contract';
import {
  prepareAgentSession,
  type PrepareAgentSessionInput,
  type PrepareAgentSessionOutcome,
} from '@/lib/app-actions/prepare-agent-session';
import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { isSignOutActive } from '@/lib/auth/sign-out-state';
import {
  noRepositoryFailure,
  preflightStartAgent,
  unsupportedRepositoryFailure,
} from '@/lib/app-actions/start-agent-preflight';
import { type StartAgentRuntime } from '@/lib/app-actions/start-agent-runtime';
import {
  type ModelPreferenceEntry,
  reconcileModelPreference,
} from '@/lib/hooks/agent-model-preference';
import { pickAutoSelectedModel } from '@/lib/hooks/auto-select-model';

/** The mode the new-session form starts on when nothing else is stored. */
const DEFAULT_NEW_SESSION_MODE = normalizeAgentMode(undefined);

/** The `StartAgent` fields the OS surfaces hand to the action path. */
export type StartAgentInput = {
  prompt: string;
  /** A repository URL, git URL, or bare `owner/repo` the request names. */
  repository?: string;
  /** Set, the action continues that session instead of starting a new one. */
  sessionId?: string;
  /** In-app callers that already know the target (a to-do list's defaults) pass these. */
  mode?: string;
  model?: string;
  variant?: string;
  organizationId?: string;
  /**
   * Whether the in-app caller's reader may change the organization's plan. The
   * refusal's copy and the step the caller's toast offers must describe one
   * reader, so the caller that resolves the role passes it here; the OS
   * surfaces carry no organization and leave it.
   */
  canManageBilling?: boolean;
  /** A repository value already prepared for the session start. */
  resolvedRepository?: NewSessionRepository;
};
/** Result of resolving a repository for a start request. */
export type StartAgentRepositoryResolution =
  | { ok: true; repository: NewSessionRepository }
  | { ok: false; result: AppActionResult };

/** Resolve one action repository into the shape used by session creation. */
export async function resolveStartAgentRepository(
  input: Pick<StartAgentInput, 'prompt' | 'repository' | 'sessionId'>
): Promise<StartAgentRepositoryResolution> {
  const preflight = preflightStartAgent(input);
  if (!preflight.ok) {
    return { ok: false, result: preflight.result };
  }
  try {
    // Keep secure storage and the native outbox out of the shared in-app import graph.
    const runtime = await import('@/lib/app-actions/start-agent-runtime');
    return await resolveActionRepository(preflight.named, runtime);
  } catch {
    return { ok: false, result: retryableStartFailure() };
  }
}

/**
 * Run one `StartAgent` intent: resolve the repository, the model, the
 * signed-in user's safe-retry outbox, and the session inputs, then prepare the
 * session through `prepareAgentSession`. Never throws; every failure is a
 * classified `AppActionResult`.
 */
export async function startAgent(input: StartAgentInput): Promise<AppActionResult> {
  const failedToCreate = i18n.t('agentChat.newSession.failedToCreate');
  const authEpoch = currentAuthEpoch();
  const isStale = (): boolean => !isCurrentAuthEpoch(authEpoch) || isSignOutActive();
  try {
    if (isStale()) {
      return startCancelledResult();
    }
    const preflight = preflightStartAgent(input);
    if (!preflight.ok) {
      return preflight.result;
    }
    const sessionId = nonBlank(input.sessionId);
    // Lazy: the in-app creators import this module, so the native half of the
    // action path must never enter their graph.
    const runtime = await import('@/lib/app-actions/start-agent-runtime');
    if (isStale()) {
      return startCancelledResult();
    }
    const repository: ActionRepositoryResolution = input.resolvedRepository
      ? { ok: true, repository: input.resolvedRepository }
      : await resolveActionRepository(preflight.named, runtime);
    if (isStale()) {
      return startCancelledResult();
    }
    if (!repository.ok) {
      return repository.result;
    }
    // Model selection and user identity have no dependency on each other, so
    // resolve them together instead of waiting for the catalogue before asking
    // who is signed in.
    const [selectionResult, userIdResult] = await Promise.allSettled([
      input.model
        ? Promise.resolve({
            selection: { model: input.model, variant: input.variant ?? '' },
            mirror: null,
          })
        : resolveAutoModel(runtime),
      runtime.currentUserId(),
    ]);
    if (isStale()) {
      return startCancelledResult();
    }
    if (selectionResult.status === 'rejected') {
      throw selectionResult.reason;
    }
    const selection = selectionResult.value;
    // Apply the server preference mirror only after the stale check above: a
    // sign-out or account switch while the reads were in flight must not write
    // the leaving account's model into the shared cache.
    if (selection.mirror !== null) {
      runtime.mirrorModelPreference(selection.mirror);
    }
    if (selection.selection === null) {
      // No usable model: nothing about this intent can succeed on a retry.
      return {
        ok: false,
        action: 'StartAgent',
        code: 'start-failed',
        retryable: false,
        message: failedToCreate,
      };
    }
    const selectedModel = selection.selection;
    if (userIdResult.status === 'rejected') {
      throw userIdResult.reason;
    }
    const userId = userIdResult.value;
    if (userId === null) {
      return retryableStartFailure();
    }
    const outcome = await (async (): Promise<PrepareAgentSessionOutcome> => {
      const outbox = runtime.createOutbox(userId);
      try {
        return await prepareAgentSession(
          sessionIntent(input, sessionId, {
            repository: repository.repository,
            model: selectedModel.model,
            variant: selectedModel.variant,
          }),
          {
            getKey: (fingerprint: string) => runtime.getKey(fingerprint),
            rotateKey: () => {
              runtime.rotateKey();
            },
            authEpoch,
            ...(input.canManageBilling === undefined
              ? {}
              : { canManageBilling: input.canManageBilling }),
            whenLoaded: outbox.whenLoaded,
            getStoredOperationKey: outbox.getStoredOperationKey,
            writeSafeRetry: outbox.writeSafeRetry,
            removeOutboxRow: outbox.removeOutboxRow,
          }
        );
      } finally {
        outbox.dispose();
      }
    })();
    if (isStale()) {
      return startCancelledResult();
    }
    if (outcome.ok) {
      return successResult(outcome);
    }
    if (outcome.reason === 'aborted') {
      return startCancelledResult();
    }
    if (outcome.reason === 'outbox-unreadable') {
      return retryableStartFailure();
    }
    if (outcome.retryable) {
      return retryableStartFailure();
    }
    // The prepare already classified this terminal rejection into the copy its
    // reader gets, and said whether it was the trial refusal: the caller's
    // toast shows that sentence and offers the plan step it promises. A
    // retryable failure keeps the service line above, which is what its own
    // recovery reads. An abandoned intent has no message to report.
    return {
      ok: false,
      action: 'StartAgent',
      code: 'start-failed',
      retryable: false,
      message: outcome.message,
      ...(outcome.trialRefusal ? { trialRefusal: true } : {}),
    };
  } catch {
    // A failure after the account changed belongs to the prior account: report
    // the same non-retryable cancellation as any other stale step.
    if (isStale()) {
      return startCancelledResult();
    }
    // Any resolution failure (transport, storage, an unexpected throw) is a
    // start failure the user can retry.
    return retryableStartFailure();
  }
}

/** The resolved target one `StartAgent` intent runs against. */
type StartAgentTarget = {
  repository: NewSessionRepository;
  model: string;
  variant: string;
};

/** The intent to prepare: a new session, or the named session's clone. */
function sessionIntent(
  input: StartAgentInput,
  sessionId: string | null,
  target: StartAgentTarget
): PrepareAgentSessionInput {
  const mode = input.mode ? normalizeAgentMode(input.mode) : DEFAULT_NEW_SESSION_MODE;
  if (sessionId === null) {
    return {
      kind: 'new',
      prompt: input.prompt,
      repository: target.repository,
      mode,
      model: target.model,
      variant: target.variant,
      autoCommit: false,
      organizationId: input.organizationId,
    };
  }
  return {
    kind: 'continue',
    cloneFromKiloSessionId: sessionId,
    repository: target.repository,
    mode,
    model: target.model,
    variant: target.variant,
    organizationId: input.organizationId,
  };
}

/** The success result: the session id plus the route the surfaces open. */
function successResult(
  outcome: Extract<PrepareAgentSessionOutcome, { ok: true }>
): AppActionResult {
  return {
    ok: true,
    action: 'StartAgent',
    sessionId: outcome.sessionId,
    // `getAgentSessionPath` returns an `Href` (= `string | HrefObject`), but
    // every construction site in this codebase uses the string branch.
    href: getAgentSessionPath(outcome.sessionId) as string,
    // No catalog key names a started agent yet, and this slice adds none: the
    // result carries the id and the href the surfaces open.
    message: i18n.t('common.done'),
  };
}

/** A cancelled start reports no error and invites no retry. */
function startCancelledResult(): AppActionResult {
  return {
    ok: false,
    action: 'StartAgent',
    retryable: false,
    code: 'start-cancelled',
    message: i18n.t('common.cancelled'),
  };
}

/** A `start-failed` result the user can retry. */
function retryableStartFailure(): AppActionResult {
  return {
    ok: false,
    action: 'StartAgent',
    code: 'start-failed',
    retryable: true,
    message: i18n.t('agentChat.session.serviceUnavailable'),
  };
}

/** One resolved repository, or the result to report instead. */
type ActionRepositoryResolution =
  | { ok: true; repository: NewSessionRepository }
  | { ok: false; result: AppActionResult };

/**
 * Resolve the repository a `StartAgent` request targets: the one the request
 * named, which the preflight already parsed and checked, otherwise the most
 * recent session's repository.
 */
async function resolveActionRepository(
  named: ParsedActionRepository | null,
  runtime: StartAgentRuntime
): Promise<ActionRepositoryResolution> {
  const parsed = named ?? (await runtime.mostRecentRepository());
  if (parsed === null) {
    return { ok: false, result: noRepositoryFailure() };
  }
  if (parsed.kind === 'unsupported') {
    return { ok: false, result: unsupportedRepositoryFailure(parsed.fullName) };
  }
  return {
    ok: true,
    repository: { platform: parsed.kind, fullName: parsed.fullName, isPrivate: false },
  };
}

/**
 * The model/variant the in-app form would preselect, plus the server mirror the
 * caller applies once it has confirmed the account is still current. A null
 * selection means the catalogue is unusable, which no retry can fix.
 */
async function resolveAutoModel(runtime: StartAgentRuntime): Promise<{
  selection: { model: string; variant: string } | null;
  mirror: ModelPreferenceEntry | null;
}> {
  const [stored, models, server] = await Promise.all([
    runtime.storedModelPreference(),
    runtime.modelCatalog(),
    runtime.serverModelPreference(),
  ]);
  if (models === null) {
    return { selection: null, mirror: null };
  }
  const preference = reconcileModelPreference({
    lastSelected: server.ok ? server.lastSelected : null,
    serverAvailable: server.ok,
    stored,
    organizationId: undefined,
    options: models,
  });
  return {
    selection: pickAutoSelectedModel({
      models,
      preference,
      orgDefaultModel: undefined,
      isDev: __DEV__,
    }),
    mirror: preference.mirror,
  };
}

/** A non-blank string, trimmed, or null. */
function nonBlank(value: string | undefined): string | null {
  if (value === undefined) {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
}
