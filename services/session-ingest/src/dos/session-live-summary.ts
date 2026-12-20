import {
  sdkAssistantErrorSchema,
  sessionLivePlan,
  sessionLiveToolStep,
  type SessionLiveChanges,
  type SessionLiveFailureKind,
  type SessionLiveSummary,
} from '@kilocode/session-ingest-contracts';
import { webUrlHost } from '@kilocode/worker-utils';

/**
 * Derive the small session card summary from the ingest items. The state is a
 * fold: the DO keeps the running value in its ingest meta and passes only the
 * newest batch, so the derivation never rescans the session. The stored value
 * carries only short display text (a file basename, a plan step, a tool
 * target); assistant message text is never read.
 */

type ToolStatus = 'pending' | 'running' | 'completed' | 'error';

const EMPTY_RECORD: Record<string, unknown> = Object.freeze({});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isToolStatus(value: unknown): value is ToolStatus {
  return value === 'pending' || value === 'running' || value === 'completed' || value === 'error';
}

export type SessionLiveSummaryState = SessionLiveSummary;

/** The running value before any item arrived: nothing known yet. */
export const EMPTY_SESSION_LIVE_SUMMARY_STATE: SessionLiveSummaryState = {
  step: null,
  plan: null,
  changes: null,
  failure: null,
};

/** Whether the two running values differ in a field the session card draws. */
export function sessionLiveSummaryChanged(
  previous: SessionLiveSummaryState,
  next: SessionLiveSummaryState
): boolean {
  if (previous.step !== next.step) {
    const a = previous.step;
    const b = next.step;
    if (a === null || b === null || a.verb !== b.verb || a.target !== b.target) return true;
  }
  if (previous.plan !== next.plan) {
    const a = previous.plan;
    const b = next.plan;
    if (
      a === null ||
      b === null ||
      a.done !== b.done ||
      a.total !== b.total ||
      a.current !== b.current
    ) {
      return true;
    }
  }
  if (previous.changes !== next.changes) {
    const a = previous.changes;
    const b = next.changes;
    if (
      a === null ||
      b === null ||
      a.files !== b.files ||
      a.added !== b.added ||
      a.removed !== b.removed
    ) {
      return true;
    }
  }
  if (previous.failure !== next.failure) {
    const a = previous.failure;
    const b = next.failure;
    if (a === null || b === null || a.kind !== b.kind) return true;
  }
  return false;
}

function changesFromSnapshot(data: unknown): SessionLiveChanges | null {
  if (!Array.isArray(data)) return null;
  let added = 0;
  let removed = 0;
  for (const entry of data) {
    if (!isRecord(entry) || typeof entry.file !== 'string') return null;
    const additions = entry.additions;
    const deletions = entry.deletions;
    if (additions !== undefined && (typeof additions !== 'number' || !Number.isFinite(additions))) {
      return null;
    }
    if (deletions !== undefined && (typeof deletions !== 'number' || !Number.isFinite(deletions))) {
      return null;
    }
    added += Math.max(0, additions ?? 0);
    removed += Math.max(0, deletions ?? 0);
  }
  return { files: data.length, added, removed };
}

/** Map one assistant error name to a failure kind. */
export function failureKindForAssistantError(name: string): SessionLiveFailureKind {
  switch (name) {
    case 'ProviderAuthError':
    case 'APIError':
      return 'provider';
    case 'MessageAbortedError':
      return 'cancelled';
    default:
      return 'other';
  }
}

/** The failure kind an errored tool part reports, or null when it did not fail. */
export function failureKindForToolPart(raw: unknown): SessionLiveFailureKind | null {
  if (!isRecord(raw) || raw.type !== 'tool' || typeof raw.tool !== 'string') return null;
  const rawState = raw.state;
  if (!isRecord(rawState) || rawState.status !== 'error') return null;
  const input = rawState.input;
  if (input !== undefined && !isRecord(input)) return null;
  return 'tool';
}

export type SessionLiveBatchItem = { type: string; data: unknown };

/**
 * Fold the newest batch into the running state. Items apply in array order, so
 * the newest item of a kind wins when one batch carries several. `status` is
 * the status the same batch reported (already read by the caller): a new turn
 * clears the failure of the turn before it. The returned value is fresh; the
 * input is never mutated.
 */
export function foldSessionLiveSummary(
  state: SessionLiveSummaryState,
  batch: readonly SessionLiveBatchItem[],
  status: string | null
): SessionLiveSummaryState {
  let step = state.step;
  let plan = state.plan;
  let changes = state.changes;
  let failure: SessionLiveSummaryState['failure'] = state.failure;
  let batchStatus: string | null = null;
  let lastStepTool: string | null = null;
  let lastStepInput: Record<string, unknown> = EMPTY_RECORD;
  let lastStepIsThinking = false;
  let hasTodoInput = false;
  let lastTodoInput: Record<string, unknown> = EMPTY_RECORD;
  let hasDiff = false;
  let lastDiffData: unknown;
  const callerBusy = isBusy(status);
  let lastPendingError: unknown;
  let extraPendingErrors: unknown[] | null = null;

  for (const item of batch) {
    switch (item.type) {
      case 'part': {
        const data = item.data;
        if (!isRecord(data)) break;
        const partType = data.type;
        if (partType === 'tool') {
          const name = data.tool;
          const rawState = data.state;
          if (typeof name !== 'string' || !isRecord(rawState)) break;
          const toolStatus = rawState.status;
          if (!isToolStatus(toolStatus)) break;
          const rawInput = rawState.input;
          if (rawInput !== undefined && !isRecord(rawInput)) break;
          const input = rawInput ?? EMPTY_RECORD;
          if (name.length === 9 && name.toLowerCase() === 'todowrite') {
            hasTodoInput = true;
            lastTodoInput = input;
          }
          if (toolStatus === 'pending' || toolStatus === 'running') {
            lastStepTool = name;
            lastStepInput = input;
            lastStepIsThinking = false;
          } else if (toolStatus === 'error' && !callerBusy) {
            failure = { kind: 'tool' };
            lastPendingError = undefined;
            extraPendingErrors = null;
          }
        } else if (partType === 'reasoning' && isBusy(status ?? batchStatus)) {
          lastStepTool = null;
          lastStepIsThinking = true;
        }
        break;
      }
      case 'message': {
        if (callerBusy) break;
        const data = item.data;
        if (isRecord(data) && data.role === 'assistant' && data.error !== undefined) {
          if (lastPendingError !== undefined) {
            if (extraPendingErrors === null) extraPendingErrors = [lastPendingError];
            else extraPendingErrors.push(lastPendingError);
          }
          lastPendingError = data.error;
        }
        break;
      }
      case 'session_diff': {
        hasDiff = true;
        lastDiffData = item.data;
        break;
      }
      case 'session_status': {
        const next = (item.data as { status?: unknown } | null)?.status;
        if (typeof next === 'string') batchStatus = next;
        break;
      }
      case 'session_close': {
        if (callerBusy) break;
        const reason = (item.data as { reason?: unknown } | null)?.reason;
        // `superseded` hands the turn off to a queued follow-up, so it reports no
        // failure, the same as `completed`.
        if (reason === 'error') {
          failure = { kind: 'other' };
          lastPendingError = undefined;
          extraPendingErrors = null;
        } else if (reason === 'interrupted') {
          failure = { kind: 'cancelled' };
          lastPendingError = undefined;
          extraPendingErrors = null;
        }
        break;
      }
      default:
        break;
    }
  }

  if (lastStepTool !== null) {
    step = sessionLiveToolStep(lastStepTool, lastStepInput, webUrlHost);
  } else if (lastStepIsThinking) {
    step = { verb: 'thinking', target: null };
  }
  if (hasTodoInput) plan = sessionLivePlan(lastTodoInput);
  if (hasDiff) changes = changesFromSnapshot(lastDiffData);

  // A new turn clears the failure of the turn before it.
  const effectiveStatus = status ?? batchStatus;
  if (isBusy(effectiveStatus)) {
    return { step, plan, changes, failure: null };
  }

  if (lastPendingError !== undefined) {
    const parsedError = sdkAssistantErrorSchema.safeParse(lastPendingError);
    if (parsedError.success) {
      failure = { kind: failureKindForAssistantError(parsedError.data.name) };
    } else if (extraPendingErrors !== null) {
      for (let i = extraPendingErrors.length - 1; i >= 0; i--) {
        const earlier = sdkAssistantErrorSchema.safeParse(extraPendingErrors[i]);
        if (earlier.success) {
          failure = { kind: failureKindForAssistantError(earlier.data.name) };
          break;
        }
      }
    }
  }

  return { step, plan, changes, failure };
}

/** At most one live-summary persist per window; the newest value wins after it. */
export const LIVE_SUMMARY_PERSIST_THROTTLE_MS = 10_000;

/**
 * Whether this batch persists the summary: always on a status transition or a
 * failure change, otherwise at most once per window.
 */
export function decideLiveSummaryPersist(args: {
  nowMs: number;
  statusTransition: boolean;
  failureChanged: boolean;
  lastPersistedAtMs: number | null;
}): boolean {
  if (args.statusTransition || args.failureChanged) return true;
  if (args.lastPersistedAtMs === null) return true;
  return args.nowMs - args.lastPersistedAtMs >= LIVE_SUMMARY_PERSIST_THROTTLE_MS;
}

/**
 * Apply the status transition after a batch. A new turn (busy) clears the
 * finished-turn failure; an idle transition clears the live step and plan.
 * The caller derives `status` from the metadata change it already computed.
 */
export function applySessionLiveSummaryStatus(
  state: SessionLiveSummaryState,
  status: string | null
): SessionLiveSummaryState {
  if (isBusy(status)) return { ...state, failure: null };
  if (status === 'idle') return { ...state, step: null, plan: null };
  return state;
}

function isBusy(status: string | null): boolean {
  return status === 'busy' || status === 'working' || status === 'running';
}
