import { z } from 'zod';
import {
  kilo2MessageSchema,
  kilo2SessionSchema,
  type Kilo2Message,
  type Kilo2Session,
} from '@kilocode/session-ingest-contracts';
import {
  hasUnresolvedKilo2Assets,
  hasIncompleteKilo2Assets,
  kilo2AssetKey,
  parseKilo2FileReferences,
  readKilo2FileReferences,
  readKilo2Messages,
  type Kilo2FileReference,
} from './kilo2-source-messages';
import {
  NATIVE_SNAPSHOT_ASSET_MAX_BYTES,
  NATIVE_SNAPSHOT_ASSET_MAX_COUNT,
  NATIVE_SYNC_REQUEST_DEADLINE_MS,
} from './limits';
import type { NativeSnapshotBlob, NativeSnapshotBlobCache } from './native-snapshot-blobs';
import type { SessionSnapshot } from './types';

// The intersection merges validated contract fields with the full JSON tree,
// retaining nested metadata stripped from the display-facing contract schema.
const nativeJsonObjectSchema = z.record(z.string(), z.json());
// Sync deliberately excludes local location/project bindings. Origin is display-only.
const portableSessionSchema = kilo2SessionSchema
  .omit({ location: true })
  .extend({
    origin: z.object({ directory: z.string() }).passthrough(),
  })
  .passthrough();
export const nativeSnapshotSessionSchema = z.intersection(
  portableSessionSchema,
  nativeJsonObjectSchema
);
export type NativeSnapshotSession = z.infer<typeof nativeSnapshotSessionSchema>;

/** Build the display session; the local location comes from the portable origin. */
export function withDisplayLocation(session: NativeSnapshotSession): Kilo2Session {
  return {
    ...session,
    // This path labels the transcript. It is not a runtime root or filesystem grant.
    location: { directory: session.origin.directory },
  };
}

const positionSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const idSchema = z
  .string()
  .min(1)
  .max(256)
  .refine(value => {
    for (let index = 0; index < value.length; index++) {
      const code = value.charCodeAt(index);
      if (code < 32 || code === 127) return false;
    }
    return true;
  }, 'Entity IDs must not contain control characters');
const blobRefSchema = z.strictObject({
  hash: z.string().regex(/^[0-9a-f]{64}$/),
  bytes: z
    .number()
    .int()
    .min(0)
    .max(8 * 1024 * 1024),
});
const sessionIDSchema = idSchema.min(3).startsWith('ses');
const kindSchema = z.enum([
  'session',
  'message',
  'message-part',
  'inbox',
  'instruction-entry',
  'instruction-state',
  'instruction-blob',
  'asset',
]);
const entityHeader = { kind: kindSchema, id: idSchema, revision: positionSchema };
const entitySchema = z.union([
  z.strictObject({ ...entityHeader, value: z.json() }),
  z.strictObject({
    ...entityHeader,
    blob: blobRefSchema,
  }),
]);
const stateSchema = z.discriminatedUnion('deleted', [
  z.object({
    version: z.literal(1),
    sessionID: sessionIDSchema,
    deleted: z.literal(false),
    position: positionSchema,
    revision: positionSchema,
  }),
  z.object({ version: z.literal(1), sessionID: sessionIDSchema, deleted: z.literal(true) }),
]);
const pageSchema = z.strictObject({
  version: z.literal(1),
  sessionID: sessionIDSchema,
  revision: positionSchema,
  position: positionSchema,
  entities: z.array(entitySchema).max(100),
  next: z.string().min(1).max(4096).nullable(),
});
const partsSchema = z.strictObject({ count: positionSchema, through: positionSchema });
const partSchema = z.strictObject({
  messageID: idSchema,
  ordinal: positionSchema,
  position: positionSchema,
  // Resolved entity values are validated JSON at their boundary, so the part
  // only needs to be an object here; the contract schema validates its shape.
  part: z.custom<Record<string, unknown>>(value => record(value)),
});
const assetMappingSchema = z
  .object({
    entity: z.strictObject({ kind: z.enum(['message', 'message-part']), id: idSchema }),
    pointer: z.string().min(1),
    reference: z.string().min(1),
    blob: blobRefSchema,
    mime: z.string().optional(),
  })
  .passthrough();

type Request = (path: string, init?: RequestInit) => Promise<unknown>;
/** Read at most the authorized blob size, canceling the response on overflow. */
export type NativeAssetReader = (
  path: string,
  advertisedBytes: number,
  init?: RequestInit
) => Promise<ArrayBuffer>;
type ResolvedEntity = { entity: NativeEntity; value: unknown };

/** Portable wire entities; blob references remain available to callers. */
export type NativeEntity = z.infer<typeof entitySchema>;

/** A full native value plus sync-specific ordering and reconstruction integrity. */
export type NativeSnapshotMessage = {
  message: Kilo2Message;
  seq: number;
  /** Source ordinals aligned with reconstructed content, not display part IDs. */
  partOrdinals?: number[];
  incomplete?: boolean;
};

export type NativeSnapshot = {
  position: number;
  revision: number;
  /** Absent when no native session entity has been uploaded yet. */
  session?: NativeSnapshotSession;
  messages: NativeSnapshotMessage[];
  entities: NativeEntity[];
  /** Resolved authorized bytes, keyed by kilo2AssetKey(display ID, native URI, MIME). */
  assetURLs?: Record<string, string>;
  /**
   * Keys no authorization can bind, in kilo2AssetKey form. The producer stores a message
   * and its asset mappings together, so these attachments never resolve; readers report
   * them instead of failing the transcript or waiting for a later snapshot.
   */
  unavailableAssetKeys?: string[];
};

export type NativeSnapshotProjection = {
  session: Kilo2Session;
  position: number;
  revision: number;
  messages: SessionSnapshot['messages'];
  /** Never treat an omitted, unreconstructed message as a complete empty answer. */
  incompleteMessageIDs: string[];
};

/** Project only complete canonical values; live replay/recovery remains transport-owned. */
export function projectNativeSnapshot(snapshot: NativeSnapshot): NativeSnapshotProjection {
  if (!snapshot.session) {
    throw Object.assign(new Error('The native snapshot has no session metadata'), {
      code: 'session_metadata_missing',
    });
  }
  const session = withDisplayLocation(snapshot.session);
  const unavailable = new Set(snapshot.unavailableAssetKeys ?? []);
  const messages: Kilo2Message[] = [];
  const referencesByMessage = new Map<Kilo2Message, readonly Kilo2FileReference[]>();
  const incompleteMessageIDs: string[] = [];
  for (const item of snapshot.messages) {
    if (item.incomplete) {
      incompleteMessageIDs.push(item.message.id);
      continue;
    }
    const references = parseKilo2FileReferences(item.message);
    referencesByMessage.set(item.message, references);
    // A reference a later snapshot can still authorize withholds the message: this reader
    // has no retry, so it reports the message instead of showing it half-authorized.
    if (hasUnresolvedKilo2Assets(item.message, snapshot.assetURLs, unavailable, references)) {
      incompleteMessageIDs.push(item.message.id);
      continue;
    }
    // A message whose attachment content storage was expected to provide still displays its
    // text, reasoning and tool output; its withheld attachment is reported, never hidden.
    // An absolute `http(s)` reference is never fetched on purpose, so it is not reported
    // unless the snapshot declared its key unavailable.
    if (hasIncompleteKilo2Assets(item.message, snapshot.assetURLs, unavailable, references))
      incompleteMessageIDs.push(item.message.id);
    messages.push(item.message);
  }
  return {
    session,
    position: snapshot.position,
    revision: snapshot.revision,
    messages: readKilo2Messages(
      session,
      messages,
      {
        assetURLs: snapshot.assetURLs,
        unavailable,
      },
      referencesByMessage
    ),
    incompleteMessageIDs,
  };
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!record(value)) return false;
  // Match Zod's cross-realm plain-object check so objects decoded in another
  // realm (such as a Response body) remain valid JSON records. Inspect the
  // prototype rather than the value's own properties so a shadowed
  // `constructor` cannot make a non-plain object pass.
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype === null) return true;
  if (!record(prototype)) return false;
  const ctor: unknown = Object.getOwnPropertyDescriptor(prototype, 'constructor')?.value;
  return (
    typeof ctor === 'function' &&
    Object.getOwnPropertyDescriptor(ctor, 'name')?.value === 'Object' &&
    Function.prototype.toString.call(ctor) === Function.prototype.toString.call(Object)
  );
}

/** Check that `value` is a JSON tree without cloning any of it. */
function isJsonValue(value: unknown): boolean {
  const active = new WeakSet<object>();
  const check = (candidate: unknown): boolean => {
    if (candidate === null) return true;
    if (typeof candidate === 'string' || typeof candidate === 'boolean') return true;
    if (typeof candidate === 'number') return Number.isFinite(candidate);
    if (typeof candidate !== 'object') return false;
    if (active.has(candidate)) return false;
    active.add(candidate);
    try {
      if (Array.isArray(candidate)) {
        for (let index = 0; index < candidate.length; index++) {
          if (!Object.hasOwn(candidate, index) || !check(candidate[index])) return false;
        }
        return true;
      }
      if (!isPlainRecord(candidate)) return false;
      for (const key of Object.keys(candidate)) {
        if (!check(candidate[key])) return false;
      }
      return true;
    } finally {
      active.delete(candidate);
    }
  };
  return check(value);
}

const jsonValueSchema = z.custom<unknown>(isJsonValue, { message: 'Expected a valid JSON value' });

type NativeMergeResult = { valid: true; value: unknown } | { valid: false };

/**
 * Match Zod's intersection merge of a contract-parsed value with its full
 * native JSON source, returning the source unchanged whenever the merge cannot
 * change it. This preserves stripped nested metadata and transformed values
 * without cloning the validated tree.
 */
function setOwn(target: Record<string, unknown>, key: string, value: unknown): void {
  // JSON objects may carry an own `__proto__` property; bracket assignment
  // would invoke the prototype setter instead of defining that data property.
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function mergeNativeJson(contract: unknown, source: unknown): NativeMergeResult {
  if (contract === source) return { valid: true, value: source };
  if (isPlainRecord(contract) && isPlainRecord(source)) {
    const contractKeys = Object.keys(contract);
    let merged: Record<string, unknown> | undefined;
    for (let index = 0; index < contractKeys.length; index++) {
      const key = contractKeys[index];
      if (key === undefined) continue;
      const hasSource = Object.hasOwn(source, key);
      let childValue: unknown;
      if (hasSource) {
        const child = mergeNativeJson(contract[key], source[key]);
        if (!child.valid) return child;
        childValue = child.value;
        if (merged === undefined && childValue === source[key]) continue;
      } else {
        childValue = contract[key];
      }
      if (merged === undefined) {
        merged = {};
        for (let prior = 0; prior < index; prior++) {
          const priorKey = contractKeys[prior];
          if (priorKey !== undefined) setOwn(merged, priorKey, source[priorKey]);
        }
      }
      setOwn(merged, key, childValue);
    }
    if (merged === undefined) return { valid: true, value: source };
    for (const key of Object.keys(source)) {
      if (!Object.hasOwn(contract, key)) setOwn(merged, key, source[key]);
    }
    return { valid: true, value: merged };
  }
  if (Array.isArray(contract) && Array.isArray(source)) {
    if (contract.length !== source.length) return { valid: false };
    let merged: unknown[] | undefined;
    for (let index = 0; index < contract.length; index++) {
      const child = mergeNativeJson(contract[index], source[index]);
      if (!child.valid) return child;
      if (merged === undefined) {
        if (child.value === source[index]) continue;
        merged = source.slice(0, index);
      }
      merged[index] = child.value;
    }
    return { valid: true, value: merged ?? source };
  }
  return { valid: false };
}

function tryParseNativeMessage(value: unknown): Kilo2Message | undefined {
  const parsed = kilo2MessageSchema.safeParse(value);
  if (!parsed.success) return undefined;
  const merged = mergeNativeJson(parsed.data, value);
  return merged.valid ? (merged.value as Kilo2Message) : undefined;
}

function parseNativeMessage(value: unknown): Kilo2Message {
  const parsed = kilo2MessageSchema.safeParse(value);
  if (!parsed.success) throw parsed.error;
  const merged = mergeNativeJson(parsed.data, value);
  if (!merged.valid) throw new Error('Native message failed contract validation');
  return merged.value as Kilo2Message;
}

function parseMessageEnvelope(value: unknown): {
  seq: number;
  message: Kilo2Message;
  parts: unknown;
} {
  if (!record(value)) throw new Error('Native snapshot message envelope must be an object');
  return {
    seq: positionSchema.parse(value['seq']),
    message: parseNativeMessage(value['message']),
    parts: Object.hasOwn(value, 'parts') ? value['parts'] : undefined,
  };
}

/** Maximum simultaneous snapshot JSON blob reads. */
const SNAPSHOT_READ_CONCURRENCY = 4;
// Binary attachment reads pin up to the per-blob byte cap each, on top of the
// retained base64 strings, so they run with a tighter window.
const SNAPSHOT_ASSET_READ_CONCURRENCY = 2;

// Base64 encodes each 3 bytes as 4 characters, so a multiple-of-3 chunk size
// keeps every chunk self-contained: only the final chunk pads. The largest
// such size under the 32 KiB 8-bit string step keeps each one bounded.
const BASE64_CHUNK_BYTES = 0x8000 - (0x8000 % 3);

/** Hand the buffer's base64 form to `sink` without holding full copies alive. */
function viewBytesAsBase64(buffer: ArrayBuffer, sink: (base64: string) => void): void {
  const bytes = new Uint8Array(buffer);
  const encoded: string[] = [];
  for (let start = 0; start < bytes.length; start += BASE64_CHUNK_BYTES) {
    const chunk = bytes.subarray(start, Math.min(start + BASE64_CHUNK_BYTES, bytes.length));
    encoded.push(btoa(String.fromCharCode(...chunk)));
  }
  sink(encoded.join(''));
}

/**
 * Resolve independent reads with bounded parallelism. Task index `i` starts
 * before `i+1`, with at most `limit` in flight; queued tasks stay unsent after
 * any task fails. The first started failing task's error settles the runner,
 * after in-flight reads finish, with no unhandled rejections.
 */
async function readWithBoundedConcurrency<T>(
  limit: number,
  tasks: (() => Promise<T>)[]
): Promise<T[]> {
  const results: T[] = new Array<T>(tasks.length);
  const workers: Promise<void>[] = [];
  let next = 0;
  let failure: { index: number; error: unknown } | undefined;
  // Keep the earliest started failure regardless of settlement order.
  const recordFailure = (index: number, error: unknown): void => {
    if (failure === undefined || index < failure.index) failure = { index, error };
  };
  const worker = async (): Promise<void> => {
    while (failure === undefined) {
      const task = tasks[next];
      if (task === undefined) return;
      const index = next++;
      try {
        results[index] = await task();
      } catch (error) {
        recordFailure(index, error);
        return;
      }
    }
  };
  for (let index = 0; index < Math.min(limit, tasks.length); index++) {
    workers.push(worker());
  }
  await Promise.all(workers);
  if (failure !== undefined) throw failure.error;
  return results;
}

function snapshotChanged(): Error & { code: string } {
  return Object.assign(new Error('The native session changed while reading its snapshot'), {
    code: 'revision_changed',
  });
}

/**
 * Where one snapshot read finds and retains settled attachment bodies. A read-level store
 * either wraps the client cache or keeps a per-call map when no cache is supplied.
 */
type SnapshotBlobStore = {
  read(hash: string, bytes: number): NativeSnapshotBlob | undefined;
  write(hash: string, blob: NativeSnapshotBlob): void;
};

/** Attachment bodies retained for one call only, reused across its retry attempts. */
function localBlobStore(): SnapshotBlobStore {
  const retained = new Map<string, NativeSnapshotBlob>();
  return {
    read: (hash, bytes) => {
      const cached = retained.get(hash);
      return cached?.bytes === bytes ? cached : undefined;
    },
    write: (hash, blob) => {
      retained.set(hash, blob);
    },
  };
}

async function resolveSnapshotAssets(
  snapshot: NativeSnapshot,
  resolved: ResolvedEntity[],
  path: string,
  blobs: SnapshotBlobStore,
  readAsset?: NativeAssetReader
): Promise<{ assetURLs: Record<string, string>; unavailable: Set<string> }> {
  const mappings = new Map<string, z.infer<typeof assetMappingSchema>>();
  for (const item of resolved) {
    if (item.entity.kind !== 'asset') continue;
    const parsed = assetMappingSchema.safeParse(item.value);
    if (!parsed.success) continue;
    const mapping = parsed.data;
    const key = `${mapping.entity.kind}/${mapping.entity.id}${mapping.pointer}`;
    if (mappings.has(key)) throw new Error('Native snapshot has ambiguous asset mappings');
    mappings.set(key, mapping);
  }
  const wants: { file: Kilo2FileReference; hash: string; bytes: number }[] = [];
  const assetURLs: Record<string, string> = {};
  // Keys no authorization can bind. The producer writes a message and its asset mappings in
  // one batch, so an absent or mismatched mapping never arrives later: this attachment stays
  // unavailable while the rest of the transcript is still readable.
  const unavailable = new Set<string>();
  const missing: { hash: string; bytes: number }[] = [];
  const queuedHashes = new Set<string>();
  const claimedBytes = new Map<string, number>();
  for (const item of snapshot.messages) {
    if (item.incomplete) continue;
    for (const file of readKilo2FileReferences(item.message)) {
      // Inline bytes need no mapping; an absolute remote reference can never be bound to a stored
      // asset.
      if (file.uri.startsWith('data:') || /^https?:\/\//.test(file.uri)) continue;
      const split =
        file.contentIndex === undefined ? undefined : item.partOrdinals?.[file.contentIndex];
      const owner =
        split === undefined
          ? `message/${item.message.id}`
          : `message-part/${item.message.id}/${split}`;
      const pointer =
        file.contentIndex === undefined
          ? `/message/files/${file.fileIndex}`
          : `${split === undefined ? `/message/content/${file.contentIndex}` : '/part'}/state/content/${file.fileIndex}`;
      const mapping = mappings.get(`${owner}${pointer}`);
      if (
        !mapping ||
        mapping.reference !== file.uri ||
        mapping.mime !== file.mime ||
        (file.uri.startsWith('media:') && file.uri !== `media:${mapping.blob.hash}`)
      ) {
        unavailable.add(kilo2AssetKey(file.id, file.uri, file.mime));
        continue;
      }
      if (!readAsset) {
        throw Object.assign(
          new Error('Native attachment reads require an authorized binary reader'),
          {
            code: 'native_asset_reader_required',
          }
        );
      }
      const advertised = mapping.blob.bytes;
      const cached = blobs.read(mapping.blob.hash, advertised);
      const claimed = claimedBytes.get(mapping.blob.hash) ?? cached?.bytes;
      if (claimed !== undefined && claimed !== advertised) {
        throw new Error('Native asset mappings disagree about blob size');
      }
      claimedBytes.set(mapping.blob.hash, advertised);
      if (cached === undefined && !queuedHashes.has(mapping.blob.hash)) {
        queuedHashes.add(mapping.blob.hash);
        missing.push({ hash: mapping.blob.hash, bytes: advertised });
      }
      wants.push({ file, hash: mapping.blob.hash, bytes: advertised });
    }
  }
  if (!readAsset) return { assetURLs, unavailable };
  // Newest attachments first: what does not fit the budget is reported, never downloaded.
  const accepted = new Set<string>();
  let acceptedBytes = 0;
  for (let index = wants.length - 1; index >= 0; index--) {
    const want = wants[index];
    if (!want || accepted.has(want.hash)) continue;
    if (
      accepted.size >= NATIVE_SNAPSHOT_ASSET_MAX_COUNT ||
      acceptedBytes + want.bytes > NATIVE_SNAPSHOT_ASSET_MAX_BYTES
    )
      continue;
    accepted.add(want.hash);
    acceptedBytes += want.bytes;
  }
  const readable = missing.filter(item => accepted.has(item.hash));
  await readWithBoundedConcurrency(
    SNAPSHOT_ASSET_READ_CONCURRENCY,
    readable.map(({ hash, bytes }) => async () => {
      const buffer = await readAsset(`${path}/blobs/${hash}`, bytes);
      if (buffer.byteLength !== bytes) {
        throw Object.assign(
          new Error('Native attachment bytes do not match the authorized blob size'),
          {
            code: 'blob_hash_mismatch',
          }
        );
      }
      viewBytesAsBase64(buffer, base64 => blobs.write(hash, { bytes, base64 }));
    })
  );
  for (const want of wants) {
    const key = kilo2AssetKey(want.file.id, want.file.uri, want.file.mime);
    if (!accepted.has(want.hash)) {
      unavailable.add(key);
      continue;
    }
    const cached = blobs.read(want.hash, want.bytes);
    if (!cached) throw new Error('Native asset read was skipped');
    assetURLs[key] = `data:${want.file.mime};base64,${cached.base64}`;
  }
  return { assetURLs, unavailable };
}

/**
 * Start entity blob reads as validated pages arrive, with a bounded in-flight
 * window. Queued work stops on the first failure, active results from a failed
 * attempt are fenced, and every in-flight rejection is handled.
 */
function createSnapshotBlobReader(
  request: Request,
  path: string,
  resolvedEntities: Map<string, unknown>
) {
  const queue: string[] = [];
  let head = 0;
  const scheduled = new Set<string>();
  const failureListeners = new Set<(failure: SnapshotBlobFailure) => void>();
  let active = 0;
  let closed = false;
  let failure: SnapshotBlobFailure | undefined;
  let idleResolve: (() => void) | undefined;

  const hasQueued = (): boolean => head < queue.length;
  const clearQueue = (): void => {
    queue.length = 0;
    head = 0;
  };
  const settled = (): boolean => failure !== undefined || (!hasQueued() && active === 0);
  const notifySettled = (): void => {
    if (!settled()) return;
    const resolve = idleResolve;
    idleResolve = undefined;
    resolve?.();
  };
  const stop = (error: unknown): void => {
    if (closed) return;
    closed = true;
    failure = { error };
    clearQueue();
    for (const listener of failureListeners) listener(failure);
    failureListeners.clear();
    notifySettled();
  };
  const pump = (): void => {
    while (!closed && active < SNAPSHOT_READ_CONCURRENCY && hasQueued()) {
      const hash = queue[head++];
      if (hash === undefined) break;
      if (!hasQueued()) clearQueue();
      active++;
      void (async () => {
        try {
          const raw = await request(`${path}/blobs/${hash}`);
          if (closed) return;
          // Decoded blob bodies are an unknown boundary; validate JSON
          // without cloning the already parsed tree.
          const value = jsonValueSchema.parse(raw);
          if (closed) return;
          resolvedEntities.set(hash, value);
        } catch (error) {
          stop(error);
        } finally {
          active--;
          if (!closed) {
            pump();
            notifySettled();
          }
        }
      })();
    }
  };

  return {
    add(hash: string): void {
      if (closed || resolvedEntities.has(hash) || scheduled.has(hash)) return;
      scheduled.add(hash);
      queue.push(hash);
      pump();
    },
    failure: (): SnapshotBlobFailure | undefined => failure,
    addFailureListener(listener: (failure: SnapshotBlobFailure) => void): () => void {
      if (failure !== undefined) {
        listener(failure);
        return () => {};
      }
      failureListeners.add(listener);
      return () => {
        failureListeners.delete(listener);
      };
    },
    waitForIdle(): Promise<void> {
      if (settled()) return Promise.resolve();
      return new Promise<void>(resolve => {
        idleResolve = resolve;
      });
    },
    fence(): void {
      if (closed) return;
      closed = true;
      clearQueue();
      failureListeners.clear();
      notifySettled();
    },
  };
}

type SnapshotBlobFailure = { error: unknown };

function reconstructMessages(
  entities: ResolvedEntity[],
  position: number
): NativeSnapshotMessage[] {
  const parts = new Map<string, ResolvedEntity[]>();
  for (const item of entities) {
    if (item.entity.kind !== 'message-part') continue;
    // Keep malformed parts associated with their message, so they cannot turn a
    // partially readable envelope into an apparently complete transcript.
    const messageID =
      record(item.value) && typeof item.value['messageID'] === 'string'
        ? item.value['messageID']
        : item.entity.id.slice(0, item.entity.id.lastIndexOf('/'));
    const group = parts.get(messageID);
    if (group) group.push(item);
    else parts.set(messageID, [item]);
  }

  const messages: NativeSnapshotMessage[] = [];
  for (const item of entities) {
    if (item.entity.kind !== 'message') continue;
    const envelope = parseMessageEnvelope(item.value);
    const message = envelope.message;
    if (message.id !== item.entity.id) throw new Error('Native message entity identity mismatch');
    const output: NativeSnapshotMessage = { message, seq: envelope.seq };
    if (envelope.parts !== undefined) {
      const frontier = partsSchema.safeParse(envelope.parts);
      const matching = parts.get(message.id) ?? [];
      const ordered: { ordinal: number; part: unknown }[] = [];
      const ordinals = new Set<number>();
      let complete =
        message.type === 'assistant' &&
        !Object.hasOwn(message, 'content') &&
        frontier.success &&
        position >= frontier.data.through &&
        matching.length === frontier.data.count;
      if (complete && frontier.success) {
        for (const candidate of matching) {
          const parsed = partSchema.safeParse(candidate.value);
          if (
            !parsed.success ||
            parsed.data.messageID !== message.id ||
            candidate.entity.id !== `${message.id}/${parsed.data.ordinal}` ||
            parsed.data.position > frontier.data.through ||
            ordinals.has(parsed.data.ordinal)
          ) {
            complete = false;
            break;
          }
          ordinals.add(parsed.data.ordinal);
          ordered.push({ ordinal: parsed.data.ordinal, part: parsed.data.part });
        }
      }
      if (complete) {
        ordered.sort((a, b) => a.ordinal - b.ordinal);
        const reconstructed = { ...message, content: ordered.map(part => part.part) };
        const parsed = tryParseNativeMessage(reconstructed);
        if (parsed !== undefined) {
          output.message = parsed;
          output.partOrdinals = ordered.map(part => part.ordinal);
        } else {
          output.incomplete = true;
        }
      } else {
        output.incomplete = true;
      }
    } else if (message.type === 'assistant' && !Array.isArray(message.content)) {
      output.incomplete = true;
    }
    messages.push(output);
  }
  messages.sort((a, b) => a.seq - b.seq || a.message.id.localeCompare(b.message.id));
  return messages;
}

async function readSnapshot(
  request: Request,
  sessionID: string,
  readAsset?: NativeAssetReader,
  resolvedEntities: Map<string, unknown> = new Map(),
  blobs: SnapshotBlobStore = localBlobStore(),
  options: NativeSnapshotReadOptions = {}
): Promise<NativeSnapshot> {
  const path = `/v1/sessions/${encodeURIComponent(sessionID)}`;
  const state = stateSchema.parse(await request(path));
  if (state.sessionID !== sessionID) throw new Error('Native snapshot session identity mismatch');
  if (state.deleted) {
    throw Object.assign(new Error('The native session has been deleted'), {
      code: 'session_deleted',
    });
  }

  const maxRevision = options.maxRevision;
  const included: NativeEntity[] = [];
  const identities = new Set<string>();
  const cursors = new Set<string>();
  const blobReader = createSnapshotBlobReader(request, path, resolvedEntities);
  let cursor: string | null = null;
  let entityCount = 0;
  const waitForPage = <T>(page: Promise<T>): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      let done = false;
      const cancel = blobReader.addFailureListener(failure => {
        if (done) return;
        done = true;
        reject(failure.error);
      });
      void page.then(
        value => {
          if (done) return;
          done = true;
          cancel();
          resolve(value);
        },
        error => {
          if (done) return;
          done = true;
          cancel();
          reject(error);
        }
      );
    });
  try {
    do {
      const failure = blobReader.failure();
      if (failure !== undefined) throw failure.error;
      const query = `revision=${state.revision}&limit=100${cursor === null ? '' : `&cursor=${encodeURIComponent(cursor)}`}`;
      const page = pageSchema.parse(await waitForPage(request(`${path}/entities?${query}`)));
      if (page.sessionID !== sessionID)
        throw new Error('Native entity page session identity mismatch');
      if (page.revision !== state.revision) throw snapshotChanged();
      if (page.position !== state.position)
        throw new Error('Native snapshot source position mismatch');
      for (const entity of page.entities) {
        const identity = `${entity.kind}/${entity.id}`;
        if (identities.has(identity) || entity.revision > state.revision) {
          throw new Error('Native snapshot contains inconsistent entities');
        }
        identities.add(identity);
      }
      entityCount += page.entities.length;
      if (entityCount > 100_000) throw new Error('Native snapshot exceeds the entity limit');
      cursor = page.next;
      if (cursor !== null) {
        if (cursors.has(cursor) || page.entities.length === 0) {
          throw new Error('Native snapshot entity cursor did not advance');
        }
        cursors.add(cursor);
      }
      // A frozen publication reads the current snapshot and then drops everything committed
      // after its publication revision. Filter before scheduling so excluded entities are
      // never fetched, and start each page's distinct blobs as soon as the page validates.
      for (const entity of page.entities) {
        if (maxRevision !== undefined && entity.revision > maxRevision) continue;
        included.push(entity);
        if ('value' in entity) continue;
        // Bare asset blob references are raw bytes, not entity JSON. Resolve only
        // explicit inline mappings bound to authoritative native attachment positions.
        if (entity.kind === 'asset') continue;
        blobReader.add(entity.blob.hash);
      }
    } while (cursor !== null);
  } catch (error) {
    blobReader.fence();
    throw error;
  }
  await blobReader.waitForIdle();
  const blobFailure = blobReader.failure();
  if (blobFailure !== undefined) throw blobFailure.error;

  const resolved: ResolvedEntity[] = [];
  for (const entity of included) {
    if ('value' in entity) {
      resolved.push({ entity, value: entity.value });
      continue;
    }
    if (entity.kind === 'asset') continue;
    const value = resolvedEntities.get(entity.blob.hash);
    if (value === undefined) throw new Error('Native snapshot blob read was skipped');
    resolved.push({ entity, value });
  }
  let session: NativeSnapshotSession | undefined;
  for (const item of resolved) {
    if (item.entity.kind !== 'session') continue;
    const parsed = nativeSnapshotSessionSchema.parse(item.value);
    if (item.entity.id !== sessionID || parsed.id !== sessionID) {
      throw new Error('Native session entity identity mismatch');
    }
    session = parsed;
  }
  const snapshot: NativeSnapshot = {
    position: state.position,
    revision: state.revision,
    ...(session === undefined ? {} : { session }),
    messages: reconstructMessages(resolved, state.position),
    entities: included,
  };
  const assetURLs = await resolveSnapshotAssets(snapshot, resolved, path, blobs, readAsset);
  if (Object.keys(assetURLs.assetURLs).length > 0) snapshot.assetURLs = assetURLs.assetURLs;
  if (assetURLs.unavailable.size > 0) snapshot.unavailableAssetKeys = [...assetURLs.unavailable];
  return snapshot;
}

/**
 * Read one revision-consistent native snapshot, pinning even its first entity
 * page to the inspected state. Requests JSON-decode entity blobs and surface
 * service errors with a `code` property. Revision races and reclaimed blobs
 * restart from state, at most three complete attempts; content-addressed blob
 * reads settled by an earlier attempt are reused, and the rest resolve with a
 * small bounded pool rather than one request at a time. Settled attachment
 * reads are reused across retry attempts of this call, and across reads of the
 * same session when a `blobs` cache is supplied. Reads have a two-minute total
 * deadline, a 15-second request deadline, and non-cooperative cancellation. The
 * optional binary reader must use the same session/tenant authorization as JSON
 * reads and bound streamed bytes to the advertised blob size. Stored media
 * requires it; authorized bytes become content-bound data URLs without
 * modifying canonical messages or exposing credentials.
 */
export type NativeSnapshotReadOptions = {
  /**
   * Exclude every entity committed after this revision, for a publication frozen at that
   * revision. Assets are filtered with their entities, so a post-publication attachment is never
   * fetched. The session entity is filtered like the rest: a post-publication rename advances it,
   * so a caller that still needs session metadata must supply an authorized header of its own.
   */
  maxRevision?: number;
};

export async function fetchNativeSnapshot(
  request: Request,
  sessionID: string,
  signal?: AbortSignal,
  readAsset?: NativeAssetReader,
  blobs?: NativeSnapshotBlobCache,
  options: NativeSnapshotReadOptions = {}
): Promise<NativeSnapshot> {
  sessionIDSchema.parse(sessionID);
  const controller = new AbortController();
  let failure = new Error('Native snapshot read canceled');
  const cancel = () => controller.abort();
  const timeout = setTimeout(() => {
    failure = new Error('Native snapshot read timed out');
    controller.abort();
  }, 120_000);
  signal?.addEventListener('abort', cancel, { once: true });
  if (signal?.aborted) cancel();
  const runRequest = <T>(operation: () => Promise<T>) =>
    new Promise<T>((resolve, reject) => {
      if (controller.signal.aborted) {
        reject(failure);
        return;
      }
      const requestTimeout = setTimeout(() => {
        failure = new Error('Native snapshot request timed out');
        controller.abort();
      }, NATIVE_SYNC_REQUEST_DEADLINE_MS);
      const abort = () => {
        clearTimeout(requestTimeout);
        reject(failure);
      };
      controller.signal.addEventListener('abort', abort, { once: true });
      void operation().then(
        value => {
          clearTimeout(requestTimeout);
          controller.signal.removeEventListener('abort', abort);
          if (controller.signal.aborted) reject(failure);
          else resolve(value);
        },
        error => {
          clearTimeout(requestTimeout);
          controller.signal.removeEventListener('abort', abort);
          reject(error);
        }
      );
    });
  const cancellable: Request = path =>
    runRequest(() => request(path, { signal: controller.signal }));
  const cancellableAsset = readAsset
    ? (path: string, advertisedBytes: number) =>
        runRequest(() => readAsset(path, advertisedBytes, { signal: controller.signal }))
    : undefined;
  // Content-addressed reads already settled stay cached across retry
  // attempts; an unchanged body cannot return different bytes. A supplied
  // client cache extends that reuse to later reads of the same session, but
  // this call's own bodies stay in a call-local map: one snapshot can want
  // more attachment bytes than the whole cache budget, and evicting a body
  // this call just downloaded would fail the read it is assembling.
  const resolvedEntities = new Map<string, unknown>();
  const settled = localBlobStore();
  const blobStore: SnapshotBlobStore = blobs
    ? {
        read: (hash, bytes) => {
          const local = settled.read(hash, bytes);
          if (local) return local;
          const shared = blobs.read(sessionID, hash, bytes);
          // Pin a shared-cache hit for the rest of this call. A later write in the same call
          // can evict it from the shared cache, and this call still has to publish every body
          // it used; the string is shared by reference, so this pins no extra bytes.
          if (shared) settled.write(hash, shared);
          return shared;
        },
        write: (hash, blob) => {
          settled.write(hash, blob);
          blobs.write(sessionID, hash, blob);
        },
      }
    : settled;
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        return await readSnapshot(
          cancellable,
          sessionID,
          cancellableAsset,
          resolvedEntities,
          blobStore,
          options
        );
      } catch (error) {
        if (
          controller.signal.aborted ||
          attempt >= 2 ||
          !record(error) ||
          (error['code'] !== 'revision_changed' && error['code'] !== 'blob_not_found')
        ) {
          throw error;
        }
      }
    }
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', cancel);
  }
}
