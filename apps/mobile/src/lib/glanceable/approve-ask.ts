/* eslint-disable max-lines -- cohesive cross-platform glanceable approval lifecycle (lock gate, answer, and snapshot republish) */
import {
  buildOpaqueScopeKey,
  type GlanceableSessionRow,
} from '@kilocode/app-shared/glanceable-agents-snapshot';
import { type KiloSessionId, type PermissionResponse } from '@kilocode/cloud-agent-sdk';
import { isNeedsInputAttentionKind } from '@kilocode/notifications';

import { buildActiveSessionsTrayInput } from '@/lib/active-sessions-live';
import { readAppUnlockPreference } from '@/lib/auth/app-unlock-preference';
import { StreamTicketHttpError } from '@/lib/cloud-agent-stream-ticket';
import { ackSessionAttention } from '@/lib/session-attention';
import { trpcClient } from '@/lib/trpc';
import { readTrpcErrorField } from '@/lib/trpc-error';

import { whenGlanceableAckHydrationSettled } from './ack-hydration';
import { subscribeAskBound, whenAskBindingSettled } from './ask-binding';
import { NotApprovableError, resolveCloudAgentSessionId } from './cloud-agent-session';
import { createGlanceablePublisher } from './create-publisher';
import { resolveAnsweredRaises } from './attention-rows';
import {
  type PendingPermissionTarget,
  readPendingPermissionIds,
  resolvePendingPermissionId,
} from './pending-permission';
import { getLocalScopeKey } from './persist';
import { readWaitingAsk, recordWaitingAsk } from './waiting-ask';

/**
 * The one answer path. The in-app permission card answers through
 * `answerSessionPermission` (via the session manager); an activity action runs
 * `runGlanceableApprove`, which resolves the recorded ask, answers through the
 * same body, and republishes the tray with `refreshGlanceableSnapshot`.
 *
 * Nothing here touches React or a component: the background contexts (Android
 * headless worker, iOS intent) run it with the app closed.
 *
 * One implementation serves both platforms. Only the app-closed transport
 * differs, and each is named at its own file: iOS has WidgetKit/ActivityKit
 * through `expo-widgets` (a Live Activity press rides an in-process
 * `LiveActivityUserInteraction`, `src/glanceable-ios/interaction.ts`) and has
 * no promoted ongoing notification; Android has the Live Update notification
 * whose Approve action starts a gate activity that boots WorkManager headless
 * JS (`modules/active-agents-live-update/android/`, `src/glanceable-android/`)
 * and has no ActivityKit. The answer body, the failure classification, and the
 * republish stay here so the two surfaces cannot disagree.
 */

/** What an activity surface does with the outcome of an approve attempt. */
export type GlanceableApproveResult =
  | { kind: 'approved' }
  | { kind: 'retryable' }
  /**
   * Nothing was answered. `replaced` marks the case the caller proved locally:
   * the ask named a request, and the live request is a different one, so the
   * session is still waiting and must keep counting as needs-input.
   */
  | { kind: 'gone'; replaced?: true }
  /** Biometric App Lock is enabled: the approval must authenticate in the app. */
  | { kind: 'locked' }
  | { kind: 'none' };

/** Permission answers must not be batched into a composed request. */
const skipBatchOptions = { context: { skipBatch: true } };

export type AnswerSessionPermissionInput = {
  /**
   * Kilo platform session id. Only read when `cloudAgentSessionId` is absent:
   * the row resolves the cloud-agent id then.
   */
  kiloSessionId?: string;
  /** Cloud-agent session id when the caller already knows it. */
  cloudAgentSessionId?: string | null;
  organizationId?: string | null;
  /** The pending permission's id from the control plane's projection. */
  requestId: string;
  response: PermissionResponse;
};

/**
 * The single body that answers a cloud-agent permission: the in-app permission
 * card and the activity action both land here. Keeps the manager's
 * organization/personal branch and its `skipBatch` handling.
 */
export async function answerSessionPermission(
  input: AnswerSessionPermissionInput
): Promise<{ success: boolean }> {
  let sessionId = input.cloudAgentSessionId ?? null;
  if (!sessionId) {
    if (!input.kiloSessionId) {
      throw new NotApprovableError();
    }
    sessionId = await resolveCloudAgentSessionId(input.kiloSessionId);
  }
  const payload = {
    sessionId,
    permissionId: input.requestId,
    response: input.response,
  };
  if (input.organizationId) {
    return trpcClient.organizations.cloudAgentNext.answerPermission.mutate(
      { ...payload, organizationId: input.organizationId },
      skipBatchOptions
    );
  }
  return trpcClient.cloudAgentNext.answerPermission.mutate(payload, skipBatchOptions);
}

/** Terminal codes: the ask is already answered or no longer pending. */
const GONE_TRPC_CODES: ReadonlySet<string> = new Set([
  'NOT_FOUND',
  'PRECONDITION_FAILED',
  'NOT_APPROVABLE',
]);

/** The code the API answers when the request carried no usable session. */
const UNAUTHORIZED_CODE = 'UNAUTHORIZED';

/**
 * The stream-ticket statuses that mean this caller can never stream the ask's
 * session: the route answers 403 for a session the user does not own and 404
 * for one it cannot find, and neither changes on a second tap.
 */
const GONE_TICKET_STATUSES: ReadonlySet<number> = new Set([400, 403, 404, 410]);

/**
 * The stream-ticket status that means the tap's credential is expired or
 * missing, not that the ask is gone: the route answers 401 before it can decide
 * ownership. The background contexts have no foreground refresh timer, so a 401
 * has to run the same credential refresh an `UNAUTHORIZED` tRPC answer does;
 * without it the ask stays retryable but the next tap fails on the same dead
 * token, which only a refresh can rotate.
 */
const UNAUTHORIZED_TICKET_STATUS = 401;

/** True when the failure is a stale credential, whichever transport reported it. */
function isUnauthorizedApproveError(error: unknown): boolean {
  if (error instanceof StreamTicketHttpError) {
    return error.status === UNAUTHORIZED_TICKET_STATUS;
  }
  return readTrpcErrorField(error, 'code') === UNAUTHORIZED_CODE;
}

/**
 * The stream-ticket route's distinct SSO refusal: a 403 whose body names
 * `sso_required`. The ask is still waiting behind an organization SSO
 * sign-in the background context cannot perform, so it is never `gone` and
 * never acked: a tap after the user signs in with SSO can still answer it.
 */
const SSO_REQUIRED_TICKET_ERROR = 'sso_required';

function classifyApproveFailure(error: unknown): GlanceableApproveResult {
  if (error instanceof StreamTicketHttpError) {
    if (error.status === 403 && error.message === SSO_REQUIRED_TICKET_ERROR) {
      return { kind: 'retryable' };
    }
    if (GONE_TICKET_STATUSES.has(error.status)) {
      return { kind: 'gone' };
    }
  }
  const code = readTrpcErrorField(error, 'code');
  if (code !== undefined && GONE_TRPC_CODES.has(code)) {
    return { kind: 'gone' };
  }
  // A transport, timeout, or 5xx failure is worth another tap.
  return { kind: 'retryable' };
}

/**
 * The flow both platforms run on an Approve tap. A question ask and a legacy
 * wrapper session have no single approval, so both are `none` and the caller
 * drops the action; an answered-elsewhere ask is `gone`. An aggregate ask with
 * no recorded binding — a record made before its read landed, or one whose read
 * failed — is `retryable` and answers nothing: no request is named, so none is
 * answered.
 *
 * A terminal outcome acks session attention, exactly as the other answer paths
 * do (`notification-action-interaction.ts`, `approve-front-agent.ts`): the
 * answered raise and the raise proven gone both stop counting as waiting. The
 * tray row still reads permission/question until the control plane's status
 * sync lands, so without the ack the caller's republish
 * (`refreshGlanceableSnapshot`) would resolve nothing and draw the pre-action
 * counts — the session the user just answered, still offered with Approve — back
 * onto the ongoing notification. A retryable outcome never acks: the ask is
 * still waiting, and the next tap has to answer that same session.
 */
export async function runGlanceableApprove(
  options: {
    now?: () => number;
    target?: GlanceableApproveTarget;
    aggregateTarget?: { kiloSessionId: string; permissionId: string };
    onAggregateMismatch?: () => void;
  } = {}
): Promise<GlanceableApproveResult> {
  // Biometric App Lock runs outside the mounted app tree on the Live Activity
  // and Live Update paths, so approve must refuse in place and let the app
  // authenticate. A preference the keychain cannot confirm leaves the approval
  // unanswered rather than approving blind.
  const appUnlock = await readAppUnlockPreference();
  if (appUnlock === 'enabled') {
    return { kind: 'locked' };
  }
  if (appUnlock === 'unreadable') {
    return { kind: 'retryable' };
  }
  if (options.target !== undefined) {
    // A session card names its own session and request; the recorded ask is
    // the aggregate card's and stays as it is. A card's Approve answers a
    // permission, and the card carries no status time.
    const result = await answerPendingPermission(
      {
        kiloSessionId: options.target.kiloSessionId,
        cloudAgentSessionId: null,
        organizationId: options.target.organizationId,
        request: {
          kind: 'approvalKey',
          kiloSessionId: options.target.kiloSessionId,
          approvalKey: options.target.approvalKey,
        },
      },
      options
    );
    // A request replaced by another one leaves the session waiting, so its
    // raise is not the one that ended: only the terminal outcomes ack. The card
    // carries no server raise time — its `statusSince` may be the device clock
    // standing in for a row that has none — so the ack names only the kind of
    // raise, exactly as the tray path does.
    if (result.kind === 'approved' || (result.kind === 'gone' && result.replaced !== true)) {
      ackSessionAttention(options.target.kiloSessionId, 'permission');
    }
    return result;
  }
  const ask = await readWaitingAsk();
  if (options.aggregateTarget !== undefined) {
    const target = options.aggregateTarget;
    if (
      ask === null ||
      ask.kiloSessionId !== target.kiloSessionId ||
      ask.boundPermissionId !== target.permissionId
    ) {
      options.onAggregateMismatch?.();
      return { kind: 'gone', replaced: true };
    }
  }
  if (ask?.status !== 'permission' || !ask.isCloudAgent) {
    return { kind: 'none' };
  }
  if (ask.boundPermissionId === null) {
    // No request is named, so nothing can be answered. The tap stays
    // retryable because a fresh record or a completed read makes this same ask
    // answerable.
    return { kind: 'retryable' };
  }
  const result = await answerPendingPermission(
    {
      kiloSessionId: ask.kiloSessionId,
      cloudAgentSessionId: ask.boundCloudAgentSessionId,
      organizationId: ask.organizationId,
      request: { kind: 'permissionId', permissionId: ask.boundPermissionId },
    },
    options
  );
  if (result.kind === 'approved') {
    recordWaitingAsk(null);
  }
  // As on the card path: a replaced request is not an answered raise.
  if (result.kind === 'approved' || (result.kind === 'gone' && result.replaced !== true)) {
    ackSessionAttention(ask.kiloSessionId, ask.status, ask.statusUpdatedAt);
  }
  return result;
}

/**
 * The request one session card shows: its session and the approval key of the
 * permission it drew (SHA-256 hex of `JSON.stringify([sessionId, permissionId])`).
 */
export type GlanceableApproveTarget = {
  kiloSessionId: string;
  organizationId: string | null;
  approvalKey: string;
};

/**
 * The answer body, whose terminal outcome the caller acks. `request` is the one
 * request the surface drew: the session card's approval key, or the aggregate
 * ask's bound pending permission id. The read matches that identity against
 * every pending request, so an approval answers exactly the request it was
 * drawn for; a request that is no longer pending, and one that cannot be told
 * apart from another pending request, both answer nothing and report `gone`.
 */
async function answerPendingPermission(
  target: {
    kiloSessionId: string;
    cloudAgentSessionId?: string | null;
    organizationId: string | null;
    request: PendingPermissionTarget;
  },
  options: { now?: () => number }
): Promise<GlanceableApproveResult> {
  try {
    let cloudAgentSessionId = target.cloudAgentSessionId ?? null;
    // An empty id from a mirrored ask is not a usable session: resolve it from
    // the kilo session id, as the in-app answer path does.
    if (cloudAgentSessionId === null || cloudAgentSessionId.length === 0) {
      cloudAgentSessionId = await resolveCloudAgentSessionId(target.kiloSessionId);
    }
    const match = await resolvePendingPermissionId(
      { cloudAgentSessionId, organizationId: target.organizationId, target: target.request },
      options.now ? { now: options.now } : undefined
    );
    if (match.kind !== 'matched') {
      // `none` is nothing pending; `stale` and `ambiguous` are a live request set
      // that does not single out the drawn one. All three answer nothing, and the
      // session keeps waiting for whichever request it now holds.
      return {
        kind: 'gone',
        replaced: match.kind === 'none' ? undefined : true,
      };
    }
    const permissionId = match.permissionId;
    const answered = await answerSessionPermission({
      kiloSessionId: target.kiloSessionId,
      cloudAgentSessionId,
      organizationId: target.organizationId,
      requestId: permissionId,
      response: 'once',
    });
    if (!answered.success) {
      const pendingIds = await readPendingPermissionIds(
        { cloudAgentSessionId, organizationId: target.organizationId },
        options.now ? { now: options.now } : undefined
      );
      if (pendingIds.length === 0) {
        return { kind: 'gone' };
      }
      if (pendingIds.some(id => id !== permissionId)) {
        return { kind: 'gone', replaced: true };
      }
      return { kind: 'retryable' };
    }
    return { kind: 'approved' };
  } catch (error) {
    if (isUnauthorizedApproveError(error)) {
      // An unauthenticated tap proves nothing about the permission: the session
      // is still waiting, and only the control plane's terminal answers (a
      // refused stream ticket, or NOT_FOUND, PRECONDITION_FAILED,
      // NOT_APPROVABLE) can show it was answered elsewhere. The grant renews
      // its own token on the next request, so stay retryable rather than
      // dropping the record and hiding a still-waiting permission.
      return { kind: 'retryable' };
    }
    return classifyApproveFailure(error);
  }
}

/** One poll cadence tick while the answered session still shows as waiting. */
const GLANCEABLE_REFRESH_POLL_MS = 1000;
/** The upper bound on a single backoff wait while the answered session still waits. */
const GLANCEABLE_REFRESH_MAX_POLL_MS = 8000;
/** The poll budget: `cli_sessions_v2.status` syncs asynchronously. */
const GLANCEABLE_REFRESH_DEADLINE_MS = 10_000;

/** One tray row: the snapshot fields plus the id the recorded ask names. */
type TraySessionRow = GlanceableSessionRow & { id: string };

type GlanceableSnapshotPublisher = {
  handleSessions(
    rows: readonly GlanceableSessionRow[],
    ctx: { userId: string; organizationId: string | null }
  ): void;
  /** Write the last frame again, for a fact the sinks read at draw time. */
  redraw?: () => void;
};

type SessionStatusResult = string | null;

export type RefreshGlanceableSnapshotDeps = {
  fetchRows?: (organizationId: string | null) => Promise<readonly TraySessionRow[]>;
  /** One targeted status read for the answered session, or its full session record. */
  fetchSessionStatus?: (sessionId: string) => Promise<SessionStatusResult>;
  createPublisher?: () => GlanceableSnapshotPublisher;
  sleep?: (ms: number) => Promise<void>;
  pollIntervalMs?: number;
  maxPollIntervalMs?: number;
  deadlineMs?: number;
  /** Jitter source, clamped to [0, 1]. Defaults to `Math.random`. */
  random?: () => number;
};

async function defaultFetchTrayRows(
  organizationId: string | null
): Promise<readonly TraySessionRow[]> {
  const data = await trpcClient.activeSessions.list.query(
    buildActiveSessionsTrayInput(organizationId)
  );
  return data.sessions;
}

async function defaultFetchSessionStatus(sessionId: string): Promise<string | null> {
  const preview = await trpcClient.cliSessionsV2.getPreviewStatus.query({
    session_id: sessionId as KiloSessionId,
  });
  return preview.status ?? null;
}

function nextPollDelayMs(options: {
  pollIntervalMs: number;
  maxPollIntervalMs: number;
  attempt: number;
  remainingMs: number;
  random: () => number;
}): number {
  const raw = options.random();
  const clamped = Number.isFinite(raw) ? Math.min(1, Math.max(0, raw)) : 0.5;
  const backoff = Math.min(
    options.pollIntervalMs * 2 ** options.attempt,
    options.maxPollIntervalMs
  );
  const jittered = Math.min(backoff * (0.75 + 0.5 * clamped), options.maxPollIntervalMs);
  return Math.min(Math.max(1, jittered), options.remainingMs);
}

function isLocalScopeCurrent(expectedScopeKey: string): boolean {
  const currentScopeKey = getLocalScopeKey();
  return currentScopeKey === null || currentScopeKey === expectedScopeKey;
}

/** One poll tick's fetch; `null` means the fetch failed. */
async function fetchTrayRowsOrNull(
  fetchRows: (organizationId: string | null) => Promise<readonly TraySessionRow[]>,
  organizationId: string | null
): Promise<readonly TraySessionRow[] | null> {
  try {
    const rows = await fetchRows(organizationId);
    return rows;
  } catch {
    return null;
  }
}

async function defaultSleep(ms: number): Promise<void> {
  await new Promise<void>(resolve => {
    setTimeout(resolve, ms);
  });
}

function hasWaitingAnsweredSession(
  rows: readonly TraySessionRow[],
  kiloSessionId: string
): boolean {
  const row = rows.find(candidate => candidate.id === kiloSessionId);
  return row !== undefined && isNeedsInputAttentionKind(row.status);
}

/**
 * Republish the tray after an activity action ran, through the same publisher
 * factory the app mounts, so every registered sink (Android notification, iOS
 * activity, widget, persistence) updates. The first real response is published
 * immediately, then the actioned session's own status is polled with capped
 * exponential backoff until it leaves permission/question or the 10 s budget
 * runs out, followed by one final full-tray read once it settles. A failed
 * fetch ends the poll and leaves the last real snapshot in place: counts are
 * never invented.
 *
 * The counts are the ack-resolved ones (`resolveAnsweredRaises`), like every
 * other republish path (`mount.tsx`, `widget-actions.ts`, `approve-front-agent`):
 * the action just recorded the session-attention ack, while its tray row still
 * reads permission/question until the control plane's status sync lands, so the
 * raw rows would republish the pre-action snapshot — the answered session still
 * counted as waiting — immediately after the user answered it. The targeted
 * status read proves the sync landed, and the final full-tray read publishes
 * the settled raw rows.
 *
 * The first derive also waits (bounded) for the ack store to hydrate: this
 * refresh can run in a fresh headless process, where the store reads every
 * raise answered in an earlier launch as unanswered until its KV read lands.
 */
export async function refreshGlanceableSnapshot(
  input: {
    userId: string;
    organizationId: string | null;
    /** The session the action named; polled until its row stops waiting. */
    answeredKiloSessionId: string;
    /**
     * Whether the action ended the ask — the answer landed, or it was already
     * gone. Only then is that session's row a stale one to skip at selection: a
     * retryable failure leaves the ask waiting, so its row is the truth, and
     * skipping it would clear the record the second tap needs or move that tap
     * to another waiting session.
     */
    askEnded: boolean;
  },
  deps?: RefreshGlanceableSnapshotDeps
): Promise<void> {
  const {
    fetchRows = defaultFetchTrayRows,
    fetchSessionStatus = defaultFetchSessionStatus,
    sleep = defaultSleep,
    pollIntervalMs: pollMs = GLANCEABLE_REFRESH_POLL_MS,
    maxPollIntervalMs: maxPollMs = GLANCEABLE_REFRESH_MAX_POLL_MS,
    deadlineMs = GLANCEABLE_REFRESH_DEADLINE_MS,
    random = Math.random,
  } = deps ?? {};
  const ctx = { userId: input.userId, organizationId: input.organizationId };
  // The answer above took a round trip, and the scope can end meanwhile: a
  // terminal blank or another scope's frame then owns the surfaces. A publisher
  // built now would capture that blank's epoch and draw over it, so an ask of a
  // scope this process no longer publishes redraws nothing. A blank after this
  // check gates the publisher itself.
  const localScopeKey = getLocalScopeKey();
  const expectedScopeKey = buildOpaqueScopeKey(ctx);
  if (localScopeKey !== null && localScopeKey !== expectedScopeKey) {
    return;
  }
  const publisher: GlanceableSnapshotPublisher = deps?.createPublisher
    ? deps.createPublisher()
    : createGlanceablePublisher({
        context: ctx,
        // Skip the answered session's row so a stale status sync does not
        // re-surface Approve while leaving other waiting sessions eligible.
        skipWaitingAskSessionId: input.askEnded ? input.answeredKiloSessionId : undefined,
        // One-shot refresh publisher: redraws explicitly after binding settles,
        // and its own subscriptions must not outlive the run.
        redrawOnAskBound: false,
        replayOnSignOutCleared: false,
      });
  // Listen before the first derive so a binding that lands while the tray is
  // being read or polled is not missed, and redraw only when one did.
  let bindingLanded = false;
  const didBindingLand = () => bindingLanded;
  const unsubscribeAskBound = subscribeAskBound(() => {
    bindingLanded = true;
  });
  try {
    // Armed once before the loop so a fresh headless process waits once for KV hydration.
    const hydrationSettled = whenGlanceableAckHydrationSettled();
    // The authoritative publish: one full tray read, immediately.
    const initialRows = await fetchTrayRowsOrNull(fetchRows, input.organizationId);
    if (initialRows !== null) {
      await hydrationSettled;
      publisher.handleSessions(resolveAnsweredRaises(initialRows), ctx);
    }

    // While the answered session still trails as waiting, only its own status is
    // polled: the full roster read is expensive and its result is not needed
    // until the status sync has landed.
    let waitedMs = 0;
    let settled = false;

    if (
      initialRows !== null &&
      deadlineMs > 0 &&
      hasWaitingAnsweredSession(initialRows, input.answeredKiloSessionId)
    ) {
      for (let attempt = 0; waitedMs < deadlineMs && !settled; attempt += 1) {
        const remainingMs = deadlineMs - waitedMs;
        const delayMs = nextPollDelayMs({
          pollIntervalMs: pollMs,
          maxPollIntervalMs: maxPollMs,
          attempt,
          remainingMs,
          random,
        });
        // eslint-disable-next-line no-await-in-loop -- backoff wait between targeted polls
        await sleep(delayMs);
        waitedMs += delayMs;
        if (!isLocalScopeCurrent(expectedScopeKey)) {
          break;
        }
        try {
          // eslint-disable-next-line no-await-in-loop -- one targeted status read per poll tick
          const status = await fetchSessionStatus(input.answeredKiloSessionId);
          settled = !isNeedsInputAttentionKind(status);
        } catch {
          break;
        }
      }
    }

    if (settled && isLocalScopeCurrent(expectedScopeKey)) {
      const finalRows = await fetchTrayRowsOrNull(fetchRows, input.organizationId);
      if (finalRows !== null) {
        await hydrationSettled;
        publisher.handleSessions(resolveAnsweredRaises(finalRows), ctx);
      }
    }
    // The surface reads the ask's request binding at draw time, and the select
    // above starts that read. The headless caller ends with this promise, so wait
    // for it and draw again only when that read actually recorded a binding:
    // the card left behind must offer Approve for the ask it names, not the
    // frame written before the binding landed.
    await whenAskBindingSettled();
    if (didBindingLand()) {
      publisher.redraw?.();
    }
  } finally {
    unsubscribeAskBound();
  }
}
