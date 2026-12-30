/* eslint-disable max-lines -- one durable draft contract: the key helpers, the debounced store, and the pre-relaunch flush share one pending map */
import * as Sentry from '@sentry/react-native';
import * as z from 'zod';
import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { chainSave } from '@/lib/hooks/save-chain';
import { utf8ByteLength } from '@/lib/utf8-utils';
import { forgetShapeMismatch, reportShapeMismatch } from '@/lib/persist/draft-read-report';
import * as encryptedKv from '@/lib/persist/encrypted-kv';
import { hasVisibleComposerText } from '@/lib/composer-text';
import { addTelemetryBreadcrumb } from '@/lib/telemetry/error-sink';
import { reportableError } from '@/lib/telemetry/reportable-error';

/**
 * Durable high-intent drafts over the encrypted SQLCipher KV store (DEC-01).
 *
 * One entry per `entityKey` under scope `draft:<userId>`, so a draft is
 * account-scoped and survives sign-out by design (user work is not
 * refetchable; cache rows are deleted on sign-out, drafts are not).
 *
 * Writes are debounced 500 ms per full storage key (`draft:<userId>` +
 * entityKey): every pending timer closes over its own userId, entityKey, and
 * value, so switching entity keys or accounts in the same epoch never
 * retargets an older timer — the old key receives only its own write. Each
 * write is epoch-fenced and serialized per full key via `chainSave`; values
 * over 64 KB are skipped (never written partially); a scope holds at most
 * 100 entries, and above the cap a draft with nothing visible in it goes
 * first, then the oldest draft that holds text — so a save in one composer
 * never drops another composer's text while an empty draft could go instead.
 *
 * A corrupt or unreadable stored value loads as null (start empty), is
 * reported to Sentry with no toast, and is then removed. Every composer mount
 * re-reads its draft (`useFencedDraftLoad`), so an entry this build can never
 * load would otherwise be read, byte-counted and reported again on each mount
 * for the life of the install; removing it makes one entry one event and every
 * later mount start from an absent key.
 *
 * A valid-JSON value that fails the caller's shape validator is not corrupt
 * and stays stored, but loads as null; `draft-read-report.ts` owns its report.
 *
 * Serialization runs when the debounce fires, not on the keystroke that reset
 * it: a value that cannot be JSON-serialized (a circular reference, or a
 * top-level undefined) is reported to Sentry then and skipped, and a value over
 * the byte cap is skipped the same way, so neither ever reaches storage.
 */

export const DRAFT_DEBOUNCE_MS = 500;
export const DRAFT_MAX_BYTES = 64 * 1024;
export const DRAFT_MAX_ENTRIES = 100;
export const DRAFT_READ_CACHE_MAX_ENTRIES = DRAFT_MAX_ENTRIES;
export const DRAFT_READ_CACHE_TTL_MS = 30_000;

// Candidate pages stay bounded so one overflow pass never loads a large scope
// into JS at once; the partial index keeps the scan to blank-text candidates.
const BLANK_CANDIDATE_PAGE_SIZE = DRAFT_MAX_ENTRIES;

const DRAFT_SCOPE_PREFIX = 'draft:';

/** One user's draft scope. Entity keys live as KV items under this scope. */
export function draftScope(userId: string): string {
  return `${DRAFT_SCOPE_PREFIX}${userId}`;
}

const stringDraftSchema = z.string();

/** Runtime shape guard for a composer text draft (a JSON string). */
export function isStringDraft(value: unknown): value is string {
  return stringDraftSchema.safeParse(value).success;
}

/** Shape validator for one loaded draft value, supplied by the caller. */
export type DraftShapeValidator<T> = (value: unknown) => value is T;

/** Session composer draft entity key. */
export function agentComposerDraftKey(sessionId: string): string {
  return `agent-composer:${sessionId}`;
}

/** New-session prompt draft entity key. */
export const NEW_SESSION_DRAFT_KEY = 'agent-composer:new';

/**
 * New-session repository draft entity key, scoped to the account's active
 * organization instead of sharing the prompt's key: the picker lists
 * organization-scoped repositories, so a selection made in one organization
 * must never seed another organization's form. `null` is the personal scope,
 * which is also the key an explicit Personal choice reads.
 */
export function newSessionRepositoryDraftKey(organizationId: string | null): string {
  return `agent-composer:new:repository:${organizationId ?? 'personal'}`;
}

/** Durable pending share-intent payloads (map + insertion order) entity key. */
export const SHARE_PAYLOADS_DRAFT_KEY = 'share-payloads';

/** Durable pending share-navigation queue entity key. */
export const SHARE_NAV_DRAFT_KEY = 'share-navigation';

/** Durable pending (not-yet-delivered) share id entity key. */
export const PENDING_SHARE_ID_DRAFT_KEY = 'pending-share-id';

/** Agents session-list search query draft entity key. */
export const SESSION_SEARCH_DRAFT_KEY = 'session-search-query';

/** Create-organization form draft entity key. */
export const CREATE_ORGANIZATION_FORM_DRAFT_KEY = 'organization-create-form';

/** Pending-review draft entity key, unique per pull request. */
export function prReviewDraftKey(owner: string, repo: string, number: number): string {
  return `pr-review:${owner}/${repo}#${number}`;
}

/** Merge-sheet draft entity key, unique per pull request. */
export function prMergeDraftKey(owner: string, repo: string, number: number): string {
  return `pr-merge:${owner}/${repo}#${number}`;
}

/** Reply draft entity key, unique per review comment thread. */
// eslint-disable-next-line eslint/max-params -- the key encodes owner, repo, number, and comment id
export function prReplyDraftKey(
  owner: string,
  repo: string,
  number: number,
  commentId: number
): string {
  return `pr-reply:${owner}/${repo}#${number}:${commentId}`;
}

/** Regular PR conversation (issue) comment draft entity key, unique per pull request. */
export function prConversationCommentDraftKey(owner: string, repo: string, number: number): string {
  return `pr-conversation-comment:${owner}/${repo}#${number}`;
}

/**
 * Session Changes review draft entity key, scoped to the account, active
 * organization (or `personal`) and session-scoped workspace.
 */
export function sessionChangesReviewDraftKey(
  organizationId: string | null | undefined,
  workspaceScope: string
): string {
  return `session-changes-review:${organizationId ?? 'personal'}:${workspaceScope}`;
}

/** Inline review-comment draft entity key, unique per diff position. */
// eslint-disable-next-line eslint/max-params -- the key encodes the full diff position
export function prCommentDraftKey(
  owner: string,
  repo: string,
  number: number,
  path: string,
  side: string,
  line: number,
  startLine?: number
): string {
  return `pr-comment:${owner}/${repo}#${number}:${path}:${side}:${startLine ?? line}-${line}`;
}

const sharePayloadsDraftSchema = z.object({
  order: z.array(z.string()),
  entries: z.record(
    z.string(),
    z.object({
      text: z.string(),
      files: z.array(z.object({ name: z.string(), uri: z.string() })),
      failedFiles: z.array(z.string()),
    })
  ),
});

/** Shape of the persisted share payloads map (order + per-id entries). */
export type SharePayloadsDraft = z.infer<typeof sharePayloadsDraftSchema>;

/** Runtime shape guard for a persisted share payloads map. */
export function isSharePayloadsDraft(value: unknown): value is SharePayloadsDraft {
  return sharePayloadsDraftSchema.safeParse(value).success;
}

const shareNavigationDraftSchema = z.array(
  z.object({ href: z.string(), shareId: z.string().nullable() })
);

/** Shape of the persisted share navigation queue. */
export type ShareNavigationDraft = z.infer<typeof shareNavigationDraftSchema>;

/** Runtime shape guard for a persisted share navigation queue. */
export function isShareNavigationDraft(value: unknown): value is ShareNavigationDraft {
  return shareNavigationDraftSchema.safeParse(value).success;
}

/** Security dismiss draft entity key, unique per scope and finding. */
export function securityDismissDraftKey(scope: string, findingId: string): string {
  return `security-dismiss:${scope}:${findingId}`;
}

/** Extracts the finding id from a security dismiss key in `scope`, or null. */
export function parseSecurityDismissDraftKey(scope: string, entityKey: string): string | null {
  const prefix = securityDismissDraftKey(scope, '');
  if (!entityKey.startsWith(prefix)) {
    return null;
  }
  return entityKey.slice(prefix.length);
}

/**
 * Organization mode form draft entity key; `null` is the create form, so a
 * new mode and an edited one never share typed text.
 */
export function orgModeFormDraftKey(organizationId: string, modeId: string | null): string {
  return `org-mode-form:${organizationId}:${modeId ?? 'new'}`;
}

/**
 * Organization group form draft entity key; `null` is the create form, so a
 * new group and an edited one never share typed text.
 */
export function orgGroupFormDraftKey(organizationId: string, groupId: string | null): string {
  return `org-group-form:${organizationId}:${groupId ?? 'new'}`;
}

/** Organization guardrails form draft entity key, unique per organization. */
export function orgGuardrailsFormDraftKey(organizationId: string): string {
  return `org-guardrails-form:${organizationId}`;
}

/** Organization model-access form draft entity key, unique per organization. */
export function orgModelAccessFormDraftKey(organizationId: string): string {
  return `org-model-access-form:${organizationId}`;
}

/**
 * Spend-alerts form draft entity key; an undefined organization is the
 * personal scope, which is also the key the personal alerts screen reads.
 */
export function spendAlertsFormDraftKey(organizationId: string | undefined): string {
  return `spend-alerts-form:${organizationId ?? 'personal'}`;
}

/**
 * New-session initial-prompt precedence: a non-empty share prefill always
 * beats a stored draft (the share payload is the user's explicit current
 * intent); an empty or absent prefill falls back to the stored draft. The
 * caller resolves both before mounting the input, so a draft never renders
 * first and gets replaced by a late prefill.
 *
 * A value with no visible content never seeds the input: the uncontrolled
 * prompt hides its placeholder for any non-empty `defaultValue`, so seeding
 * it with whitespace would show a blank field with no placeholder (b911
 * spot check p7-nav.png — a whitespace-only draft restored after the
 * consent sign-out/sign-in round-trip).
 */
export function resolvePrefillOverDraft(
  prefillText: string | null | undefined,
  draftText: string | null | undefined
): string | undefined {
  if (prefillText !== undefined && prefillText !== null && hasVisibleComposerText(prefillText)) {
    return prefillText;
  }
  if (draftText === undefined || draftText === null || !hasVisibleComposerText(draftText)) {
    return undefined;
  }
  return draftText;
}

/** The epoch-fenced write payload for one draft write, serialized at write time. */
type DraftWritePayload = {
  epoch: number;
  userId: string;
  entityKey: string;
  value: unknown;
};

type PendingSave = {
  timer: ReturnType<typeof setTimeout>;
  epoch: number;
  userId: string;
  entityKey: string;
  value: unknown;
};

const pendingSaves = new Map<string, PendingSave>();

type DraftReadCacheEntry = {
  raw: string | null;
  expiresAt: number;
  epoch: number;
};

// Bounded (max entries + TTL), auth-epoch-fenced cache of raw stored draft
// values. Batched reply-draft reads on a PR discussion can reuse values across
// remounts without paying a SQLCipher read per thread. Every mutation path
// invalidates its affected keys, and keys with a pending debounced save are
// never cached so a reader never observes a stale pending value.
const draftReadCache = new Map<string, DraftReadCacheEntry>();

function fullKey(userId: string, entityKey: string): string {
  return `${draftScope(userId)}\u0000${entityKey}`;
}

function invalidateDraftReadCacheKey(key: string): void {
  draftReadCache.delete(key);
}

function invalidateDraftReadCacheScopeKey(scope: string, entityKey: string): void {
  draftReadCache.delete(`${scope}\u0000${entityKey}`);
}

/** Drops one entity's cached read so an explicit refresh re-reads storage. */
export function invalidateDraftReadCacheEntry(userId: string, entityKey: string): void {
  draftReadCache.delete(fullKey(userId, entityKey));
}

/** Clears every cached draft read. Call on auth transitions and in tests. */
export function invalidateDraftReadCache(): void {
  draftReadCache.clear();
}

/** Test-only: clears the read cache so each case starts cold. */
export function resetDraftReadCacheForTests(): void {
  draftReadCache.clear();
}

function readCachedDraft(key: string): { hit: true; raw: string | null } | { hit: false } {
  const entry = draftReadCache.get(key);
  if (!entry) {
    return { hit: false };
  }
  if (entry.epoch !== currentAuthEpoch() || Date.now() >= entry.expiresAt) {
    draftReadCache.delete(key);
    return { hit: false };
  }
  // Refresh the LRU position on every hit.
  draftReadCache.delete(key);
  draftReadCache.set(key, entry);
  return { hit: true, raw: entry.raw };
}

function writeCachedDraft(key: string, raw: string | null): void {
  // A key with a pending debounced save has a newer value on the way; never
  // cache the older stored value while that save is in flight.
  if (pendingSaves.has(key)) {
    return;
  }
  draftReadCache.delete(key);
  draftReadCache.set(key, {
    raw,
    expiresAt: Date.now() + DRAFT_READ_CACHE_TTL_MS,
    epoch: currentAuthEpoch(),
  });
  while (draftReadCache.size > DRAFT_READ_CACHE_MAX_ENTRIES) {
    const oldest = draftReadCache.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    draftReadCache.delete(oldest);
  }
}

/**
 * Reports a draft storage failure at the shared drafts boundary. Device
 * storage-limit errors repeat on every attempt, so they are demoted to a
 * breadcrumb instead of filing an event per attempt; every other error is
 * reported to Sentry. Exported so draft consumers outside this module (the
 * security dismiss retry list) use the same policy.
 */
export function reportDraftFailure(
  error: unknown,
  operation: 'read' | 'write' | 'clear',
  fingerprint?: string
): void {
  if (encryptedKv.isStorageEnvironmentError(error)) {
    addTelemetryBreadcrumb({
      category: 'drafts',
      level: 'warning',
      message: 'draft storage skipped for device storage limit',
      data: { operation },
    });
    return;
  }
  // A storage error quotes the statement and its bound parameters, and one of
  // those parameters is the draft.
  Sentry.captureException(reportableError(error), {
    level: 'warning',
    tags: { 'error.subsystem': 'drafts', 'error.operation': operation },
    ...(fingerprint ? { fingerprint: [fingerprint] } : {}),
  });
}

/**
 * Parses one stored draft value shared by the single-key and batched readers:
 * enforces the 64 KB cap, validates the parsed JSON with the caller's guard,
 * reports failures through the shared drafts boundary, and removes corrupt or
 * oversize entries while their stored value still matches.
 */
type LoadedDraftParseInput<T> = {
  userId: string;
  entityKey: string;
  raw: string;
  isValid: DraftShapeValidator<T>;
};

async function parseLoadedDraft<T>({
  userId,
  entityKey,
  raw,
  isValid,
}: LoadedDraftParseInput<T>): Promise<T | null> {
  const scope = draftScope(userId);
  try {
    if (utf8ByteLength(raw) > DRAFT_MAX_BYTES) {
      reportDraftFailure(
        new Error('stored draft exceeds the 64 KB cap'),
        'read',
        'draft-read-size-limit'
      );
      await clearDraftIfStill(userId, entityKey, raw);
      return null;
    }
    const parsed: unknown = JSON.parse(raw);
    if (!isValid(parsed)) {
      reportShapeMismatch(scope, entityKey);
      return null;
    }
    return parsed;
  } catch (error) {
    reportDraftFailure(error, 'read');
    await clearDraftIfStill(userId, entityKey, raw);
    return null;
  }
}

/**
 * Loads one draft. Returns the parsed JSON value, or null when the key is
 * absent, the value is corrupt/unreadable, the value exceeds the 64 KB cap,
 * or the parsed value fails the caller's shape validator. The corrupt and
 * oversize cases report once and remove the entry so the next mount reads
 * nothing; the shape-mismatch case keeps the entry (another build may read it)
 * and reports at most once per process per key. The value shape is the
 * caller's contract: composer text stores a JSON string, and pending-review
 * stores a JSON `PendingReviewItem[]`.
 */
export async function loadDraft<T>(
  userId: string,
  entityKey: string,
  isValid: DraftShapeValidator<T>
): Promise<T | null> {
  if (!userId) {
    return null;
  }
  const cacheKey = fullKey(userId, entityKey);
  const cached = readCachedDraft(cacheKey);
  if (cached.hit) {
    if (cached.raw === null) {
      return null;
    }
    return parseLoadedDraft({ userId, entityKey, raw: cached.raw, isValid });
  }
  let raw: string | null = null;
  try {
    raw = await encryptedKv.getItem(draftScope(userId), entityKey);
  } catch (error) {
    // A failed read is transient evidence, not a stored value: never cache it.
    reportDraftFailure(error, 'read');
    return null;
  }
  if (raw === null) {
    writeCachedDraft(cacheKey, null);
    return null;
  }
  writeCachedDraft(cacheKey, raw);
  return parseLoadedDraft({ userId, entityKey, raw, isValid });
}

/**
 * Loads many drafts for one account in one batched `encryptedKv.getItems()`
 * call. Cache hits avoid storage entirely; misses are deduplicated and fetched
 * together, then parsed through the same {@link parseLoadedDraft} path as
 * {@link loadDraft}. Every requested key is present in the returned map, with
 * null for an absent key, a shape mismatch, a corrupt/oversize value, or a
 * failed read. Transient read failures return null for the affected keys and
 * are never cached.
 */
export async function loadDrafts<T>(
  userId: string,
  entityKeys: readonly string[],
  isValid: DraftShapeValidator<T>
): Promise<Map<string, T | null>> {
  const results = new Map<string, T | null>();
  const uniqueKeys = [...new Set(entityKeys)];
  if (!userId) {
    for (const entityKey of uniqueKeys) {
      results.set(entityKey, null);
    }
    return results;
  }
  const scope = draftScope(userId);
  const misses: string[] = [];
  const cacheHitParses: Promise<void>[] = [];
  for (const entityKey of uniqueKeys) {
    const cacheKey = fullKey(userId, entityKey);
    const cached = readCachedDraft(cacheKey);
    if (!cached.hit) {
      misses.push(entityKey);
    } else if (cached.raw === null) {
      results.set(entityKey, null);
    } else {
      const raw = cached.raw;
      cacheHitParses.push(
        (async () => {
          results.set(entityKey, await parseLoadedDraft({ userId, entityKey, raw, isValid }));
        })()
      );
    }
  }
  await Promise.all(cacheHitParses);
  if (misses.length === 0) {
    return results;
  }
  const stored = await encryptedKv.getItems(scope, misses).catch((error: unknown) => {
    reportDraftFailure(error, 'read');
    return null;
  });
  if (stored === null) {
    for (const entityKey of misses) {
      results.set(entityKey, null);
    }
    return results;
  }
  const missParses: Promise<void>[] = [];
  for (const entityKey of misses) {
    const raw = stored.get(entityKey) ?? null;
    writeCachedDraft(fullKey(userId, entityKey), raw);
    if (raw === null) {
      results.set(entityKey, null);
    } else {
      missParses.push(
        (async () => {
          results.set(entityKey, await parseLoadedDraft({ userId, entityKey, raw, isValid }));
        })()
      );
    }
  }
  await Promise.all(missParses);
  return results;
}

async function writeDraft({ epoch, userId, entityKey, value }: DraftWritePayload): Promise<void> {
  const serialized = serializeDraft(value);
  if (serialized === null) {
    return;
  }
  const key = fullKey(userId, entityKey);
  await chainSave(key, async () => {
    // The authoritative fence lives inside the chained run: a write queued
    // before a sign-out/sign-in must never land after the epoch moved.
    if (!isCurrentAuthEpoch(epoch)) {
      return;
    }
    await encryptedKv.setItem(draftScope(userId), entityKey, serialized);
    // A write replaces whatever could not be read, so the next mismatch on
    // this key is a new value rather than a repeat.
    forgetShapeMismatch(draftScope(userId), entityKey);
    invalidateDraftReadCacheKey(key);
    await evictOldestBeyondCap(draftScope(userId));
  });
}

/**
 * Runs a draft write and contains every failure at this boundary: the error
 * is reported to Sentry and swallowed, so the debounced timer and the
 * fire-and-forget flush/clear call sites can never leak an unhandled
 * rejection, and the composer stays usable (the previous stored value, if
 * any, is left untouched).
 */
async function writeDraftSafely(payload: DraftWritePayload): Promise<void> {
  try {
    await writeDraft(payload);
  } catch (error) {
    reportDraftFailure(error, 'write');
  }
}

/**
 * Whether a stored draft value is a text draft a reader sees nothing in.
 *
 * Only a JSON string can be empty: the composers store their text as a JSON
 * string, while the merge, pending-review, share and other structured drafts
 * store an object or an array whose presence is the content. A value this
 * module cannot parse is somebody's draft too (another build's shape), so it
 * never counts as empty.
 */
function holdsNoVisibleText(raw: string): boolean {
  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return false;
  }
  return isStringDraft(parsed) && !hasVisibleComposerText(parsed);
}

async function evictOldestBeyondCap(scope: string): Promise<void> {
  // One covering-index count answers the common at-cap case without reading
  // table rows or decrypting any stored draft.
  const count = await encryptedKv.countEntries(scope);
  const overflow = count - DRAFT_MAX_ENTRIES;
  if (overflow <= 0) {
    return;
  }

  // A draft with nothing visible in it goes before any draft that holds text;
  // the partial index bounds these reads to blank-text candidates.
  const evictedKeys: string[] = [];
  const evictedSet = new Set<string>();
  let cursor: { k: string; updatedAt: number } | null = null;
  while (evictedKeys.length < overflow) {
    // eslint-disable-next-line no-await-in-loop -- pagination must read each cursor page before seeking the next
    const candidates = await encryptedKv.listBlankStringCandidates(
      scope,
      cursor,
      BLANK_CANDIDATE_PAGE_SIZE
    );
    if (candidates.length === 0) {
      break;
    }
    for (const entry of candidates) {
      cursor = { k: entry.k, updatedAt: entry.updatedAt };
      if (holdsNoVisibleText(entry.v)) {
        evictedKeys.push(entry.k);
        evictedSet.add(entry.k);
        if (evictedKeys.length >= overflow) {
          break;
        }
      }
    }
    if (candidates.length < BLANK_CANDIDATE_PAGE_SIZE) {
      break;
    }
  }

  // Only when fewer blank drafts exist than the overflow do we look at the
  // oldest keys at all; at most `overflow` keys are read, and the blanks
  // already chosen are skipped. That is still enough: the remaining need is
  // exactly `overflow - blanks` and the oldest `overflow` rows contain at
  // least that many non-blank keys.
  if (evictedKeys.length < overflow) {
    const oldest = await encryptedKv.listOldestKeys(scope, overflow);
    for (const entry of oldest) {
      if (evictedKeys.length >= overflow) {
        break;
      }
      if (!evictedSet.has(entry.k)) {
        evictedKeys.push(entry.k);
        evictedSet.add(entry.k);
      }
    }
  }

  if (evictedKeys.length === 0) {
    return;
  }
  await encryptedKv.removeItems(scope, evictedKeys);
  for (const key of evictedKeys) {
    forgetShapeMismatch(scope, key);
    invalidateDraftReadCacheScopeKey(scope, key);
  }
}

/**
 * Serializes one draft value at write time, or answers null when there is
 * nothing safe to write.
 *
 * This runs when the debounce fires rather than on every keystroke that resets
 * it: the composer saves the whole draft on every text change, so serializing
 * there multiplied the work by the length of the text on each character typed.
 * Values over 64 KB are skipped (never written partially; a previously stored
 * draft stays untouched), and unserializable values (circular references,
 * top-level undefined) are reported to Sentry and skipped.
 */
function serializeDraft(value: unknown): string | null {
  try {
    // JSON.stringify produces no string for a top-level undefined, function,
    // or symbol; reject those before the byte-cap check, which needs a string.
    const serialized = JSON.stringify(value) as string | undefined;
    if (serialized === undefined) {
      reportDraftFailure(
        new Error('draft value cannot be serialized to JSON'),
        'write',
        'draft-write-unsupported-value'
      );
      return null;
    }
    if (utf8ByteLength(serialized) > DRAFT_MAX_BYTES) {
      return null;
    }
    return serialized;
  } catch (error) {
    reportDraftFailure(error, 'write');
    return null;
  }
}

/**
 * Schedules a debounced save of one JSON-serializable draft value, keyed on
 * the full storage key. The value is serialized and byte-capped when the
 * debounce fires (see {@link serializeDraft}), so a keystroke costs one timer
 * reset whatever the text's length. Returns nothing — the write is
 * fire-and-forget; use {@link flushDraft} to force it.
 */
export function saveDraft(userId: string, entityKey: string, value: unknown): void {
  if (!userId) {
    return;
  }
  const key = fullKey(userId, entityKey);
  // The debounced value supersedes any cached read of the stored value.
  invalidateDraftReadCacheKey(key);
  const previous = pendingSaves.get(key);
  if (previous) {
    clearTimeout(previous.timer);
  }
  const epoch = currentAuthEpoch();
  const timer = setTimeout(() => {
    pendingSaves.delete(key);
    void writeDraftSafely({ epoch, userId, entityKey, value });
  }, DRAFT_DEBOUNCE_MS);
  pendingSaves.set(key, { timer, epoch, userId, entityKey, value });
}

/**
 * Forces the pending debounced write for the full key to run now (AppState
 * background, unmount, and tests). A no-op when no write is pending. Write
 * failures are reported to Sentry and swallowed, so callers can invoke it
 * fire-and-forget.
 */
export async function flushDraft(userId: string, entityKey: string): Promise<void> {
  if (!userId) {
    return;
  }
  const key = fullKey(userId, entityKey);
  const pending = pendingSaves.get(key);
  if (!pending) {
    return;
  }
  clearTimeout(pending.timer);
  pendingSaves.delete(key);
  await writeDraftSafely(pending);
}

/**
 * Forces every pending debounced write to run now. This is the save point
 * before a relaunch that discards the JS context (`apply-language.ts`): that
 * reload runs no React cleanup, so a draft still inside its 500 ms debounce
 * window would be lost. The entries are drained first and their timers cleared,
 * so no drained write also fires on its own; a key whose pending timer
 * `clearDraft` already cancelled is not in the map, so a cleared draft is never
 * resurrected. A no-op on an empty map; each write's failure is reported and
 * swallowed at the `writeDraftSafely` boundary.
 */
export async function flushAllDrafts(): Promise<void> {
  const pending = [...pendingSaves.values()];
  pendingSaves.clear();
  for (const entry of pending) {
    clearTimeout(entry.timer);
  }
  await Promise.all(pending.map(entry => writeDraftSafely(entry)));
}

/**
 * Cancels the key's pending debounced write and removes the stored entry.
 * Serialized behind any in-flight write for the same key, so a clear can
 * never race a queued save back into existence. Not epoch-fenced: clearing
 * is explicit user intent and must work regardless of auth transitions.
 * Remove failures are reported to Sentry and swallowed, but the returned
 * boolean tells the caller whether the entry was actually removed, so a
 * discard flow can stay on the screen when the clear fails.
 */
export async function clearDraft(userId: string, entityKey: string): Promise<boolean> {
  if (!userId) {
    return true;
  }
  const key = fullKey(userId, entityKey);
  const pending = pendingSaves.get(key);
  if (pending) {
    clearTimeout(pending.timer);
    pendingSaves.delete(key);
  }
  // Explicit clear supersedes any cached read even if the remove fails.
  invalidateDraftReadCacheKey(key);
  try {
    await chainSave(key, async () => {
      await encryptedKv.removeItem(draftScope(userId), entityKey);
    });
    forgetShapeMismatch(draftScope(userId), entityKey);
    return true;
  } catch (error) {
    reportDraftFailure(error, 'clear');
    return false;
  }
}

/**
 * Conditionally removes a draft entry only when its settled persisted value
 * still equals `expectedSerialized` (the exact stored raw string). Unlike
 * `clearDraft`, this never cancels a pending debounced write, and the compare
 * runs inside the serialized chain, so it sees the final value after any
 * in-flight write settles. A newer value therefore always wins: a clear that
 * is registered after a newer write sees the newer value and skips, and a
 * clear registered before leaves the newer write intact. Remove failures are
 * reported to Sentry and swallowed. Used by the pending share id, where
 * clearing an older id must never delete a just-written id, and by
 * {@link loadDraft}, which drops a value it could not load only while that
 * value is still the stored one.
 */
export async function clearDraftIfStill(
  userId: string,
  entityKey: string,
  expectedSerialized: string
): Promise<void> {
  if (!userId) {
    return;
  }
  const key = fullKey(userId, entityKey);
  // The conditional clear is a mutation path for this key: drop any cached
  // read before comparing so a stale cached value cannot mask the settled one.
  invalidateDraftReadCacheKey(key);
  try {
    await chainSave(key, async () => {
      const current = await encryptedKv.getItem(draftScope(userId), entityKey);
      if (current === expectedSerialized) {
        await encryptedKv.removeItem(draftScope(userId), entityKey);
        forgetShapeMismatch(draftScope(userId), entityKey);
      }
    });
  } catch (error) {
    reportDraftFailure(error, 'clear');
  }
}

// Test-only: cancels every pending debounced timer so a test never leaks a
// fire into a later case (the same pattern as `resetEncryptedKvOpenForTests`).
export function resetDraftTimersForTests(): void {
  for (const pending of pendingSaves.values()) {
    clearTimeout(pending.timer);
  }
  pendingSaves.clear();
  draftReadCache.clear();
}
