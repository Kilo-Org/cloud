import { GLANCEABLE_STALE_MS } from '@kilocode/app-shared/glanceable-agents-snapshot';
import { sessionLiveActivityRelevance } from '@kilocode/notifications/schemas';
import { type LiveActivity } from 'expo-widgets';

import {
  assertSurfaceFailureHandled,
  createSurfaceFeedbackStore,
  type SurfaceAttempt,
  type SurfaceFeedback,
} from '@/lib/surface-feedback';
import { getSessionLiveActivity, type SessionLiveActivityProps } from './session-live-activity';

/**
 * The native reads every session card writer shares, and the Approve press
 * state a card draws (`.specs/mobile-session-live-activity.md`). The follow
 * controller (`session-follow.ts`) and the press handler (`interaction.ts`)
 * both write cards through these, so a press and a tray update draw the same
 * content with the same stale date and relevance.
 */

export type SessionActivity = LiveActivity<SessionLiveActivityProps>;

type SessionCardPressFailure = {
  readonly kind: 'approve-failed';
  readonly notice: string;
};

/**
 * One approval request on one card. The request is part of the key, so a later
 * request for the same session can never inherit an older one's press state.
 */
type SessionCardPressKey = string;

/** ActivityKit takes the stale window in seconds. */
export const SESSION_CARD_STALE_AFTER_SECONDS = GLANCEABLE_STALE_MS / 1000;

const presses = createSurfaceFeedbackStore<SessionCardPressKey, SessionCardPressFailure>();

/** Every native session card, or null when ActivityKit cannot be read. */
export function readSessionCards(includeEnded: boolean): SessionActivity[] | null {
  try {
    return getSessionLiveActivity().getInstances(includeEnded);
  } catch {
    return null;
  }
}

/**
 * The native facts the follow controller needs for each card's counts, plus
 * whether the card is live. A sync reads these once and the aggregate card
 * reuses them instead of calling into ActivityKit again for the same refresh.
 */
export type SessionCardStatusSummary = {
  readonly live: boolean;
  readonly statusKind: SessionLiveActivityProps['statusKind'];
  readonly awaitingPermission: boolean;
};

type SessionCardSummaryEntry = {
  readonly summary: SessionCardStatusSummary;
  readonly readAt: number;
};

/** Bound the cache so cards from past launches cannot accumulate. */
export const SESSION_CARD_SUMMARY_MAX_ENTRIES = 64;
/** Short window so native changes made outside JavaScript are seen promptly. */
export const SESSION_CARD_SUMMARY_TTL_MS = 1_000;

/** Native ActivityKit identity: `getInstances()` wraps the same card in a fresh object. */
function summaryKey(activity: SessionActivity): string {
  return activity.getId();
}

const summaries = new Map<string, SessionCardSummaryEntry>();

function isSummaryFresh(entry: SessionCardSummaryEntry, now: number): boolean {
  const age = now - entry.readAt;
  return age >= 0 && age < SESSION_CARD_SUMMARY_TTL_MS;
}

/** Summarize one card from props already read locally. */
export function summarizeSessionCard(
  props: SessionLiveActivityProps | null | undefined,
  live: boolean
): SessionCardStatusSummary {
  return {
    live,
    statusKind: props?.statusKind,
    awaitingPermission: props?.awaitingPermission === true,
  };
}

/** Remember a summary for a card whose props this process just read or drew. */
export function recordSessionCardSummary(
  activity: SessionActivity,
  summary: SessionCardStatusSummary,
  now: number = Date.now()
): void {
  const key = summaryKey(activity);
  summaries.delete(key);
  summaries.set(key, { summary, readAt: now });
  while (summaries.size > SESSION_CARD_SUMMARY_MAX_ENTRIES) {
    const oldest = summaries.keys().next().value;
    if (oldest === undefined) {
      return;
    }
    summaries.delete(oldest);
  }
}

/**
 * Read a card's native state and props once and remember its summary. The
 * caller gets the props from the same read, so a sync does not read the card
 * twice.
 */
export function refreshSessionCardSummary(activity: SessionActivity, now: number = Date.now()) {
  const props = activity.getProps() ?? null;
  const { state } = activity.getInfo();
  const summary = summarizeSessionCard(props, state === 'active' || state === 'stale');
  recordSessionCardSummary(activity, summary, now);
  return { props, summary };
}

/** The card's cached summary when fresh, otherwise one native refresh. */
export function readSessionCardSummary(
  activity: SessionActivity,
  now: number = Date.now()
): SessionCardStatusSummary {
  const entry = summaries.get(summaryKey(activity));
  if (entry !== undefined && isSummaryFresh(entry, now)) {
    return entry.summary;
  }
  return refreshSessionCardSummary(activity, now).summary;
}

/** Forget one card's summary when it leaves the followed set or ends. */
export function invalidateSessionCardSummary(activity: SessionActivity): void {
  summaries.delete(summaryKey(activity));
}

/** Forget every summary at teardown and in tests. */
export function clearSessionCardSummaries(): void {
  summaries.clear();
}

/** The number of cached summaries, so a test can prove the cache stays bounded. */
export function _sessionCardSummaryCountForTests(): number {
  return summaries.size;
}

/** The card's place among this app's cards: its band, then the newer state change. */
export function sessionCardRelevance(
  props: Pick<SessionLiveActivityProps, 'statusKind' | 'statusSince'>
): number {
  return sessionLiveActivityRelevance(props.statusKind ?? 'running', props.statusSince ?? null);
}

/** Run native card work whose failure has nothing left to correct. */
export async function settleCardWork(work: Promise<void>): Promise<void> {
  try {
    await work;
  } catch {
    // The card iOS already removed, or the next push or foreground corrects it.
  }
}

/**
 * Update a card and cache its summary only after the native update resolves, so
 * a rejected update leaves the previous summary in place.
 */
export async function updateSessionCardAndRecordSummary(
  activity: SessionActivity,
  next: SessionLiveActivityProps,
  {
    staleAfterSeconds,
    relevance,
    live,
  }: { staleAfterSeconds: number; relevance: number; live: boolean }
): Promise<void> {
  try {
    await activity.update(next, staleAfterSeconds, relevance);
  } catch {
    return;
  }
  recordSessionCardSummary(activity, summarizeSessionCard(next, live));
}

/** The key of one request on one card. */
export function sessionCardPressKey(
  sessionId: string,
  approvalKey: string | null
): SessionCardPressKey {
  return `${sessionId}\u0000${approvalKey ?? ''}`;
}

/** The key of the request a card shows, or null when it awaits no answer. */
export function cardPressKey(
  props: SessionLiveActivityProps | null | undefined
): SessionCardPressKey | null {
  if (props?.awaitingPermission !== true) {
    return null;
  }
  const sessionId = props.sessionId;
  if (sessionId === undefined || sessionId.length === 0) {
    return null;
  }
  return sessionCardPressKey(sessionId, props.approvalKey ?? null);
}

/** Admit one press on the request the card shows; null while one is in flight. */
export function beginSessionCardPress(
  key: SessionCardPressKey
): SurfaceAttempt<SessionCardPressFailure> | null {
  return presses.begin(key);
}

/** The native press fields one phase paints on a card. */
type SessionCardPressProps = { readonly approving?: true; readonly notice?: string };

/** The native props for one phase. `idle` and `succeeded` paint nothing. */
function cardPressProps(
  feedback: SurfaceFeedback<SessionCardPressFailure> | undefined
): SessionCardPressProps {
  // A new phase must be handled here: the switch ends in the never-guard, so an
  // added status is a compile error instead of a silently blank card.
  switch (feedback?.status) {
    case 'pending': {
      return { approving: true };
    }
    case 'failed': {
      return { notice: feedback.failure.notice };
    }
    case undefined:
    case 'idle':
    case 'succeeded': {
      return {};
    }
    default: {
      return assertSurfaceFailureHandled(feedback);
    }
  }
}

/** The press props a tray rebuild keeps for the request the card still shows. */
export function currentCardPressProps(
  props: SessionLiveActivityProps | null | undefined
): SessionCardPressProps {
  const key = cardPressKey(props);
  return key === null ? {} : cardPressProps(presses.getSnapshot().states.get(key));
}

/**
 * Forget the press entries of one session that are not its current request, so
 * a tray rebuild cannot re-draw an older request's line and the store holds at
 * most one entry per live request.
 */
export function forgetSessionCardPress(
  sessionId: string,
  currentKey: SessionCardPressKey | null
): void {
  const prefix = `${sessionId}\u0000`;
  for (const key of presses.getSnapshot().states.keys()) {
    if (key.startsWith(prefix) && key !== currentKey) {
      presses.reset(key);
    }
  }
}

/**
 * Forget the press entries of one session that are not its current request, or
 * of every session when no session is named.
 */
export function clearSessionCardPress(sessionId?: string): void {
  if (sessionId === undefined) {
    presses.invalidateAll();
    return;
  }
  const prefix = `${sessionId}\u0000`;
  for (const key of presses.getSnapshot().states.keys()) {
    if (key.startsWith(prefix)) {
      presses.reset(key);
    }
  }
}

/** The keys the press store holds, so a test can prove its growth is bounded. */
export function _sessionCardPressKeysForTests(): SessionCardPressKey[] {
  return [...presses.getSnapshot().states.keys()];
}

/** The session card a press came from: the press names its ActivityKit id. */
export function findSessionCard(activityId: string): SessionActivity | null {
  return (readSessionCards(true) ?? []).find(activity => activity.getId() === activityId) ?? null;
}

/**
 * Draw one press on its card: the Approving… pill while it runs and the failure
 * line after a retryable failure both come from the press entry, and with
 * `answered` the card also drops Approve. A press for a request the card no
 * longer shows paints nothing and drops only its own entry, so a late
 * settlement can never relabel a newer request.
 */
export async function renderSessionCardPress(
  activity: SessionActivity,
  key: SessionCardPressKey,
  answered = false
): Promise<void> {
  const { props: current, summary } = refreshSessionCardSummary(activity);
  if (current?.sessionId === undefined || current.statusKind === undefined) {
    return;
  }
  if (cardPressKey(current) !== key) {
    presses.reset(key);
    return;
  }
  const { approving: _approving, notice: _notice, ...content } = current;
  const next: SessionLiveActivityProps = {
    ...content,
    ...(answered ? { awaitingPermission: false, approvalKey: null } : {}),
    ...cardPressProps(presses.getSnapshot().states.get(key)),
  };
  await updateSessionCardAndRecordSummary(activity, next, {
    staleAfterSeconds: SESSION_CARD_STALE_AFTER_SECONDS,
    relevance: sessionCardRelevance(next),
    live: summary.live,
  });
}
