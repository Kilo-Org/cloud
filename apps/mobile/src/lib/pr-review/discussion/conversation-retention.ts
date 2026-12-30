// Retention store for the Discussion tab's first-page conversation.
//
// The backend returns conversation comments on the first page only (later
// pages carry `conversation: []`), so the tab keeps the last first-page value
// outside the query cache: the retention trim drops the oldest page once
// `maxPages` is exceeded, and `PrReviewScreen` unmounts the tab on every tab
// change, which a component ref cannot survive.
//
// The store lives for the whole JS process, so a key must name the tenant that
// read the data as well as the PR/MR: the signed-in Kilo user, the organization
// the provider call ran under, and the provider ref. A `null` key means the
// tenant is not known yet (the identity read has not answered); that call reads
// and writes nothing here, so a mount without a tenant can never publish or be
// served another tenant's comments.
//
// The store is bounded: entries expire after `CONVERSATION_RETENTION_TTL_MS`
// and the cache holds at most `MAX_CONVERSATION_RETENTION_ENTRIES` records,
// evicting the least-recently-used key. Reading or replacing an unexpired
// record refreshes both its recency and its expiry, so an active conversation
// survives trim and remount while long-idle and excess entries are discarded.
//
// The stored entry carries the server's truncation marker beside the comments.
// The server drops issue-comment pages past its ceiling and says so, and the
// tab must keep saying so after the trim evicts page one and after a remount:
// a marker read from `pages[0]` alone would be lost exactly then, and the
// partial discussion would read as a complete one.

import { type ProviderPrRef, providerPrRefKey } from '@kilocode/app-shared/provider-review';

import { type ConversationComment } from './review-discussion-types';

/**
 * The first-page conversation as the Discussion tab keeps it: the comments and
 * whether the server cut the conversation at its page ceiling.
 */
export type RetainedConversation<C> = {
  readonly comments: readonly C[];
  readonly truncated: boolean;
};

/**
 * One discussion page, as much as this module reads. `truncated` is the
 * server's optional marker: an absent field is a complete conversation.
 */
type ConversationPage<C> = {
  readonly conversation: readonly C[];
  readonly truncated?: boolean;
};

/** Maximum number of conversations kept in the process-lifetime store. */
export const MAX_CONVERSATION_RETENTION_ENTRIES = 64;

/** How long an untouched retained conversation stays valid. */
export const CONVERSATION_RETENTION_TTL_MS = 30 * 60 * 1000;

const conversationRetention = new Map<string, number>();
const retainedEntries: (RetainedConversation<ConversationComment> | undefined)[] = Array.from({
  length: MAX_CONVERSATION_RETENTION_ENTRIES,
});
const retainedKeys: (string | undefined)[] = Array.from({
  length: MAX_CONVERSATION_RETENTION_ENTRIES,
});
const retainedExpiresAt: number[] = Array.from(
  { length: MAX_CONVERSATION_RETENTION_ENTRIES },
  () => 0
);
const newerSlot: number[] = Array.from({ length: MAX_CONVERSATION_RETENTION_ENTRIES }, () => -1);
const olderSlot: number[] = Array.from({ length: MAX_CONVERSATION_RETENTION_ENTRIES }, () => -1);
const freeSlots: number[] = [];
let nextFreeSlot = 0;
let newestSlot = -1;
let oldestSlot = -1;

// Shared empty references so an empty first page keeps a stable identity across
// renders instead of a fresh object on every call.
const EMPTY_RETAINED: RetainedConversation<never> = { comments: [], truncated: false };

/**
 * The retention key for one tenant's read of one PR/MR.
 *
 * JSON-encoded so each part stays unambiguous: the provider ref key is itself a
 * JSON array and travels as one escaped element, so no user id, organization id
 * or ref can be spelled so that two different triples produce one key.
 */
export function conversationRetentionKey(input: {
  userId: string;
  organizationId: string | null;
  ref: ProviderPrRef;
}): string {
  return JSON.stringify([input.userId, input.organizationId, providerPrRefKey(input.ref)]);
}

/** Unlink one slot from the recency list. */
function unlinkSlot(slot: number): void {
  const newer = newerSlot[slot] ?? -1;
  const older = olderSlot[slot] ?? -1;
  if (newer !== -1) {
    olderSlot[newer] = older;
  } else {
    newestSlot = older;
  }
  if (older !== -1) {
    newerSlot[older] = newer;
  } else {
    oldestSlot = newer;
  }
  newerSlot[slot] = -1;
  olderSlot[slot] = -1;
}

/** Put one slot at the most-recently-used end of the recency list. */
function moveToNewest(slot: number): void {
  const newer = newestSlot;
  olderSlot[slot] = newer;
  newerSlot[slot] = -1;
  if (newer !== -1) {
    newerSlot[newer] = slot;
  } else {
    oldestSlot = slot;
  }
  newestSlot = slot;
}

/** Release one slot and return it to the free list. */
function releaseSlot(slot: number): void {
  retainedEntries[slot] = undefined;
  retainedKeys[slot] = undefined;
  retainedExpiresAt[slot] = 0;
  freeSlots.push(slot);
}

/**
 * Drop every retained conversation.
 *
 * The account boundary calls this (sign-out and a direct account switch): the
 * entries were read under the departing tenant's provider connection, and the
 * next account must not be served them even for the same ref.
 */
export function clearConversationRetention(): void {
  conversationRetention.clear();
  retainedEntries.fill(undefined);
  retainedKeys.fill(undefined);
  retainedExpiresAt.fill(0);
  newerSlot.fill(-1);
  olderSlot.fill(-1);
  freeSlots.length = 0;
  nextFreeSlot = 0;
  newestSlot = -1;
  oldestSlot = -1;
}

/** Read an unexpired slot and refresh its recency and expiry. */
function readRetained(key: string): number {
  const slot = conversationRetention.get(key);
  if (slot === undefined) {
    return -1;
  }
  const now = Date.now();
  const expiresAt = retainedExpiresAt[slot];
  if (expiresAt === undefined || expiresAt <= now) {
    unlinkSlot(slot);
    conversationRetention.delete(key);
    releaseSlot(slot);
    return -1;
  }
  retainedExpiresAt[slot] = now + CONVERSATION_RETENTION_TTL_MS;
  if (slot !== newestSlot) {
    unlinkSlot(slot);
    moveToNewest(slot);
  }
  return slot;
}

/** Store one new record within the size and expiry bounds. */
function storeRetained(key: string, entry: RetainedConversation<ConversationComment>): void {
  const freeSlot = freeSlots.pop();
  let slot = freeSlot;
  if (slot === undefined) {
    if (nextFreeSlot < MAX_CONVERSATION_RETENTION_ENTRIES) {
      slot = nextFreeSlot;
      nextFreeSlot += 1;
    } else {
      // Drop the least recently used record, or an expired one once the store
      // has fallen idle; either way its slot is available for the new record.
      slot = oldestSlot;
      const oldestKey = retainedKeys[slot];
      if (oldestKey !== undefined) {
        conversationRetention.delete(oldestKey);
      }
      unlinkSlot(slot);
    }
  }
  retainedKeys[slot] = key;
  retainedEntries[slot] = entry;
  retainedExpiresAt[slot] = Date.now() + CONVERSATION_RETENTION_TTL_MS;
  moveToNewest(slot);
  conversationRetention.set(key, slot);
}

/**
 * The page's conversation as one entry, or null when the page carries no
 * comments. The page's own marker is read here and nowhere else, so one page's
 * comments can never be paired with another page's marker.
 *
 * The retained entry keeps its identity when its parts do not change, so a memo
 * keyed on it does not re-run over a refetch that returned the same page.
 */
function entryOf<C>(
  page: ConversationPage<C> | undefined,
  retained: RetainedConversation<C>
): RetainedConversation<C> | null {
  if (!page || page.conversation.length === 0) {
    return null;
  }
  const truncated = page.truncated === true;
  if (retained.comments === page.conversation && retained.truncated === truncated) {
    return retained;
  }
  return { comments: page.conversation, truncated };
}

/**
 * The live first page as an entry. Page one is the truth even when it is
 * empty — the last conversation comment was deleted — so an empty page clears
 * the retained comments and its marker instead of resurrecting them.
 */
function liveEntry<C>(
  page: ConversationPage<C> | undefined,
  retained: RetainedConversation<C>
): RetainedConversation<C> {
  return entryOf(page, retained) ?? (retained.comments.length === 0 ? retained : EMPTY_RETAINED);
}

/** The live first-page entry, else the retained one. */
export function retainConversation<C>(
  pages: readonly ConversationPage<C>[] | undefined,
  retained: RetainedConversation<C>
): RetainedConversation<C> {
  return entryOf(pages?.[0], retained) ?? retained;
}

/**
 * Read and update the retained first-page conversation for one tenant's PR.
 *
 * `firstPageLoaded` tells the two cases apart. When the live first page is
 * loaded (`pages[0]` is page one), it is the source of truth. Only once the
 * retention trim has evicted page one (later pages carry `conversation: []` by
 * backend contract) does the retained copy become the source, so the comments
 * and their truncation marker survive the trim and the tab's unmount/remount
 * cycle.
 *
 * `key` is null while the signed-in tenant is not known: the live page is still
 * returned, but nothing is read from or written to the store.
 */
export function retainConversationAcrossMounts(
  key: string | null,
  pages: readonly ConversationPage<ConversationComment>[] | undefined,
  firstPageLoaded: boolean
): RetainedConversation<ConversationComment> {
  const slot = key === null ? -1 : readRetained(key);
  const retained = slot === -1 ? EMPTY_RETAINED : (retainedEntries[slot] ?? EMPTY_RETAINED);
  const entry = firstPageLoaded
    ? liveEntry(pages?.[0], retained)
    : retainConversation(pages, retained);
  if (key !== null && entry !== retained) {
    if (slot === -1) {
      storeRetained(key, entry);
    } else {
      retainedEntries[slot] = entry;
    }
  }
  return entry;
}
