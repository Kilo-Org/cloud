import { z } from 'zod';
import type { AlertSeverity } from './slo-config';
import { QUEUE_BACKLOG_THRESHOLDS } from './queue-backlog';

const CONSECUTIVE_BELOW_TO_RESOLVE = 3;

const TierStateSchema = z.discriminatedUnion('active', [
  z.object({
    active: z.literal(false),
    consecutiveBelowCount: z.literal(0),
  }),
  z.object({
    active: z.literal(true),
    consecutiveBelowCount: z
      .number()
      .int()
      .min(0)
      .max(CONSECUTIVE_BELOW_TO_RESOLVE - 1),
  }),
]);

type QueueBacklogTierState = z.infer<typeof TierStateSchema>;

// An active page state written before the episode rework also carried a
// `nextThresholdCount` band. The object schema drops unknown keys, so those
// persisted values still read as an open page episode.
const QueueBacklogStateSchema = z
  .object({
    ticket: TierStateSchema,
    page: TierStateSchema,
  })
  .refine(state => !state.page.active || state.ticket.active);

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
 */
export function transitionQueueBacklogState(
  state: QueueBacklogState,
  backlogCount: number
): QueueBacklogTransition {
  const ticket = transitionTier(state.ticket, backlogCount >= QUEUE_BACKLOG_THRESHOLDS.ticket);
  const page = transitionTier(state.page, backlogCount >= QUEUE_BACKLOG_THRESHOLDS.page);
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
