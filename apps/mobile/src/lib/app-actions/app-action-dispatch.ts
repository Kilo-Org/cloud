// One dispatch for every way an action reaches the app.
//
// Both entry points funnel here: the native bridge handler (a payload handed to
// the registered JS handler) and a request parked by the URL rails
// (`action-url-handler.ts`) and picked up by the tabs consumer. The handler is
// async and reports a real outcome — `StartAgent` is the only action that can
// fail in a way the caller has to hear about.

import { type NewSessionRepository } from '@/components/agents/new-session-repository-state';

import { i18n } from '@/i18n';
import { isAppUnlocked, whenAppUnlocked } from '@/lib/app-lock-state';
import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { isSignOutActive } from '@/lib/auth/sign-out-state';
import { REPO_PLATFORM_LABEL_KEYS } from '@/lib/picker-bridge';

import {
  appActionHref,
  appActionOutcome,
  type AppActionRequest,
  type AppActionResult,
  type NativeAppActionResult,
  parseAppActionPayload,
} from './app-action-contract';
import { setPendingAppAction } from './pending-app-action';
import { preflightStartAgent } from './start-agent-preflight';

/** The `StartAgent` request without its discriminant: what `start-agent.ts` takes. */
type StartAgentInput = Omit<Extract<AppActionRequest, { action: 'StartAgent' }>, 'action'>;

/** How long a `StartAgent` request waits for the person to unlock the app. */
const START_UNLOCK_TIMEOUT_MS = 30_000;

/**
 * The headless create, the native bridge, Sentry, and the confirmation surface
 * — loaded on demand rather than imported.
 *
 * `index.js` registers this dispatcher at boot, before any screen mounts, and
 * the tabs layout imports it on every launch. A static import would evaluate
 * the create module (its tRPC client, outbox and query graph), the native
 * bridge's optional module lookup, and Sentry's React Native graph on every one
 * of those launches, including the ones that run no action and the screens that
 * mount without one failing.
 */
export type AppActionDispatcherDeps = {
  /** Resolves the repository value used by the session start path. */
  resolveRepository?: (
    input: StartAgentInput
  ) => Promise<
    { ok: true; repository: NewSessionRepository } | { ok: false; result: AppActionResult }
  >;
  /**
   * Asks the person to confirm an externally requested `StartAgent`.
   * Resolves true only on the explicit continue answer.
   */
  confirmStart: (input: StartAgentInput) => Promise<boolean>;
  startAgent: (
    input: StartAgentInput & { resolvedRepository?: NewSessionRepository }
  ) => Promise<AppActionResult>;
};

function createDefaultDeps(isStale: () => boolean): AppActionDispatcherDeps {
  return {
    resolveRepository: async input => {
      const { resolveStartAgentRepository } = await import('./start-agent');
      if (isStale()) {
        return { ok: false, result: startCancelledResult() };
      }
      return resolveStartAgentRepository(input);
    },
    confirmStart: async input => {
      const { confirmAppActionStart } = await import('./confirm-app-action-start');
      if (isStale()) {
        return false;
      }
      return confirmAppActionStart(input);
    },
    startAgent: async input => {
      const { startAgent } = await import('./start-agent');
      if (isStale()) {
        return startCancelledResult();
      }
      return startAgent(input);
    },
  };
}

/**
 * Reports one error to Sentry. A failed report is swallowed: it is cosmetic,
 * and must not mask the dispatch outcome it is reporting.
 */
async function captureAppActionError(error: unknown, operation: string): Promise<void> {
  try {
    const { captureException } = await import('@sentry/react-native');
    captureException(error, {
      tags: { 'error.subsystem': 'app_actions', 'error.operation': operation },
    });
  } catch {
    // Reporting is cosmetic; a failed report must not mask the dispatch outcome.
  }
}

/**
 * The refusal for an open action whose input the resolvers cannot turn into a
 * destination: `null` for `StartAgent` and `OpenNeedsInput` (neither is
 * answered by a URL-named destination) and for a request `appActionHref`
 * resolves to a destination; otherwise the `not-a-pull-request` refusal. In
 * practice only an `OpenPullRequest` link the provider resolvers do not
 * recognize reaches the refusal: the contract's builders return string paths,
 * and such a link resolves to nothing. Re-running cannot change that, so the
 * refusal is non-retryable.
 *
 * One source for the message: `dispatchAppActionRequest` returns it to the OS
 * caller, and the tabs consumer reports it for the same request when the URL
 * rails park it (`(tabs)/_layout.tsx`).
 */
export function unresolvedOpenActionRefusal(request: AppActionRequest): AppActionResult | null {
  if (request.action === 'StartAgent' || request.action === 'OpenNeedsInput') {
    return null;
  }
  const href = appActionHref(request);
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- boundary: the contract's `Href` result enters the string-carrying `AppActionResult`
  if (typeof href === 'string') {
    return null;
  }
  return {
    ok: false,
    action: request.action,
    retryable: false,
    code: 'not-a-pull-request',
    message: i18n.t('prReview.linkPasteNotAPullRequest'),
  };
}

/**
 * Run one action request and report the outcome the caller shows.
 *
 * `StartAgent` runs the create and parks the session it produced; the open
 * actions park their destination, because the tabs layout — not this pure
 * module — owns the router and the live session list. Never rejects: an OS
 * caller has to get an outcome, even when the app could not produce one.
 */
export async function dispatchAppActionRequest(
  request: AppActionRequest,
  deps?: AppActionDispatcherDeps
): Promise<AppActionResult> {
  if (request.action === 'StartAgent') {
    const authEpoch = currentAuthEpoch();
    const isStale = (): boolean => !isCurrentAuthEpoch(authEpoch) || isSignOutActive();
    const dispatcherDeps = deps ?? createDefaultDeps(isStale);
    const preflight = preflightStartAgent(request);
    if (!preflight.ok) {
      return preflight.result;
    }
    const result = await runStartAgent(request, dispatcherDeps, isStale);
    if (isStale()) {
      return startCancelledResult();
    }
    // The move the in-app create makes through `replaceWithAgentSession`
    // (`session-detail-routes.ts:45`): show the session the run created. The
    // app may have been closed when the action ran, so park instead of
    // navigating — the tabs consumer navigates once the shell is ready.
    if (
      result.ok &&
      result.sessionId !== undefined &&
      !setPendingAppAction({ action: 'OpenSession', sessionId: result.sessionId })
    ) {
      return startCancelledResult();
    }
    return result;
  }

  if (request.action === 'OpenNeedsInput') {
    // Data-dependent: the tabs consumer answers it from the live list once that
    // list has settled, so park the request and report that it was accepted.
    if (!setPendingAppAction(request)) {
      return cancelledActionResult(request);
    }
    return { ok: true, action: 'OpenNeedsInput', message: '' };
  }

  const refusal = unresolvedOpenActionRefusal(request);
  if (refusal !== null) {
    return refusal;
  }
  // A null refusal is exactly a resolved destination, and the contract's
  // builders only construct the string branch of `Href` — narrow the way
  // `getSpawnedAgentSessionPath` does rather than re-deriving the check the
  // refusal just made.
  const href = appActionHref(request) as string;
  if (!setPendingAppAction(request)) {
    return cancelledActionResult(request);
  }
  return {
    ok: true,
    action: request.action,
    href,
    ...(request.action === 'OpenSession' ? { sessionId: request.sessionId } : {}),
    message: '',
  };
}

/** The create, with the outcome a caller can always be given. */
async function runStartAgent(
  request: Extract<AppActionRequest, { action: 'StartAgent' }>,
  deps: AppActionDispatcherDeps,
  isStale: () => boolean
): Promise<AppActionResult> {
  if (isStale() || !(await whenAppUnlocked(START_UNLOCK_TIMEOUT_MS)) || isStale()) {
    return startCancelledResult();
  }
  const input: StartAgentInput = {
    prompt: request.prompt,
    ...(request.repository === undefined ? {} : { repository: request.repository }),
    ...(request.sessionId === undefined ? {} : { sessionId: request.sessionId }),
  };
  let confirmedInput = input;
  let resolvedRepository: NewSessionRepository | undefined = undefined;
  if (deps.resolveRepository !== undefined) {
    try {
      const resolution = await deps.resolveRepository(input);
      if (isStale()) {
        return startCancelledResult();
      }
      if (!resolution.ok) {
        return resolution.result;
      }
      resolvedRepository = resolution.repository;
      const provider = i18n.t(REPO_PLATFORM_LABEL_KEYS[resolution.repository.platform]);
      confirmedInput = {
        ...input,
        repository: `${provider}: ${resolution.repository.fullName}`,
      };
    } catch (error) {
      if (isStale()) {
        return startCancelledResult();
      }
      await captureAppActionError(error, 'resolve_start_agent_repository');
      return {
        ok: false,
        action: 'StartAgent',
        retryable: true,
        code: 'start-failed',
        message: i18n.t('agentChat.session.serviceUnavailable'),
      };
    }
  }
  let confirmed = false;
  try {
    confirmed = await deps.confirmStart(confirmedInput);
  } catch (error) {
    if (isStale()) {
      return startCancelledResult();
    }
    await captureAppActionError(error, 'confirm_start_agent');
    return {
      ok: false,
      action: 'StartAgent',
      retryable: true,
      code: 'start-failed',
      message: i18n.t('agentChat.session.serviceUnavailable'),
    };
  }
  if (isStale() || !confirmed || !isAppUnlocked()) {
    return startCancelledResult();
  }
  try {
    return await deps.startAgent({
      ...input,
      ...(resolvedRepository === undefined ? {} : { resolvedRepository }),
    });
  } catch (error) {
    if (isStale()) {
      return startCancelledResult();
    }
    await captureAppActionError(error, 'start_agent');
    return {
      ok: false,
      action: 'StartAgent',
      retryable: true,
      code: 'start-failed',
      message: i18n.t('agentChat.session.serviceUnavailable'),
    };
  }
}

/**
 * The result a cancelled confirmation reports: the distinct non-retryable
 * `start-cancelled` code, and a message no consumer shows as an error.
 */
function startCancelledResult(): AppActionResult {
  return {
    ok: false,
    action: 'StartAgent',
    retryable: false,
    code: 'start-cancelled',
    message: i18n.t('common.cancelled'),
  };
}

/**
 * The result an open action reports when sign-out prevents it from parking:
 * non-retryable, mapped to the native `cancelled` outcome.
 */
function cancelledActionResult(request: AppActionRequest): AppActionResult {
  return {
    ok: false,
    action: request.action,
    retryable: false,
    code: 'cancelled',
    message: i18n.t('common.cancelled'),
  };
}

/**
 * Register the JS dispatcher with the native module and replay, in order, the
 * payloads that arrived before registration.
 *
 * Called once from `index.js` after `expo-router/entry`, which is what makes an
 * action that arrives before any screen mounts (StartAgent with the app closed)
 * still run. A missing native module registers nothing and is not an error; a
 * registration failure is reported and swallowed so a boot path never dies of it.
 */
export async function registerAppActionDispatcher(): Promise<void> {
  try {
    const { registerNativeAppActionDispatcher } = await import('./native-bridge');
    const { handle, buffered } = await registerNativeAppActionDispatcher(
      handleNativeAppActionPayload
    );
    // Replayed in arrival order: a StartAgent has to finish — and park the
    // session it created — before the request behind it acts. Each one runs
    // through the registered handler, so a payload that arrived while the app
    // was cold answers its waiting caller exactly like a live dispatch.
    for (const payload of buffered) {
      try {
        // eslint-disable-next-line no-await-in-loop -- arrival order is the contract
        await handle(payload);
      } catch {
        // A buffered payload the contract does not recognize is dropped rather
        // than failing the replay: the buffer is a delivery buffer, not a
        // validation surface.
      }
    }
  } catch (error) {
    await captureAppActionError(error, 'register_dispatcher');
  }
}

/**
 * The handler native code calls for one payload. A payload the contract does not
 * recognize is a caller bug: reject rather than invent an action to report it
 * against — the platform half surfaces the rejection to whoever invoked it.
 */
async function handleNativeAppActionPayload(payload: unknown): Promise<NativeAppActionResult> {
  const request = parseAppActionPayload(payload);
  if (request === null) {
    throw new Error('The app action payload does not match the app action contract.');
  }
  const result = await dispatchAppActionRequest(request);
  return { ...result, outcome: appActionOutcome(result) };
}
