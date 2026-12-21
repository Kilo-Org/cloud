import 'server-only';

import { RequestDeadlineError, withDeadline } from '@kilocode/event-service';
import {
  CONTROL_PLANE_PROCEDURE_BUDGET_MS,
  ControlPlaneReadBudgetExceededError,
} from '@kilocode/web-shared/lib/trpc/control-plane-budget';

/**
 * Budget held back from the mobile procedure budget so a read that expires
 * still sends its answer before that outer budget turns the whole call into an
 * opaque `INTERNAL_SERVER_ERROR`.
 */
const RESPONSE_SLACK_MS = 2_000;

/**
 * The context fields that say whether the caller has a mobile procedure
 * budget: `createTRPCContext` stamps `controlPlaneStartedAt` for a mobile
 * client only, so its presence is the same test the budget middleware makes.
 * `trpcPath` is the procedure path `baseProcedure` puts on the context; it
 * names the read in the expiry line.
 */
export type ControlPlaneReadClock = { controlPlaneStartedAt?: number; trpcPath?: string };

/**
 * What remains of the mobile procedure budget for one read, or null for a
 * caller with no mobile budget (web, CLI, tests). Resolvers that hand a
 * deadline to an outbound call use the same value {@link
 * withControlPlaneReadBudget} hands the read, so the transport's cutoff and
 * the read's abort signal describe one window.
 */
export function controlPlaneReadBudgetMs(clock: ControlPlaneReadClock): number | null {
  return remainingBudgetMs(clock);
}

export type ControlPlaneReadBudgetOptions<TResult> = {
  /** The procedure context (`ctx`); only the budget clock and path are read. */
  clock: ControlPlaneReadClock;
  /** Retryable copy for the deadline answer. Fixed text, never an upstream message. */
  message: string;
  /** The read. A fetch forwards `signal`; a database read can ignore it. */
  read: (signal: AbortSignal) => Promise<TResult>;
  /**
   * Deadline for a caller with no mobile procedure budget (web, CLI, tests).
   * When set, those callers are bounded by this value through the same typed
   * retryable answer and structured expiry line as a mobile budget; when
   * omitted they stay untouched.
   */
  fallbackTimeoutMs?: number;
};

/** Where the read was when the budget ran out. */
type ReadBudgetPhase = 'before_read' | 'during_read';

/**
 * Budget for one read, or null for a caller with no mobile budget (web, CLI,
 * tests).
 */
function remainingBudgetMs(clock: ControlPlaneReadClock): number | null {
  if (clock.controlPlaneStartedAt === undefined) return null;
  return (
    CONTROL_PLANE_PROCEDURE_BUDGET_MS -
    (performance.now() - clock.controlPlaneStartedAt) -
    RESPONSE_SLACK_MS
  );
}

/**
 * Bound one read inside a mobile control-plane procedure.
 *
 * The app gives each control-plane call 15 s and the server budgets the whole
 * procedure at 10 s (`control-plane-budget.ts`). Without a bound of its own a
 * read that stalls leaves that outer budget to fire, and the app is told the
 * procedure failed as an internal error 10 s later at the earliest. This runs
 * the read under what remains of the procedure budget (minus
 * {@link RESPONSE_SLACK_MS}) and answers the stall with the typed
 * {@link ControlPlaneReadBudgetExceededError}: a retryable state the app
 * already renders, reached before the outer budget.
 *
 * Each expiry writes one line (`control_plane_read_budget_exceeded`) with the
 * phase, the budget the read was granted (`remainingBudgetMs`), the elapsed
 * time since the shared budget or fallback deadline started (`elapsedMs`), and
 * the procedure path, so expiries stay countable once Sentry stops reporting
 * them.
 *
 * Web and CLI callers are returned untouched when no `fallbackTimeoutMs` is
 * given — they have no such budget and may legitimately wait for a slow read.
 * With `fallbackTimeoutMs`, those callers get the same deadline answer and
 * expiry line so a slow read is still a counted, retryable outcome rather than
 * an unclassified failure.
 *
 * The deadline only settles this promise; a read that ignores `signal` keeps
 * running to its own end. That is the same trade the procedure budget makes and
 * the reason the settled answer stays retryable.
 */
export async function withControlPlaneReadBudget<TResult>({
  clock,
  message,
  read,
  fallbackTimeoutMs,
}: ControlPlaneReadBudgetOptions<TResult>): Promise<TResult> {
  const remainingMs = remainingBudgetMs(clock);
  if (remainingMs === null && fallbackTimeoutMs === undefined) {
    return read(new AbortController().signal);
  }
  const budgetMs = remainingMs ?? fallbackTimeoutMs ?? 0;
  const clockStart = clock.controlPlaneStartedAt ?? performance.now();

  if (budgetMs <= 0) {
    logReadBudgetExceeded({ clock, phase: 'before_read', budgetMs, clockStart });
    throw new ControlPlaneReadBudgetExceededError(message);
  }

  try {
    return await withDeadline(budgetMs, signal => read(signal));
  } catch (error) {
    if (error instanceof RequestDeadlineError) {
      logReadBudgetExceeded({ clock, phase: 'during_read', budgetMs, clockStart });
      throw new ControlPlaneReadBudgetExceededError(message, error);
    }
    throw error;
  }
}

/**
 * One line per expiry. `remainingBudgetMs` is what the read was granted: a
 * value at or below zero means the shared window was already spent when the
 * read would have started. `elapsedMs` is the time since the shared request
 * budget started, or since the fallback deadline started for a caller without
 * a mobile budget. The two fields say where the read was when the window
 * closed; they do not attribute that time to any procedure, because tRPC runs
 * the calls of one batch concurrently under one clock. No input, user or
 * header value is read.
 */
function logReadBudgetExceeded({
  clock,
  phase,
  budgetMs,
  clockStart,
}: {
  clock: ControlPlaneReadClock;
  phase: ReadBudgetPhase;
  budgetMs: number;
  clockStart: number;
}): void {
  try {
    const elapsedMs = performance.now() - clockStart;
    console.log(
      JSON.stringify({
        type: 'control_plane_read_budget_exceeded',
        path: clock.trpcPath,
        phase,
        remainingBudgetMs: Math.round(budgetMs),
        elapsedMs: Math.round(elapsedMs),
      })
    );
  } catch {
    // Logging must never throw into the request path.
  }
}
