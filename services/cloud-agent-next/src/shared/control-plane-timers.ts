import {
  isInteractiveSessionOrigin,
  type SandboxInteractionPolicy,
} from './control-plane-permission.js';

export const CONTROL_PLANE_TIMER_OVERRIDE_ENV = 'CONTROL_PLANE_TIMER_DIVISOR';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

// Spec §5: queued backstop = reconnect window + one preparation attempt + 3 min;
// accepted backstop = turn hard cap + 5 min.
const QUEUED_BACKSTOP_MARGIN_MS = 3 * MINUTE_MS;
const ACCEPTED_BACKSTOP_MARGIN_MS = 5 * MINUTE_MS;
export const SANDBOX_DEADLINE_MS = {
  startup: 2 * MINUTE_MS,
  repositoryStartup: 5 * MINUTE_MS,
  socketHandshake: 10_000,
  wrapperReadiness: 90_000,
  heartbeatExpiry: 90_000,
  acceptedAlarmCap: 30_000,
  kiloInactivity: 7 * MINUTE_MS,
  idleStop: 10 * MINUTE_MS,
  stopAttempt: 30_000,
  stopAttemptLadder: [5_000, 10_000, 10_000, 10_000, 10_000] as const,
  reconciliation: 5 * MINUTE_MS,
  reconciliationWindow: 60 * MINUTE_MS,
  createSettle: 5 * MINUTE_MS,
  acceptedOverdue: 90_000,
  // Spec §8 "provider lease": existing lease length, the idle stop plus 1 min.
  idleStopLeaseMargin: MINUTE_MS,
} as const;
export const DEADLINE_MS = SANDBOX_DEADLINE_MS;
export function leaseAtLeastMs(idleMs: number = SANDBOX_DEADLINE_MS.idleStop): number {
  return idleMs + SANDBOX_DEADLINE_MS.idleStopLeaseMargin;
}

export type ControlPlaneTimers = {
  session: {
    queuedBackstopMs: number;
    acceptedBackstopMs: number;
    sandboxRpcDeadlineMs: number;
    transportRecoveryMs: number;
    /** How long recovery passes may stay unanswered before queued work fails. */
    transportRecoveryWindowMs: number;
    /** Passive status check while work is queued and no recovery pass is due. */
    queuedStatusCheckMs: number;
    /** Total bound on serving one scope handle through a surviving member. */
    scopeResolutionMs: number;
    /** Bound on opening one Sandbox status stream upgrade (DO-to-DO call). */
    sandboxStatusOpenDeadlineMs: number;
    /** Wait before the one reopen attempt after the status proxy closes. */
    sandboxStatusReopenDelayMs: number;
  };
  sandbox: {
    providerCreateMs: number;
    providerCreateRetryMs: number;
    /** Pause before each retry of a fast storage-preflight create failure. */
    createStorageRetryPausesMs: readonly number[];
    /** Bound on those retries, anchored at the first such failure. */
    createStorageRetryWindowMs: number;
    /** Window in which retryable runtime startup failures share one attempt budget. */
    startupFailureRetryWindowMs: number;
    billingAdmissionMs: number;
    billingAdmissionMinimumMs: number;
    wrapperFirstConnectMs: number;
    wrapperHelloMs: number;
    heartbeatMs: number;
    reconnectMs: number;
    routePreparationMs: number;
    idleMs: number;
    unattendedIdleMs: number;
    sessionNotifyDeadlineMs: number;
    providerLeaseMs: number;
    credentialGrantMs: number;
    credentialGrantReissueBelowMs: number;
    /** Wait before the alarm retries a failed renewal while the grant is still valid. */
    credentialGrantRenewalRetryMs: number;
    /** Bounds one member's backing renewal during scope-handle resolution. */
    scopeBackingTokenMs: number;
    /** Bounds the membership read that gates an organization-attributed grant. */
    organizationMembershipReadMs: number;
    /** How many bounded membership reads one grant issuance makes before it denies. */
    organizationMembershipReadAttempts: number;
    /** Wait between two membership reads of the same issuance. */
    organizationMembershipReadRetryMs: number;
    providerStopAttemptMs: number;
    providerStopLadderMs: readonly number[];
    /** Delay between bounded slow retries after the stop ladder ends unconfirmed. */
    providerStopRetryMs: number;
    /** Total bound on confirming the stop of a failed snapshot launch before its retry. */
    snapshotRetryStopMs: number;
    /** Client-side deadline for a workspace snapshot capture; real external-work bound. */
    snapshotCaptureMs: number;
  };
  wrapper: {
    heartbeatIntervalMs: number;
    heartbeatAckTimeoutMs: number;
    heartbeatNegotiationMs: number;
    handshakeMs: number;
    cloneMs: number;
    /** Budget to adopt a repository snapshot before falling back to a clone. */
    restoreMs: number;
    /** Backstop over the Sandbox DO's own capture timeout. */
    captureMs: number;
    kiloRuntimeStartMs: number;
    kiloSessionMs: number;
    sseSilenceMs: number;
    healthRequestMs: number;
    sseReconnectLimit: number;
    sseReconnectWindowMs: number;
    kiloRestartLimit: number;
    kiloRestartWindowMs: number;
    /**
     * Longest a silent Kilo is left running, instead of a hang restart, while the workload
     * reclaims at its memory cap. The no-progress clock is paused for that time.
     */
    kiloMemoryHoldMs: number;
    noProgressMs: number;
    turnHardCapMs: number;
    reconnectBackoffMinMs: number;
    reconnectBackoffMaxMs: number;
  };
  supervisor: {
    wrapperRestartLimit: number;
    wrapperRestartWindowMs: number;
  };
};

// External-work bounds for one preparation attempt. They stay real (never
// scaled) because they bound provider and container work.
const PROVIDER_CREATE_MS = SANDBOX_DEADLINE_MS.startup;
const PROVIDER_CREATE_RETRY_MS = 10_000;
// A storage-read outage answers or fails fast, so a fast create failure may
// retry four times at 10, 30, 90 and 210 s after the first one. The window
// bounds the ladder even when an attempt is slow.
const CREATE_STORAGE_RETRY_PAUSES_MS = [10_000, 20_000, 60_000, 120_000];
const CREATE_STORAGE_RETRY_WINDOW_MS = 4 * MINUTE_MS;
// A retryable runtime startup failure re-allocates, and a fault that every start
// reproduces costs one container each time. Three starts inside this window are
// the budget; the next failure fails the routes instead of starting again.
const STARTUP_FAILURE_RETRY_WINDOW_MS = 10 * MINUTE_MS;
const PROVIDER_STOP_ATTEMPT_MS = SANDBOX_DEADLINE_MS.stopAttempt;
// After the fast stop ladder ends unconfirmed, the sandbox may still run with no
// provider-side lease. Retry slowly for an hour so transient provider failures
// self-heal instead of stranding the instance.
const PROVIDER_STOP_RETRY_MS = 5 * MINUTE_MS;
// A container wedged in a snapshot start can take minutes to destroy. In
// production, the stop after a timed-out restore was confirmed 38 s, 2 min 13 s
// and 3 min 14 s after the first stop began; one 30-s stop never confirmed it.
const SNAPSHOT_RETRY_STOP_MS = 4 * MINUTE_MS;
// Snapshot starts use `DEADLINE_MS.repositoryStartup` for each launch attempt.
const PREPARATION_CREATE_MS = SANDBOX_DEADLINE_MS.repositoryStartup;
const WRAPPER_FIRST_CONNECT_MS = 5 * MINUTE_MS;
const WRAPPER_HELLO_MS = 30_000;
const RESTORE_MS = 2 * MINUTE_MS;
const CLONE_MS = 6 * MINUTE_MS;
const CAPTURE_MS = 5 * MINUTE_MS + 10_000;
const KILO_RUNTIME_START_MS = 2 * MINUTE_MS;
const KILO_SESSION_MS = 2 * MINUTE_MS;

// Fixed preparation work includes the bounded storage-retry window and one
// budget retry after it, one snapshot launch retry (a stop confirmed within its
// own bound, then its own launch bound) and one retry each for runtime start and
// session import. Setup retains its per-command bounds; the attempt deadline is
// its aggregate stop.
const ROUTE_PREPARATION_MS =
  PREPARATION_CREATE_MS +
  // The window bounds every storage retry's start; the last one keeps its own
  // create bound, which the next term counts.
  CREATE_STORAGE_RETRY_WINDOW_MS +
  PREPARATION_CREATE_MS +
  // Storage retries do not spend the create budget, so a provider, billing or
  // timeout failure after them still gets its one pause and create.
  PROVIDER_CREATE_RETRY_MS +
  PREPARATION_CREATE_MS +
  SNAPSHOT_RETRY_STOP_MS +
  PREPARATION_CREATE_MS +
  WRAPPER_FIRST_CONNECT_MS +
  WRAPPER_HELLO_MS +
  RESTORE_MS +
  CLONE_MS +
  2 * KILO_RUNTIME_START_MS +
  2 * KILO_SESSION_MS;

// The divisor shortens only internal deadlines whose partner also scales, so
// their orderings hold (the 90-s reconnect window stays longer than the 30-s
// max backoff). Timers that bound external work stay real: provider create and
// container boot, the preparation attempt, the pause before a failed create is
// retried and its bounded storage ladder, restore/clone/save/runtime/session
// bounds, SSE silence (Kilo heartbeats every 10-15 s), health request, the
// real-SSE reconnect window, credential grants, the organization membership read
// and the provider stop ladder and its slow unconfirmed retry.
function buildControlPlaneTimers(divisor: number): ControlPlaneTimers {
  const ms = (value: number): number => Math.max(1, Math.round(value / divisor));
  const sandbox = {
    providerCreateMs: PROVIDER_CREATE_MS,
    providerCreateRetryMs: PROVIDER_CREATE_RETRY_MS,
    createStorageRetryPausesMs: CREATE_STORAGE_RETRY_PAUSES_MS,
    createStorageRetryWindowMs: CREATE_STORAGE_RETRY_WINDOW_MS,
    startupFailureRetryWindowMs: STARTUP_FAILURE_RETRY_WINDOW_MS,
    wrapperFirstConnectMs: WRAPPER_FIRST_CONNECT_MS,
    wrapperHelloMs: WRAPPER_HELLO_MS,
    billingAdmissionMs: MINUTE_MS,
    billingAdmissionMinimumMs: 1_000,
    heartbeatMs: ms(45_000),
    reconnectMs: ms(90_000),
    routePreparationMs: ROUTE_PREPARATION_MS,
    idleMs: ms(SANDBOX_DEADLINE_MS.idleStop),
    unattendedIdleMs: ms(MINUTE_MS),
    // Bounds one Sandbox -> Session notification; real (not scaled) like the
    // other bounds on external work.
    sessionNotifyDeadlineMs: 2_000,
    // Grants are renewed from the alarm and on `deliver` below the threshold, so
    // their lease does not bound how long one native execution may run.
    credentialGrantMs: 4 * HOUR_MS,
    credentialGrantReissueBelowMs: HOUR_MS,
    credentialGrantRenewalRetryMs: 5 * MINUTE_MS,
    // Bounds external token renewal, so it stays real and short enough for the
    // Session DO's total scope-resolution bound.
    scopeBackingTokenMs: 3_000,
    // The membership read is one indexed row. A read that cannot answer inside
    // the bound denies the grant instead of holding the Sandbox DO operation
    // queue, so it stays real. One unreadable read is a single observation, not
    // a decision, so an issuance retries it a few times inside the 30 s grant
    // issuance bound (3 * 3 s + 2 * 1 s = 11 s) before it denies.
    organizationMembershipReadMs: 3_000,
    organizationMembershipReadAttempts: 3,
    organizationMembershipReadRetryMs: 1_000,
    providerStopAttemptMs: PROVIDER_STOP_ATTEMPT_MS,
    providerStopLadderMs: SANDBOX_DEADLINE_MS.stopAttemptLadder,
    providerStopRetryMs: PROVIDER_STOP_RETRY_MS,
    snapshotRetryStopMs: SNAPSHOT_RETRY_STOP_MS,
    snapshotCaptureMs: CAPTURE_MS,
  };
  const wrapper = {
    heartbeatIntervalMs: ms(5_000),
    heartbeatAckTimeoutMs: ms(15_000),
    heartbeatNegotiationMs: ms(1_000),
    // Scales with the reconnect window it must stay inside.
    handshakeMs: ms(30_000),
    cloneMs: CLONE_MS,
    restoreMs: RESTORE_MS,
    captureMs: CAPTURE_MS,
    kiloRuntimeStartMs: KILO_RUNTIME_START_MS,
    kiloSessionMs: KILO_SESSION_MS,
    sseSilenceMs: 30_000,
    healthRequestMs: 5_000,
    sseReconnectLimit: 6,
    sseReconnectWindowMs: 2 * MINUTE_MS,
    kiloRestartLimit: 3,
    kiloRestartWindowMs: ms(10 * MINUTE_MS),
    // Allow transient reclaim to clear while bounding a sustained memory stall.
    kiloMemoryHoldMs: ms(2 * MINUTE_MS),
    noProgressMs: ms(20 * MINUTE_MS),
    turnHardCapMs: ms(12 * HOUR_MS),
    reconnectBackoffMinMs: ms(1_000),
    reconnectBackoffMaxMs: ms(30_000),
  };
  // Spec §7 "Supervisor": `wrapper/control-plane-supervisor.sh` is the runtime
  // owner of these two values (it runs outside the bundle and cannot import
  // this module). They are kept here for reference and must match the script,
  // which scales the window by `CONTROL_PLANE_TIMER_DIVISOR` and keeps the
  // limit as a count.
  const supervisor = {
    wrapperRestartLimit: 5,
    wrapperRestartWindowMs: ms(10 * MINUTE_MS),
  };
  return {
    session: {
      sandboxRpcDeadlineMs: 2_000,
      sandboxStatusOpenDeadlineMs: ms(5_000),
      sandboxStatusReopenDelayMs: ms(2_000),
      // Bounds external work (member token renewal), so it stays real. Well
      // under the facade's retry budget: a handle that cannot be served in this
      // window fails as `unavailable` rather than hanging the proxy response.
      scopeResolutionMs: 6_000,
      // Recovery passes run 15 s, 30 s and 60 s apart. The first unanswered
      // pass 90 s after the window started fails queued work: one storage stall
      // lasts about 30 s before its reset, and a reset object answers again
      // within about 90 s.
      transportRecoveryMs: ms(15_000),
      transportRecoveryWindowMs: ms(90_000),
      // A lost route notification must not leave queued work waiting for the
      // queued backstop: one passive status read per minute finds the outcome.
      queuedStatusCheckMs: ms(60_000),
      queuedBackstopMs:
        sandbox.reconnectMs + sandbox.routePreparationMs + QUEUED_BACKSTOP_MARGIN_MS,
      acceptedBackstopMs: wrapper.turnHardCapMs + ACCEPTED_BACKSTOP_MARGIN_MS,
    },
    sandbox: {
      ...sandbox,
      providerLeaseMs: leaseAtLeastMs(sandbox.idleMs),
    },
    wrapper,
    supervisor,
  };
}

export const CONTROL_PLANE_TIMERS: ControlPlaneTimers = buildControlPlaneTimers(1);

export type SandboxIdlePolicy = SandboxInteractionPolicy;

/**
 * The idle policy for a sandbox from its routes' session origins. A sandbox
 * without routes keeps the interactive window so a released route (session
 * deletion, runtime-authorization refresh) does not stop a sandbox the next
 * prepare could reuse.
 */
export function sandboxIdlePolicyForOrigins(origins: readonly unknown[]): SandboxIdlePolicy {
  // A sandbox-v1 workspace is created and used by scripts, not by a person
  // watching a Web UI, so it gets the unattended window. Its own
  // `idle_timeout_ms` still wins over both policies.
  if (origins.some(origin => origin === 'sandbox-v1')) return 'unattended';
  return origins.length === 0 ||
    origins.some(origin => typeof origin === 'string' && isInteractiveSessionOrigin(origin))
    ? 'interactive'
    : 'unattended';
}

// Positive integer divisor that shortens internal deadline timers for local E2E. Pass `env` on the Worker/DO side or `process.env` in the wrapper. Development-only by absence from production config; do not add it to wrangler.jsonc.
export function resolveControlPlaneTimers(
  source: Record<string, string | undefined>
): ControlPlaneTimers {
  const raw = source[CONTROL_PLANE_TIMER_OVERRIDE_ENV];
  if (raw === undefined || !/^\d+$/.test(raw)) return CONTROL_PLANE_TIMERS;
  const divisor = Number(raw);
  return divisor >= 1 ? buildControlPlaneTimers(divisor) : CONTROL_PLANE_TIMERS;
}
// Ordinary compute admission budget for a sandbox-v1 workspace.
export const COMPUTE_ADMISSION_TIMEOUT_MS = 3_000;
// Factory admission adds a bounded STS + UTS grant check to ordinary compute admission.
export const FACTORY_DELIVERY_ADMISSION_TIMEOUT_MS = 10_000;
