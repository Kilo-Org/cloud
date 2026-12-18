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
    entry.createdAt > now ||
    now - entry.createdAt >= NATIVE_CONVERSATION_PROJECTION_CACHE_TTL_MS
  );
}

function estimateRetainedValueBytes(value: unknown): number {
  let bytes = 0;
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const current = stack.pop();
    if (typeof current === 'string') {
      bytes += current.length * 2 + 16;
    } else if (typeof current === 'number') {
      bytes += 8;
    } else if (current === null || current === undefined || typeof current === 'boolean') {
      bytes += 4;
    } else if (Array.isArray(current)) {
      const items: readonly unknown[] = current;
      bytes += 32 + items.length * 8;
      for (const item of items) stack.push(item);
    } else if (typeof current === 'object') {
      const record = current as Record<string, unknown>;
      bytes += 32;
      const keys = Object.keys(record);
      for (const key of keys) {
        bytes += key.length * 2 + 16;
        stack.push(record[key]);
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
  parentID: string | undefined,
  inputs: SessionProjectionInputs,
  assetURLs: Readonly<Record<string, string>> | undefined,
  unavailable: ReadonlySet<string> | undefined,
  now: number
): boolean {
  if (isExpiredProjection(entry, now)) return false;
  if (entry.message !== message) return false;
  // An unresolved entry retains no projection, so classification does not depend on
  // the parent its siblings assigned; every other entry is parent-sensitive.
  if (parentID !== undefined && !entry.unresolved && entry.parentID !== parentID) return false;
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

function evictCachedProjection(activeSessionID: string, generation: number): boolean {
  // Prefer the oldest entry from an inactive session so the transcript being streamed
  // keeps its settled projections.
  for (const [sessionID, bucket] of projectionCache) {
    if (sessionID === activeSessionID || bucket.size === 0) continue;
    const oldest = bucket.keys().next().value;
    if (oldest === undefined) continue;
    removeCachedProjection(sessionID, bucket, oldest);
    return true;
  }
  const bucket = projectionCache.get(activeSessionID);
  if (!bucket) return false;
  // Only an entry the current pass already served is safe to evict; evicting a later
  // message would make every repeated pass miss the whole transcript again.
  for (const [messageID, entry] of bucket) {
    if (entry.generation !== generation) continue;
    removeCachedProjection(activeSessionID, bucket, messageID);
    return true;
  }
  return false;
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
  if (existingBucket?.has(messageID))
    removeCachedProjection(sessionID, existingBucket, messageID);
  if (retainedBytes > NATIVE_CONVERSATION_PROJECTION_CACHE_MAX_BYTES) return;
  while (
    projectionCacheSize >= NATIVE_CONVERSATION_PROJECTION_CACHE_MAX_ENTRIES ||
    projectionCacheBytes + retainedBytes > NATIVE_CONVERSATION_PROJECTION_CACHE_MAX_BYTES
  ) {
    if (!evictCachedProjection(sessionID, generation)) return;
  }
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
  parentID: string | undefined,
  inputs: SessionProjectionInputs,
  assetURLs: Readonly<Record<string, string>> | undefined,
  unavailable: ReadonlySet<string> | undefined,
  now: number
): CachedMessageProjection | undefined {
  const existing = projectionCache.get(sessionID)?.get(message.id);
  if (!existing) return undefined;
  if (
    cachedProjectionMatches(
      existing,
      message,
      parentID,
      inputs,
      assetURLs,
      unavailable,
      now
    )
  )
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
  const pendingByMessage = new Map<Kilo2Message, PendingClassification>();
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
            undefined,
            inputs,
            state.assetURLs,
            unavailable,
            now
          )
        : undefined;
    let unresolved: boolean;
    let incomplete: boolean;
    if (cached) {
      unresolved = cached.unresolved;
      incomplete = cached.incomplete;
    } else {
      const inspected = inspectKilo2Message(nativeMessage);
      const classification = classifyKilo2Assets(
        inspected.references,
        state.assetURLs,
        unavailable
      );
      pendingByMessage.set(nativeMessage, {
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
    for (const item of state.messages) {
      const nativeMessage = item.message;
      if (item.incomplete) continue;
      const cached = readCachedProjection(
        cacheSessionID,
        nativeMessage,
        parentID,
        inputs,
        state.assetURLs,
        unavailable,
        now
      );
      const pending = pendingByMessage.get(nativeMessage);
      let inspected = pending?.inspected;
      let unresolved = cached ? cached.unresolved : (pending?.unresolved ?? false);
      let incomplete = cached ? cached.incomplete : (pending?.incomplete ?? false);
      if (!cached && !pending) {
        if (!inspected) inspected = inspectKilo2Message(nativeMessage);
        const classification = classifyKilo2Assets(
          inspected.references,
          state.assetURLs,
          unavailable
        );
        unresolved = classification.unresolved;
        incomplete = classification.incomplete;
      }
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
