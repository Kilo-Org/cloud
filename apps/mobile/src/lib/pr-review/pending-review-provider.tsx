import * as Sentry from '@sentry/react-native';
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { z } from 'zod';

import { type ProviderPrRef, providerPrScopedKey } from '@kilocode/app-shared/provider-review';

import { clearDraft, loadDraft, prReviewDraftKey, saveDraft } from '@/lib/persist/drafts';
import { providerPrTriple } from '@/lib/pr-review/provider-pr-ref';
import { useDraftFlushOnBackground } from '@/lib/persist/use-draft-flush';

// One queued inline comment in the pending review. The composer fills
// this in when the user taps "Add to review"; the submit sheet submits
// only the fresh items in one `submitReview` batch call.
//
// `commitSha` records the PR head SHA at the time the comment was
// queued so the submit sheet can flag it "outdated" if the head moves
// between queue and submit. Stale items are never sent: the submit
// sheet partitions the queue and submits only the fresh items, leaving
// stale items queued for the user to edit or delete.
const PendingReviewItemSchema = z.object({
  id: z.string(),
  path: z.string(),
  side: z.union([z.literal('LEFT'), z.literal('RIGHT')]),
  line: z.number(),
  startLine: z.number().optional(),
  body: z.string(),
  commitSha: z.string(),
});

export type PendingReviewItem = z.infer<typeof PendingReviewItemSchema>;

function isPendingReviewItem(value: unknown): value is PendingReviewItem {
  return PendingReviewItemSchema.safeParse(value).success;
}

/**
 * Runtime shape guard for a persisted pending-review draft. Passed to
 * `loadDraft` so a valid-JSON value that is not an array is discarded as
 * corrupt. Item shapes are deliberately NOT checked here: one unrecognized
 * item must cost one comment, not the whole queue, so the items are filtered
 * after the load by `keepValidPendingReviewItems`.
 */
export function isPendingReviewDraft(value: unknown): value is unknown[] {
  return Array.isArray(value);
}

/**
 * Keeps the structurally valid restored items and drops only the invalid ones,
 * so a single corrupt row never destroys the queued review. A drop is reported
 * to Sentry at warning level (the same treatment a discarded draft gets), and
 * hydration then persists the cleaned list (or clears an all-invalid draft) so
 * the warning does not repeat on every mount.
 */
function keepValidPendingReviewItems(restored: unknown[]): PendingReviewItem[] {
  const valid = restored.filter((item): item is PendingReviewItem => isPendingReviewItem(item));
  if (valid.length !== restored.length) {
    Sentry.captureException(new Error('stored pending review dropped invalid items'), {
      level: 'warning',
      tags: { 'error.subsystem': 'pending-review', 'error.operation': 'hydrate' },
      fingerprint: ['pending-review-invalid-items'],
      extra: { dropped: restored.length - valid.length, kept: valid.length },
    });
  }
  return valid;
}

/**
 * Draft entity key for one pull request, with both path segments lowercased —
 * the same normalization `recent-prs.ts` and `viewed-files.ts` apply to their
 * `owner/repo#number` keys. Reaching one PR through `Kilo-Org/cloud` and
 * through `kilo-org/cloud` therefore uses ONE queue, not two.
 */
export function pendingReviewDraftKey(owner: string, repo: string, number: number): string {
  return prReviewDraftKey(owner.toLowerCase(), repo.toLowerCase(), number);
}

/**
 * Draft entity key for one PR/MR on ANY provider (s6, identity rule 17). The
 * GitHub arm returns the legacy `pendingReviewDraftKey` bytes unchanged, so a
 * queue persisted before the provider surface keeps loading. A GitLab or
 * Bitbucket ref folds the s1 collision-free `providerPrRefKey` into the same
 * key, so a GitLab MR and a same-numbered GitHub PR — and one project reached
 * on two GitLab instances — can never share a queue.
 */
export function providerPendingReviewDraftKey(ref: ProviderPrRef): string {
  const triple = providerPrTriple(ref);
  const legacy = pendingReviewDraftKey(triple.owner, triple.repo, triple.number);
  return providerPrScopedKey(ref, legacy);
}

type PendingReviewContextValue = {
  items: PendingReviewItem[];
  /**
   * True once nothing is still going to load into the queue: the stored draft
   * for this account and PR has settled, or there is no persisted queue to
   * read. A sheet that paints its body from the queue waits for it, so the
   * first body frame already carries the rows the queue holds.
   */
  hydrated: boolean;
  addComment: (item: PendingReviewItem) => void;
  updateComment: (id: string, body: string) => void;
  removeComment: (id: string) => void;
  removeComments: (ids: readonly string[]) => void;
  clear: () => void;
};

const PendingReviewContext = createContext<PendingReviewContextValue | undefined>(undefined);

type PendingReviewProviderProps = {
  readonly children: ReactNode;
  /**
   * Authenticated user id. Persistence is skipped until it is known; with an
   * unknown id the provider works memory-only (no hydrate, no persist).
   */
  readonly userId?: string;
  /**
   * Draft entity key under `draft:<userId>` (e.g. `pr-review:<owner>/<repo>#<n>`).
   * The provider is memory-only when absent.
   */
  readonly draftEntityKey?: string;
};

type PersistenceSyncState =
  | { phase: 'hydrating'; dirty: boolean }
  | { phase: 'settled'; stored: boolean; dirty: boolean };

/**
 * Owns the pending-review comment queue and persists it as a durable draft
 * (scope `draft:<userId>`, entity key `pr-review:<owner>/<repo>#<number>`),
 * so queued comments survive process kill and come back on the next visit.
 *
 * Hydration: on mount the stored items load and merge into the in-memory
 * list, THEN `hydrated` flips true. The persistence effect writes ONLY after
 * hydration, so a slow load can never be overwritten by the initial empty
 * list (first-write guard). The hydration effect resets the queue when the
 * identity or entity changes in place, so the previous account/PR items and
 * hydration state are discarded before the new load or memory-only settle; it
 * also carries a generation cleanup guard so a load that resolves after
 * unmount or an identity change never applies.
 */
export function PendingReviewProvider({
  children,
  userId,
  draftEntityKey,
}: PendingReviewProviderProps) {
  const [items, setItems] = useState<PendingReviewItem[]>([]);
  const [hydrated, setHydrated] = useState(false);
  // Mirror of `items` kept in step with every local mutation so callbacks can
  // detect no-op edits synchronously (two mutations in one event handler must
  // see each other without waiting for a re-render) and the persistence state
  // below stays in lockstep with the queue.
  const itemsRef = useRef<PendingReviewItem[]>([]);
  // Persistence bookkeeping: while hydrating, local edits set `dirty` but the
  // first-write guard still blocks writes. Once settled, `stored` records
  // whether storage is known to hold a draft and `dirty` records whether a
  // local mutation has changed the queue since the last write, so the
  // persistence effect only touches storage for real changes.
  const syncRef = useRef<PersistenceSyncState>({ phase: 'hydrating', dirty: false });

  const commitItems = useCallback((next: PendingReviewItem[]) => {
    itemsRef.current = next;
    setItems(next);
  }, []);

  const clearPersistedDraft = useCallback((targetUserId: string, targetEntityKey: string) => {
    void (async () => {
      const cleared = await clearDraft(targetUserId, targetEntityKey);
      if (cleared) {
        return;
      }
      // `clearDraft` reports failures to Sentry and resolves false. Restore
      // the `stored` flag so a later clear() can retry the removal, while
      // leaving a newer local edit (dirty) to persist its own state.
      const current = syncRef.current;
      if (current.phase === 'settled' && !current.dirty) {
        syncRef.current = { phase: 'settled', stored: true, dirty: false };
      }
    })();
  }, []);

  // Guards hydration against a result that resolves after unmount, after an
  // identity change, or after an explicit clear: every effect run captures the
  // current generation and every cleanup (unmount or a superseding run) bumps
  // it, so a stale load never applies. `removeComments()` (submit) and
  // `clear()` (discard) bump the generation too, so a late hydration can never
  // merge old stored comments back into the queue after a successful submit or
  // discard (refs dodge the flow narrowing that
  // makes a local `let active` read as always-truthy to type-aware lint).
  const hydrationGenerationRef = useRef(0);
  // The identity whose queue is currently in memory. The layout no longer
  // remounts this provider on identity changes (that would remount the whole
  // navigation Stack), so an in-place identity change resets the previously
  // held queue before hydrating or settling memory-only for the new one.
  const activeIdentityRef = useRef<string | null>(null);
  useEffect(() => {
    hydrationGenerationRef.current += 1;
    const generation = hydrationGenerationRef.current;
    const identity = `${userId ?? ''}\u0000${draftEntityKey ?? ''}`;
    if (activeIdentityRef.current !== null && activeIdentityRef.current !== identity) {
      commitItems([]);
      setHydrated(false);
    }
    activeIdentityRef.current = identity;
    if (!userId || !draftEntityKey) {
      // Memory-only queue: no read will ever start, so the empty queue is
      // already final. Without this a body that waits for hydration would
      // wait for a load that never runs.
      syncRef.current = { phase: 'settled', stored: false, dirty: false };
      setHydrated(true);
      return undefined;
    }
    syncRef.current = { phase: 'hydrating', dirty: false };
    void (async () => {
      try {
        const restored = await loadDraft(userId, draftEntityKey, isPendingReviewDraft);
        if (hydrationGenerationRef.current !== generation) {
          return;
        }
        const valid = restored === null ? [] : keepValidPendingReviewItems(restored);
        if (valid.length > 0) {
          commitItems(mergePendingReviewItems(itemsRef.current, valid));
        }
        // A filtered restore or a stored empty array needs one cleanup write
        // so the malformed or empty entry is rewritten or removed and never
        // re-read on the next mount. The common clean hydration stays
        // write-free unless a pre-hydration edit marked it dirty.
        const needsCleanup =
          restored !== null && (valid.length !== restored.length || restored.length === 0);
        syncRef.current = {
          phase: 'settled',
          stored: restored !== null,
          dirty: syncRef.current.dirty || needsCleanup,
        };
        setHydrated(true);
      } catch {
        // loadDraft reports storage failures to Sentry and resolves null;
        // this belt-and-braces catch keeps hydration from hanging on an
        // unexpected rejection — the queue starts empty (start-empty state).
        if (hydrationGenerationRef.current === generation) {
          syncRef.current = {
            phase: 'settled',
            stored: false,
            dirty: syncRef.current.dirty,
          };
          setHydrated(true);
        }
      }
    })();
    return () => {
      hydrationGenerationRef.current += 1;
    };
  }, [userId, draftEntityKey, commitItems]);

  // First-write guard and dirty check: the persistence effect writes only once
  // hydration has settled AND a local mutation actually changed the queue. An
  // empty queue clears the persisted entry (an empty list has nothing worth
  // storing) — this is what makes `removeComment`-to-empty and the
  // submit-success `removeComments`-to-empty durable.
  useEffect(() => {
    if (!userId || !draftEntityKey) {
      return;
    }
    const sync = syncRef.current;
    if (sync.phase !== 'settled' || !sync.dirty) {
      return;
    }
    if (items.length === 0) {
      syncRef.current = { phase: 'settled', stored: false, dirty: false };
      clearPersistedDraft(userId, draftEntityKey);
      return;
    }
    syncRef.current = { phase: 'settled', stored: true, dirty: false };
    saveDraft(userId, draftEntityKey, items);
  }, [items, hydrated, userId, draftEntityKey, clearPersistedDraft]);

  // Flush the debounced save when the app leaves `active` and on unmount so
  // a backgrounded-then-killed app (or navigating away) keeps the last edit.
  useDraftFlushOnBackground(userId, draftEntityKey, true);

  const markDirty = useCallback(() => {
    const sync = syncRef.current;
    syncRef.current =
      sync.phase === 'hydrating'
        ? { phase: 'hydrating', dirty: true }
        : { phase: 'settled', stored: sync.stored, dirty: true };
  }, []);

  const addComment = useCallback(
    (item: PendingReviewItem) => {
      commitItems([...itemsRef.current, item]);
      markDirty();
    },
    [commitItems, markDirty]
  );

  const updateComment = useCallback(
    (id: string, body: string) => {
      const previous = itemsRef.current;
      const index = previous.findIndex(item => item.id === id);
      const current = previous[index];
      if (!current || current.body === body) {
        return;
      }
      const next = [...previous];
      next[index] = { ...current, body };
      commitItems(next);
      markDirty();
    },
    [commitItems, markDirty]
  );

  const removeComment = useCallback(
    (id: string) => {
      const previous = itemsRef.current;
      const next = previous.filter(item => item.id !== id);
      if (next.length === previous.length) {
        return;
      }
      commitItems(next);
      markDirty();
    },
    [commitItems, markDirty]
  );

  const removeComments = useCallback(
    (ids: readonly string[]) => {
      // An empty id list is a true no-op. APPROVE with no fresh comments
      // calls this before hydration; bumping the generation or marking
      // hydrated would discard the in-flight load and let the empty-state
      // persistence effect clear the stored draft.
      if (ids.length === 0) {
        return;
      }
      const wasHydrating = syncRef.current.phase === 'hydrating';
      const previous = itemsRef.current;
      const idSet = new Set(ids);
      const next = previous.filter(item => !idSet.has(item.id));
      if (next.length !== previous.length) {
        commitItems(next);
      }
      // Same guard `clear()` carries: invalidate any in-flight hydration so a
      // late load cannot merge the just-posted comments back into the queue
      // after a successful submit. Mark hydration settled too, so the remaining
      // items persist even when the invalidated load never resolves. A
      // pre-hydration submit may have a stored draft we never got to read, so
      // settle with `stored: true` and mark dirty to persist the remainder (or
      // clear the entry when nothing remains). After hydration, only an actual
      // change persists.
      hydrationGenerationRef.current += 1;
      if (wasHydrating) {
        syncRef.current = { phase: 'settled', stored: true, dirty: true };
      } else if (next.length !== previous.length) {
        markDirty();
      }
      setHydrated(true);
    },
    [commitItems, markDirty]
  );

  const clear = useCallback(() => {
    const sync = syncRef.current;
    // Before hydration resolves a persisted draft may exist even though we do
    // not know yet; after it settles, only a known stored entry (or one written
    // since) needs deleting. Empty/already-cleared storage gets no delete.
    const hasPersistedDraft =
      Boolean(userId && draftEntityKey) && (sync.phase === 'hydrating' || sync.stored);
    commitItems([]);
    // A successful clear invalidates any in-flight hydration: a late load
    // must not merge the old stored comments back into the queue after the
    // user discarded the queue. Mark hydration settled too, so a later
    // addComment persists even when the invalidated load never resolves.
    hydrationGenerationRef.current += 1;
    syncRef.current = { phase: 'settled', stored: false, dirty: false };
    setHydrated(true);
    // Clear the persisted entry directly (explicit discard): the persistence
    // effect stays quiet because the sync state is already clean, so this runs
    // synchronously at most once and a discard-then-navigate can never leave
    // the entry behind.
    if (hasPersistedDraft && userId && draftEntityKey) {
      clearPersistedDraft(userId, draftEntityKey);
    }
  }, [commitItems, userId, draftEntityKey, clearPersistedDraft]);

  const value = useMemo<PendingReviewContextValue>(
    () => ({ items, hydrated, addComment, updateComment, removeComment, removeComments, clear }),
    [items, hydrated, addComment, updateComment, removeComment, removeComments, clear]
  );

  return <PendingReviewContext value={value}>{children}</PendingReviewContext>;
}

/** Merges restored items after any user-added items, de-duplicated by id. */
function mergePendingReviewItems(
  previous: PendingReviewItem[],
  restored: PendingReviewItem[]
): PendingReviewItem[] {
  const existingIds = new Set(previous.map(item => item.id));
  const additions = restored.filter(item => !existingIds.has(item.id));
  return [...previous, ...additions];
}

export function usePendingReview(): PendingReviewContextValue {
  const context = useContext(PendingReviewContext);
  if (!context) {
    throw new Error('usePendingReview must be used within a PendingReviewProvider');
  }
  return context;
}
