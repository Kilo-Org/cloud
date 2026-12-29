'use client';

import { createStore } from 'jotai/vanilla';
import { MiniDb } from 'jotai-minidb';
import { z } from 'zod';
import {
  getWorktreeReviewAnchorError,
  getWorktreeReviewCommentsError,
  sameWorktreeReviewScope,
} from '@kilocode/app-shared/worktree-review';
import type { WorktreeReviewPersistence, WorktreeReviewScope } from './worktree-review-state';
import {
  persistedWorktreeReviewDraftSchema,
  type PersistedWorktreeReviewDraft,
  type StoredWorktreeReviewDraft,
} from './worktree-review-persistence-contract';
import { WORKTREE_REVIEW_PERSISTENCE_TIMEOUT_MS } from './worktree-review-persistence-constants';

export const WORKTREE_REVIEW_DRAFT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export const WORKTREE_REVIEW_MAINTENANCE_INTERVAL_MS = 24 * 60 * 60 * 1000;

const WORKTREE_REVIEW_MAINTENANCE_MARKER_KEY = 'kilocode-worktree-review-draft-maintenance';
const WORKTREE_REVIEW_MAINTENANCE_MARKER_VERSION = 1;
const WORKTREE_REVIEW_SHARED_PERSISTENCE_TTL_MS = 24 * 60 * 60 * 1000;

const maintenanceMarkerSchema = z
  .object({
    version: z.literal(WORKTREE_REVIEW_MAINTENANCE_MARKER_VERSION),
    nextDueAt: z.number().int().nonnegative(),
  })
  .strict();

export type WorktreeReviewMaintenanceStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export type WorktreeReviewPersistenceOptions = {
  timeoutMs?: number;
  createDb?: () => MiniDb<PersistedWorktreeReviewDraft>;
  store?: ReturnType<typeof createStore>;
  now?: () => number;
  storage?: WorktreeReviewMaintenanceStorage | null;
};

function resolveMaintenanceStorage(
  storage: WorktreeReviewMaintenanceStorage | null | undefined
): WorktreeReviewMaintenanceStorage | null {
  if (storage !== undefined) return storage;
  try {
    if (typeof window === 'undefined') return null;
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

function readMaintenanceMarker(
  storage: WorktreeReviewMaintenanceStorage | null,
  nowMs: number
): { version: 1; nextDueAt: number } | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(WORKTREE_REVIEW_MAINTENANCE_MARKER_KEY);
    if (!raw) return null;
    const parsed = maintenanceMarkerSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) return null;
    if (parsed.data.nextDueAt <= nowMs) return null;
    if (parsed.data.nextDueAt > nowMs + WORKTREE_REVIEW_MAINTENANCE_INTERVAL_MS) return null;
    return parsed.data;
  } catch {
    return null;
  }
}

export function isWorktreeReviewMaintenanceDue(
  nowMs: number = Date.now(),
  storage?: WorktreeReviewMaintenanceStorage | null
): boolean {
  const resolvedStorage = resolveMaintenanceStorage(storage);
  if (!resolvedStorage) return true;
  return readMaintenanceMarker(resolvedStorage, nowMs) === null;
}

function writeMaintenanceMarker(
  storage: WorktreeReviewMaintenanceStorage | null,
  nextDueAt: number
): void {
  if (!storage) return;
  try {
    storage.setItem(
      WORKTREE_REVIEW_MAINTENANCE_MARKER_KEY,
      JSON.stringify({ version: WORKTREE_REVIEW_MAINTENANCE_MARKER_VERSION, nextDueAt })
    );
  } catch {
    // Storage failures must not prevent persistence from working.
  }
}

function invalidateMaintenanceMarker(storage: WorktreeReviewMaintenanceStorage | null): void {
  if (!storage) return;
  try {
    storage.removeItem(WORKTREE_REVIEW_MAINTENANCE_MARKER_KEY);
  } catch {
    // Storage failures must not prevent persistence from working.
  }
}

const persistenceScopeKeySchema = z.tuple([
  z.string().min(1).max(1_024),
  z.string().min(1).max(1_024).nullable(),
  z.string().min(1).max(1_024),
]);

function parsePersistenceScopeKey(key: string): WorktreeReviewScope | null {
  try {
    const parsed = persistenceScopeKeySchema.safeParse(JSON.parse(key));
    if (!parsed.success) return null;
    return {
      userId: parsed.data[0],
      organizationId: parsed.data[1] ?? undefined,
      workspaceScope: parsed.data[2],
    };
  } catch {
    return null;
  }
}

function normalizeDraft(draft: StoredWorktreeReviewDraft): PersistedWorktreeReviewDraft {
  return {
    version: draft.version,
    comments: [...draft.comments],
    editor: draft.editor,
    overall: draft.overall,
    destinationKiloSessionId: draft.destinationKiloSessionId,
    allowOlderCapture: draft.allowOlderCapture,
  };
}

function validateStoredDraft(
  key: string,
  draft: StoredWorktreeReviewDraft
): PersistedWorktreeReviewDraft | null {
  const normalized = normalizeDraft(draft);
  const scope = parsePersistenceScopeKey(key);
  if (
    !scope ||
    getWorktreeReviewCommentsError(normalized.comments) ||
    normalized.comments.some(comment => !sameWorktreeReviewScope(scope, comment.anchor.capture)) ||
    (normalized.editor && !sameWorktreeReviewScope(scope, normalized.editor.anchor.capture)) ||
    (normalized.editor && getWorktreeReviewAnchorError(normalized.editor.anchor)) ||
    (normalized.editor?.commentId !== undefined &&
      !normalized.comments.some(comment => comment.id === normalized.editor?.commentId))
  ) {
    return null;
  }
  return normalized;
}

function createNoopPersistence(): WorktreeReviewPersistence {
  return {
    load: async () => null,
    save: async () => {},
    clear: async () => {},
  };
}

function withTimeout<T>(operation: () => PromiseLike<T> | T, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error('Worktree review persistence timed out.')),
      timeoutMs
    );
    try {
      Promise.resolve(operation()).then(
        value => {
          clearTimeout(timer);
          resolve(value);
        },
        error => {
          clearTimeout(timer);
          reject(error);
        }
      );
    } catch (error) {
      clearTimeout(timer);
      reject(error);
    }
  });
}

type WorktreeReviewPersistenceInternal = {
  persistence: WorktreeReviewPersistence;
  ready: Promise<boolean>;
  sweepIfDue: () => Promise<boolean>;
  isInvalidated: () => boolean;
};

function createPersistenceInternal(
  options: WorktreeReviewPersistenceOptions = {},
  onInvalidate?: () => void
): WorktreeReviewPersistenceInternal {
  if (typeof window === 'undefined') {
    return {
      persistence: createNoopPersistence(),
      ready: Promise.resolve(false),
      sweepIfDue: async () => false,
      isInvalidated: () => true,
    };
  }

  const timeoutMs = options.timeoutMs ?? WORKTREE_REVIEW_PERSISTENCE_TIMEOUT_MS;
  const now = options.now ?? (() => Date.now());
  const storage = resolveMaintenanceStorage(options.storage);
  const atomStore = options.store ?? createStore();
  let failed = false;
  let invalidated = false;
  let failureLogged = false;
  const logFailure = () => {
    if (failureLogged) return;
    failureLogged = true;
    console.error('[worktree-review] IndexedDB persistence unavailable; using in-memory drafts.');
  };
  const invalidate = () => {
    if (invalidated) return;
    invalidated = true;
    invalidateMaintenanceMarker(storage);
    onInvalidate?.();
  };
  const fail = () => {
    failed = true;
    logFailure();
    invalidate();
  };
  let database: MiniDb<PersistedWorktreeReviewDraft>;
  try {
    database =
      options.createDb?.() ??
      new MiniDb<PersistedWorktreeReviewDraft>({ name: 'kilocode-worktree-review-drafts' });
  } catch {
    fail();
    return {
      persistence: createNoopPersistence(),
      ready: Promise.resolve(false),
      sweepIfDue: async () => false,
      isInvalidated: () => true,
    };
  }

  const initialized = withTimeout(
    () =>
      new Promise<void>((resolve, reject) => {
        let unsubscribe = () => {};
        const timer = setTimeout(() => {
          unsubscribe();
          reject(new Error('Worktree review persistence initialization timed out.'));
        }, timeoutMs);
        const check = () => {
          try {
            if (atomStore.get(database.items) !== undefined) {
              clearTimeout(timer);
              unsubscribe();
              resolve();
            }
          } catch (error) {
            clearTimeout(timer);
            unsubscribe();
            reject(error);
          }
        };
        try {
          atomStore.get(database.items);
          unsubscribe = atomStore.sub(database.items, check);
          check();
        } catch (error) {
          clearTimeout(timer);
          unsubscribe();
          reject(error);
        }
      }),
    timeoutMs
  ).then(
    () => true,
    () => {
      fail();
      return false;
    }
  );

  let sweepInFlight: Promise<boolean> | null = null;

  const sweepIfDue = (): Promise<boolean> => {
    if (sweepInFlight) return sweepInFlight;
    const sweep = (async () => {
      if (!(await initialized)) return false;
      let due: boolean;
      let entries: Record<string, unknown>;
      let nowMs: number;
      try {
        due = isWorktreeReviewMaintenanceDue(now(), storage);
        if (!due) return true;
        entries = atomStore.get(database.items) ?? {};
        nowMs = now();
      } catch {
        fail();
        return false;
      }
      let sweepSucceeded = true;
      let earliestExpiration: number | null = null;
      const recordSurvivingDraft = (savedAt: number) => {
        const expiration = savedAt + WORKTREE_REVIEW_DRAFT_RETENTION_MS;
        if (earliestExpiration === null || expiration < earliestExpiration) {
          earliestExpiration = expiration;
        }
      };
      for (const [key, value] of Object.entries(entries)) {
        try {
          const parsed = persistedWorktreeReviewDraftSchema.safeParse(value);
          if (!parsed.success || !validateStoredDraft(key, parsed.data)) {
            await withTimeout(() => atomStore.set(database.delete, key), timeoutMs);
            continue;
          }
          let savedAt = parsed.data.savedAt;
          if (savedAt === undefined) {
            await withTimeout(
              () =>
                atomStore.set(database.set, key, {
                  ...parsed.data,
                  savedAt: nowMs,
                } as StoredWorktreeReviewDraft),
              timeoutMs
            );
            savedAt = nowMs;
          }
          if (nowMs - savedAt >= WORKTREE_REVIEW_DRAFT_RETENTION_MS) {
            await withTimeout(() => atomStore.set(database.delete, key), timeoutMs);
            continue;
          }
          recordSurvivingDraft(savedAt);
        } catch {
          // A failed cleanup must not disable persistence for healthy drafts.
          sweepSucceeded = false;
          logFailure();
        }
      }
      if (sweepSucceeded) {
        const nextDueAt = Math.min(
          nowMs + WORKTREE_REVIEW_MAINTENANCE_INTERVAL_MS,
          earliestExpiration ?? Number.POSITIVE_INFINITY
        );
        writeMaintenanceMarker(storage, nextDueAt);
      } else {
        // Retry incomplete sweeps on a later load.
        invalidate();
      }
      return true;
    })().finally(() => {
      if (sweepInFlight === sweep) sweepInFlight = null;
    });
    sweepInFlight = sweep;
    return sweep;
  };

  const ready = sweepIfDue();

  async function run<T>(operation: () => PromiseLike<T> | T): Promise<T | undefined> {
    if (failed || !(await ready)) return undefined;
    try {
      return await withTimeout(operation, timeoutMs);
    } catch {
      fail();
      return undefined;
    }
  }

  const persistence: WorktreeReviewPersistence = {
    async load(key) {
      const value = await run(() => atomStore.get(database.item(key)));
      if (value === undefined) return null;
      const parsed = persistedWorktreeReviewDraftSchema.safeParse(value);
      if (!parsed.success) {
        await run(() => atomStore.set(database.delete, key));
        return null;
      }
      if (
        parsed.data.savedAt !== undefined &&
        now() - parsed.data.savedAt >= WORKTREE_REVIEW_DRAFT_RETENTION_MS
      ) {
        await run(() => atomStore.set(database.delete, key));
        return null;
      }
      const normalized = validateStoredDraft(key, parsed.data);
      if (!normalized) {
        await run(() => atomStore.set(database.delete, key));
        return null;
      }
      return normalized;
    },
    async save(key, value) {
      await run(() =>
        atomStore.set(database.set, key, { ...value, savedAt: now() } as StoredWorktreeReviewDraft)
      );
    },
    async clear(key) {
      await run(() => atomStore.set(database.delete, key));
    },
  };

  return {
    persistence,
    ready,
    sweepIfDue,
    isInvalidated: () => invalidated,
  };
}

let sharedDefaultPersistence: {
  internal: WorktreeReviewPersistenceInternal;
  expiresAt: number;
} | null = null;

function getSharedPersistenceInternal(): WorktreeReviewPersistenceInternal | null {
  if (typeof window === 'undefined') return null;
  const nowMs = Date.now();
  if (sharedDefaultPersistence) {
    if (nowMs < sharedDefaultPersistence.expiresAt) {
      return sharedDefaultPersistence.internal;
    }
    sharedDefaultPersistence = null;
  }
  const entry: {
    internal?: WorktreeReviewPersistenceInternal;
    expiresAt: number;
  } = { expiresAt: nowMs + WORKTREE_REVIEW_SHARED_PERSISTENCE_TTL_MS };
  const internal = createPersistenceInternal({}, () => {
    if (sharedDefaultPersistence?.internal === entry.internal) sharedDefaultPersistence = null;
  });
  if (internal.isInvalidated()) return internal;
  entry.internal = internal;
  sharedDefaultPersistence = { internal, expiresAt: entry.expiresAt };
  return internal;
}

export function getWorktreeReviewPersistence(): WorktreeReviewPersistence {
  if (typeof window === 'undefined') return createNoopPersistence();
  const internal = getSharedPersistenceInternal();
  return internal ? internal.persistence : createNoopPersistence();
}

export function createWorktreeReviewPersistence(
  options: WorktreeReviewPersistenceOptions = {}
): WorktreeReviewPersistence {
  return createPersistenceInternal(options).persistence;
}

export async function sweepWorktreeReviewDraftsIfDue(
  options: WorktreeReviewPersistenceOptions = {}
): Promise<void> {
  if (typeof window === 'undefined') return;
  const storage = resolveMaintenanceStorage(options.storage);
  const now = options.now ?? (() => Date.now());
  if (!isWorktreeReviewMaintenanceDue(now(), storage)) return;
  if (Object.keys(options).length > 0) {
    const internal = createPersistenceInternal(options);
    await internal.ready;
    return;
  }
  const internal = getSharedPersistenceInternal();
  if (internal) await internal.sweepIfDue();
}
