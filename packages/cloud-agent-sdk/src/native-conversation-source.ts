import { z } from 'zod';
import type { Kilo2Message, Kilo2Session } from '@kilocode/session-ingest-contracts';
import {
  classifyKilo2FileReferences,
  parseKilo2FileReferences,
  projectSingleKilo2Message,
  type Kilo2AssetDependency,
  type Kilo2FileReference,
  type ProjectedKilo2Message,
} from './kilo2-source-messages';
import type { NativeEvent, NativeSessionState } from './native-sync';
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
  if (event.type === 'remote.state') {
    const wrapper = recordSchema.safeParse(event.body);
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
  if (
    event.type !== 'permission.asked' &&
    event.type !== 'permission.replied' &&
    event.type !== 'form.created' &&
    event.type !== 'form.replied' &&
    event.type !== 'form.cancelled'
  )
    return pending;
  const wrapper = recordSchema.safeParse(event.body);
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

const NATIVE_CONVERSATION_PROJECTION_CACHE_TTL_MS = 60_000;
const NATIVE_CONVERSATION_PROJECTION_CACHE_MAX_SESSIONS = 64;

type CachedMessageProjection = {
  references: Kilo2FileReference[];
  dependencies: Kilo2AssetDependency[];
  unresolved: boolean;
  incomplete: boolean;
  expiresAt: number;
  hasProjection: boolean;
  projected: ProjectedKilo2Message | undefined;
  projectedSessionID: string;
  projectedDirectory: string;
  projectedAgent: string | undefined;
  projectedModelProviderID: string | undefined;
  projectedModelID: string | undefined;
  projectedModelVariant: string | undefined;
  projectedParentID: string;
};

type SessionProjectionCache = {
  /** Weak keys discard replaced streaming messages once no state references them. */
  entries: WeakMap<Kilo2Message, CachedMessageProjection>;
  lastAccess: number;
};

/**
 * Per-session message projections keyed by immutable `Kilo2Message` identity. Weak keys
 * bound memory to live messages, sessions are bounded and expire on a fixed TTL, and each
 * session can be dropped independently without affecting shared messages in other sessions.
 */
const sessionMessageProjectionCaches = new Map<string | undefined, SessionProjectionCache>();

const NATIVE_CONVERSATION_UNAVAILABLE_CACHE_MAX_KEYS = 1024;

type UnavailableAssetCache = {
  entries: string[];
  set: ReadonlySet<string>;
  expiresAt: number;
};

/** Single bounded entry for the snapshot's unavailable asset keys across streamed frames. */
let unavailableAssetCache: UnavailableAssetCache | undefined;

/** Drop cached message projections, optionally only those read for one session. */
export function clearNativeConversationProjectionCache(sessionID?: string): void {
  unavailableAssetCache = undefined;
  if (sessionID === undefined) {
    sessionMessageProjectionCaches.clear();
    return;
  }
  sessionMessageProjectionCaches.delete(sessionID);
}

function unavailableAssetSet(
  keys: readonly string[] | undefined,
  now: number
): ReadonlySet<string> | undefined {
  if (keys === undefined || keys.length === 0) {
    unavailableAssetCache = undefined;
    return undefined;
  }
  const cached = unavailableAssetCache;
  if (cached !== undefined && now < cached.expiresAt && cached.entries.length === keys.length) {
    let matches = true;
    for (let index = 0; index < keys.length; index += 1) {
      if (cached.entries[index] !== keys[index]) {
        matches = false;
        break;
      }
    }
    if (matches) return cached.set;
  }
  const set = new Set(keys);
  if (keys.length <= NATIVE_CONVERSATION_UNAVAILABLE_CACHE_MAX_KEYS) {
    unavailableAssetCache = {
      entries: keys.slice(),
      // Reuse only while the key array still contains exactly these entries.
      set,
      expiresAt: now + NATIVE_CONVERSATION_PROJECTION_CACHE_TTL_MS,
    };
  } else {
    unavailableAssetCache = undefined;
  }
  return set;
}

function sweepExpiredSessionProjectionCaches(now: number): void {
  // Map insertion order is LRU order, so the oldest entries expire first.
  for (const [sessionID, cache] of sessionMessageProjectionCaches) {
    if (now - cache.lastAccess < NATIVE_CONVERSATION_PROJECTION_CACHE_TTL_MS) break;
    sessionMessageProjectionCaches.delete(sessionID);
  }
}

function messageProjectionCacheForSession(
  sessionID: string | undefined,
  now: number
): WeakMap<Kilo2Message, CachedMessageProjection> {
  sweepExpiredSessionProjectionCaches(now);
  let cache = sessionMessageProjectionCaches.get(sessionID);
  if (cache) {
    // Refresh insertion order so eviction drops the least recently used session.
    sessionMessageProjectionCaches.delete(sessionID);
  } else {
    cache = { entries: new WeakMap<Kilo2Message, CachedMessageProjection>(), lastAccess: now };
  }
  cache.lastAccess = now;
  sessionMessageProjectionCaches.set(sessionID, cache);
  while (sessionMessageProjectionCaches.size > NATIVE_CONVERSATION_PROJECTION_CACHE_MAX_SESSIONS) {
    const oldest = sessionMessageProjectionCaches.keys().next();
    if (oldest.done) break;
    sessionMessageProjectionCaches.delete(oldest.value);
  }
  return cache.entries;
}

function refreshCachedAssetState(
  entry: CachedMessageProjection,
  assetURLs: Readonly<Record<string, string>> | undefined,
  unavailable: ReadonlySet<string> | undefined
): void {
  const classification = classifyKilo2FileReferences(entry.references, assetURLs, unavailable);
  entry.dependencies = classification.dependencies;
  entry.unresolved = classification.unresolved;
  entry.incomplete = classification.incomplete;
  // The cached display embeds resolved asset URLs, so any resolution change invalidates it.
  entry.hasProjection = false;
  entry.projected = undefined;
}

function assetDependenciesMatch(
  entry: CachedMessageProjection,
  assetURLs: Readonly<Record<string, string>> | undefined,
  unavailable: ReadonlySet<string> | undefined
): boolean {
  for (const dependency of entry.dependencies) {
    if (assetURLs?.[dependency.key] !== dependency.resolvedURL) return false;
    if ((unavailable?.has(dependency.key) === true) !== dependency.unavailable) return false;
  }
  return true;
}

function readCachedMessageProjection(
  cache: WeakMap<Kilo2Message, CachedMessageProjection>,
  message: Kilo2Message,
  assetURLs: Readonly<Record<string, string>> | undefined,
  unavailable: ReadonlySet<string> | undefined,
  now: number
): CachedMessageProjection {
  let entry = cache.get(message);
  if (entry && now >= entry.expiresAt) {
    cache.delete(message);
    entry = undefined;
  }
  if (entry) {
    if (!assetDependenciesMatch(entry, assetURLs, unavailable))
      refreshCachedAssetState(entry, assetURLs, unavailable);
  } else {
    const references = parseKilo2FileReferences(message);
    const classification = classifyKilo2FileReferences(references, assetURLs, unavailable);
    entry = {
      references,
      dependencies: classification.dependencies,
      unresolved: classification.unresolved,
      incomplete: classification.incomplete,
      expiresAt: now + NATIVE_CONVERSATION_PROJECTION_CACHE_TTL_MS,
      hasProjection: false,
      projected: undefined,
      projectedSessionID: '',
      projectedDirectory: '',
      projectedAgent: undefined,
      projectedModelProviderID: undefined,
      projectedModelID: undefined,
      projectedModelVariant: undefined,
      projectedParentID: '',
    };
    cache.set(message, entry);
  }
  return entry;
}

function projectCachedMessage(
  entry: CachedMessageProjection,
  message: Kilo2Message,
  session: Kilo2Session,
  parentID: string,
  assetURLs: Readonly<Record<string, string>> | undefined,
  unavailable: ReadonlySet<string> | undefined
): ProjectedKilo2Message | undefined {
  const sessionMatches =
    entry.hasProjection &&
    entry.projectedSessionID === session.id &&
    entry.projectedDirectory === session.location.directory &&
    entry.projectedAgent === session.agent &&
    entry.projectedModelProviderID === session.model?.providerID &&
    entry.projectedModelID === session.model?.id &&
    entry.projectedModelVariant === session.model?.variant;
  const parentMatches =
    entry.projected?.info.role !== 'assistant' || entry.projectedParentID === parentID;
  if (!sessionMatches || !parentMatches) {
    const projected = projectSingleKilo2Message(
      session,
      message,
      parentID,
      { assetURLs, unavailable },
      entry.references
    );
    entry.hasProjection = true;
    entry.projected = projected;
    entry.projectedSessionID = session.id;
    entry.projectedDirectory = session.location.directory;
    entry.projectedAgent = session.agent;
    entry.projectedModelProviderID = session.model?.providerID;
    entry.projectedModelID = session.model?.id;
    entry.projectedModelVariant = session.model?.variant;
    entry.projectedParentID = parentID;
  }
  return entry.projected;
}

/** Shared native display boundary. It never opens a socket or owns replay/recovery. */
export function readNativeConversation(state: NativeSessionState): NativeConversation {
  const session = state.session && withDisplayLocation(state.session);
  const now = Date.now();
  const unavailable = unavailableAssetSet(state.unavailableAssetKeys, now);
  const projectionCache = messageProjectionCacheForSession(session?.id, now);
  let incompleteIDs: string[] | undefined;
  let blockedMessageIDs: string[] | undefined;
  let incompleteReferencedIDs: string[] | undefined;
  let messages: SessionSnapshot['messages'] = [];
  let projectionError: string | undefined;
  let parentID = '';
  for (const item of state.messages) {
    if (item.incomplete) {
      (incompleteIDs ??= []).push(item.message.id);
      continue;
    }
    // A reference a later snapshot can still authorize withholds the message and is a
    // recovery gap. A reference content storage was expected to provide only withholds its
    // own file part: the message displays and its id stays reported, so the omission is
    // never silent. An absolute `http(s)` reference is never fetched on purpose, so it is
    // withheld from the display without being reported as missing content, unless the
    // snapshot declared that key unavailable.
    const entry = readCachedMessageProjection(
      projectionCache,
      item.message,
      state.assetURLs,
      unavailable,
      now
    );
    if (entry.unresolved) {
      (blockedMessageIDs ??= []).push(item.message.id);
      if (entry.incomplete) (incompleteReferencedIDs ??= []).push(item.message.id);
      continue;
    }
    if (entry.incomplete) (incompleteReferencedIDs ??= []).push(item.message.id);
    if (!session || projectionError !== undefined) continue;
    try {
      const projected = projectCachedMessage(
        entry,
        item.message,
        session,
        parentID,
        state.assetURLs,
        unavailable
      );
      if (projected === undefined) continue;
      messages.push(projected);
      if (projected.info.role === 'user') parentID = projected.info.id;
    } catch (error) {
      projectionError =
        error instanceof Error ? error.message : 'Native transcript projection failed.';
      messages = [];
    }
  }
  const pendingIDs = state.pendingSnapshotMessageIDs;
  const hasPendingIDs = pendingIDs !== undefined && pendingIDs.length > 0;
  const incompleteMessageIDs: string[] = [];
  let recoveryGaps = 0;
  if (
    incompleteIDs !== undefined ||
    hasPendingIDs ||
    blockedMessageIDs !== undefined ||
    incompleteReferencedIDs !== undefined ||
    projectionError !== undefined
  ) {
    const seen = new Set<string>();
    if (incompleteIDs !== undefined) {
      for (const id of incompleteIDs) {
        if (seen.has(id)) continue;
        seen.add(id);
        incompleteMessageIDs.push(id);
      }
    }
    if (pendingIDs !== undefined && pendingIDs.length > 0) {
      for (const id of pendingIDs) {
        if (seen.has(id)) continue;
        seen.add(id);
        incompleteMessageIDs.push(id);
      }
    }
    // A projection failure charges only genuinely incomplete identities as gaps.
    if (projectionError !== undefined) recoveryGaps = seen.size;
    if (blockedMessageIDs !== undefined) {
      for (const id of blockedMessageIDs) {
        if (seen.has(id)) continue;
        seen.add(id);
        incompleteMessageIDs.push(id);
      }
    }
    if (projectionError === undefined) recoveryGaps = seen.size;
    if (incompleteReferencedIDs !== undefined) {
      for (const id of incompleteReferencedIDs) {
        if (seen.has(id)) continue;
        seen.add(id);
        incompleteMessageIDs.push(id);
      }
    }
    if (projectionError !== undefined) {
      for (const item of state.messages) {
        if (item.incomplete) continue;
        const id = item.message.id;
        if (seen.has(id)) continue;
        seen.add(id);
        incompleteMessageIDs.push(id);
      }
    }
  }
  const last = state.messages.at(-1)?.message;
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
