/**
 * Remote updates and ends for the per-session Live Activity and the Android
 * session notification (`.specs/mobile-session-live-activity.md`). The
 * aggregate refresh reads the facts of each followed session in the same
 * build, and this module turns them into one APNs push per iOS session card
 * token and one Expo data message per Android followed session. Both platforms
 * share one plan: the same content, the same unchanged-content skip, and the
 * same ends. Pure: all IO is injected.
 */

import {
  glanceableStatusKind,
  GLANCEABLE_STALE_MS,
  SESSION_CARD_FINISHED_DISMISS_MS,
  SESSION_LIVE_ACTIVITY_NAME,
  sessionCardSourceSchema,
  type SessionCardSource,
} from '@kilocode/app-shared/glanceable-agents-snapshot';
import {
  buildSessionLiveActivityContentState,
  isFinishedSessionCardStatus,
  type PushData,
  sessionCardStaleAtSeconds,
  sessionLiveActivityRelevance,
  type SessionLiveActivityContentState,
  type SessionCardStatusKind,
} from '@kilocode/notifications';

import type { LiveActivityPriority } from './apns-live-activity';
import { diagnosticMessageAcrossRpc } from './diagnostic-error';
import type { ExpoPushMessage } from './expo-push';
import type { GlanceableApnsContentState } from './glanceable-delivery';

export {
  SESSION_CARD_FINISHED_DISMISS_MS,
  SESSION_LIVE_ACTIVITY_NAME,
  sessionCardSourceSchema,
  type SessionCardSource,
};

/**
 * The stale window of a card that is not waiting on activity: the same window
 * the aggregate card uses, so an update iOS never confirms reads as last-known
 * after half an hour instead of staying current forever.
 */
export const SESSION_CARD_AGGREGATE_STALE_MS = GLANCEABLE_STALE_MS;

export type IosSessionActivityToken = { token: string; sessionId: string };

/** One followed session on one Android device: the device's Expo push token and the session. */
export type AndroidSessionOngoingToken = { token: string; sessionId: string };

/**
 * One data message to an Android session notification. The device renders it
 * from `content`; an end with `dismissAfterMs` 0 removes it at once.
 */
export type AndroidSessionSend = {
  token: string;
  sessionId: string;
  event: 'update' | 'end';
  content: SessionLiveActivityContentState;
  dismissAfterMs?: number;
};

export type SessionCardSend = {
  token: string;
  event: 'update' | 'end';
  content: GlanceableApnsContentState;
  priority: LiveActivityPriority;
  relevanceScore: number;
  /** Unix seconds; set on every end. */
  dismissalDateSeconds?: number;
  /** Unix seconds after which iOS dims the update as out of date. */
  staleAtSeconds?: number;
};

/**
 * The content a card last accepted, so an unchanged card is not pushed again.
 * An iOS card is keyed by its token. An Android device uses one token for
 * every session it follows, so its key also names the session
 * (`androidSessionMemoryKey`).
 */
export type SessionCardMemory = {
  list: () => Promise<Map<string, SessionLiveActivityContentState>>;
  put: (key: string, content: SessionLiveActivityContentState) => Promise<void>;
  delete: (keys: string[]) => Promise<void>;
};

export function androidSessionMemoryKey(token: string, sessionId: string): string {
  return `android:${sessionId}:${token}`;
}

/** The final per-card result of a batched platform delivery. */
export type SessionCardSendOutcome =
  | { status: 'accepted' }
  | { status: 'skipped' }
  | { status: 'failed'; error: unknown };

/** Each platform's IO is optional: a caller without it delivers the other platform only. */
export type SessionCardDeliveryDeps = {
  listIosSessionActivityTokens?: (
    userId: string,
    organizationId: string | null
  ) => Promise<IosSessionActivityToken[]>;
  /** Resolves true when APNs accepted the push. */
  sendIosSessionLiveActivity?: (
    send: SessionCardSend,
    timestampSeconds: number,
    isCurrent?: () => Promise<boolean>
  ) => Promise<boolean>;
  /** Batch APNs session card delivery, aligned with the sends in order. */
  sendIosSessionLiveActivities?: (
    sends: readonly SessionCardSend[],
    timestampSeconds: number,
    isCurrent?: () => Promise<boolean>
  ) => Promise<readonly SessionCardSendOutcome[]>;
  listAndroidSessionTokens?: (
    userId: string,
    organizationId: string | null
  ) => Promise<AndroidSessionOngoingToken[]>;
  /** Resolves true when Expo accepted the data message. */
  sendAndroidSessionLiveUpdate?: (
    send: AndroidSessionSend,
    isCurrent?: () => Promise<boolean>
  ) => Promise<boolean>;
  /** Batch Expo session card delivery, aligned with the sends in order. */
  sendAndroidSessionLiveUpdates?: (
    sends: readonly AndroidSessionSend[],
    isCurrent?: () => Promise<boolean>
  ) => Promise<readonly SessionCardSendOutcome[]>;
  sessionCardMemory?: SessionCardMemory;
  isCurrent?: () => Promise<boolean>;
};

/**
 * The Expo message for one Android session notification: a high-priority
 * data-only wake, like the aggregate wake, so FCM delivers it in Doze and no
 * system notification is drawn from it. The app draws the notification.
 */
export function sessionLiveUpdateExpoMessage(send: AndroidSessionSend): ExpoPushMessage {
  return {
    to: send.token,
    data: {
      type: 'session_live_update',
      schemaVersion: 1,
      event: send.event,
      content: send.content,
      ...(send.dismissAfterMs === undefined ? {} : { dismissAfterMs: send.dismissAfterMs }),
    } satisfies PushData,
    _contentAvailable: true,
    sound: null,
    priority: 'high',
  };
}

function sameContent(
  left: SessionLiveActivityContentState,
  right: SessionLiveActivityContentState
): boolean {
  // `updatedAt` changes on every build; only what the card shows counts.
  return (
    JSON.stringify({ ...left, updatedAt: null }) === JSON.stringify({ ...right, updatedAt: null })
  );
}

/** The content facts of one source row, for the shared builder. */
function rowFacts(sessionId: string, row: NonNullable<SessionCardSource['row']>) {
  return {
    id: sessionId,
    title: row.title,
    status: row.status,
    statusUpdatedAt: row.statusUpdatedAt,
    scheduledAt: row.scheduledAt,
    currentStep: row.summary?.step ?? undefined,
    plan: row.summary?.plan ?? undefined,
    changes: row.summary?.changes ?? undefined,
    permissionCommand: row.permissionCommand ?? undefined,
    lastActivityAt: row.lastActivityAt ?? undefined,
    costMicrodollars: row.costMicrodollars ?? undefined,
    failure: row.summary?.failure?.kind ?? null,
    startedAt: row.startedAt ?? undefined,
    prOpened: row.prOpened ?? false,
  };
}

/**
 * Plan the push for one session card token, or null when the card already
 * shows this content.
 *
 * - A session that is gone or out of scope ends at once.
 * - A finished session (`idle` or `failed`) ends with its finished content and
 *   stays on the Lock Screen for `SESSION_CARD_FINISHED_DISMISS_MS`.
 * - Every other change is an update. Entering needs input or a failed turn
 *   uses priority 10; a step-only change and every other update use 5, which
 *   does not count toward the iOS update budget. The refresh window coalesces
 *   the frequent step changes.
 */
export function planSessionCardSend(params: {
  token: string;
  sessionId: string;
  source: SessionCardSource;
  previous: SessionLiveActivityContentState | undefined;
  updatedAt: string;
  nowSeconds: number;
}): { send: SessionCardSend; content: SessionLiveActivityContentState } | null {
  const { token, sessionId, source, previous, updatedAt, nowSeconds } = params;
  const envelope = (content: SessionLiveActivityContentState): GlanceableApnsContentState => ({
    name: SESSION_LIVE_ACTIVITY_NAME,
    props: JSON.stringify(content),
  });

  if (source.row === null) {
    // The session is gone or the user lost access: end with no content (spec
    // "Ending" rule 2), never with the title the card showed before.
    const content: SessionLiveActivityContentState = {
      sessionId,
      title: null,
      statusKind: 'idle',
      statusSince: updatedAt,
      scheduledAt: null,
      awaitingPermission: false,
      approvalKey: null,
      updatedAt,
    };
    return {
      content,
      send: {
        token,
        event: 'end',
        content: envelope(content),
        priority: 10,
        relevanceScore: sessionLiveActivityRelevance('idle', content.statusSince),
        dismissalDateSeconds: nowSeconds,
      },
    };
  }

  const statusKind = glanceableStatusKind(source.row.status);
  const content = buildSessionLiveActivityContentState(rowFacts(sessionId, source.row), {
    approvalKey: source.row.approvalKey,
    updatedAt,
    // Keep the shown timer when the row carries no status time and the kind
    // did not change; a fresh time on every build would restart it.
    statusSinceFallback: previous?.statusKind === statusKind ? previous.statusSince : updatedAt,
    previous,
  });
  if (isFinishedSessionCardStatus(content.statusKind)) {
    return {
      content,
      send: {
        token,
        event: 'end',
        content: envelope(content),
        priority: 10,
        relevanceScore: sessionLiveActivityRelevance(content.statusKind, content.statusSince),
        dismissalDateSeconds: nowSeconds + SESSION_CARD_FINISHED_DISMISS_MS / 1000,
      },
    };
  }
  if (previous !== undefined && sameContent(previous, content)) return null;
  return {
    content,
    send: {
      token,
      event: 'update',
      content: envelope(content),
      priority: urgentKind(content.statusKind, previous) ? 10 : 5,
      relevanceScore: sessionLiveActivityRelevance(content.statusKind, content.statusSince),
      // The quiet window for a working card, the aggregate window otherwise.
      staleAtSeconds: sessionCardStaleAtSeconds(
        content,
        nowSeconds + SESSION_CARD_AGGREGATE_STALE_MS / 1000
      ),
    },
  };
}

/** True when an update moves the card into a state that wakes the user. */
function urgentKind(
  kind: SessionCardStatusKind,
  previous: SessionLiveActivityContentState | undefined
): boolean {
  if (kind === previous?.statusKind) return false;
  return kind === 'needsInput' || kind === 'failed';
}

type SessionCardTarget = {
  platform: 'ios' | 'android';
  token: string;
  sessionId: string;
  /** The memory key: the token on iOS, the token and session on Android. */
  key: string;
};

async function listTargets(
  params: { userId: string; organizationId: string | null },
  deps: SessionCardDeliveryDeps
): Promise<SessionCardTarget[]> {
  const hasIos =
    deps.sendIosSessionLiveActivities !== undefined ||
    deps.sendIosSessionLiveActivity !== undefined;
  const hasAndroid =
    deps.sendAndroidSessionLiveUpdates !== undefined ||
    deps.sendAndroidSessionLiveUpdate !== undefined;
  const [ios, android] = await Promise.all([
    hasIos ? (deps.listIosSessionActivityTokens?.(params.userId, params.organizationId) ?? []) : [],
    hasAndroid ? (deps.listAndroidSessionTokens?.(params.userId, params.organizationId) ?? []) : [],
  ]);
  return [
    ...ios.map(({ token, sessionId }) => ({
      platform: 'ios' as const,
      token,
      sessionId,
      key: token,
    })),
    ...android.map(({ token, sessionId }) => ({
      platform: 'android' as const,
      token,
      sessionId,
      key: androidSessionMemoryKey(token, sessionId),
    })),
  ];
}

function plannedAndroidSend(
  target: SessionCardTarget,
  plan: { send: SessionCardSend; content: SessionLiveActivityContentState },
  params: { nowSeconds: number }
): AndroidSessionSend {
  const { send, content } = plan;
  const dismissAfterMs =
    send.event === 'end'
      ? Math.max(0, ((send.dismissalDateSeconds ?? params.nowSeconds) - params.nowSeconds) * 1000)
      : undefined;
  return {
    token: target.token,
    sessionId: target.sessionId,
    event: send.event,
    content,
    ...(dismissAfterMs === undefined ? {} : { dismissAfterMs }),
  };
}

/** Send one planned card; resolves true when the transport accepted it. */
async function sendPlanned(
  target: SessionCardTarget,
  plan: { send: SessionCardSend; content: SessionLiveActivityContentState },
  params: { timestampSeconds: number; nowSeconds: number },
  deps: SessionCardDeliveryDeps
): Promise<boolean> {
  if (target.platform === 'ios') {
    return (
      (await deps.sendIosSessionLiveActivity?.(
        plan.send,
        params.timestampSeconds,
        deps.isCurrent
      )) ?? false
    );
  }
  return (
    (await deps.sendAndroidSessionLiveUpdate?.(
      plannedAndroidSend(target, plan, params),
      deps.isCurrent
    )) ?? false
  );
}

/** Only an allowlisted HTTP transport status from an error is safe to log. */
function boundedTransportStatus(reason: unknown): number | undefined {
  if (typeof reason !== 'object' || reason === null) return undefined;
  for (const field of ['statusCode', 'status', 'httpStatus'] as const) {
    const value = (reason as Record<string, unknown>)[field];
    if (typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599) {
      return value;
    }
  }
  return undefined;
}

/**
 * Push every followed session card in one scope, on both platforms. A card
 * whose session the build did not read (a card followed while the build ran)
 * waits for the refresh its registration requested. `'end_all'` ends every
 * card in the scope at once: the user lost access to it.
 */
export async function deliverSessionCards(
  params: {
    userId: string;
    organizationId: string | null;
    sources: readonly SessionCardSource[] | 'end_all';
    updatedAt: string;
    timestampSeconds: number;
    nowSeconds: number;
  },
  deps: SessionCardDeliveryDeps
): Promise<void> {
  const targets = await listTargets(params, deps);
  const memory =
    (await deps.sessionCardMemory?.list()) ?? new Map<string, SessionLiveActivityContentState>();
  const live = new Set(targets.map(({ key }) => key));
  const forgotten = [...memory.keys()].filter(key => !live.has(key));
  if (forgotten.length > 0) await deps.sessionCardMemory?.delete(forgotten);

  const sources =
    params.sources === 'end_all'
      ? null
      : new Map(params.sources.map(source => [source.sessionId, source]));
  const sends = targets.flatMap(target => {
    const { token, sessionId, key } = target;
    const source = sources === null ? { sessionId, row: null } : sources.get(sessionId);
    if (source === undefined) return [];
    const plan = planSessionCardSend({
      token,
      sessionId,
      source,
      previous: memory.get(key),
      updatedAt: params.updatedAt,
      nowSeconds: params.nowSeconds,
    });
    return plan === null ? [] : [{ target, plan }];
  });
  if (sends.length === 0) return;
  if (deps.isCurrent && !(await deps.isCurrent())) return;

  const failures = new Map<string, number>();
  const recordFailure = (reason: unknown) => {
    const label = diagnosticMessageAcrossRpc('session_card_delivery', reason);
    const status = boundedTransportStatus(reason);
    const key =
      status === undefined || label.includes(`status=${status}`)
        ? label
        : `${label}; status=${status}`;
    failures.set(key, (failures.get(key) ?? 0) + 1);
  };
  const deliverOutcome = async (item: (typeof sends)[number], outcome: SessionCardSendOutcome) => {
    if (outcome.status === 'failed') {
      recordFailure(outcome.error);
      return;
    }
    if (outcome.status !== 'accepted') return;
    try {
      // An accepted end retires the card's row, so its memory goes with it.
      if (item.plan.send.event === 'end') await deps.sessionCardMemory?.delete([item.target.key]);
      else await deps.sessionCardMemory?.put(item.target.key, item.plan.content);
    } catch (error) {
      recordFailure(error);
    }
  };
  const runPlatform = async (
    items: typeof sends,
    batch: ((items: typeof sends) => Promise<readonly SessionCardSendOutcome[]>) | undefined,
    single: ((item: (typeof sends)[number]) => Promise<boolean>) | undefined
  ) => {
    if (items.length === 0) return;
    let outcomes: readonly SessionCardSendOutcome[];
    if (batch !== undefined) {
      try {
        outcomes = await batch(items);
      } catch (error) {
        outcomes = items.map(() => ({ status: 'failed' as const, error }));
      }
    } else if (single !== undefined) {
      outcomes = await Promise.all(
        items.map(async item => {
          try {
            return (await single(item))
              ? ({ status: 'accepted' } as const)
              : ({ status: 'skipped' } as const);
          } catch (error) {
            return { status: 'failed' as const, error };
          }
        })
      );
    } else {
      return;
    }
    await Promise.allSettled(
      items.map((item, index) => deliverOutcome(item, outcomes[index] ?? { status: 'skipped' }))
    );
  };
  const iosItems = sends.filter(({ target }) => target.platform === 'ios');
  const androidItems = sends.filter(({ target }) => target.platform === 'android');
  const iosBatch = deps.sendIosSessionLiveActivities;
  const androidBatch = deps.sendAndroidSessionLiveUpdates;
  await Promise.allSettled([
    runPlatform(
      iosItems,
      iosBatch === undefined
        ? undefined
        : items =>
            iosBatch(
              items.map(item => item.plan.send),
              params.timestampSeconds,
              deps.isCurrent
            ),
      deps.sendIosSessionLiveActivity === undefined
        ? undefined
        : item => sendPlanned(item.target, item.plan, params, deps)
    ),
    runPlatform(
      androidItems,
      androidBatch === undefined
        ? undefined
        : items =>
            androidBatch(
              items.map(item => plannedAndroidSend(item.target, item.plan, params)),
              deps.isCurrent
            ),
      deps.sendAndroidSessionLiveUpdate === undefined
        ? undefined
        : item => sendPlanned(item.target, item.plan, params, deps)
    ),
  ]);
  const failed = [...failures.values()].reduce((total, count) => total + count, 0);
  if (failed > 0) {
    const boundedFailures = Object.fromEntries(
      [...failures.entries()].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    );
    console.warn('Some session card sends failed', {
      attempted: sends.length,
      failed,
      failures: boundedFailures,
    });
  }
}
