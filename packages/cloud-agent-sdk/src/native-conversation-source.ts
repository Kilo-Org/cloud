import { z } from 'zod';
import type { Kilo2Message, Kilo2Session } from '@kilocode/session-ingest-contracts';
import {
  classifyKilo2Assets,
  inspectKilo2Message,
  projectKilo2MessagePrepared,
  type Kilo2InspectedMessage,
} from './kilo2-source-messages';
import type { NativeEvent, NativeSessionState } from './native-sync';
import {
  NATIVE_CONVERSATION_PROJECTION_CACHE_MAX_BYTES,
  NATIVE_CONVERSATION_PROJECTION_CACHE_MAX_ENTRIES,
  NATIVE_CONVERSATION_PROJECTION_CACHE_TTL_MS,
} from './limits';
import {
  withDisplayLocation,
  type NativeSnapshotMessage,
  type NativeSnapshotSession,
} from './native-sync-snapshot';
import { upsertByKey, upsertByRequestId } from './pending-requests';
import { permissionAskedIdentitySchema } from './schemas';
import type { SessionSnapshot, UnreadablePermissionState, UnreadableQuestionState } from './types';

const permissionSchema = z
  .object({
    id: z.string(),
    action: z.string(),
    resources: z.array(z.string()),
    message: z.string().optional(),
  })
  .passthrough();
const fieldSchema = z
  .object({
    type: z.string(),
    key: z.string(),
    title: z.string().optional(),
    description: z.string().optional(),
    custom: z.boolean().optional(),
    options: z
      .array(z.object({ value: z.string(), label: z.string().optional() }).passthrough())
      .optional(),
  })
  .passthrough();
const questionSchema = z
  .object({
    id: z.string(),
    title: z.string().optional(),
    metadata: z.object({ kind: z.literal('question') }).passthrough(),
    fields: z.array(fieldSchema),
  })
  .passthrough();
// A card can only be answered for an identity the runner can match, so an entry
// with an empty `requestID` falls through to the identity rule below.
const inventoryPermissionSchema = z
  .object({ requestID: z.string().min(1), tool: z.string(), summary: z.string() })
  .passthrough();
const inventoryQuestionSchema = z
  .object({ requestID: z.string().min(1), fields: z.array(fieldSchema) })
  .passthrough();
/** What an entry still says about itself when its scope cannot be read. */
const inventoryIdentitySchema = z.object({ requestID: z.string().min(1) }).passthrough();
/**
 * What a live form still says about itself when its fields cannot be read. The
 * question kind stays required: a form this list never held — another kind, or
 * one whose metadata cannot be read — is not a question request, so announcing
 * it as one would name a request this list does not own and could not clear.
 */
const formIdentitySchema = z
  .object({
    id: z.string().min(1),
    metadata: z.object({ kind: z.literal('question') }).passthrough(),
  })
  .passthrough();
const inventorySchema = z.object({
  permissions: z.array(z.unknown()).optional(),
  questions: z.array(z.unknown()).optional(),
});
const recordSchema = z.record(z.string(), z.unknown());
export type NativePendingRequests = {
  permissions: z.infer<typeof permissionSchema>[];
  questions: z.infer<typeof questionSchema>[];
  /** Question requests this app could not read, oldest first. */
  unreadableQuestions: UnreadableQuestionState[];
  /** Permission requests this app could not read, oldest first. */
  unreadablePermissions: UnreadablePermissionState[];
};
export type NativePendingQuestion = z.infer<typeof questionSchema>;
export type NativeConversation = {
  source: { version: 'v2'; runtime: 'native' };
  session: NativeSnapshotSession | undefined;
  nativeMessages: NativeSnapshotMessage[];
  messages: SessionSnapshot['messages'];
  incompleteMessageIDs: string[];
  /** Count of transcript parts still missing after recovery; zero when whole. */
  recoveryGaps: number;
  pending: NativePendingRequests;
  loading: boolean;
  error: string | undefined;
};

/** Pending inventory is maintained outside the bounded diagnostic event log. */
export function reduceNativePendingRequests(
  pending: NativePendingRequests,
  event: NativeEvent
): NativePendingRequests {
  const wrapper = recordSchema.safeParse(event.body);
  if (event.type === 'remote.state') {
    // Entries are optional so one unreadable card no longer decides the whole
    // inventory; a `pending` that is absent, null or wrongly shaped is still
    // unreadable as a whole and clears every list.
    const inventory = inventorySchema.safeParse(
      wrapper.success ? wrapper.data['pending'] : undefined
    );
    if (!inventory.success)
      return { permissions: [], questions: [], unreadableQuestions: [], unreadablePermissions: [] };
    const permissions: NativePendingRequests['permissions'] = [];
    const unreadable = new Set<string>();
    for (const entry of inventory.data.permissions ?? []) {
      const parsed = inventoryPermissionSchema.safeParse(entry);
      if (parsed.success) {
        permissions.push({
          ...parsed.data,
          id: parsed.data.requestID,
          action: parsed.data.tool,
          resources: [parsed.data.summary],
        });
        continue;
      }
      // No card may stand for a scope this app cannot read, but it can still
      // name the request; an entry with no readable identity is dropped.
      const identity = inventoryIdentitySchema.safeParse(entry);
      if (identity.success) unreadable.add(identity.data.requestID);
    }
    const questions: NativePendingRequests['questions'] = [];
    const unreadableQuestionIDs = new Set<string>();
    for (const entry of inventory.data.questions ?? []) {
      const parsed = inventoryQuestionSchema.safeParse(entry);
      // A card with nothing to answer is not a readable question either: the
      // runner cannot prompt for a choice it never describes.
      if (parsed.success && parsed.data.fields.length > 0) {
        questions.push({
          ...parsed.data,
          id: parsed.data.requestID,
          metadata: { kind: 'question' as const },
        });
        continue;
      }
      // No card may stand for a form this app cannot read, but it can still
      // name the question; an entry with no readable identity is dropped.
      const identity = inventoryIdentitySchema.safeParse(entry);
      if (identity.success) unreadableQuestionIDs.add(identity.data.requestID);
    }
    return {
      permissions,
      questions,
      // The runner inventory is the authoritative snapshot, so it also rebuilds
      // unreadable notices from this frame alone: a request it no longer lists
      // is settled, and one it lists readably has a card instead.
      unreadableQuestions: [...unreadableQuestionIDs].map(requestId => ({ requestId })),
      unreadablePermissions: [...unreadable].map(requestId => ({ requestId })),
    };
  }
  const native = recordSchema.safeParse(wrapper.success ? wrapper.data['data'] : undefined);
  const data = recordSchema.safeParse(native.success ? native.data['data'] : undefined);
  if (!data.success) return pending;
  if (event.type === 'permission.asked') {
    const parsed = permissionSchema.safeParse(data.data);
    if (parsed.success) {
      const permission = parsed.data;
      return {
        ...pending,
        // In place, so a replayed request keeps its place in the oldest-first list.
        permissions: [...upsertByKey(pending.permissions, permission, item => item.id)],
        // A readable request supersedes an unreadable notice for the same id.
        unreadablePermissions: pending.unreadablePermissions.filter(
          item => item.requestId !== permission.id
        ),
      };
    }
    const identity = permissionAskedIdentitySchema.safeParse(data.data);
    if (!identity.success) return pending;
    // The scope could not be read, so no consent card may stand for this id: a
    // card already shown for it would describe a scope the app no longer holds.
    return {
      ...pending,
      permissions: pending.permissions.filter(item => item.id !== identity.data.id),
      // In place, so a replayed request keeps its place in the oldest-first list.
      unreadablePermissions: [
        ...upsertByRequestId(pending.unreadablePermissions, { requestId: identity.data.id }),
      ],
    };
  }
  if (event.type === 'permission.replied')
    return {
      ...pending,
      permissions: pending.permissions.filter(item => item.id !== data.data['requestID']),
      unreadablePermissions: pending.unreadablePermissions.filter(
        item => item.requestId !== data.data['requestID']
      ),
    };
  if (event.type === 'form.created') {
    const form = questionSchema.safeParse(data.data['form']);
    // A form with no fields leaves a card with nothing to answer, so it is not
    // readable either and falls through to the identity notice below.
    if (form.success && form.data.fields.length > 0)
      return {
        ...pending,
        // In place, so a replayed form keeps its place in the oldest-first list.
        questions: [...upsertByKey(pending.questions, form.data, item => item.id)],
        // A readable form supersedes an unreadable notice for the same id.
        unreadableQuestions: pending.unreadableQuestions.filter(
          item => item.requestId !== form.data.id
        ),
      };
    const identity = formIdentitySchema.safeParse(data.data['form']);
    if (!identity.success) return pending;
    // The fields could not be read, so no question card may stand for this id:
    // a card already shown for it would describe questions the app no longer holds.
    return {
      ...pending,
      questions: pending.questions.filter(item => item.id !== identity.data.id),
      // In place, so a replayed request keeps its place in the oldest-first list.
      unreadableQuestions: [
        ...upsertByRequestId(pending.unreadableQuestions, { requestId: identity.data.id }),
      ],
    };
  }
  if (event.type === 'form.replied' || event.type === 'form.cancelled')
    return {
      ...pending,
      questions: pending.questions.filter(item => item.id !== data.data['id']),
      unreadableQuestions: pending.unreadableQuestions.filter(
        item => item.requestId !== data.data['id']
      ),
    };
  return pending;
}

/**
 * Parts the recovery snapshot can still fill, deduplicated by identity. A
 * projection failure changes nothing here: those parts leave the transcript
 * through `error`, and counting them as gaps would promise a Retry the
 * recovery loop cannot deliver.
 */
export function retryableGapCount(
  messages: NativeSnapshotMessage[],
  pendingSnapshotMessageIDs: string[] | undefined,
  unresolvedMessageIDs: ReadonlySet<string>,
  projectionFailed: boolean
): number {
  if (projectionFailed) {
    return new Set([
      ...messages.filter(item => item.incomplete).map(item => item.message.id),
      ...(pendingSnapshotMessageIDs ?? []),
    ]).size;
  }
  return new Set([
    ...messages.filter(item => item.incomplete).map(item => item.message.id),
    ...(pendingSnapshotMessageIDs ?? []),
    ...unresolvedMessageIDs,
  ]).size;
}

type SessionProjectionInputs = {
  id: string;
  directory: string;
  agent: string | undefined;
  modelProviderID: string | undefined;
  modelID: string | undefined;
  modelVariant: string | undefined;
};

type CachedMessageProjection = {
  message: Kilo2Message;
  parentID: string;
  inputs: SessionProjectionInputs;
  assetKeys: readonly string[];
  assetURLs: readonly (string | undefined)[];
  unavailable: readonly boolean[];
  unresolved: boolean;
  incomplete: boolean;
  setsParentID: boolean;
  projected: SessionSnapshot['messages'][number] | undefined;
  createdAt: number;
  generation: number;
  retainedBytes: number;
};

type NewCachedMessageProjection = Omit<CachedMessageProjection, 'generation' | 'retainedBytes'>;

const projectionCache = new Map<string, Map<string, CachedMessageProjection>>();
let projectionCacheSize = 0;
let projectionCacheBytes = 0;
let projectionReadGeneration = 0;
let nextProjectionExpiryAt = Number.POSITIVE_INFINITY;

function isExpiredProjection(entry: CachedMessageProjection, now: number): boolean {
  return (
    entry.createdAt > now || now - entry.createdAt >= NATIVE_CONVERSATION_PROJECTION_CACHE_TTL_MS
  );
}

function estimateRetainedValueBytes(value: unknown): number {
  let bytes = 0;
  const seenObjects = new Set<object>();
  const seenStrings = new Set<string>();
  const addString = (text: string): void => {
    if (seenStrings.has(text)) return;
    seenStrings.add(text);
    bytes += text.length * 2 + 16;
  };
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const current = stack.pop();
    if (typeof current === 'string') {
      addString(current);
    } else if (typeof current === 'number') {
      bytes += 8;
    } else if (current === null || current === undefined || typeof current === 'boolean') {
      bytes += 4;
    } else if (typeof current === 'object') {
      // The projection reuses strings and objects from the native message, its
      // resolved asset state, and its display parts; charge each retained value once.
      const object = current as object;
      if (seenObjects.has(object)) continue;
      seenObjects.add(object);
      if (Array.isArray(current)) {
        const items: readonly unknown[] = current;
        bytes += 32 + items.length * 8;
        for (const item of items) stack.push(item);
      } else {
        const record = current as Record<string, unknown>;
        bytes += 32;
        const keys = Object.keys(record);
        for (const key of keys) {
          addString(key);
          stack.push(record[key]);
        }
      }
    }
  }
  return bytes;
}

function sessionProjectionInputs(session: Kilo2Session): SessionProjectionInputs {
  return {
    id: session.id,
    directory: session.location.directory,
    agent: session.agent,
    modelProviderID: session.model?.providerID,
    modelID: session.model?.id,
    modelVariant: session.model?.variant,
  };
}

function sameSessionProjectionInputs(
  left: SessionProjectionInputs,
  right: SessionProjectionInputs
): boolean {
  return (
    left.id === right.id &&
    left.directory === right.directory &&
    left.agent === right.agent &&
    left.modelProviderID === right.modelProviderID &&
    left.modelID === right.modelID &&
    left.modelVariant === right.modelVariant
  );
}

function snapshotAssetState(
  keys: readonly string[],
  assetURLs: Readonly<Record<string, string>> | undefined,
  unavailable: ReadonlySet<string> | undefined
): { assetURLs: (string | undefined)[]; unavailable: boolean[] } {
  const urls = new Array<string | undefined>(keys.length);
  const unavailableFlags = new Array<boolean>(keys.length);
  for (const [index, key] of keys.entries()) {
    urls[index] = assetURLs?.[key];
    unavailableFlags[index] = unavailable?.has(key) === true;
  }
  return { assetURLs: urls, unavailable: unavailableFlags };
}

function cachedProjectionMatches(
  entry: CachedMessageProjection,
  message: Kilo2Message,
  inputs: SessionProjectionInputs,
  assetURLs: Readonly<Record<string, string>> | undefined,
  unavailable: ReadonlySet<string> | undefined,
  now: number
): boolean {
  if (isExpiredProjection(entry, now)) return false;
  if (entry.message !== message) return false;
  if (!sameSessionProjectionInputs(entry.inputs, inputs)) return false;
  for (const [index, key] of entry.assetKeys.entries()) {
    if (assetURLs?.[key] !== entry.assetURLs[index]) return false;
    if ((unavailable?.has(key) === true) !== entry.unavailable[index]) return false;
  }
  return true;
}

function removeCachedProjection(
  sessionID: string,
  bucket: Map<string, CachedMessageProjection>,
  messageID: string
): void {
  const entry = bucket.get(messageID);
  if (!entry) return;
  bucket.delete(messageID);
  projectionCacheSize--;
  projectionCacheBytes -= entry.retainedBytes;
  if (bucket.size === 0) {
    projectionCache.delete(sessionID);
    if (projectionCacheSize === 0) nextProjectionExpiryAt = Number.POSITIVE_INFINITY;
  }
}

function deleteCachedProjection(sessionID: string, messageID: string): void {
  const bucket = projectionCache.get(sessionID);
  if (!bucket) return;
  removeCachedProjection(sessionID, bucket, messageID);
}

function pruneExpiredProjections(now: number): void {
  let earliest = Number.POSITIVE_INFINITY;
  for (const [sessionID, bucket] of projectionCache) {
    for (const [messageID, entry] of bucket) {
      if (isExpiredProjection(entry, now)) {
        removeCachedProjection(sessionID, bucket, messageID);
        continue;
      }
      const expiresAt = entry.createdAt + NATIVE_CONVERSATION_PROJECTION_CACHE_TTL_MS;
      if (expiresAt < earliest) earliest = expiresAt;
    }
  }
  nextProjectionExpiryAt = earliest;
}

function maybePruneExpiredProjections(now: number): void {
  if (now < nextProjectionExpiryAt) return;
  pruneExpiredProjections(now);
}

function evictInactiveCachedProjection(activeSessionID: string): boolean {
  // Prefer the oldest entry from an inactive session so the transcript being streamed
  // keeps its settled projections.
  for (const [sessionID, bucket] of projectionCache) {
    if (sessionID === activeSessionID || bucket.size === 0) continue;
    const oldest = bucket.keys().next().value;
    if (oldest === undefined) continue;
    removeCachedProjection(sessionID, bucket, oldest);
    return true;
  }
  return false;
}

function evictOldestActiveCachedProjection(
  sessionID: string,
  bucket: Map<string, CachedMessageProjection>,
  generation: number
): boolean {
  // A current-generation entry was already served in this pass, so evicting it cannot
  // cause a later miss in the same pass. Keep stale entries that this pass will still
  // reach rather than trading one future hit for a new entry.
  for (const [messageID, entry] of bucket) {
    if (entry.generation !== generation) continue;
    removeCachedProjection(sessionID, bucket, messageID);
    return true;
  }
  return false;
}

function evictForByteBudget(
  sessionID: string,
  bucket: Map<string, CachedMessageProjection>,
  generation: number,
  incomingBytes: number,
  requiredBytes: number,
  requiredCount: number
): boolean {
  const selected: [string, CachedMessageProjection][] = [];
  let freedBytes = 0;
  const select = (matches: (entry: CachedMessageProjection) => boolean): void => {
    for (const [messageID, entry] of bucket) {
      if (freedBytes >= requiredBytes && selected.length >= requiredCount) return;
      if (!matches(entry)) continue;
      selected.push([messageID, entry]);
      freedBytes += entry.retainedBytes;
    }
  };
  // Reclaim an oversized stale entry before it pins the smaller active working set.
  select(entry => entry.generation !== generation && entry.retainedBytes > incomingBytes * 2);
  // Entries the current pass already served are safe to evict without a later miss.
  select(entry => entry.generation === generation);
  // Fall back to any remaining stale entry when the served entries cannot make room.
  select(entry => entry.generation !== generation && entry.retainedBytes <= incomingBytes * 2);
  if (freedBytes < requiredBytes || selected.length < requiredCount) return false;
  // Gate admission on the total working set displaced rather than on each entry:
  // one huge message must not trade a cacheful of much smaller projections for
  // itself, while a modest entry may displace several smaller entries together.
  if (freedBytes * 4 < incomingBytes) return false;
  for (const [messageID] of selected) {
    removeCachedProjection(sessionID, bucket, messageID);
  }
  return true;
}

function ensureProjectionCacheRoom(
  sessionID: string,
  generation: number,
  incomingBytes: number
): boolean {
  while (
    projectionCacheSize >= NATIVE_CONVERSATION_PROJECTION_CACHE_MAX_ENTRIES ||
    projectionCacheBytes + incomingBytes > NATIVE_CONVERSATION_PROJECTION_CACHE_MAX_BYTES
  ) {
    if (evictInactiveCachedProjection(sessionID)) continue;
    const bucket = projectionCache.get(sessionID);
    if (!bucket || bucket.size === 0) return false;
    const requiredBytes =
      projectionCacheBytes + incomingBytes - NATIVE_CONVERSATION_PROJECTION_CACHE_MAX_BYTES;
    if (requiredBytes <= 0) {
      if (!evictOldestActiveCachedProjection(sessionID, bucket, generation)) return false;
      continue;
    }
    const requiredCount =
      projectionCacheSize - NATIVE_CONVERSATION_PROJECTION_CACHE_MAX_ENTRIES + 1;
    if (
      !evictForByteBudget(
        sessionID,
        bucket,
        generation,
        incomingBytes,
        requiredBytes,
        Math.max(requiredCount, 0)
      )
    )
      return false;
  }
  return true;
}

function storeCachedProjection(
  sessionID: string,
  messageID: string,
  entry: NewCachedMessageProjection,
  generation: number
): void {
  if (
    NATIVE_CONVERSATION_PROJECTION_CACHE_MAX_ENTRIES <= 0 ||
    NATIVE_CONVERSATION_PROJECTION_CACHE_MAX_BYTES <= 0
  )
    return;
  const retainedBytes = estimateRetainedValueBytes(entry);
  const existingBucket = projectionCache.get(sessionID);
  if (existingBucket?.has(messageID)) removeCachedProjection(sessionID, existingBucket, messageID);
  if (retainedBytes > NATIVE_CONVERSATION_PROJECTION_CACHE_MAX_BYTES) return;
  if (!ensureProjectionCacheRoom(sessionID, generation, retainedBytes)) return;
  let bucket = projectionCache.get(sessionID);
  if (!bucket) {
    bucket = new Map();
    projectionCache.set(sessionID, bucket);
  }
  bucket.set(messageID, { ...entry, generation, retainedBytes });
  projectionCacheSize++;
  projectionCacheBytes += retainedBytes;
  const expiresAt = entry.createdAt + NATIVE_CONVERSATION_PROJECTION_CACHE_TTL_MS;
  if (expiresAt < nextProjectionExpiryAt) nextProjectionExpiryAt = expiresAt;
}

function pruneSessionProjections(sessionID: string, generation: number): void {
  const bucket = projectionCache.get(sessionID);
  if (!bucket) return;
  for (const [messageID, entry] of bucket) {
    if (entry.generation === generation) continue;
    removeCachedProjection(sessionID, bucket, messageID);
  }
}

function readCachedProjection(
  sessionID: string,
  message: Kilo2Message,
  inputs: SessionProjectionInputs,
  assetURLs: Readonly<Record<string, string>> | undefined,
  unavailable: ReadonlySet<string> | undefined,
  now: number
): CachedMessageProjection | undefined {
  const existing = projectionCache.get(sessionID)?.get(message.id);
  if (!existing) return undefined;
  // The parent is assigned by earlier siblings later in the pass, so only the
  // parent-independent parts of the entry are validated here.
  if (cachedProjectionMatches(existing, message, inputs, assetURLs, unavailable, now))
    return existing;
  if (isExpiredProjection(existing, now)) deleteCachedProjection(sessionID, message.id);
  return undefined;
}

/** Drop cached native message projections for one session, or every session. */
export function invalidateNativeConversationCache(sessionID?: string): void {
  if (sessionID === undefined) {
    projectionCache.clear();
    projectionCacheSize = 0;
    projectionCacheBytes = 0;
    nextProjectionExpiryAt = Number.POSITIVE_INFINITY;
    return;
  }
  const bucket = projectionCache.get(sessionID);
  if (!bucket) return;
  for (const entry of bucket.values()) projectionCacheBytes -= entry.retainedBytes;
  projectionCacheSize -= bucket.size;
  projectionCache.delete(sessionID);
  if (projectionCacheSize === 0) nextProjectionExpiryAt = Number.POSITIVE_INFINITY;
}

type PendingClassification = {
  inspected: Kilo2InspectedMessage;
  unresolved: boolean;
  incomplete: boolean;
};

type ClassifiedMessage = CachedMessageProjection | PendingClassification;

function isPendingClassification(value: ClassifiedMessage): value is PendingClassification {
  return 'inspected' in value;
}

/** Shared native display boundary. It never opens a socket or owns replay/recovery. */
export function readNativeConversation(state: NativeSessionState): NativeConversation {
  const now = Date.now();
  const generation = ++projectionReadGeneration;
  maybePruneExpiredProjections(now);
  const unavailable = state.unavailableAssetKeys?.length
    ? new Set(state.unavailableAssetKeys)
    : undefined;
  const session = state.session && withDisplayLocation(state.session);
  const inputs = session ? sessionProjectionInputs(session) : undefined;
  const cacheSessionID = session?.id;
  const options = { assetURLs: state.assetURLs, unavailable };
  const last = state.messages.at(-1)?.message;
  const incompleteItemIDs: string[] = [];
  // A reference a later snapshot can still authorize withholds the message and is a
  // recovery gap. A reference content storage was expected to provide only withholds its
  // own file part: the message displays and its id stays reported, so the omission is
  // never silent. An absolute `http(s)` reference is never fetched on purpose, so it is
  // withheld from the display without being reported as missing content, unless the
  // snapshot declared that key unavailable.
  const blockedIDs = new Set<string>();
  const incompleteReferencedIDs: string[] = [];
  const classifications: ClassifiedMessage[] = [];
  // Classify every complete message before projecting any, so a message ID repeated
  // beside an unresolved sibling withholds both entries.
  for (const item of state.messages) {
    const nativeMessage = item.message;
    if (item.incomplete) {
      incompleteItemIDs.push(nativeMessage.id);
      continue;
    }
    const cached =
      cacheSessionID !== undefined && inputs
        ? readCachedProjection(
            cacheSessionID,
            nativeMessage,
            inputs,
            state.assetURLs,
            unavailable,
            now
          )
        : undefined;
    let unresolved: boolean;
    let incomplete: boolean;
    if (cached) {
      classifications.push(cached);
      unresolved = cached.unresolved;
      incomplete = cached.incomplete;
    } else {
      const inspected = inspectKilo2Message(nativeMessage);
      const classification = classifyKilo2Assets(
        inspected.references,
        state.assetURLs,
        unavailable
      );
      classifications.push({
        inspected,
        unresolved: classification.unresolved,
        incomplete: classification.incomplete,
      });
      unresolved = classification.unresolved;
      incomplete = classification.incomplete;
    }
    if (unresolved) blockedIDs.add(nativeMessage.id);
    if (incomplete) incompleteReferencedIDs.push(nativeMessage.id);
  }

  const messages: SessionSnapshot['messages'] = [];
  let projectionError: string | undefined;
  let projectionFailed = false;
  let parentID = '';
  if (session && inputs && cacheSessionID !== undefined) {
    let classificationIndex = 0;
    for (const item of state.messages) {
      const nativeMessage = item.message;
      if (item.incomplete) continue;
      const recorded = classifications[classificationIndex++];
      let recordedCached: CachedMessageProjection | undefined;
      let inspected: Kilo2InspectedMessage | undefined;
      let unresolved: boolean;
      let incomplete: boolean;
      if (isPendingClassification(recorded)) {
        inspected = recorded.inspected;
        unresolved = recorded.unresolved;
        incomplete = recorded.incomplete;
      } else {
        recordedCached = recorded;
        unresolved = recorded.unresolved;
        incomplete = recorded.incomplete;
      }
      // The pass-1 lookup already validated message identity, session inputs, expiry
      // and asset keys; only the sibling-assigned parent can still differ.
      const cached =
        recordedCached !== undefined &&
        (recordedCached.unresolved || recordedCached.parentID === parentID)
          ? recordedCached
          : undefined;
      if (blockedIDs.has(nativeMessage.id)) {
        if (cached) {
          cached.generation = generation;
        } else if (unresolved && inspected) {
          const assetState = snapshotAssetState(inspected.assetKeys, state.assetURLs, unavailable);
          storeCachedProjection(
            cacheSessionID,
            nativeMessage.id,
            {
              message: nativeMessage,
              parentID,
              inputs,
              assetKeys: inspected.assetKeys,
              assetURLs: assetState.assetURLs,
              unavailable: assetState.unavailable,
              unresolved: true,
              incomplete,
              setsParentID: false,
              projected: undefined,
              createdAt: now,
            },
            generation
          );
        }
        continue;
      }
      if (cached) {
        if (cached.projected) {
          messages.push(cached.projected);
          if (cached.setsParentID) parentID = nativeMessage.id;
        }
        cached.generation = generation;
        continue;
      }
      const messageParentID = parentID;
      if (!inspected) inspected = inspectKilo2Message(nativeMessage);
      try {
        const projected = projectKilo2MessagePrepared(
          session,
          nativeMessage,
          messageParentID,
          options,
          inspected
        );
        const setsParentID = projected.message?.info.role === 'user';
        if (projected.message) messages.push(projected.message);
        parentID = projected.nextParentID;
        const assetState = snapshotAssetState(inspected.assetKeys, state.assetURLs, unavailable);
        storeCachedProjection(
          cacheSessionID,
          nativeMessage.id,
          {
            message: nativeMessage,
            parentID: messageParentID,
            inputs,
            assetKeys: inspected.assetKeys,
            assetURLs: assetState.assetURLs,
            unavailable: assetState.unavailable,
            unresolved: false,
            incomplete,
            setsParentID,
            projected: projected.message,
            createdAt: now,
          },
          generation
        );
      } catch (error) {
        projectionFailed = true;
        projectionError =
          error instanceof Error ? error.message : 'Native transcript projection failed.';
        messages.length = 0;
        break;
      }
    }
    if (!projectionFailed) pruneSessionProjections(cacheSessionID, generation);
  }

  const incompleteMessageIDs = [
    ...new Set([
      ...incompleteItemIDs,
      ...(state.pendingSnapshotMessageIDs ?? []),
      ...blockedIDs,
      ...incompleteReferencedIDs,
    ]),
  ];
  if (projectionFailed) {
    const seen = new Set(incompleteMessageIDs);
    for (const item of state.messages) {
      if (item.incomplete) continue;
      const id = item.message.id;
      if (!seen.has(id)) {
        seen.add(id);
        incompleteMessageIDs.push(id);
      }
    }
  }
  const recoveryGaps = new Set([
    ...incompleteItemIDs,
    ...(state.pendingSnapshotMessageIDs ?? []),
    ...(projectionFailed ? [] : blockedIDs),
  ]).size;
  return {
    source: { version: 'v2' as const, runtime: 'native' as const },
    // Keep the exact canonical values available to details, usage and export consumers.
    session: state.session,
    nativeMessages: state.messages,
    messages,
    incompleteMessageIDs,
    recoveryGaps,
    pending: state.pending,
    // A disconnected pre-snapshot window still shows progress, not a blank screen.
    loading: !session && !state.snapshot && !state.error,
    // Only real failures: a missing transcript part is a recovery gap, not an error.
    error:
      state.error ??
      projectionError ??
      (!session && state.snapshot
        ? 'The native snapshot has no session metadata.'
        : last?.type === 'idle' && last.error
          ? last.error.message
          : undefined),
  };
}
