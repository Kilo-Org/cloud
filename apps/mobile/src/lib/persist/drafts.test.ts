/* eslint-disable max-lines -- cohesive suite for debounce, fence, flush, size, eviction, and corrupt-read contracts */
/* eslint-disable require-await, @typescript-eslint/require-await -- the fake KV factories settle without await because they resolve immediately */
import * as Sentry from '@sentry/react-native';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The drafts module imports the native encrypted-kv chain; the fake below is
// an in-memory Map-backed KV that mirrors the real upsert/list semantics so
// eviction and scope behavior behave like the SQLCipher store.
const kvStore = new Map<
  string,
  { scope: string; k: string; v: string; updatedAt: number; hasVisibleText?: boolean | null }
>();
let nextUpdatedAt = 1;

function isMockStorageEnvironmentError(value: unknown): boolean {
  const signals = ['SQLITE_FULL', 'database or disk is full', 'SQLITE_READONLY'];
  let current: unknown = value;
  for (let depth = 0; current instanceof Error && depth < 4; depth += 1) {
    const candidate = current;
    if (signals.some(signal => candidate.message.includes(signal))) {
      return true;
    }
    current = candidate.cause;
  }
  return false;
}

function isBlankCandidateValue(raw: string): boolean {
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === 'string' && !/[!-~]/.test(parsed);
  } catch {
    return false;
  }
}

function compareDraftRows(
  a: { k: string; updatedAt: number },
  b: { k: string; updatedAt: number }
): number {
  if (a.updatedAt !== b.updatedAt) {
    return a.updatedAt - b.updatedAt;
  }
  if (a.k === b.k) {
    return 0;
  }
  return a.k < b.k ? -1 : 1;
}

const kvMock = vi.hoisted(() => ({
  isStorageEnvironmentError: vi.fn(isMockStorageEnvironmentError),
  getItem: vi.fn(async (_scope: string, _k: string): Promise<string | null> => null),
  getItems: vi.fn(
    async (_scope: string, _keys: readonly string[]): Promise<Map<string, string>> => new Map()
  ),
  setItem: vi.fn(
    // eslint-disable-next-line max-params -- mock mirrors setItem's optional metadata argument
    async (
      _scope: string,
      _k: string,
      _v: string,
      _options?: { hasVisibleText?: boolean | null }
    ): Promise<void> => undefined
  ),
  removeItem: vi.fn(async (_scope: string, _k: string): Promise<void> => undefined),
  removeItemIfValue: vi.fn(
    async (_scope: string, _k: string, _v: string): Promise<boolean> => false
  ),
  removeItems: vi.fn(async (_scope: string, _keys: readonly string[]): Promise<void> => undefined),
  listEntries: vi.fn(async (_scope: string): Promise<{ k: string; updatedAt: number }[]> => []),
  countEntries: vi.fn(async (_scope: string): Promise<number> => 0),
  listOldestKeys: vi.fn(
    async (_scope: string, _limit: number): Promise<{ k: string; updatedAt: number }[]> => []
  ),
  listBlankStringCandidates: vi.fn(
    async (
      _scope: string,
      _after: { k: string; updatedAt: number } | null,
      _limit: number
    ): Promise<{ k: string; v: string; updatedAt: number; hasVisibleText?: boolean | null }[]> => []
  ),
}));

vi.mock('@/lib/persist/encrypted-kv', () => kvMock);

vi.mock('@sentry/react-native', () => ({
  captureException: vi.fn(),
}));

/* eslint-disable import/first */
import {
  agentComposerDraftKey,
  awaitDraftSettled,
  clearDraft,
  clearDraftIfStill,
  DRAFT_DEBOUNCE_MS,
  DRAFT_MAX_BYTES,
  DRAFT_MAX_ENTRIES,
  draftScope,
  flushAllDrafts,
  flushDraft,
  flushDraftWithResult,
  isStringDraft,
  loadDraft,
  loadDrafts,
  NEW_SESSION_DRAFT_KEY,
  newSessionRepositoryDraftKey,
  parseSecurityDismissDraftKey,
  prCommentDraftKey,
  prConversationCommentDraftKey,
  prMergeDraftKey,
  prReplyDraftKey,
  prReviewDraftKey,
  resetDraftTimersForTests,
  resolvePrefillOverDraft,
  saveDraft,
  securityDismissDraftKey,
  sessionChangesReviewDraftKey,
} from './drafts';
import { forgetShapeMismatchesForTests } from './draft-read-report';
import { isMergeDraft } from './merge-draft';
import {
  clearReplyDraftCache,
  loadReplyDraft,
  REPLY_DRAFT_CACHE_MAX_ENTRIES,
  REPLY_DRAFT_CACHE_TTL_MS,
  resetReplyDraftCacheForTests,
} from './reply-draft-cache';
import { bumpAuthEpoch } from '@/lib/auth/auth-epoch';
import { inFlightSaveCount } from '@/lib/hooks/save-chain';
import { setBreadcrumbSink, type TelemetryBreadcrumb } from '@/lib/telemetry/error-sink';
/* eslint-enable import/first */

// Local structural guard for the pending-review draft shape (the real guard
// lives in the pr-review provider; this test keeps drafts self-contained).
type ReviewDraftItem = {
  id: string;
  path: string;
  side: 'LEFT' | 'RIGHT';
  line: number;
  body: string;
  commitSha: string;
};

function isReviewDraft(value: unknown): value is ReviewDraftItem[] {
  return (
    Array.isArray(value) &&
    value.every(item => {
      if (item === null || typeof item !== 'object') {
        return false;
      }
      const record = item as Record<string, unknown>;
      return (
        typeof record.id === 'string' &&
        typeof record.path === 'string' &&
        (record.side === 'LEFT' || record.side === 'RIGHT') &&
        typeof record.line === 'number' &&
        typeof record.body === 'string' &&
        typeof record.commitSha === 'string'
      );
    })
  );
}

function storageKey(scope: string, k: string): string {
  return `${scope}\u0000${k}`;
}

// eslint-disable-next-line max-params -- test helper mirrors kv row fields including visibility metadata
function seedStoredValue(
  scope: string,
  k: string,
  v: string,
  hasVisibleText?: boolean | null
): void {
  kvStore.set(storageKey(scope, k), {
    scope,
    k,
    v,
    updatedAt: nextUpdatedAt,
    hasVisibleText,
  });
  nextUpdatedAt += 1;
}

let breadcrumbs: TelemetryBreadcrumb[] = [];

beforeEach(() => {
  vi.clearAllMocks();
  breadcrumbs = [];
  setBreadcrumbSink(breadcrumb => {
    breadcrumbs.push(breadcrumb);
  });
  kvStore.clear();
  nextUpdatedAt = 1;
  resetDraftTimersForTests();
  resetReplyDraftCacheForTests();
  forgetShapeMismatchesForTests();
  kvMock.getItem.mockImplementation(
    async (scope, k) => kvStore.get(storageKey(scope, k))?.v ?? null
  );
  kvMock.getItems.mockImplementation(async (scope, keys) => {
    const found = new Map<string, string>();
    for (const k of keys) {
      const entry = kvStore.get(storageKey(scope, k));
      if (entry) {
        found.set(k, entry.v);
      }
    }
    return found;
  });
  // eslint-disable-next-line max-params -- mock mirrors setItem's optional metadata argument
  kvMock.setItem.mockImplementation(async (scope, k, v, options) => {
    kvStore.set(storageKey(scope, k), {
      scope,
      k,
      v,
      updatedAt: nextUpdatedAt,
      hasVisibleText: options?.hasVisibleText ?? null,
    });
    nextUpdatedAt += 1;
  });
  kvMock.removeItem.mockImplementation(async (scope, k) => {
    kvStore.delete(storageKey(scope, k));
  });
  kvMock.getItems.mockImplementation(async (scope, keys) => {
    const found = new Map<string, string>();
    for (const key of keys) {
      const entry = kvStore.get(storageKey(scope, key));
      if (entry) {
        found.set(key, entry.v);
      }
    }
    return found;
  });
  kvMock.removeItemIfValue.mockImplementation(async (scope, k, v) => {
    const key = storageKey(scope, k);
    const entry = kvStore.get(key);
    if (entry?.v === v) {
      kvStore.delete(key);
      return true;
    }
    return false;
  });
  kvMock.removeItems.mockImplementation(async (scope, keys) => {
    for (const key of keys) {
      kvStore.delete(storageKey(scope, key));
    }
  });
  const rowsForScope = (scope: string) =>
    [...kvStore.values()].filter(entry => entry.scope === scope).toSorted(compareDraftRows);
  kvMock.listEntries.mockImplementation(async scope =>
    rowsForScope(scope).map(entry => ({ k: entry.k, updatedAt: entry.updatedAt }))
  );
  kvMock.countEntries.mockImplementation(async scope => rowsForScope(scope).length);
  kvMock.listOldestKeys.mockImplementation(async (scope, limit) =>
    rowsForScope(scope)
      .slice(0, limit)
      .map(entry => ({ k: entry.k, updatedAt: entry.updatedAt }))
  );
  kvMock.listBlankStringCandidates.mockImplementation(async (scope, after, limit) =>
    rowsForScope(scope)
      .filter(entry => {
        if (entry.hasVisibleText === true) {
          return false;
        }
        if (entry.hasVisibleText === false) {
          return true;
        }
        return isBlankCandidateValue(entry.v);
      })
      .filter(
        entry =>
          after === null ||
          entry.updatedAt > after.updatedAt ||
          (entry.updatedAt === after.updatedAt && entry.k > after.k)
      )
      .slice(0, limit)
      .map(entry => ({
        k: entry.k,
        v: entry.hasVisibleText === false ? '' : entry.v,
        updatedAt: entry.updatedAt,
        hasVisibleText: entry.hasVisibleText ?? null,
      }))
  );
});

afterEach(() => {
  vi.useRealTimers();
  setBreadcrumbSink(null);
});

describe('draft scope and entity keys', () => {
  it('builds the account-scoped storage key and entity keys', () => {
    expect(draftScope('u1')).toBe('draft:u1');
    expect(agentComposerDraftKey('sess-1')).toBe('agent-composer:sess-1');
    expect(NEW_SESSION_DRAFT_KEY).toBe('agent-composer:new');
    expect(prReviewDraftKey('acme', 'kilo', 42)).toBe('pr-review:acme/kilo#42');
    expect(securityDismissDraftKey('personal', 'finding-1')).toBe(
      'security-dismiss:personal:finding-1'
    );
  });

  it('parses security dismiss keys only for the matching scope', () => {
    const key = securityDismissDraftKey('personal', 'finding-1');
    expect(parseSecurityDismissDraftKey('personal', key)).toBe('finding-1');
    expect(
      parseSecurityDismissDraftKey('personal', securityDismissDraftKey('org', 'finding-1'))
    ).toBe(null);
    expect(parseSecurityDismissDraftKey('org', securityDismissDraftKey('org-1', 'finding-1'))).toBe(
      null
    );
    expect(parseSecurityDismissDraftKey('personal', agentComposerDraftKey('sess-1'))).toBe(null);
  });

  it('preserves colons inside the parsed security dismiss finding id', () => {
    const key = securityDismissDraftKey('personal', 'finding:sub:1');
    expect(parseSecurityDismissDraftKey('personal', key)).toBe('finding:sub:1');
  });

  it('scopes the new-session repository draft to the organization', () => {
    expect(newSessionRepositoryDraftKey(null)).toBe('agent-composer:new:repository:personal');
    expect(newSessionRepositoryDraftKey('org-1')).toBe('agent-composer:new:repository:org-1');
  });

  it('scopes the session changes review draft to the organization and workspace', () => {
    expect(sessionChangesReviewDraftKey(undefined, 'worktree:wt-1')).toBe(
      'session-changes-review:personal:worktree:wt-1'
    );
    expect(sessionChangesReviewDraftKey(null, 'session:ca-1')).toBe(
      'session-changes-review:personal:session:ca-1'
    );
    expect(sessionChangesReviewDraftKey('org-1', 'worktree:wt-1')).toBe(
      'session-changes-review:org-1:worktree:wt-1'
    );
  });

  it('builds the merge, reply, and comment draft entity keys', () => {
    expect(prMergeDraftKey('acme', 'kilo', 42)).toBe('pr-merge:acme/kilo#42');
    expect(prReplyDraftKey('acme', 'kilo', 42, 7)).toBe('pr-reply:acme/kilo#42:7');
    expect(prCommentDraftKey('acme', 'kilo', 42, 'src/a.ts', 'RIGHT', 10)).toBe(
      'pr-comment:acme/kilo#42:src/a.ts:RIGHT:10-10'
    );
    expect(prCommentDraftKey('acme', 'kilo', 42, 'src/a.ts', 'RIGHT', 10, 8)).toBe(
      'pr-comment:acme/kilo#42:src/a.ts:RIGHT:8-10'
    );
  });

  it('builds the per-PR conversation comment draft entity key', () => {
    expect(prConversationCommentDraftKey('acme', 'kilo', 42)).toBe(
      'pr-conversation-comment:acme/kilo#42'
    );
  });

  it('isMergeDraft accepts any subset of the authored fields and rejects other shapes', () => {
    expect(isMergeDraft({ title: 'T', message: 'M' })).toBe(true);
    expect(isMergeDraft({ title: '', message: '' })).toBe(true);
    expect(isMergeDraft({})).toBe(true);
    expect(isMergeDraft({ title: 'T' })).toBe(true);
    expect(isMergeDraft({ message: 'M' })).toBe(true);
    expect(isMergeDraft({ method: 'squash' })).toBe(true);
    expect(isMergeDraft({ title: 'T', message: 'M', method: 'octopus' })).toBe(true);
    expect(isMergeDraft({ title: 'T', message: 'M', method: 1 })).toBe(false);
    expect(isMergeDraft({ title: 1, message: 'M' })).toBe(false);
    expect(isMergeDraft({ title: 'T', message: 2 })).toBe(false);
    expect(isMergeDraft('not an object')).toBe(false);
    expect(isMergeDraft(null)).toBe(false);
    expect(isMergeDraft(['T', 'M'])).toBe(false);
  });

  it('resolvePrefillOverDraft lets a non-empty prefill beat the stored draft', () => {
    expect(resolvePrefillOverDraft('shared text', 'draft text')).toBe('shared text');
    expect(resolvePrefillOverDraft(undefined, 'draft text')).toBe('draft text');
    expect(resolvePrefillOverDraft(null, 'draft text')).toBe('draft text');
    expect(resolvePrefillOverDraft('  ', 'draft text')).toBe('draft text');
    expect(resolvePrefillOverDraft('\u200B', 'draft text')).toBe('draft text');
    expect(resolvePrefillOverDraft('\u0001\u200B', 'draft text')).toBe('draft text');
    expect(resolvePrefillOverDraft(null, null)).toBeUndefined();
    expect(resolvePrefillOverDraft('', '')).toBeUndefined();
  });

  it('resolvePrefillOverDraft never seeds a whitespace-only stored draft', () => {
    expect(resolvePrefillOverDraft(null, ' ')).toBeUndefined();
    expect(resolvePrefillOverDraft(undefined, '   ')).toBeUndefined();
    expect(resolvePrefillOverDraft(null, '\n')).toBeUndefined();
    expect(resolvePrefillOverDraft(null, ' \t\n ')).toBeUndefined();
    expect(resolvePrefillOverDraft(null, '\u200B')).toBeUndefined();
    expect(resolvePrefillOverDraft(undefined, '\u200B\u0001')).toBeUndefined();
    // Visible content keeps its surrounding whitespace untouched.
    expect(resolvePrefillOverDraft('  ', ' hi there \n')).toBe(' hi there \n');
  });
});

describe('round trip and absent load', () => {
  it('round-trips a text draft through the encrypted kv', async () => {
    saveDraft('u1', agentComposerDraftKey('sess-1'), 'hello');
    await flushDraft('u1', agentComposerDraftKey('sess-1'));
    await expect(loadDraft('u1', agentComposerDraftKey('sess-1'), isStringDraft)).resolves.toBe(
      'hello'
    );
  });

  it('round-trips a JSON array draft (pending review shape)', async () => {
    const items = [
      { id: 'c1', path: 'a.ts', side: 'RIGHT' as const, line: 3, body: 'x', commitSha: 's' },
    ];
    saveDraft('u1', prReviewDraftKey('acme', 'kilo', 42), items);
    await flushDraft('u1', prReviewDraftKey('acme', 'kilo', 42));
    await expect(
      loadDraft('u1', prReviewDraftKey('acme', 'kilo', 42), isReviewDraft)
    ).resolves.toEqual(items);
  });

  it('loads null for an absent key without reporting Sentry', async () => {
    await expect(loadDraft('u1', 'missing', isStringDraft)).resolves.toBeNull();
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it('keeps scopes separate per user', async () => {
    saveDraft('u1', 'k', 'a');
    saveDraft('u2', 'k', 'b');
    await Promise.all([flushDraft('u1', 'k'), flushDraft('u2', 'k')]);
    await expect(loadDraft('u1', 'k', isStringDraft)).resolves.toBe('a');
    await expect(loadDraft('u2', 'k', isStringDraft)).resolves.toBe('b');
  });

  it('no-ops every API when the userId is unknown', async () => {
    saveDraft('', 'k', 'v');
    await flushDraft('', 'k');
    await clearDraft('', 'k');
    await expect(loadDraft('', 'k', isStringDraft)).resolves.toBeNull();
    expect(kvMock.setItem).not.toHaveBeenCalled();
    expect(kvMock.removeItem).not.toHaveBeenCalled();
  });
});

describe('merge, reply, and comment keys restore per account and destination', () => {
  it('saves and restores a merge draft under the same account and PR', async () => {
    const key = prMergeDraftKey('acme', 'kilo', 42);
    saveDraft('u1', key, { title: 'T', message: 'M' });
    await flushDraft('u1', key);
    await expect(loadDraft('u1', key, isMergeDraft)).resolves.toEqual({ title: 'T', message: 'M' });
  });

  it('round-trips the chosen merge method with the draft', async () => {
    const key = prMergeDraftKey('acme', 'kilo', 42);
    saveDraft('u1', key, { title: 'T', message: 'M', method: 'squash' });
    await flushDraft('u1', key);
    await expect(loadDraft('u1', key, isMergeDraft)).resolves.toEqual({
      title: 'T',
      message: 'M',
      method: 'squash',
    });
  });

  it('keeps the user text of a record whose method this build cannot restore', async () => {
    const key = prMergeDraftKey('acme', 'kilo', 42);
    // Another build persisted a method this one does not know. The text is
    // still the person's, so the record must load rather than be classified as
    // a shape mismatch (which `drafts.ts` leaves stored for the other build).
    seedStoredValue(
      draftScope('u1'),
      key,
      JSON.stringify({ title: 'T', message: 'M', method: 'octopus' })
    );
    await expect(loadDraft('u1', key, isMergeDraft)).resolves.toEqual({
      title: 'T',
      message: 'M',
      method: 'octopus',
    });
  });

  it('does not restore a merge draft under a different account or PR', async () => {
    const key = prMergeDraftKey('acme', 'kilo', 42);
    saveDraft('u1', key, { title: 'T', message: 'M' });
    await flushDraft('u1', key);
    await expect(loadDraft('u2', key, isMergeDraft)).resolves.toBeNull();
    await expect(
      loadDraft('u1', prMergeDraftKey('acme', 'kilo', 43), isMergeDraft)
    ).resolves.toBeNull();
  });

  it('saves and restores a reply draft under the same account and thread', async () => {
    const key = prReplyDraftKey('acme', 'kilo', 42, 7);
    saveDraft('u1', key, 'a reply');
    await flushDraft('u1', key);
    await expect(loadDraft('u1', key, isStringDraft)).resolves.toBe('a reply');
  });

  it('does not restore a reply draft under a different account or comment', async () => {
    const key = prReplyDraftKey('acme', 'kilo', 42, 7);
    saveDraft('u1', key, 'a reply');
    await flushDraft('u1', key);
    await expect(loadDraft('u2', key, isStringDraft)).resolves.toBeNull();
    await expect(
      loadDraft('u1', prReplyDraftKey('acme', 'kilo', 42, 8), isStringDraft)
    ).resolves.toBeNull();
  });

  it('saves and restores a comment draft under the same account and diff position', async () => {
    const key = prCommentDraftKey('acme', 'kilo', 42, 'src/a.ts', 'RIGHT', 10);
    saveDraft('u1', key, 'a comment');
    await flushDraft('u1', key);
    await expect(loadDraft('u1', key, isStringDraft)).resolves.toBe('a comment');
  });

  it('does not restore a comment draft under a different account or line', async () => {
    const key = prCommentDraftKey('acme', 'kilo', 42, 'src/a.ts', 'RIGHT', 10);
    saveDraft('u1', key, 'a comment');
    await flushDraft('u1', key);
    await expect(loadDraft('u2', key, isStringDraft)).resolves.toBeNull();
    await expect(
      loadDraft('u1', prCommentDraftKey('acme', 'kilo', 42, 'src/a.ts', 'RIGHT', 11), isStringDraft)
    ).resolves.toBeNull();
  });

  it('saves and restores a conversation comment draft under the same account and PR', async () => {
    const key = prConversationCommentDraftKey('acme', 'kilo', 42);
    saveDraft('u1', key, 'a conversation comment');
    await flushDraft('u1', key);
    await expect(loadDraft('u1', key, isStringDraft)).resolves.toBe('a conversation comment');
  });

  it('does not restore a conversation comment draft under a different account or PR', async () => {
    const key = prConversationCommentDraftKey('acme', 'kilo', 42);
    saveDraft('u1', key, 'a conversation comment');
    await flushDraft('u1', key);
    await expect(loadDraft('u2', key, isStringDraft)).resolves.toBeNull();
    await expect(
      loadDraft('u1', prConversationCommentDraftKey('acme', 'kilo', 43), isStringDraft)
    ).resolves.toBeNull();
  });

  it('clear removes the merge, reply, and comment entries', async () => {
    const mergeKey = prMergeDraftKey('acme', 'kilo', 42);
    const replyKey = prReplyDraftKey('acme', 'kilo', 42, 7);
    const commentKey = prCommentDraftKey('acme', 'kilo', 42, 'src/a.ts', 'RIGHT', 10);
    const conversationKey = prConversationCommentDraftKey('acme', 'kilo', 42);
    saveDraft('u1', mergeKey, { title: 'T', message: 'M' });
    saveDraft('u1', replyKey, 'a reply');
    saveDraft('u1', commentKey, 'a comment');
    saveDraft('u1', conversationKey, 'a conversation comment');
    await Promise.all([
      flushDraft('u1', mergeKey),
      flushDraft('u1', replyKey),
      flushDraft('u1', commentKey),
      flushDraft('u1', conversationKey),
    ]);
    await clearDraft('u1', mergeKey);
    await clearDraft('u1', replyKey);
    await clearDraft('u1', commentKey);
    await clearDraft('u1', conversationKey);
    await expect(loadDraft('u1', mergeKey, isMergeDraft)).resolves.toBeNull();
    await expect(loadDraft('u1', replyKey, isStringDraft)).resolves.toBeNull();
    await expect(loadDraft('u1', commentKey, isStringDraft)).resolves.toBeNull();
    await expect(loadDraft('u1', conversationKey, isStringDraft)).resolves.toBeNull();
  });
});

describe('debounce', () => {
  it('collapses rapid saves into one write 500 ms after the last one', async () => {
    vi.useFakeTimers();
    saveDraft('u1', 'k', 'first');
    vi.advanceTimersByTime(300);
    saveDraft('u1', 'k', 'second');
    vi.advanceTimersByTime(200);
    expect(kvMock.setItem).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(300);
    expect(kvMock.setItem).toHaveBeenCalledTimes(1);
    expect(kvMock.setItem).toHaveBeenCalledWith('draft:u1', 'k', '"second"', {
      hasVisibleText: true,
    });
  });

  it('debounces per full storage key so a key switch never retargets an older timer', async () => {
    vi.useFakeTimers();
    saveDraft('u1', 'A', 'va');
    saveDraft('u1', 'B', 'vb');
    await flushDraft('u1', 'A');
    expect(kvMock.setItem).toHaveBeenCalledWith('draft:u1', 'A', '"va"', {
      hasVisibleText: true,
    });
    expect(kvMock.setItem).not.toHaveBeenCalledWith('draft:u1', 'B', expect.anything());
    await flushDraft('u1', 'B');
    expect(kvMock.setItem).toHaveBeenCalledWith('draft:u1', 'B', '"vb"', {
      hasVisibleText: true,
    });
  });

  it('keeps the same entity key pending writes scoped to their own user', async () => {
    saveDraft('u1', 'k', 'a');
    saveDraft('u2', 'k', 'b');
    await flushDraft('u1', 'k');
    expect(kvMock.setItem).toHaveBeenCalledWith('draft:u1', 'k', '"a"', {
      hasVisibleText: true,
    });
    expect(kvMock.setItem).not.toHaveBeenCalledWith('draft:u2', 'k', expect.anything());
  });

  it('flushDraft forces the pending write immediately and leaves no timer', async () => {
    vi.useFakeTimers();
    saveDraft('u1', 'k', 'forced');
    await flushDraft('u1', 'k');
    expect(kvMock.setItem).toHaveBeenCalledWith('draft:u1', 'k', '"forced"', {
      hasVisibleText: true,
    });
    vi.advanceTimersByTime(DRAFT_DEBOUNCE_MS * 2);
    expect(kvMock.setItem).toHaveBeenCalledTimes(1);
  });
});

describe('flushAllDrafts', () => {
  it('writes every pending draft once and leaves no timer behind', async () => {
    vi.useFakeTimers();
    saveDraft('u1', 'A', 'va');
    saveDraft('u1', 'B', { nested: true });

    await expect(flushAllDrafts()).resolves.toBeUndefined();

    expect(kvMock.setItem).toHaveBeenCalledTimes(2);
    expect(kvMock.setItem).toHaveBeenCalledWith('draft:u1', 'A', '"va"', {
      hasVisibleText: true,
    });
    expect(kvMock.setItem).toHaveBeenCalledWith('draft:u1', 'B', '{"nested":true}', {
      hasVisibleText: true,
    });

    // The map was drained, so no debounced timer fires the same write again and
    // a second flush has nothing left to force.
    await vi.advanceTimersByTimeAsync(DRAFT_DEBOUNCE_MS * 2);
    expect(kvMock.setItem).toHaveBeenCalledTimes(2);
    await expect(flushAllDrafts()).resolves.toBeUndefined();
    expect(kvMock.setItem).toHaveBeenCalledTimes(2);
  });

  it('does not write back a key cleared before the flush', async () => {
    vi.useFakeTimers();
    saveDraft('u1', 'A', 'va');
    saveDraft('u1', 'B', 'vb');

    await clearDraft('u1', 'A');
    await flushAllDrafts();

    expect(kvMock.setItem).toHaveBeenCalledTimes(1);
    expect(kvMock.setItem).toHaveBeenCalledWith('draft:u1', 'B', '"vb"', {
      hasVisibleText: true,
    });
    expect(kvMock.setItem).not.toHaveBeenCalledWith('draft:u1', 'A', expect.anything());

    await vi.advanceTimersByTimeAsync(DRAFT_DEBOUNCE_MS * 2);
    await expect(loadDraft('u1', 'A', isStringDraft)).resolves.toBeNull();
    await expect(loadDraft('u1', 'B', isStringDraft)).resolves.toBe('vb');
  });
});

describe('epoch fence', () => {
  it('skips a debounced write scheduled before an epoch bump', async () => {
    saveDraft('u1', 'k', 'stale');
    bumpAuthEpoch();
    await flushDraft('u1', 'k');
    expect(kvMock.setItem).not.toHaveBeenCalled();
    await expect(loadDraft('u1', 'k', isStringDraft)).resolves.toBeNull();
  });

  it('skips a debounced write whose timer fires after an epoch bump', async () => {
    vi.useFakeTimers();
    saveDraft('u1', 'k', 'stale');
    bumpAuthEpoch();
    await vi.advanceTimersByTimeAsync(DRAFT_DEBOUNCE_MS);
    expect(kvMock.setItem).not.toHaveBeenCalled();
  });

  it('clears the draft even after an epoch bump (explicit user intent)', async () => {
    seedStoredValue('draft:u1', 'k', '"old"');
    bumpAuthEpoch();
    await clearDraft('u1', 'k');
    await expect(loadDraft('u1', 'k', isStringDraft)).resolves.toBeNull();
    expect(kvMock.removeItem).toHaveBeenCalledWith('draft:u1', 'k');
  });
});

describe('clear', () => {
  it('cancels the pending write and removes the stored entry', async () => {
    vi.useFakeTimers();
    seedStoredValue('draft:u1', 'k', '"old"');
    saveDraft('u1', 'k', 'new');
    await clearDraft('u1', 'k');
    expect(kvMock.removeItem).toHaveBeenCalledWith('draft:u1', 'k');
    vi.advanceTimersByTime(DRAFT_DEBOUNCE_MS * 2);
    expect(kvMock.setItem).not.toHaveBeenCalled();
    await expect(loadDraft('u1', 'k', isStringDraft)).resolves.toBeNull();
  });

  it('serializes behind an in-flight write so a clear always wins', async () => {
    // A slow in-flight write for the key, then a clear: chainSave orders the
    // remove after the set, so the entry never survives.
    let releaseSet: (() => void) | undefined = undefined;
    const gate = new Promise<void>(resolve => {
      releaseSet = resolve;
    });
    // eslint-disable-next-line max-params -- mock mirrors setItem's optional metadata argument
    kvMock.setItem.mockImplementationOnce(async (scope, k, v, options) => {
      await gate;
      kvStore.set(storageKey(scope, k), {
        scope,
        k,
        v,
        updatedAt: nextUpdatedAt,
        hasVisibleText: options?.hasVisibleText ?? null,
      });
      nextUpdatedAt += 1;
    });
    const firstWrite = (async () => {
      saveDraft('u1', 'k', 'a');
      await flushDraft('u1', 'k');
    })();
    const clear = clearDraft('u1', 'k');
    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- resolver assigned synchronously
    releaseSet!();
    await Promise.all([firstWrite, clear]);
    await expect(loadDraft('u1', 'k', isStringDraft)).resolves.toBeNull();
    expect(inFlightSaveCount()).toBe(0);
  });
});

describe('size cap', () => {
  it('skips a save larger than 64 KB without scheduling a write', async () => {
    vi.useFakeTimers();
    const oversized = 'x'.repeat(DRAFT_MAX_BYTES + 1);
    saveDraft('u1', 'k', oversized);
    await vi.advanceTimersByTimeAsync(DRAFT_DEBOUNCE_MS * 2);
    expect(kvMock.setItem).not.toHaveBeenCalled();
  });

  it('allows a value whose serialized form is exactly 64 KB', async () => {
    // JSON stringification adds two quotes, so a 64 KB text draft is
    // DRAFT_MAX_BYTES - 2 characters long.
    const exact = 'x'.repeat(DRAFT_MAX_BYTES - 2);
    saveDraft('u1', 'k', exact);
    await flushDraft('u1', 'k');
    expect(kvMock.setItem).toHaveBeenCalledWith('draft:u1', 'k', expect.any(String), {
      hasVisibleText: true,
    });
  });

  it('loads null and reports Sentry for a stored value over the cap', async () => {
    seedStoredValue('draft:u1', 'k', `"${'x'.repeat(DRAFT_MAX_BYTES + 1)}"`);
    await expect(loadDraft('u1', 'k', isStringDraft)).resolves.toBeNull();
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
  });
});

describe('unsupported serialization boundary', () => {
  it('does not throw on a circular value, reports Sentry when the debounce fires, and writes nothing', async () => {
    vi.useFakeTimers();
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() => {
      saveDraft('u1', 'k', circular);
    }).not.toThrow();
    // Serialization is the debounced write's own work, so the report lands
    // when that write would have: the keystroke that scheduled it pays nothing.
    expect(Sentry.captureException).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(DRAFT_DEBOUNCE_MS * 2);
    expect(Sentry.captureException).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        tags: { 'error.subsystem': 'drafts', 'error.operation': 'write' },
      })
    );
    expect(kvMock.setItem).not.toHaveBeenCalled();
  });

  it('does not throw on an undefined value, reports Sentry when the debounce fires, and writes nothing', async () => {
    vi.useFakeTimers();
    expect(() => {
      saveDraft('u1', 'k', undefined);
    }).not.toThrow();
    await vi.advanceTimersByTimeAsync(DRAFT_DEBOUNCE_MS * 2);
    expect(Sentry.captureException).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        tags: { 'error.subsystem': 'drafts', 'error.operation': 'write' },
        fingerprint: ['draft-write-unsupported-value'],
      })
    );
    expect(kvMock.setItem).not.toHaveBeenCalled();
  });

  it('leaves a previously stored draft untouched when serialization fails', async () => {
    seedStoredValue('draft:u1', 'k', '"old"');
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    saveDraft('u1', 'k', circular);
    await flushDraft('u1', 'k');
    await expect(loadDraft('u1', 'k', isStringDraft)).resolves.toBe('old');
  });
});

describe('corrupt read', () => {
  it('loads null and reports Sentry for a value that is not valid JSON', async () => {
    seedStoredValue('draft:u1', 'k', 'not-json{{{');
    await expect(loadDraft('u1', 'k', isStringDraft)).resolves.toBeNull();
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
  });

  it('reports safe fixed context without overriding native error grouping', async () => {
    seedStoredValue('draft:u1', 'k', 'not-json{{{');
    await loadDraft('u1', 'k', isStringDraft);
    expect(Sentry.captureException).toHaveBeenCalledWith(expect.any(Error), {
      level: 'warning',
      tags: { 'error.subsystem': 'drafts', 'error.operation': 'read' },
    });
  });
});

describe('shape validation', () => {
  it('loads null and reports Sentry when a composer draft is not a string', async () => {
    seedStoredValue('draft:u1', 'k', '42');
    await expect(loadDraft('u1', 'k', isStringDraft)).resolves.toBeNull();
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
  });

  it('loads null and reports Sentry when a review draft is not an array', async () => {
    seedStoredValue('draft:u1', 'k', '{"id":"c1"}');
    await expect(loadDraft('u1', 'k', isReviewDraft)).resolves.toBeNull();
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
  });

  it('loads null and reports Sentry when a review draft holds a malformed item', async () => {
    seedStoredValue(
      'draft:u1',
      'k',
      '[{"id":42,"path":"a.ts","side":"RIGHT","line":1,"body":"x"}]'
    );
    await expect(loadDraft('u1', 'k', isReviewDraft)).resolves.toBeNull();
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
  });

  it('uses a fixed fingerprint for a recognized shape mismatch', async () => {
    seedStoredValue('draft:u1', 'k', '{}');
    await loadDraft('u1', 'k', isStringDraft);
    expect(Sentry.captureException).toHaveBeenCalledWith(expect.any(Error), {
      level: 'warning',
      tags: { 'error.subsystem': 'drafts', 'error.operation': 'read' },
      fingerprint: ['draft-read-shape-mismatch'],
    });
  });
});

describe('unloadable entry handling', () => {
  it('removes a value that is not valid JSON, so the next load reports nothing', async () => {
    seedStoredValue('draft:u1', 'k', 'not-json{{{');

    await expect(loadDraft('u1', 'k', isStringDraft)).resolves.toBeNull();
    expect(kvStore.has(storageKey('draft:u1', 'k'))).toBe(false);

    await expect(loadDraft('u1', 'k', isStringDraft)).resolves.toBeNull();
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
  });

  it('keeps a value that fails its shape guard and reports it once per process', async () => {
    seedStoredValue('draft:u1', 'k', '42');

    await expect(loadDraft('u1', 'k', isStringDraft)).resolves.toBeNull();
    // Valid JSON that another build can read: it may be that build's draft, so
    // a failed load here must not discard it.
    expect(kvStore.has(storageKey('draft:u1', 'k'))).toBe(true);

    await expect(loadDraft('u1', 'k', isStringDraft)).resolves.toBeNull();
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    expect(kvMock.removeItem).not.toHaveBeenCalled();
  });

  it('reports a mismatch again after a write replaced the stored value', async () => {
    seedStoredValue('draft:u1', 'k', '42');
    await expect(loadDraft('u1', 'k', isStringDraft)).resolves.toBeNull();
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);

    saveDraft('u1', 'k', 'repaired');
    await flushDraft('u1', 'k');
    seedStoredValue('draft:u1', 'k', '7');

    await expect(loadDraft('u1', 'k', isStringDraft)).resolves.toBeNull();
    expect(Sentry.captureException).toHaveBeenCalledTimes(2);
  });

  it('removes a value over the size cap', async () => {
    seedStoredValue('draft:u1', 'k', `"${'x'.repeat(DRAFT_MAX_BYTES + 1)}"`);

    await expect(loadDraft('u1', 'k', isStringDraft)).resolves.toBeNull();
    expect(kvStore.has(storageKey('draft:u1', 'k'))).toBe(false);

    await expect(loadDraft('u1', 'k', isStringDraft)).resolves.toBeNull();
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
  });

  it('keeps a draft written after the failed read', async () => {
    seedStoredValue('draft:u1', 'k', 'not-json{{{');
    kvMock.removeItemIfValue.mockResolvedValueOnce(false);

    await expect(loadDraft('u1', 'k', isStringDraft)).resolves.toBeNull();

    expect(kvMock.removeItem).not.toHaveBeenCalled();
    expect(kvStore.has(storageKey('draft:u1', 'k'))).toBe(true);
  });

  it('forgets a shape mismatch only when the conditional clear removed the row', async () => {
    seedStoredValue('draft:u1', 'k', '42');
    await expect(loadDraft('u1', 'k', isStringDraft)).resolves.toBeNull();
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);

    kvMock.removeItemIfValue.mockResolvedValueOnce(false);
    await expect(clearDraftIfStill('u1', 'k', '42')).resolves.toBe('unchanged');
    await expect(loadDraft('u1', 'k', isStringDraft)).resolves.toBeNull();
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);

    await expect(clearDraftIfStill('u1', 'k', '42')).resolves.toBe('removed');
    expect(kvStore.has(storageKey('draft:u1', 'k'))).toBe(false);
    seedStoredValue('draft:u1', 'k', '42');
    await expect(loadDraft('u1', 'k', isStringDraft)).resolves.toBeNull();
    expect(Sentry.captureException).toHaveBeenCalledTimes(2);
  });

  it('leaves a pending newer save intact when a conditional clear removes the old value', async () => {
    seedStoredValue('draft:u1', 'k', '"old"');
    saveDraft('u1', 'k', 'newer');

    await expect(clearDraftIfStill('u1', 'k', '"old"')).resolves.toBe('removed');
    await flushDraft('u1', 'k');

    await expect(loadDraft('u1', 'k', isStringDraft)).resolves.toBe('newer');
  });

  it('reports a failed conditional clear and lets the next clear retry', async () => {
    seedStoredValue('draft:u1', 'k', '"old"');
    kvMock.removeItemIfValue.mockRejectedValueOnce(new Error('store busy'));

    await expect(clearDraftIfStill('u1', 'k', '"old"')).resolves.toBe('failed');
    expect(kvStore.has(storageKey('draft:u1', 'k'))).toBe(true);

    await expect(clearDraftIfStill('u1', 'k', '"old"')).resolves.toBe('removed');
    expect(kvStore.has(storageKey('draft:u1', 'k'))).toBe(false);
  });

  it('keeps the read report and the removal failure as separate events', async () => {
    seedStoredValue('draft:u1', 'k', 'not-json{{{');
    // A persistent implementation, not a `Once` queue: a change that skips the
    // removal must not leave a queued rejection for the next case.
    kvMock.removeItemIfValue.mockRejectedValue(new Error('store busy'));

    await expect(loadDraft('u1', 'k', isStringDraft)).resolves.toBeNull();

    expect(Sentry.captureException).toHaveBeenCalledTimes(2);
    expect(Sentry.captureException).toHaveBeenLastCalledWith(expect.any(Error), {
      level: 'warning',
      tags: { 'error.subsystem': 'drafts', 'error.operation': 'clear' },
    });
  });
});

describe('batched draft loads', () => {
  it('loads valid siblings while reporting and clearing corrupt or oversized entries', async () => {
    seedStoredValue('draft:u1', 'good', '"kept"');
    seedStoredValue('draft:u1', 'bad', 'not-json{{{');
    seedStoredValue('draft:u1', 'huge', `"${'x'.repeat(DRAFT_MAX_BYTES + 1)}"`);
    seedStoredValue('draft:u1', 'other', '"sibling"');

    const [good, bad, huge, other, missing] = await loadDrafts('u1', [
      { entityKey: 'good', isValid: isStringDraft },
      { entityKey: 'bad', isValid: isStringDraft },
      { entityKey: 'huge', isValid: isStringDraft },
      { entityKey: 'other', isValid: isStringDraft },
      { entityKey: 'missing', isValid: isStringDraft },
    ]);

    expect([good, bad, huge, other, missing]).toEqual(['kept', null, null, 'sibling', null]);
    expect(kvMock.getItems).toHaveBeenCalledTimes(1);
    expect(kvMock.getItem).not.toHaveBeenCalled();
    expect(kvStore.has(storageKey('draft:u1', 'bad'))).toBe(false);
    expect(kvStore.has(storageKey('draft:u1', 'huge'))).toBe(false);
    expect(kvStore.has(storageKey('draft:u1', 'good'))).toBe(true);
    expect(Sentry.captureException).toHaveBeenCalledTimes(2);
  });

  it('leaves a shape-mismatched sibling stored without suppressing valid ones', async () => {
    seedStoredValue('draft:u1', 'good', '"kept"');
    seedStoredValue('draft:u1', 'wrong', '42');

    const [good, wrong] = await loadDrafts('u1', [
      { entityKey: 'good', isValid: isStringDraft },
      { entityKey: 'wrong', isValid: isStringDraft },
    ]);

    expect([good, wrong]).toEqual(['kept', null]);
    expect(kvStore.has(storageKey('draft:u1', 'wrong'))).toBe(true);
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
  });

  it('falls back to independent reads when the batched read fails', async () => {
    seedStoredValue('draft:u1', 'a', '"A"');
    seedStoredValue('draft:u1', 'b', '"B"');
    kvMock.getItems.mockRejectedValueOnce(new Error('batch unavailable'));

    const [a, b] = await loadDrafts('u1', [
      { entityKey: 'a', isValid: isStringDraft },
      { entityKey: 'b', isValid: isStringDraft },
    ]);

    expect([a, b]).toEqual(['A', 'B']);
    expect(kvMock.getItem).toHaveBeenCalledTimes(2);
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    expect(Sentry.captureException).toHaveBeenCalledWith(expect.any(Error), {
      level: 'warning',
      tags: { 'error.subsystem': 'drafts', 'error.operation': 'read' },
    });
  });

  it('skips the store when the request list is empty', async () => {
    await expect(loadDrafts('u1', [])).resolves.toEqual([]);
    expect(kvMock.getItems).not.toHaveBeenCalled();
  });
});

describe('loadDrafts', () => {
  it('skips the store read when userId or entityKeys is empty', async () => {
    await expect(loadDrafts('', ['a'], isStringDraft)).resolves.toEqual(new Map());
    await expect(loadDrafts('u1', [], isStringDraft)).resolves.toEqual(new Map());
    expect(kvMock.getItems).not.toHaveBeenCalled();
  });

  it('reads all requested keys in one getItems call and preserves nullable values', async () => {
    seedStoredValue('draft:u1', 'a', JSON.stringify('first'));
    seedStoredValue('draft:u1', 'b', JSON.stringify('second'));
    seedStoredValue('draft:u1', 'n', 'null');
    seedStoredValue('draft:u1', 'other', JSON.stringify('outside'));

    const allowsNull = (value: unknown): value is string | null =>
      value === null || typeof value === 'string';
    const loaded = await loadDrafts('u1', ['a', 'missing', 'b', 'n'], allowsNull);

    expect(kvMock.getItems).toHaveBeenCalledTimes(1);
    expect(kvMock.getItems).toHaveBeenCalledWith('draft:u1', ['a', 'missing', 'b', 'n']);
    expect(kvMock.getItem).not.toHaveBeenCalled();
    expect([...loaded.entries()]).toEqual([
      ['a', 'first'],
      ['b', 'second'],
      ['n', null],
    ]);
  });

  it('shares oversize, corrupt, and shape-mismatch cleanup with loadDraft', async () => {
    seedStoredValue('draft:u1', 'ok', JSON.stringify('value'));
    seedStoredValue('draft:u1', 'corrupt', 'not-json{{{');
    seedStoredValue('draft:u1', 'oversize', `"${'x'.repeat(DRAFT_MAX_BYTES + 1)}"`);
    seedStoredValue('draft:u1', 'mismatch', '42');

    const loaded = await loadDrafts('u1', ['ok', 'corrupt', 'oversize', 'mismatch'], isStringDraft);

    expect([...loaded.entries()]).toEqual([['ok', 'value']]);
    expect(kvStore.has(storageKey('draft:u1', 'corrupt'))).toBe(false);
    expect(kvStore.has(storageKey('draft:u1', 'oversize'))).toBe(false);
    expect(kvStore.has(storageKey('draft:u1', 'mismatch'))).toBe(true);
    expect(Sentry.captureException).toHaveBeenCalledTimes(3);
  });

  it('reports a batch read rejection and returns an empty map', async () => {
    kvMock.getItems.mockRejectedValueOnce(new Error('kv down'));

    await expect(loadDrafts('u1', ['a'], isStringDraft)).resolves.toEqual(new Map());
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    expect(Sentry.captureException).toHaveBeenCalledWith(expect.any(Error), {
      level: 'warning',
      tags: { 'error.subsystem': 'drafts', 'error.operation': 'read' },
    });
  });

  it('demotes a storage environment batch read rejection to a breadcrumb', async () => {
    kvMock.getItems.mockRejectedValueOnce(new Error('SQLITE_FULL: database or disk is full'));

    await expect(loadDrafts('u1', ['a'], isStringDraft)).resolves.toEqual(new Map());
    expect(Sentry.captureException).not.toHaveBeenCalled();
    expect(breadcrumbs).toEqual([
      {
        category: 'drafts',
        level: 'warning',
        message: 'draft storage skipped for device storage limit',
        data: { operation: 'read' },
      },
    ]);
  });
});

async function flushReplyMicrotasks(depth: number): Promise<void> {
  if (depth <= 0) {
    return;
  }
  await Promise.resolve();
  await flushReplyMicrotasks(depth - 1);
}

describe('reply draft batch cache', () => {
  it('coalesces concurrent reply loads into one deduplicated batch read', async () => {
    seedStoredValue('draft:u1', 'reply:a', JSON.stringify('alpha'));
    seedStoredValue('draft:u1', 'reply:b', JSON.stringify('beta'));

    const loaded = await Promise.all([
      loadReplyDraft('u1', 'reply:a'),
      loadReplyDraft('u1', 'reply:a'),
      loadReplyDraft('u1', 'reply:b'),
      loadReplyDraft('u1', 'reply:missing'),
    ]);

    expect(kvMock.getItems).toHaveBeenCalledTimes(1);
    expect(kvMock.getItems).toHaveBeenCalledWith('draft:u1', [
      'reply:a',
      'reply:b',
      'reply:missing',
    ]);
    expect(kvMock.getItem).not.toHaveBeenCalled();
    expect(loaded).toEqual(['alpha', 'alpha', 'beta', null]);

    await expect(loadReplyDraft('u1', 'reply:missing')).resolves.toBeNull();
    expect(kvMock.getItems).toHaveBeenCalledTimes(1);
  });

  it('invalidates a cached value when a save is scheduled and waits for the write on read', async () => {
    seedStoredValue('draft:u1', 'reply:a', JSON.stringify('old'));
    await expect(loadReplyDraft('u1', 'reply:a')).resolves.toBe('old');
    expect(kvMock.getItems).toHaveBeenCalledTimes(1);

    saveDraft('u1', 'reply:a', 'new');

    await expect(loadReplyDraft('u1', 'reply:a')).resolves.toBe('new');
    expect(kvMock.setItem).toHaveBeenCalledWith('draft:u1', 'reply:a', JSON.stringify('new'), {
      hasVisibleText: true,
    });
    expect(kvMock.getItems).toHaveBeenCalledTimes(2);
  });

  it('invalidates on clearDraft and waits for an in-flight clear before reading', async () => {
    seedStoredValue('draft:u1', 'reply:a', JSON.stringify('saved'));
    await expect(loadReplyDraft('u1', 'reply:a')).resolves.toBe('saved');
    const gate = Promise.withResolvers<undefined>();
    kvMock.removeItem.mockImplementationOnce(async (scope, k) => {
      await gate.promise;
      kvStore.delete(storageKey(scope, k));
    });

    const clearing = clearDraft('u1', 'reply:a');
    const loading = loadReplyDraft('u1', 'reply:a');
    let settled = false;
    const waitForLoad = (async () => {
      await loading;
      settled = true;
    })();
    await flushReplyMicrotasks(20);
    expect(settled).toBe(false);
    expect(kvMock.getItems).toHaveBeenCalledTimes(1);

    gate.resolve(undefined);
    await waitForLoad;
    await expect(loading).resolves.toBeNull();
    await expect(clearing).resolves.toBe(true);
    expect(kvMock.getItems).toHaveBeenCalledTimes(2);
  });

  it('waits for a save scheduled while an earlier write is settling', async () => {
    const gate = Promise.withResolvers<undefined>();
    // eslint-disable-next-line max-params -- mock mirrors setItem's optional metadata argument
    kvMock.setItem.mockImplementationOnce(async (scope, k, v, options) => {
      await gate.promise;
      kvStore.set(storageKey(scope, k), {
        scope,
        k,
        v,
        updatedAt: nextUpdatedAt,
        hasVisibleText: options?.hasVisibleText ?? null,
      });
      nextUpdatedAt += 1;
    });

    saveDraft('u1', 'k', 'first');
    const settling = awaitDraftSettled('u1', 'k');
    await flushReplyMicrotasks(20);
    saveDraft('u1', 'k', 'second');
    gate.resolve(undefined);
    await settling;

    await expect(loadDraft('u1', 'k', isStringDraft)).resolves.toBe('second');
  });

  it('invalidates on clearDraftIfStill', async () => {
    seedStoredValue('draft:u1', 'reply:a', JSON.stringify('saved'));
    await expect(loadReplyDraft('u1', 'reply:a')).resolves.toBe('saved');

    await clearDraftIfStill('u1', 'reply:a', JSON.stringify('saved'));

    await expect(loadReplyDraft('u1', 'reply:a')).resolves.toBeNull();
    expect(kvMock.getItems).toHaveBeenCalledTimes(2);
  });

  it('does not let a delayed batch result publish after an invalidation', async () => {
    seedStoredValue('draft:u1', 'reply:a', JSON.stringify('stale'));
    const delayed = Promise.withResolvers<Map<string, string>>();
    kvMock.getItems.mockImplementationOnce(() => delayed.promise);

    const loading = loadReplyDraft('u1', 'reply:a');
    await flushReplyMicrotasks(20);
    expect(kvMock.getItems).toHaveBeenCalledTimes(1);

    await clearDraft('u1', 'reply:a');
    delayed.resolve(new Map([['reply:a', JSON.stringify('stale')]]));

    await expect(loading).resolves.toBeNull();
    expect(kvMock.getItems).toHaveBeenCalledTimes(2);
    await expect(loadReplyDraft('u1', 'reply:a')).resolves.toBeNull();
    expect(kvMock.getItems).toHaveBeenCalledTimes(2);
  });

  it('does not cache a transient batch read failure as a missing draft', async () => {
    seedStoredValue('draft:u1', 'reply:a', JSON.stringify('saved'));
    kvMock.getItems.mockRejectedValueOnce(new Error('kv down'));

    await expect(loadReplyDraft('u1', 'reply:a')).resolves.toBeNull();
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);

    await expect(loadReplyDraft('u1', 'reply:a')).resolves.toBe('saved');
    expect(kvMock.getItems).toHaveBeenCalledTimes(2);
  });

  it('bounds cached entries and evicts the oldest entry', async () => {
    const keys = Array.from(
      { length: REPLY_DRAFT_CACHE_MAX_ENTRIES + 2 },
      (_, index) => `reply:${index}`
    );
    await Promise.all(keys.map(key => loadReplyDraft('u1', key)));
    expect(kvMock.getItems).toHaveBeenCalledTimes(1);

    const oldest = keys[0];
    const newest = keys.at(-1);
    if (!oldest || !newest) {
      throw new Error('expected boundary cache keys');
    }
    await expect(loadReplyDraft('u1', oldest)).resolves.toBeNull();
    expect(kvMock.getItems).toHaveBeenCalledTimes(2);

    await expect(loadReplyDraft('u1', newest)).resolves.toBeNull();
    expect(kvMock.getItems).toHaveBeenCalledTimes(2);
  });

  it('expires cached entries after the TTL', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    try {
      await expect(loadReplyDraft('u1', 'reply:missing')).resolves.toBeNull();
      expect(kvMock.getItems).toHaveBeenCalledTimes(1);

      now.mockReturnValue(1_000 + REPLY_DRAFT_CACHE_TTL_MS + 1);
      await expect(loadReplyDraft('u1', 'reply:missing')).resolves.toBeNull();
      expect(kvMock.getItems).toHaveBeenCalledTimes(2);
    } finally {
      now.mockRestore();
    }
  });

  it('clears the cache when the auth epoch changes', async () => {
    seedStoredValue('draft:u1', 'reply:a', JSON.stringify('saved'));
    await expect(loadReplyDraft('u1', 'reply:a')).resolves.toBe('saved');

    bumpAuthEpoch();

    await expect(loadReplyDraft('u1', 'reply:a')).resolves.toBe('saved');
    expect(kvMock.getItems).toHaveBeenCalledTimes(2);
  });

  it('drops an in-flight batch read on an auth-epoch bump without retrying or caching it', async () => {
    seedStoredValue('draft:u1', 'reply:a', JSON.stringify('old-account'));
    const delayed = Promise.withResolvers<Map<string, string>>();
    kvMock.getItems.mockImplementationOnce(() => delayed.promise);

    const loading = loadReplyDraft('u1', 'reply:a');
    await flushReplyMicrotasks(20);
    expect(kvMock.getItems).toHaveBeenCalledTimes(1);

    bumpAuthEpoch();
    delayed.resolve(new Map([['reply:a', JSON.stringify('old-account')]]));

    await expect(loading).resolves.toBeNull();
    expect(kvMock.getItems).toHaveBeenCalledTimes(1);

    seedStoredValue('draft:u1', 'reply:a', JSON.stringify('new-account'));
    await expect(loadReplyDraft('u1', 'reply:a')).resolves.toBe('new-account');
    expect(kvMock.getItems).toHaveBeenCalledTimes(2);
  });

  it('skips queued reads whose auth epoch was superseded before the batch ran', async () => {
    seedStoredValue('draft:u1', 'reply:a', JSON.stringify('old-account'));
    const draftsModule = await import('./drafts');
    const settled = Promise.withResolvers<undefined>();
    const spy = vi
      .spyOn(draftsModule, 'awaitDraftSettled')
      .mockImplementationOnce(() => settled.promise);
    try {
      const loading = loadReplyDraft('u1', 'reply:a');
      settled.resolve(undefined);
      await Promise.resolve();
      bumpAuthEpoch();
      await expect(loading).resolves.toBeNull();
    } finally {
      spy.mockRestore();
    }
    expect(kvMock.getItems).not.toHaveBeenCalled();
  });

  it('skips queued reads fenced by clearReplyDraftCache before the batch ran', async () => {
    seedStoredValue('draft:u1', 'reply:a', JSON.stringify('old-account'));
    const draftsModule = await import('./drafts');
    const settled = Promise.withResolvers<undefined>();
    const spy = vi
      .spyOn(draftsModule, 'awaitDraftSettled')
      .mockImplementationOnce(() => settled.promise);
    try {
      const loading = loadReplyDraft('u1', 'reply:a');
      settled.resolve(undefined);
      await Promise.resolve();
      clearReplyDraftCache();
      await expect(loading).resolves.toBeNull();
    } finally {
      spy.mockRestore();
    }
    expect(kvMock.getItems).not.toHaveBeenCalled();
  });

  it('does not retry or cache a reader fenced by clearReplyDraftCache at the same epoch', async () => {
    seedStoredValue('draft:u1', 'reply:a', JSON.stringify('old-account'));
    const delayed = Promise.withResolvers<Map<string, string>>();
    kvMock.getItems.mockImplementationOnce(() => delayed.promise);

    const loading = loadReplyDraft('u1', 'reply:a');
    await flushReplyMicrotasks(20);
    expect(kvMock.getItems).toHaveBeenCalledTimes(1);

    clearReplyDraftCache();
    delayed.resolve(new Map([['reply:a', JSON.stringify('old-account')]]));

    await expect(loading).resolves.toBeNull();
    expect(kvMock.getItems).toHaveBeenCalledTimes(1);

    seedStoredValue('draft:u1', 'reply:a', JSON.stringify('new-account'));
    await expect(loadReplyDraft('u1', 'reply:a')).resolves.toBe('new-account');
    expect(kvMock.getItems).toHaveBeenCalledTimes(2);
  });

  it('drops cached entries and invalidates in-flight readers at the account boundary', async () => {
    seedStoredValue('draft:u1', 'reply:a', JSON.stringify('cached'));
    seedStoredValue('draft:u1', 'reply:b', JSON.stringify('delayed'));
    await expect(loadReplyDraft('u1', 'reply:a')).resolves.toBe('cached');

    const delayed = Promise.withResolvers<Map<string, string>>();
    kvMock.getItems.mockImplementationOnce(() => delayed.promise);
    const loading = loadReplyDraft('u1', 'reply:b');
    await flushReplyMicrotasks(20);

    bumpAuthEpoch();
    clearReplyDraftCache();
    delayed.resolve(new Map([['reply:b', JSON.stringify('delayed')]]));
    await expect(loading).resolves.toBeNull();

    await expect(loadReplyDraft('u1', 'reply:a')).resolves.toBe('cached');
    expect(kvMock.getItems).toHaveBeenCalledTimes(3);
  });

  it('invalidates reply cache entries removed by draft eviction', async () => {
    seedStoredValue('draft:u1', 'reply:a', JSON.stringify('cached reply'));
    for (let index = 0; index < DRAFT_MAX_ENTRIES - 1; index += 1) {
      seedStoredValue('draft:u1', `old:${index}`, JSON.stringify(`draft-${index}`));
    }
    await expect(loadReplyDraft('u1', 'reply:a')).resolves.toBe('cached reply');
    expect(kvMock.getItems).toHaveBeenCalledTimes(1);

    saveDraft('u1', 'new:entry', 'new value');
    await flushDraft('u1', 'new:entry');

    await expect(loadReplyDraft('u1', 'reply:a')).resolves.toBeNull();
    expect(kvMock.getItems).toHaveBeenCalledTimes(2);
  });
});

describe('loadDraft coalescing', () => {
  it('keeps the single-key getItem path for a lone load', async () => {
    seedStoredValue('draft:u1', 'a', JSON.stringify('alone'));

    await expect(loadDraft('u1', 'a', isStringDraft)).resolves.toBe('alone');

    expect(kvMock.getItem).toHaveBeenCalledTimes(1);
    expect(kvMock.getItem).toHaveBeenCalledWith('draft:u1', 'a');
    expect(kvMock.getItems).not.toHaveBeenCalled();
  });

  it('coalesces concurrent same-scope loads into one getItems call with per-request validators', async () => {
    seedStoredValue('draft:u1', 'a', JSON.stringify('first'));
    seedStoredValue('draft:u1', 'b', JSON.stringify({ title: 'T' }));

    const [a, b, missing] = await Promise.all([
      loadDraft('u1', 'a', isStringDraft),
      loadDraft('u1', 'b', isMergeDraft),
      loadDraft('u1', 'missing', isStringDraft),
    ]);

    expect(a).toBe('first');
    expect(b).toEqual({ title: 'T' });
    expect(missing).toBeNull();
    expect(kvMock.getItems).toHaveBeenCalledTimes(1);
    expect(kvMock.getItems).toHaveBeenCalledWith('draft:u1', ['a', 'b', 'missing']);
    expect(kvMock.getItem).not.toHaveBeenCalled();
  });

  it('drains the queue so later turns return to the single-key path', async () => {
    seedStoredValue('draft:u1', 'a', JSON.stringify('a'));
    seedStoredValue('draft:u1', 'b', JSON.stringify('b'));

    await expect(loadDraft('u1', 'a', isStringDraft)).resolves.toBe('a');
    await expect(loadDraft('u1', 'b', isStringDraft)).resolves.toBe('b');

    expect(kvMock.getItem).toHaveBeenCalledTimes(2);
    expect(kvMock.getItems).not.toHaveBeenCalled();
  });

  it('reports one batched read failure and resolves every request to null', async () => {
    seedStoredValue('draft:u1', 'a', JSON.stringify('a'));
    seedStoredValue('draft:u1', 'b', JSON.stringify('b'));
    kvMock.getItems.mockRejectedValueOnce(new Error('kv down'));

    const results = await Promise.all([
      loadDraft('u1', 'a', isStringDraft),
      loadDraft('u1', 'b', isStringDraft),
    ]);

    expect(results).toEqual([null, null]);
    expect(kvMock.getItem).not.toHaveBeenCalled();
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    expect(Sentry.captureException).toHaveBeenCalledWith(expect.any(Error), {
      level: 'warning',
      tags: { 'error.subsystem': 'drafts', 'error.operation': 'read' },
    });
  });

  it('skips the store for blank userId and never mixes user scopes in one query', async () => {
    seedStoredValue('draft:u1', 'a', JSON.stringify('u1-a'));
    seedStoredValue('draft:u1', 'b', JSON.stringify('u1-b'));
    seedStoredValue('draft:u2', 'a', JSON.stringify('u2-a'));

    await expect(
      Promise.all([loadDraft('', 'a', isStringDraft), loadDraft('', 'b', isStringDraft)])
    ).resolves.toEqual([null, null]);
    expect(kvMock.getItem).not.toHaveBeenCalled();
    expect(kvMock.getItems).not.toHaveBeenCalled();

    const [u1a, u1b, u2a] = await Promise.all([
      loadDraft('u1', 'a', isStringDraft),
      loadDraft('u1', 'b', isStringDraft),
      loadDraft('u2', 'a', isStringDraft),
    ]);

    expect([u1a, u1b, u2a]).toEqual(['u1-a', 'u1-b', 'u2-a']);
    expect(kvMock.getItems).toHaveBeenCalledTimes(1);
    expect(kvMock.getItems).toHaveBeenCalledWith('draft:u1', ['a', 'b']);
    expect(kvMock.getItem).toHaveBeenCalledTimes(1);
    expect(kvMock.getItem).toHaveBeenCalledWith('draft:u2', 'a');
  });

  it('preserves per-entry corrupt, oversize, and shape-mismatch handling in a batch', async () => {
    seedStoredValue('draft:u1', 'ok', JSON.stringify('value'));
    seedStoredValue('draft:u1', 'corrupt', 'not-json{{{');
    seedStoredValue('draft:u1', 'oversize', `"${'x'.repeat(DRAFT_MAX_BYTES + 1)}"`);
    seedStoredValue('draft:u1', 'mismatch', '42');

    const results = await Promise.all([
      loadDraft('u1', 'ok', isStringDraft),
      loadDraft('u1', 'corrupt', isStringDraft),
      loadDraft('u1', 'oversize', isStringDraft),
      loadDraft('u1', 'mismatch', isStringDraft),
    ]);

    expect(results).toEqual(['value', null, null, null]);
    expect(kvMock.getItems).toHaveBeenCalledTimes(1);
    expect(kvStore.has(storageKey('draft:u1', 'corrupt'))).toBe(false);
    expect(kvStore.has(storageKey('draft:u1', 'oversize'))).toBe(false);
    expect(kvStore.has(storageKey('draft:u1', 'mismatch'))).toBe(true);
  });
});

describe('storage-limit failures', () => {
  it.each([
    ['a SQLITE_FULL code', new Error('SQLITE_FULL: database or disk is full')],
    ['an Error code 13 message', new Error('Error code 13: database or disk is full')],
    [
      'a full-disk cause',
      new Error('statement failed', {
        cause: new Error('Error code 13: database or disk is full'),
      }),
    ],
  ])('records only a breadcrumb for %s on write', async (_label, failure) => {
    kvMock.setItem.mockRejectedValueOnce(failure);
    saveDraft('u1', 'k', 'v');
    await expect(flushDraft('u1', 'k')).resolves.toBeUndefined();

    expect(Sentry.captureException).not.toHaveBeenCalled();
    expect(breadcrumbs).toEqual([
      {
        category: 'drafts',
        level: 'warning',
        message: 'draft storage skipped for device storage limit',
        data: { operation: 'write' },
      },
    ]);
  });

  it('records only a breadcrumb for a storage limit on read', async () => {
    kvMock.getItem.mockRejectedValueOnce(new Error('SQLITE_FULL'));
    await expect(loadDraft('u1', 'k', isStringDraft)).resolves.toBeNull();

    expect(Sentry.captureException).not.toHaveBeenCalled();
    expect(breadcrumbs).toEqual([
      expect.objectContaining({
        category: 'drafts',
        message: 'draft storage skipped for device storage limit',
        data: { operation: 'read' },
      }),
    ]);
  });

  it('still reports a generic write failure to Sentry with no breadcrumb', async () => {
    kvMock.setItem.mockRejectedValueOnce(new Error('kv down'));
    saveDraft('u1', 'k', 'v');
    await flushDraft('u1', 'k');

    expect(breadcrumbs).toHaveLength(0);
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
  });
});

describe('write rejection boundary', () => {
  it('reports and swallows a failed debounced write so the timer never leaks an unhandled rejection', async () => {
    vi.useFakeTimers();
    kvMock.setItem.mockRejectedValueOnce(new Error('kv down'));
    saveDraft('u1', 'k', 'v');
    await vi.advanceTimersByTimeAsync(DRAFT_DEBOUNCE_MS);
    expect(Sentry.captureException).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({
        tags: { 'error.subsystem': 'drafts', 'error.operation': 'write' },
      })
    );
  });

  it('flushDraft reports and resolves when the write fails', async () => {
    kvMock.setItem.mockRejectedValueOnce(new Error('kv down'));
    saveDraft('u1', 'k', 'v');
    await expect(flushDraft('u1', 'k')).resolves.toBeUndefined();
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
  });

  it('keeps the draft text a storage error quotes out of the report', async () => {
    const driverError = Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
    const queryError = Object.assign(
      new Error('Failed query: insert into kv\nparams: draft:u1,k,"private words"', {
        cause: driverError,
      }),
      { name: 'DrizzleQueryError', params: ['draft:u1', 'k', '"private words"'] }
    );
    // A busy database is not a storage-environment failure, so it is reported.
    kvMock.setItem.mockRejectedValueOnce(queryError);
    saveDraft('u1', 'k', 'private words');
    await flushDraft('u1', 'k');

    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    const reported = vi.mocked(Sentry.captureException).mock.calls[0]?.[0] as Error;
    expect(reported.message).toBe('DrizzleQueryError (SQLITE_BUSY)');
    expect(reported.cause).toBeUndefined();
    expect(reported.stack).not.toContain('private words');
    expect(Object.keys(reported)).not.toContain('params');
  });

  it('confirms the committed draft when post-write eviction fails', async () => {
    kvMock.countEntries.mockRejectedValueOnce(new Error('count down'));
    saveDraft('u1', 'k', 'v');
    await expect(flushDraftWithResult('u1', 'k')).resolves.toBe(true);
    expect(kvMock.setItem).toHaveBeenCalledTimes(1);
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
    await expect(loadDraft('u1', 'k', isStringDraft)).resolves.toBe('v');
  });

  it('clearDraft reports and returns false when the remove fails', async () => {
    kvMock.removeItem.mockRejectedValueOnce(new Error('kv down'));
    seedStoredValue('draft:u1', 'k', '"old"');
    await expect(clearDraft('u1', 'k')).resolves.toBe(false);
    expect(Sentry.captureException).toHaveBeenCalledTimes(1);
  });

  it('keeps the composer usable: a failed flush leaves no pending timer and a later save still works', async () => {
    vi.useFakeTimers();
    kvMock.setItem.mockRejectedValueOnce(new Error('kv down'));
    saveDraft('u1', 'k', 'first');
    await flushDraft('u1', 'k');
    vi.advanceTimersByTime(DRAFT_DEBOUNCE_MS * 2);
    expect(kvMock.setItem).toHaveBeenCalledTimes(1);
    saveDraft('u1', 'k', 'second');
    await flushDraft('u1', 'k');
    expect(kvMock.setItem).toHaveBeenCalledTimes(2);
  });
});

describe('eviction at the entry cap', () => {
  it('evicts the oldest entries down to 100 after a save that overflows', async () => {
    // 101 stored entries: saving one more key makes 102, overflowing by two.
    for (let index = 0; index < DRAFT_MAX_ENTRIES + 1; index += 1) {
      seedStoredValue('draft:u1', `old-${index}`, `"${index}"`);
    }
    saveDraft('u1', 'newest', 'v');
    await flushDraft('u1', 'newest');

    const entries = await kvMock.listEntries('draft:u1');
    expect(entries).toHaveLength(DRAFT_MAX_ENTRIES);
    expect(entries.some(entry => entry.k === 'old-0')).toBe(false);
    expect(entries.some(entry => entry.k === 'old-1')).toBe(false);
    expect(entries.some(entry => entry.k === 'newest')).toBe(true);
    expect(kvMock.removeItems).toHaveBeenCalledTimes(1);
    expect(kvMock.removeItems).toHaveBeenCalledWith('draft:u1', ['old-0', 'old-1']);
    expect(kvMock.removeItem).not.toHaveBeenCalled();
  });

  it('does not evict when the scope is at or below the cap', async () => {
    for (let index = 0; index < DRAFT_MAX_ENTRIES; index += 1) {
      seedStoredValue('draft:u1', `old-${index}`, `"${index}"`);
    }
    saveDraft('u1', 'old-0', 'updated');
    await flushDraft('u1', 'old-0');
    const entries = await kvMock.listEntries('draft:u1');
    expect(entries).toHaveLength(DRAFT_MAX_ENTRIES);
    expect(kvMock.removeItem).not.toHaveBeenCalled();
    expect(kvMock.removeItems).not.toHaveBeenCalled();
  });

  it('does not read stored values while the scope is at or below the cap', async () => {
    for (let index = 0; index < DRAFT_MAX_ENTRIES; index += 1) {
      seedStoredValue('draft:u1', `old-${index}`, `"${index}"`);
    }
    saveDraft('u1', 'old-0', 'updated');
    await flushDraft('u1', 'old-0');
    expect(kvMock.countEntries).toHaveBeenCalledTimes(1);
    expect(kvMock.listBlankStringCandidates).not.toHaveBeenCalled();
    expect(kvMock.listOldestKeys).not.toHaveBeenCalled();
  });

  it('drops a newer empty text draft instead of much older drafts that hold text', async () => {
    for (let index = 0; index < DRAFT_MAX_ENTRIES - 1; index += 1) {
      seedStoredValue('draft:u1', `text-${index}`, `"${index}"`);
    }
    // Seeded last, so it is the newest entry: the old rule would keep it and
    // drop `text-0`.
    seedStoredValue('draft:u1', 'empty-text', '""');
    saveDraft('u1', 'overflow', 'v');
    await flushDraft('u1', 'overflow');

    await expect(loadDraft('u1', 'text-0', isStringDraft)).resolves.toBe('0');
    expect(kvMock.removeItems).toHaveBeenCalledTimes(1);
    expect(kvMock.removeItems).toHaveBeenCalledWith('draft:u1', ['empty-text']);
    expect(kvMock.removeItem).not.toHaveBeenCalled();
  });

  it('keeps another form text draft when a save overflows and an empty draft can go', async () => {
    const reviewKey = prReviewDraftKey('acme', 'kilo', 7);
    const reviewItem = {
      id: 'c1',
      path: 'src/a.ts',
      side: 'RIGHT' as const,
      line: 3,
      body: 'this looks right',
      commitSha: 'abc123',
    };
    // The review draft is the oldest entry, so the old rule dropped exactly the
    // text a reader would come back for.
    seedStoredValue('draft:u1', reviewKey, JSON.stringify([reviewItem]));
    for (let index = 0; index < DRAFT_MAX_ENTRIES - 2; index += 1) {
      seedStoredValue('draft:u1', `text-${index}`, `"${index}"`);
    }
    seedStoredValue('draft:u1', agentComposerDraftKey('idle'), '""');
    saveDraft('u1', agentComposerDraftKey('other'), 'second composer');
    await flushDraft('u1', agentComposerDraftKey('other'));

    await expect(loadDraft('u1', reviewKey, isReviewDraft)).resolves.toEqual([reviewItem]);
    expect(kvMock.removeItems).toHaveBeenCalledTimes(1);
    expect(kvMock.removeItems).toHaveBeenCalledWith('draft:u1', [agentComposerDraftKey('idle')]);
    expect(kvMock.removeItem).not.toHaveBeenCalled();
  });

  it('falls back to the oldest text drafts when no empty draft is left', async () => {
    seedStoredValue('draft:u1', 'empty-text', '""');
    for (let index = 0; index < DRAFT_MAX_ENTRIES; index += 1) {
      seedStoredValue('draft:u1', `text-${index}`, `"${index}"`);
    }
    saveDraft('u1', 'overflow', 'v');
    await flushDraft('u1', 'overflow');

    expect(kvMock.removeItems).toHaveBeenCalledTimes(1);
    expect(kvMock.removeItems).toHaveBeenCalledWith('draft:u1', ['empty-text', 'text-0']);
    expect(kvMock.removeItem).not.toHaveBeenCalled();
    await expect(loadDraft('u1', 'text-1', isStringDraft)).resolves.toBe('1');
    await expect(loadDraft('u1', 'empty-text', isStringDraft)).resolves.toBeNull();
    const entries = await kvMock.listEntries('draft:u1');
    expect(entries).toHaveLength(DRAFT_MAX_ENTRIES);
  });

  it('never treats a structured draft as empty', async () => {
    const mergeKey = prMergeDraftKey('acme', 'kilo', 9);
    // A JSON object whose strings are empty is still a merge draft: only a
    // JSON string can be an empty text draft.
    seedStoredValue('draft:u1', mergeKey, JSON.stringify({ title: '' }));
    for (let index = 0; index < DRAFT_MAX_ENTRIES - 2; index += 1) {
      seedStoredValue('draft:u1', `text-${index}`, `"${index}"`);
    }
    seedStoredValue('draft:u1', 'empty-text', '""');
    saveDraft('u1', 'overflow', 'v');
    await flushDraft('u1', 'overflow');

    await expect(loadDraft('u1', mergeKey, isMergeDraft)).resolves.toEqual({ title: '' });
    expect(kvMock.removeItems).toHaveBeenCalledTimes(1);
    expect(kvMock.removeItems).toHaveBeenCalledWith('draft:u1', ['empty-text']);
    expect(kvMock.removeItem).not.toHaveBeenCalled();
  });

  it('paginates blank candidates with a cursor and evicts the blank on a later page first', async () => {
    // Non-blank candidates (visible non-ASCII text) fill the first candidate
    // page, so only cursor pagination reaches the blank draft behind them.
    for (let index = 0; index < DRAFT_MAX_ENTRIES; index += 1) {
      seedStoredValue('draft:u1', `visible-${index}`, '"é"');
    }
    seedStoredValue('draft:u1', 'empty-late', '""');
    saveDraft('u1', 'overflow', 'v');
    await flushDraft('u1', 'overflow');

    expect(kvMock.listBlankStringCandidates).toHaveBeenCalledTimes(2);
    expect(kvMock.listBlankStringCandidates.mock.calls[1]?.[1]).not.toBeNull();
    expect(kvMock.removeItems).toHaveBeenCalledTimes(1);
    const evicted = kvMock.removeItems.mock.calls[0]?.[1] ?? [];
    expect(evicted).toContain('empty-late');
    expect(evicted).toHaveLength(2);
    expect(kvMock.removeItem).not.toHaveBeenCalled();
  });

  it('records draft visibility at write time for blank, visible, and structured values', async () => {
    saveDraft('u1', 'blank', ' \t\n ');
    await flushDraft('u1', 'blank');
    expect(kvMock.setItem).toHaveBeenLastCalledWith('draft:u1', 'blank', JSON.stringify(' \t\n '), {
      hasVisibleText: false,
    });

    saveDraft('u1', 'visible-non-ascii', 'é');
    await flushDraft('u1', 'visible-non-ascii');
    expect(kvMock.setItem).toHaveBeenLastCalledWith('draft:u1', 'visible-non-ascii', '"é"', {
      hasVisibleText: true,
    });

    saveDraft('u1', 'structured', { title: '' });
    await flushDraft('u1', 'structured');
    expect(kvMock.setItem).toHaveBeenLastCalledWith('draft:u1', 'structured', '{"title":""}', {
      hasVisibleText: true,
    });
  });

  it('excludes visible non-ASCII drafts written via saveDraft from eviction reads and parsing', async () => {
    for (let index = 0; index < DRAFT_MAX_ENTRIES; index += 1) {
      const key = `visible-${index}`;
      saveDraft('u1', key, 'é');
      // eslint-disable-next-line no-await-in-loop -- each draft must land before the next key is seeded
      await flushDraft('u1', key);
    }
    const parseSpy = vi.spyOn(JSON, 'parse');
    try {
      saveDraft('u1', 'overflow', 'v');
      await flushDraft('u1', 'overflow');

      expect(kvMock.listBlankStringCandidates).toHaveBeenCalledTimes(1);
      expect(parseSpy).not.toHaveBeenCalled();
      expect(kvMock.removeItems).toHaveBeenCalledWith('draft:u1', ['visible-0']);
      const entries = await kvMock.listEntries('draft:u1');
      expect(entries).toHaveLength(DRAFT_MAX_ENTRIES);
      expect(entries.some(entry => entry.k === 'visible-0')).toBe(false);
      expect(entries.some(entry => entry.k === 'overflow')).toBe(true);
    } finally {
      parseSpy.mockRestore();
    }
  });

  it('evicts a known-blank draft written via saveDraft without parsing its value', async () => {
    for (let index = 0; index < DRAFT_MAX_ENTRIES - 1; index += 1) {
      seedStoredValue('draft:u1', `visible-${index}`, '"é"', true);
    }
    saveDraft('u1', 'blank', '   ');
    await flushDraft('u1', 'blank');
    expect(kvMock.setItem).toHaveBeenLastCalledWith('draft:u1', 'blank', '"   "', {
      hasVisibleText: false,
    });

    const parseSpy = vi.spyOn(JSON, 'parse');
    try {
      saveDraft('u1', 'overflow', 'v');
      await flushDraft('u1', 'overflow');

      expect(parseSpy).not.toHaveBeenCalled();
      expect(kvMock.removeItems).toHaveBeenCalledWith('draft:u1', ['blank']);
      const entries = await kvMock.listEntries('draft:u1');
      expect(entries).toHaveLength(DRAFT_MAX_ENTRIES);
      expect(entries.some(entry => entry.k === 'blank')).toBe(false);
    } finally {
      parseSpy.mockRestore();
    }
  });
});
