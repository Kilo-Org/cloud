/* eslint-disable max-lines -- one durable draft contract: the key helpers, the debounced store, and the pre-relaunch flush share one pending map */
import * as Sentry from '@sentry/react-native';
import * as z from 'zod';
import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import { awaitSaveChain, chainSave, hasInFlightSave } from '@/lib/hooks/save-chain';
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

/** One draft key and the shape validator for its stored value. */
export type DraftLoadRequest<T> = {
  readonly entityKey: string;
  readonly isValid: DraftShapeValidator<T>;
};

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

type DraftChange = {
  userId: string;
  entityKey: string;
};

type DraftChangeListener = (change: DraftChange) => void;

const draftChangeListeners = new Set<DraftChangeListener>();

/**
 * Subscribes to draft mutations for derived read caches (such as the batched
 * reply-draft cache). Listeners run synchronously as mutations are scheduled
 * and settled so an in-flight reader can discard its result before publishing.
 */
export function subscribeDraftChanges(listener: DraftChangeListener): () => void {
  draftChangeListeners.add(listener);
  return () => {
    draftChangeListeners.delete(listener);
  };
}

function notifyDraftChange(change: DraftChange): void {
  for (const listener of draftChangeListeners) {
    listener(change);
  }
}

function fullKey(userId: string, entityKey: string): string {
  return `${draftScope(userId)}\u0000${entityKey}`;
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
 * Outcome of a draft read for callers that must tell an absent entry apart
 * from one that could not be used but may still be stored. `missing` means
 * nothing usable remains stored; `unreadable` means a read failed or the
 * stored value is a shape this build does not accept, so the previous value
 * may still be there.
 */
export type DraftLoadOutcome<T> =
  | { readonly status: 'loaded'; readonly value: T }
  | { readonly status: 'missing' }
  | { readonly status: 'unreadable' };

/**
 * Parses and validates one stored draft value shared by the single and batched
 * reads: the size cap, shape mismatch report, corrupt-value report, and
 * value-scoped removal of an unloadable entry all behave identically.
 */
// eslint-disable-next-line max-params -- the user, key, stored value and shape validator are the inputs of the shared decoder
async function decodeStoredDraftOutcome<T>(
  userId: string,
  entityKey: string,
  raw: string,
  isValid: DraftShapeValidator<T>
): Promise<DraftLoadOutcome<T>> {
  if (utf8ByteLength(raw) > DRAFT_MAX_BYTES) {
    reportDraftFailure(
      new Error('stored draft exceeds the 64 KB cap'),
      'read',
      'draft-read-size-limit'
    );
    const cleared = await clearDraftIfStill(userId, entityKey, raw);
    return cleared === 'removed' ? { status: 'missing' } : { status: 'unreadable' };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isValid(parsed)) {
      reportShapeMismatch(draftScope(userId), entityKey);
      return { status: 'unreadable' };
    }
    return { status: 'loaded', value: parsed };
  } catch (error) {
    reportDraftFailure(error, 'read');
    const cleared = await clearDraftIfStill(userId, entityKey, raw);
    return cleared === 'removed' ? { status: 'missing' } : { status: 'unreadable' };
  }
}

// eslint-disable-next-line max-params -- the user, key, stored value and shape validator are the inputs of the shared decoder
async function decodeStoredDraft<T>(
  userId: string,
  entityKey: string,
  raw: string,
  isValid: DraftShapeValidator<T>
): Promise<T | null> {
  const outcome = await decodeStoredDraftOutcome(userId, entityKey, raw, isValid);
  return outcome.status === 'loaded' ? outcome.value : null;
}

type PendingDraftLoad = {
  entityKey: string;
  isValid: DraftShapeValidator<unknown>;
  resolve: (outcome: DraftLoadOutcome<unknown>) => void;
};

const pendingDraftLoads = new Map<string, PendingDraftLoad[]>();

function enqueueDraftLoad(userId: string, request: PendingDraftLoad): void {
  const queued = pendingDraftLoads.get(userId);
  if (queued) {
    queued.push(request);
    return;
  }
  pendingDraftLoads.set(userId, [request]);
  // Drain on the next microtask so every caller in this turn joins the batch;
  // the queue entry is deleted before any store read, leaving no state behind.
  queueMicrotask(() => {
    void flushDraftLoads(userId);
  });
}

async function resolveDraftLoad(
  userId: string,
  request: PendingDraftLoad,
  raw: string | null
): Promise<void> {
  if (raw === null) {
    request.resolve({ status: 'missing' });
    return;
  }
  const outcome = await decodeStoredDraftOutcome(userId, request.entityKey, raw, request.isValid);
  request.resolve(outcome);
}

async function flushDraftLoads(userId: string): Promise<void> {
  const requests = pendingDraftLoads.get(userId);
  if (!requests) {
    return;
  }
  pendingDraftLoads.delete(userId);
  const scope = draftScope(userId);
  if (requests.length === 1) {
    const request = requests[0] as PendingDraftLoad;
    let raw: string | null = null;
    try {
      raw = await encryptedKv.getItem(scope, request.entityKey);
    } catch (error) {
      reportDraftFailure(error, 'read');
      request.resolve({ status: 'unreadable' });
      return;
    }
    await resolveDraftLoad(userId, request, raw);
    return;
  }
  const entityKeys = [...new Set(requests.map(request => request.entityKey))];
  let values: Map<string, string> = new Map<string, string>();
  try {
    values = await encryptedKv.getItems(scope, entityKeys);
  } catch (error) {
    reportDraftFailure(error, 'read');
    for (const request of requests) {
      request.resolve({ status: 'unreadable' });
    }
    return;
  }
  await Promise.all(
    requests.map(request =>
      resolveDraftLoad(userId, request, values.get(request.entityKey) ?? null)
    )
  );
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
 *
 * Calls that arrive in the same turn for one user scope are coalesced into a
 * single batched store read so mounting many reply inputs reads every draft
 * with one IN query; a lone call keeps the single-key read path.
 */
export async function loadDraft<T>(
  userId: string,
  entityKey: string,
  isValid: DraftShapeValidator<T>
): Promise<T | null> {
  const outcome = await loadDraftOutcome(userId, entityKey, isValid);
  return outcome.status === 'loaded' ? outcome.value : null;
}

/**
 * Reads one draft while preserving the difference between an absent entry and
 * one whose stored value could not be read. Read-modify-write callers use
 * this so a transient read failure or an unrecognized shape never looks like
 * an absent draft and drops pending work meant to clean up the stored value.
 */
export function loadDraftOutcome<T>(
  userId: string,
  entityKey: string,
  isValid: DraftShapeValidator<T>
): Promise<DraftLoadOutcome<T>> {
  if (!userId) {
    return Promise.resolve({ status: 'missing' });
  }
  return new Promise<DraftLoadOutcome<T>>(resolve => {
    enqueueDraftLoad(userId, {
      entityKey,
      isValid,
      resolve: outcome => {
        resolve(outcome as DraftLoadOutcome<T>);
      },
    });
  });
}

/**
 * Result of a batched draft read. A failed store read is distinct from a
 * successful read whose requested keys are all absent, so callers that cache
 * results never persist a transient failure as a missing draft.
 */
export type DraftBatchLoadResult<T> = { ok: true; values: Map<string, T> } | { ok: false };

/**
 * Loads many drafts in one scope with a single batched store read, reporting
 * whether the store read itself succeeded. Per-entry decode cleanup and
 * reporting are shared with {@link loadDraft}.
 */
export async function loadDraftsChecked<T>(
  userId: string,
  entityKeys: readonly string[],
  isValid: DraftShapeValidator<T>
): Promise<DraftBatchLoadResult<T>> {
  const decoded = new Map<string, T>();
  if (!userId || entityKeys.length === 0) {
    return { ok: true, values: decoded };
  }
  let values: Map<string, string> = new Map<string, string>();
  try {
    values = await encryptedKv.getItems(draftScope(userId), entityKeys);
  } catch (error) {
    reportDraftFailure(error, 'read');
    return { ok: false };
  }
  const results = await Promise.all(
    [...values].map(async ([entityKey, raw]) => ({
      entityKey,
      outcome: await decodeStoredDraftOutcome(userId, entityKey, raw, isValid),
    }))
  );
  for (const { entityKey, outcome } of results) {
    if (outcome.status === 'loaded') {
      decoded.set(entityKey, outcome.value);
    }
  }
  return { ok: true, values: decoded };
}

/**
 * Loads many drafts in one scope with a single batched store read. Returns a
 * map containing only the entity keys whose stored value decoded and passed
 * the caller's shape validator. Store read failures are reported and yield an
 * empty map, matching {@link loadDraft}'s failure policy; per-entry decode
 * cleanup and reporting are shared with {@link loadDraft}.
 */
export function loadDrafts<T>(
  userId: string,
  entityKeys: readonly string[],
  isValid: DraftShapeValidator<T>
): Promise<Map<string, T>>;
/**
 * Loads several drafts of one account in one batched encrypted-KV read. Each
 * entry is decoded independently with the same rules as {@link loadDraft}, so
 * a corrupt, oversized, or shape-mismatched sibling never suppresses a valid
 * one. A failed batch read falls back to the independent single-key reads so
 * its failure reporting and partial-success behavior stay unchanged.
 */
export function loadDrafts(
  userId: string,
  requests: readonly DraftLoadRequest<unknown>[]
): Promise<(unknown | null)[]>;
export async function loadDrafts<T>(
  userId: string,
  keysOrRequests: readonly string[] | readonly DraftLoadRequest<unknown>[],
  isValid?: DraftShapeValidator<T>
): Promise<Map<string, T> | (unknown | null)[]> {
  if (isValid !== undefined) {
    const result = await loadDraftsChecked(userId, keysOrRequests as readonly string[], isValid);
    return result.ok ? result.values : new Map();
  }
  const requests = keysOrRequests as readonly DraftLoadRequest<unknown>[];
  if (!userId || requests.length === 0) {
    return requests.map(() => null);
  }
  let rawValues: Map<string, string> | null = null;
  try {
    rawValues = await encryptedKv.getItems(
      draftScope(userId),
      requests.map(request => request.entityKey)
    );
  } catch (error) {
    reportDraftFailure(error, 'read');
  }
  if (rawValues === null) {
    return Promise.all(
      requests.map(request => readDraftIndependently(userId, request.entityKey, request.isValid))
    );
  }
  const values: (unknown | null)[] = [];
  for (const request of requests) {
    const raw = rawValues.get(request.entityKey) ?? null;
    if (raw === null) {
      values.push(null);
    } else {
      // eslint-disable-next-line no-await-in-loop -- parse and clear one entry before the next so a bad entry cannot suppress a valid sibling
      values.push(await decodeStoredDraft(userId, request.entityKey, raw, request.isValid));
    }
  }
  return values;
}

/**
 * Reads one draft directly from its single-key item. Used as the fallback when
 * a batched read fails so the fallback keeps independent per-key reads instead
 * of re-coalescing through {@link loadDraft} into another batch attempt.
 */
async function readDraftIndependently<T>(
  userId: string,
  entityKey: string,
  isValid: DraftShapeValidator<T>
): Promise<T | null> {
  let raw: string | null = null;
  try {
    raw = await encryptedKv.getItem(draftScope(userId), entityKey);
  } catch (error) {
    reportDraftFailure(error, 'read');
    return null;
  }
  if (raw === null) {
    return null;
  }
  return decodeStoredDraft(userId, entityKey, raw, isValid);
}

async function writeDraft({
  epoch,
  userId,
  entityKey,
  value,
}: DraftWritePayload): Promise<boolean> {
  const serialized = serializeDraft(value);
  if (serialized === null) {
    return false;
  }
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- draft values are caller-supplied unknown JSON, and only string drafts need the text check
  const hasVisibleText = typeof value !== 'string' || hasVisibleComposerText(value);
  const key = fullKey(userId, entityKey);
  try {
    return await chainSave(key, async () => {
      // The authoritative fence lives inside the chained run: a write queued
      // before a sign-out/sign-in must never land after the epoch moved.
      if (!isCurrentAuthEpoch(epoch)) {
        return false;
      }
      await encryptedKv.setItem(draftScope(userId), entityKey, serialized, { hasVisibleText });
      // A write replaces whatever could not be read, so the next mismatch on
      // this key is a new value rather than a repeat.
      forgetShapeMismatch(draftScope(userId), entityKey);
      try {
        await evictOldestBeyondCap(draftScope(userId), userId);
      } catch (error) {
        // The new value is already committed; a failed cap cleanup must not make
        // the caller treat this write as unverified and retry the same value.
        reportDraftFailure(error, 'write');
      }
      return true;
    });
  } finally {
    notifyDraftChange({ userId, entityKey });
  }
}

/**
 * Runs a draft write and contains every failure at this boundary: the error
 * is reported to Sentry and swallowed, so the debounced timer and the
 * fire-and-forget flush/clear call sites can never leak an unhandled
 * rejection, and the composer stays usable (the previous stored value, if
 * any, is left untouched). Returns whether the value actually reached
 * storage, so a read-modify-write caller can keep pending cleanup until it
 * has been confirmed persisted.
 */
async function writeDraftSafely(payload: DraftWritePayload): Promise<boolean> {
  try {
    return await writeDraft(payload);
  } catch (error) {
    reportDraftFailure(error, 'write');
    return false;
  }
}

/** Whether a blank-candidate row holds no visible text, using its write-time flag when known. */
function isBlankCandidateEntry(entry: { hasVisibleText?: boolean | null; v: string }): boolean {
  if (entry.hasVisibleText === true) {
    return false;
  }
  return entry.hasVisibleText === false || holdsNoVisibleText(entry.v);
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

async function evictOldestBeyondCap(scope: string, userId: string): Promise<void> {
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
      if (isBlankCandidateEntry(entry)) {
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
    notifyDraftChange({ userId, entityKey: key });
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
  notifyDraftChange({ userId, entityKey });
}

/**
 * Waits for any pending debounced write for the key to flush and for every
 * already-chained write or clear on the key to settle before a reader touches
 * storage. Reads use this on remount so a stale batch result never wins over a
 * newer edit or deletion.
 */
export async function awaitDraftSettled(userId: string, entityKey: string): Promise<void> {
  if (!userId) {
    return;
  }
  const key = fullKey(userId, entityKey);
  for (;;) {
    if (pendingSaves.has(key)) {
      // eslint-disable-next-line no-await-in-loop -- a save scheduled while settling restarts the loop
      await flushDraft(userId, entityKey);
    } else {
      // eslint-disable-next-line no-await-in-loop -- chains can be added while awaiting an earlier one
      await awaitSaveChain(key);
      if (!pendingSaves.has(key) && !hasInFlightSave(key)) {
        return;
      }
    }
  }
}

function flushDraftInternal(userId: string, entityKey: string): Promise<boolean> {
  if (!userId) {
    return Promise.resolve(false);
  }
  const key = fullKey(userId, entityKey);
  const pending = pendingSaves.get(key);
  if (!pending) {
    return Promise.resolve(false);
  }
  clearTimeout(pending.timer);
  pendingSaves.delete(key);
  return writeDraftSafely(pending);
}

/**
 * Forces the pending debounced write for the full key to run now (AppState
 * background, unmount, and tests). A no-op when no write is pending. Write
 * failures are reported to Sentry and swallowed, so callers can invoke it
 * fire-and-forget.
 */
export async function flushDraft(userId: string, entityKey: string): Promise<void> {
  await flushDraftInternal(userId, entityKey);
}

/**
 * Forces the pending debounced write like {@link flushDraft}, and resolves
 * true only when the value was serialized, written under the current auth
 * epoch, and stored. Callers that must not forget cleanup work until the
 * stored draft reflects it use this confirmation instead of the void flush.
 */
export function flushDraftWithResult(userId: string, entityKey: string): Promise<boolean> {
  return flushDraftInternal(userId, entityKey);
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
  notifyDraftChange({ userId, entityKey });
  try {
    await chainSave(key, async () => {
      await encryptedKv.removeItem(draftScope(userId), entityKey);
    });
    forgetShapeMismatch(draftScope(userId), entityKey);
    return true;
  } catch (error) {
    reportDraftFailure(error, 'clear');
    return false;
  } finally {
    notifyDraftChange({ userId, entityKey });
  }
}

export type ClearDraftIfStillResult = 'removed' | 'unchanged' | 'failed';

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
): Promise<ClearDraftIfStillResult> {
  if (!userId) {
    return 'unchanged';
  }
  const key = fullKey(userId, entityKey);
  notifyDraftChange({ userId, entityKey });
  try {
    return await chainSave(key, async () => {
      const removed = await encryptedKv.removeItemIfValue(
        draftScope(userId),
        entityKey,
        expectedSerialized
      );
      if (!removed) {
        return 'unchanged';
      }
      forgetShapeMismatch(draftScope(userId), entityKey);
      return 'removed';
    });
  } catch (error) {
    reportDraftFailure(error, 'clear');
    return 'failed';
  } finally {
    notifyDraftChange({ userId, entityKey });
  }
}

// Test-only: cancels every pending debounced timer so a test never leaks a
// fire into a later case (the same pattern as `resetEncryptedKvOpenForTests`).
export function resetDraftTimersForTests(): void {
  for (const pending of pendingSaves.values()) {
    clearTimeout(pending.timer);
  }
  pendingSaves.clear();
}
