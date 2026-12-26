import {
  getSharePersistUserId,
  peekSharePayload,
  putSharePayload,
  SHARE_PAYLOAD_MAX_ENTRIES,
  type ShareId,
  type SharePayload,
} from '@/lib/share-payload';
import type * as DraftsModule from '@/lib/persist/drafts';

// Durable persistence of the pending navigation queue (DEC-01 drafts). Loaded
// lazily via dynamic import so unit tests that only touch the in-memory queue
// do not load encrypted-kv (expo-sqlite/drizzle) at import time.

let draftsPromise: Promise<typeof DraftsModule> | null = null;

// eslint-disable-next-line typescript-eslint/promise-function-async -- conflicting require-await rule
function getDrafts(): Promise<typeof DraftsModule> {
  draftsPromise ??= import('@/lib/persist/drafts');
  return draftsPromise;
}

export type PendingShareNavigation = DraftsModule.ShareNavigationDraft[number];

/**
 * Narrow a pending navigation to the delivery case: `shareId` is a string.
 * A null `shareId` means the gate dismissed to a non-share destination (e.g.
 * Review PR) that must push `href` without delivering a payload.
 */
export function shareDeliveryShareId(
  pending: PendingShareNavigation
): pending is PendingShareNavigation & { shareId: ShareId } {
  return pending.shareId !== null;
}

/** FIFO of committed share destinations waiting for gate dismiss + delivery. */
const pendingQueue: QueuedShareNavigation[] = [];

/**
 * One queued destination and the account that staged it. A null `stagedUserId`
 * is a destination captured while signed out: it carries no account data and
 * outlives the account boundary (DEC-01), so a same-process sign-in can still
 * deliver it.
 */
type QueuedShareNavigation = {
  pending: PendingShareNavigation;
  stagedUserId: string | null;
};

/** Persists the current queue (debounced + flushed, no-op while signed out). */
export async function persistShareNavigationNow(): Promise<void> {
  const userId = getSharePersistUserId();
  if (!userId) {
    return;
  }
  const { saveDraft, flushDraft, SHARE_NAV_DRAFT_KEY } = await getDrafts();
  // Only the destinations staged under this account are persisted: one staged
  // before an account resolved is memory-only (DEC-01), so it cannot be
  // restored under an account that did not stage it.
  const draft: DraftsModule.ShareNavigationDraft = pendingQueue
    .filter(entry => entry.stagedUserId === userId)
    .map(entry => ({ href: entry.pending.href, shareId: entry.pending.shareId }));
  saveDraft(userId, SHARE_NAV_DRAFT_KEY, draft);
  await flushDraft(userId, SHARE_NAV_DRAFT_KEY);
}

export function setPendingShareNavigation(next: PendingShareNavigation): void {
  pendingQueue.push({ pending: next, stagedUserId: getSharePersistUserId() });
  // Store evicts oldest beyond the same cap; keep navigation queue in lockstep.
  while (pendingQueue.length > SHARE_PAYLOAD_MAX_ENTRIES) {
    pendingQueue.shift();
  }
  void persistShareNavigationNow();
}

/** Read-and-remove the oldest pending navigation, or null when empty. */
export function takePendingShareNavigation(): PendingShareNavigation | null {
  const entry = pendingQueue.shift();
  if (!entry) {
    return null;
  }
  // Only an entry this account staged refreshes the durable draft: an empty
  // take or a memory-only entry would otherwise rewrite (or clobber) the
  // account's retained draft on every navigation transition.
  if (entry.stagedUserId !== null && entry.stagedUserId === getSharePersistUserId()) {
    void persistShareNavigationNow();
  }
  return entry.pending;
}

/**
 * Restores the pending navigation queue from the durable draft for `userId`.
 * Call only after payloads have been restored, so a restored delivery can
 * point at a payload that is already in the in-memory map. Merges the draft in:
 * a destination this process staged for `userId` wins over the draft, and a
 * destination staged before an account resolved (null stamp) keeps its
 * memory-only place while the account's own draft resumes beside it, so the
 * next snapshot can never erase the account's retained draft. No-op while
 * signed out, or when no draft exists.
 *
 * `pendingShareId` is the durable pending-share hint the cold-start restore
 * reads to re-open the gate, and it is the only thing that restore reads after
 * these restores. The hinted destination is therefore pushed first: when it is
 * deliverable at all, the selection keeps it, and only the room that is left
 * goes to the newest other destinations. Without that rule a newer destination
 * (a composer handoff committed after the share) fills the last slot the hint
 * needs, and the account's destination is lost with no gate to show it again.
 */
export async function restoreShareNavigation(
  userId: string,
  pendingShareId: ShareId | null = null
): Promise<void> {
  if (!userId) {
    return;
  }
  const { loadDraft, SHARE_NAV_DRAFT_KEY, isShareNavigationDraft } = await getDrafts();
  const draft = await loadDraft(userId, SHARE_NAV_DRAFT_KEY, isShareNavigationDraft);
  // The identity can change while the draft read is in flight, and a restore
  // belongs to the account it started for. When the persist scope moved, this
  // read returns without filling the queue.
  if (getSharePersistUserId() !== userId) {
    return;
  }
  if (pendingQueue.some(entry => entry.stagedUserId === userId)) {
    return;
  }
  if (!draft) {
    return;
  }
  // Merge without evicting: a destination this process staged stays
  // deliverable. The hinted destination is pushed first so a deliverable hint
  // always keeps its slot when any room exists; the newest other retained
  // destinations then fill the room that is left, matching the store's
  // drop-the-oldest policy. A payload-bearing destination is queued only when
  // its payload is staged, so delivery never receives an id the store cannot
  // resolve; a destination with no payload (a Review PR route) has nothing to
  // resolve and always queues.
  const free = SHARE_PAYLOAD_MAX_ENTRIES - pendingQueue.length;
  const deliverable = draft.filter(
    entry => entry.shareId === null || peekSharePayload(entry.shareId) !== null
  );
  // `slice(-0)` is `slice(0)`, so no room must select nothing explicitly.
  const room = Math.max(free, 0);
  const hinted =
    room > 0 && pendingShareId !== null
      ? deliverable.find(entry => entry.shareId === pendingShareId)
      : undefined;
  const others = deliverable.filter(entry => entry !== hinted);
  const spare = room - (hinted === undefined ? 0 : 1);
  const selected = [
    ...(hinted === undefined ? [] : [hinted]),
    ...(spare > 0 ? others.slice(-spare) : []),
  ];
  for (const entry of selected) {
    const pending: DraftsModule.ShareNavigationDraft[number] = {
      href: entry.href,
      shareId: entry.shareId,
    };
    pendingQueue.push({ pending, stagedUserId: userId });
  }
}

/**
 * Drop every destination staged under a signed-in account, including a
 * destination with no payload (a Review PR route). The account boundary calls
 * this on sign-out and on a direct account switch, so a queued destination
 * belongs to exactly one account session and leaves with it.
 *
 * A destination staged while no account is resolved keeps its place (DEC-01
 * account scope): it is memory-only, and a same-process sign-in still delivers
 * it.
 */
export function clearAccountStagedShareNavigation(): void {
  for (let index = pendingQueue.length - 1; index >= 0; index -= 1) {
    if (pendingQueue[index]?.stagedUserId !== null) {
      pendingQueue.splice(index, 1);
    }
  }
}

/**
 * Append the share delivery params to a route path.
 *
 * `mode` carries the agent mode the spawn was started with. A freshly spawned
 * session has no stored config yet, so without it the destination composer
 * falls back to `code` and the auto-sent first message switches the session
 * off the chosen mode.
 */
export function appendShareParams(
  base: string,
  shareId: ShareId,
  options: { autoSend?: boolean; mode?: string } = {}
): string {
  const separator = base.includes('?') ? '&' : '?';
  const autoSend = options.autoSend === true ? '&autoSend=1' : '';
  const mode = options.mode ? `&mode=${encodeURIComponent(options.mode)}` : '';
  return `${base}${separator}shareId=${encodeURIComponent(shareId)}${autoSend}${mode}`;
}

/**
 * The destination route for a session just created from a form, with the
 * composer handoff staged. A composer payload is auto-sent once; a forked user
 * message's text only prefills the new composer, for the user to edit and send.
 */
export function withComposerHandoff(
  sessionPath: string,
  handoff: { submitPayload?: SharePayload | null; forkPrefillText?: string | null; mode?: string }
): string {
  if (handoff.submitPayload) {
    const shareId = putSharePayload(handoff.submitPayload);
    return appendShareParams(sessionPath, shareId, { autoSend: true, mode: handoff.mode });
  }
  if (handoff.forkPrefillText) {
    const shareId = putSharePayload({ text: handoff.forkPrefillText, files: [], failedFiles: [] });
    return appendShareParams(sessionPath, shareId, { mode: handoff.mode });
  }
  return sessionPath;
}

/** Parse the destination params a focused delivery must set from a pending href. */
export function parseShareHrefParams(href: string) {
  const queryStart = href.indexOf('?');
  if (queryStart === -1) {
    return { organizationId: undefined };
  }
  const query = href.slice(queryStart + 1);
  if (!query) {
    return { organizationId: undefined };
  }
  try {
    const params = new URLSearchParams(query);
    const organizationId = params.get('organizationId');
    return { organizationId: organizationId ?? undefined };
  } catch {
    return { organizationId: undefined };
  }
}

/**
 * True when a pending href's path (ignoring query params) matches the current
 * pathname. Both sides are normalized by stripping group segments like
 * `(app)`. A stale shareId on the URL must not make a focused destination look
 * unfocused — only the path is compared.
 *
 * `pathname` is the concrete Expo Router path from `usePathname()` (e.g.
 * `/agent-chat/ses_1`), not bracket-pattern segments from `useSegments()`.
 */
export function isShareNavigationTargetFocused(href: string, pathname: string): boolean {
  const normalizedHref = normalizePath(href.split('?')[0] ?? href);
  const normalizedPath = normalizePath(pathname.split('?')[0] ?? pathname);

  if (normalizedHref.length !== normalizedPath.length) {
    return false;
  }
  return normalizedHref.every((part, i) => part === normalizedPath[i]);
}

function normalizePath(path: string): string[] {
  return path
    .split('/')
    .filter(Boolean)
    .filter(p => !(p.startsWith('(') && p.endsWith(')')));
}

/**
 * True when the navigation state still contains the share-gate route.
 * Delivery waits until the formSheet is fully gone — never a fixed timer.
 */
export function navigationContainsShareGate(state: unknown): boolean {
  // Walks the untyped React Navigation state tree, which has no shared
  // discriminant to narrow on.
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- see above
  if (!state || typeof state !== 'object') {
    return false;
  }
  const record = state as { name?: unknown; routes?: unknown; state?: unknown };
  if (record.name === 'share-gate') {
    return true;
  }
  if (Array.isArray(record.routes)) {
    for (const route of record.routes) {
      if (navigationContainsShareGate(route)) {
        return true;
      }
    }
  }
  if (record.state) {
    return navigationContainsShareGate(record.state);
  }
  return false;
}

/** Test-only: wipe the pending queue between cases. */
export function __resetPendingShareNavigationForTests(): void {
  pendingQueue.length = 0;
}
