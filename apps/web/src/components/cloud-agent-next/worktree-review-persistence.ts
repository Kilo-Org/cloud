'use client';

import { createStore } from 'jotai/vanilla';
import { MiniDb } from 'jotai-minidb';
import { z } from 'zod';
import {
  getWorktreeReviewAnchorError,
  getWorktreeReviewCommentsError,
  MAX_WORKTREE_REVIEW_COMMENT_LENGTH,
  MAX_WORKTREE_REVIEW_COMMENTS,
  worktreeReviewAnchorSchema,
  worktreeReviewCommentSchema,
  sameWorktreeReviewScope,
  type WorktreeReviewAnchor,
} from '@kilocode/app-shared/worktree-review';
import type {
  PersistedWorktreeReviewDraft,
  WorktreeReviewPersistence,
  WorktreeReviewScope,
} from './worktree-review-state';
import { WORKTREE_REVIEW_PERSISTENCE_TIMEOUT_MS } from './worktree-review-persistence-constants';

const persistedEditorSchema = z
  .object({
    commentId: z.string().min(1).max(1_024).optional(),
    anchor: worktreeReviewAnchorSchema,
    text: z.string().max(MAX_WORKTREE_REVIEW_COMMENT_LENGTH),
  })
  .strict();

export const WORKTREE_REVIEW_DRAFT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

const persistedDraftSchema = z
  .object({
    version: z.literal(1),
    comments: z.array(worktreeReviewCommentSchema).max(MAX_WORKTREE_REVIEW_COMMENTS),
    editor: persistedEditorSchema.nullable(),
    overall: z.string().max(MAX_WORKTREE_REVIEW_COMMENT_LENGTH),
    destinationKiloSessionId: z.string().min(1).max(1_024).nullable(),
    allowOlderCapture: z.boolean(),
    savedAt: z.number().int().nonnegative().optional(),
  })
  .strict();

type StoredWorktreeReviewDraft = PersistedWorktreeReviewDraft & { savedAt?: number };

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

function normalizeAnchor(anchor: z.infer<typeof worktreeReviewAnchorSchema>): WorktreeReviewAnchor {
  return {
    ...anchor,
    capture: {
      ...anchor.capture,
      organizationId: anchor.capture.organizationId,
    },
  };
}

function normalizeDraft(draft: z.infer<typeof persistedDraftSchema>): PersistedWorktreeReviewDraft {
  return {
    version: draft.version,
    comments: draft.comments.map(comment => ({
      ...comment,
      anchor: normalizeAnchor(comment.anchor),
    })),
    editor: draft.editor ? { ...draft.editor, anchor: normalizeAnchor(draft.editor.anchor) } : null,
    overall: draft.overall,
    destinationKiloSessionId: draft.destinationKiloSessionId,
    allowOlderCapture: draft.allowOlderCapture,
  };
}

function validateStoredDraft(
  key: string,
  draft: z.infer<typeof persistedDraftSchema>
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

export type WorktreeReviewPersistenceOptions = {
  timeoutMs?: number;
  createDb?: () => MiniDb<PersistedWorktreeReviewDraft>;
  store?: ReturnType<typeof createStore>;
  now?: () => number;
};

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

export function createWorktreeReviewPersistence(
  options: WorktreeReviewPersistenceOptions = {}
): WorktreeReviewPersistence {
  if (typeof window === 'undefined') return createNoopPersistence();

  const timeoutMs = options.timeoutMs ?? WORKTREE_REVIEW_PERSISTENCE_TIMEOUT_MS;
  const now = options.now ?? Date.now;
  const atomStore = options.store ?? createStore();
  let failed = false;
  let failureLogged = false;
  const logFailure = () => {
    if (failureLogged) return;
    failureLogged = true;
    console.error('[worktree-review] IndexedDB persistence unavailable; using in-memory drafts.');
  };
  const fail = () => {
    failed = true;
    logFailure();
  };
  let database: MiniDb<PersistedWorktreeReviewDraft>;
  try {
    database =
      options.createDb?.() ??
      new MiniDb<PersistedWorktreeReviewDraft>({ name: 'kilocode-worktree-review-drafts' });
  } catch {
    fail();
    return createNoopPersistence();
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

  const initialization = initialized.then(async ready => {
    if (!ready) return false;
    let entries: Record<string, unknown>;
    let nowMs: number;
    try {
      entries = atomStore.get(database.items) ?? {};
      nowMs = now();
    } catch {
      fail();
      return false;
    }
    for (const [key, value] of Object.entries(entries)) {
      try {
        const parsed = persistedDraftSchema.safeParse(value);
        if (!parsed.success || !validateStoredDraft(key, parsed.data)) {
          await withTimeout(() => atomStore.set(database.delete, key), timeoutMs);
          continue;
        }
        if (parsed.data.savedAt === undefined) {
          await withTimeout(
            () =>
              atomStore.set(database.set, key, {
                ...parsed.data,
                savedAt: nowMs,
              } as StoredWorktreeReviewDraft),
            timeoutMs
          );
          continue;
        }
        if (nowMs - parsed.data.savedAt >= WORKTREE_REVIEW_DRAFT_RETENTION_MS) {
          await withTimeout(() => atomStore.set(database.delete, key), timeoutMs);
        }
      } catch {
        // A failed cleanup must not disable persistence for healthy drafts.
        logFailure();
      }
    }
    return true;
  });

  async function run<T>(operation: () => PromiseLike<T> | T): Promise<T | undefined> {
    if (failed || !(await initialization)) return undefined;
    try {
      return await withTimeout(operation, timeoutMs);
    } catch {
      fail();
      return undefined;
    }
  }

  return {
    async load(key) {
      const value = await run(() => atomStore.get(database.item(key)));
      if (value === undefined) return null;
      const parsed = persistedDraftSchema.safeParse(value);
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
}
