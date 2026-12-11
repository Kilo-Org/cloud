import { z } from 'zod';
import type { AlertSeverity } from './slo-config';
import { QUEUE_BACKLOG_THRESHOLDS } from './queue-backlog';

const CONSECUTIVE_BELOW_TO_RESOLVE = 3;

/**
 * The last release before the episode rework required an active page state to
 * carry `nextThresholdCount` and re-paged at each band above the page
 * threshold. The new code writes the field so a rollback can read the state,
 * but paging here never consults it: a rollback resumes band paging from the
 * band that was current when this code last paged.
 */
const LEGACY_PAGE_ESCALATION_INTERVAL = 100_000;

const InactiveTierStateSchema = z.object({
  active: z.literal(false),
  consecutiveBelowCount: z.literal(0),
});

const ActiveTierStateSchema = z.object({
  active: z.literal(true),
  consecutiveBelowCount: z
    .number()
    .int()
    .min(0)
    .max(CONSECUTIVE_BELOW_TO_RESOLVE - 1),
});

const TierStateSchema = z.discriminatedUnion('active', [
  InactiveTierStateSchema,
  ActiveTierStateSchema,
]);

const PageStateSchema = z.discriminatedUnion('active', [
  InactiveTierStateSchema,
  ActiveTierStateSchema.extend({
    nextThresholdCount: z.number().int().optional(),
  }),
]);

// A page state written before this change also carried `nextThresholdCount`
// and any other unknown keys; `z.object` drops them, so persisted values still
// read as an open page episode.
const QueueBacklogStateSchema = z
  .object({
    ticket: TierStateSchema,
    page: PageStateSchema,
  })
  .refine(state => !state.page.active || state.ticket.active);

type QueueBacklogTierState = z.infer<typeof TierStateSchema>;
type PageState = z.infer<typeof PageStateSchema>;
export type QueueBacklogState = z.infer<typeof QueueBacklogStateSchema>;

type QueueBacklogTransition = {
  state: QueueBacklogState;
  alert: { severity: AlertSeverity; thresholdCount: number } | null;
  stateChanged: boolean;
};

function inactiveTierState(): QueueBacklogTierState {
  return { active: false, consecutiveBelowCount: 0 };
}

function inactiveQueueBacklogState(): QueueBacklogState {
  return {
    ticket: inactiveTierState(),
    page: inactiveTierState(),
  };
}

function legacyNextThresholdCount(backlogCount: number): number {
  const bandsAbovePage = Math.floor(
    (Math.max(backlogCount, QUEUE_BACKLOG_THRESHOLDS.page) - QUEUE_BACKLOG_THRESHOLDS.page) /
      LEGACY_PAGE_ESCALATION_INTERVAL
  );
  return QUEUE_BACKLOG_THRESHOLDS.page + (bandsAbovePage + 1) * LEGACY_PAGE_ESCALATION_INTERVAL;
}

/**
 * One tier pages when it crosses its threshold and stays silent until three
 * consecutive observations below the threshold close it. A tick that is above
 * threshold while recovering resets the streak without paging.
 */
function transitionTier(
  state: QueueBacklogTierState,
  aboveThreshold: boolean
): { state: QueueBacklogTierState; crossedThreshold: boolean } {
  if (aboveThreshold) {
    if (!state.active) {
      return {
        state: { active: true, consecutiveBelowCount: 0 },
        crossedThreshold: true,
      };
    }

    if (state.consecutiveBelowCount > 0) {
      return {
        state: { active: true, consecutiveBelowCount: 0 },
        crossedThreshold: false,
      };
    }

    return { state, crossedThreshold: false };
  }

  if (!state.active) return { state, crossedThreshold: false };

  const consecutiveBelowCount = state.consecutiveBelowCount + 1;
  if (consecutiveBelowCount >= CONSECUTIVE_BELOW_TO_RESOLVE) {
    return { state: inactiveTierState(), crossedThreshold: false };
  }

  return {
    state: { active: true, consecutiveBelowCount },
    crossedThreshold: false,
  };
}

/**
 * A larger backlog needs the same read of backlog age, consumer concurrency
 * and DeleteMessage outcomes, so growth never pages again inside an episode.
 * The rollback-only band field is stamped when the episode opens.
 */
function transitionPage(
  state: PageState,
  backlogCount: number
): { state: PageState; crossedThreshold: boolean } {
  if (backlogCount >= QUEUE_BACKLOG_THRESHOLDS.page) {
    if (!state.active) {
      return {
        state: {
          active: true,
          consecutiveBelowCount: 0,
          nextThresholdCount: legacyNextThresholdCount(backlogCount),
        },
        crossedThreshold: true,
      };
    }

    if (state.consecutiveBelowCount > 0) {
      return {
        state: {
          ...state,
          consecutiveBelowCount: 0,
          nextThresholdCount: state.nextThresholdCount ?? legacyNextThresholdCount(backlogCount),
        },
        crossedThreshold: false,
      };
    }

    return { state, crossedThreshold: false };
  }

  if (!state.active) return { state, crossedThreshold: false };

  const consecutiveBelowCount = state.consecutiveBelowCount + 1;
  if (consecutiveBelowCount >= CONSECUTIVE_BELOW_TO_RESOLVE) {
    return { state: inactiveTierState(), crossedThreshold: false };
  }

  return {
    state: { ...state, consecutiveBelowCount },
    crossedThreshold: false,
  };
}

export function transitionQueueBacklogState(
  state: QueueBacklogState,
  backlogCount: number
): QueueBacklogTransition {
  const ticket = transitionTier(state.ticket, backlogCount >= QUEUE_BACKLOG_THRESHOLDS.ticket);
  const page = transitionPage(state.page, backlogCount);
  const stateChanged = ticket.state !== state.ticket || page.state !== state.page;
  let alert: QueueBacklogTransition['alert'] = null;

  if (page.crossedThreshold) {
    alert = { severity: 'page', thresholdCount: QUEUE_BACKLOG_THRESHOLDS.page };
  } else if (ticket.crossedThreshold) {
    alert = { severity: 'ticket', thresholdCount: QUEUE_BACKLOG_THRESHOLDS.ticket };
  }

  return {
    state: stateChanged ? { ticket: ticket.state, page: page.state } : state,
    alert,
    stateChanged,
  };
}

function stateKey(queueId: string): string {
  return `o11y:queue_backlog:${queueId}`;
}

export async function readQueueBacklogState(
  kv: KVNamespace,
  queueId: string
): Promise<QueueBacklogState> {
  const raw = await kv.get(stateKey(queueId));
  if (raw === null) return inactiveQueueBacklogState();

  try {
    const parsed = QueueBacklogStateSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : inactiveQueueBacklogState();
  } catch {
    return inactiveQueueBacklogState();
  }
}

export async function writeQueueBacklogState(
  kv: KVNamespace,
  queueId: string,
  state: QueueBacklogState
): Promise<void> {
  await kv.put(stateKey(queueId), JSON.stringify(state));
}
