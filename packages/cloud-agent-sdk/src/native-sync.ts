import {
  LIVE_RECONNECT_BOUNDS_MS,
  clampLiveReconnectAfterMs,
  liveEnvelopeSchema,
  liveTicketSubprotocol,
  sessionSyncTenantSchema,
  type LiveEnvelope,
} from '@kilocode/session-ingest-contracts';
import { readBoundedResponseText } from '@kilocode/app-shared/bounded-response';
import { z } from 'zod';
import {
  fetchNativeSnapshot,
  type NativeSnapshot,
  type NativeSnapshotMessage,
  type NativeSnapshotSession,
} from './native-sync-snapshot';
import { applyNativeSessionEvent, projectNativeEvent } from './native-conversation-reducer';
import { messageIDFromEventID } from './message-id';
import {
  clearNativeConversationProjectionCache,
  reduceNativePendingRequests,
  type NativePendingRequests,
} from './native-conversation-source';
import { cloudAgentSdkRuntime } from './runtime';
import {
  hasUnresolvedKilo2Assets,
  kilo2AssetKey,
  readKilo2FileReferences,
  type Kilo2FileReference,
} from './kilo2-source-messages';
import { NativeSnapshotBlobCache } from './native-snapshot-blobs';
import { isNativeCommand } from './native-command';
import {
  NATIVE_SNAPSHOT_BLOB_CACHE_BYTES,
  NATIVE_SYNC_ERROR_MAX_BYTES,
  NATIVE_SYNC_EVENT_RING_BYTES,
  NATIVE_SYNC_JSON_MAX_BYTES,
  NATIVE_SYNC_REQUEST_DEADLINE_MS,
  NATIVE_SYNC_RETAINED_WORK_BYTES,
  NATIVE_SYNC_RETAINED_WORK_FRAMES,
  NATIVE_SYNC_TICKET_MINT_DEADLINE_MS,
  NATIVE_SYNC_TRACKED_COMMANDS,
} from './limits';

const tenantSchema = sessionSyncTenantSchema;
const ticketSchema = z.object({ ticket: z.string(), expiresAt: z.iso.datetime() });
const grantSchema = z.object({ token: z.string(), expiresAt: z.iso.datetime() });
const commandStatusSchema = z.enum(['queued', 'delivered', 'expired']);
const commandStatusRank: Record<z.infer<typeof commandStatusSchema>, number> = {
  queued: 0,
  delivered: 1,
  expired: 2,
};
const commandAckSchema = z.object({ commandID: z.string(), status: commandStatusSchema });
const instanceSchema = z.object({
  instanceID: z.string(),
  tenant: tenantSchema,
  online: z.boolean(),
  advertisement: z
    .object({
      name: z.string(),
      projectName: z.string(),
      kind: z.string(),
      sessions: z.array(z.string()),
    })
    .passthrough(),
});
const listSchema = z.object({
  items: z.array(
    z.object({
      sessionID: z.string(),
      tenant: tenantSchema,
      createdAt: z.number(),
      live: z.boolean(),
    })
  ),
  cursor: z.string().nullable(),
});
export type NativeEvent = LiveEnvelope;
export type NativeSessionSummary = z.infer<typeof listSchema>['items'][number];
export type NativeConnection = 'connecting' | 'connected' | 'disconnected';
export type NativePresenceState = {
  connection: NativeConnection;
  instances: z.infer<typeof instanceSchema>[];
  error?: string | undefined;
};

export type NativeSessionState = {
  connection: NativeConnection;
  runnerConnected: boolean;
  /** Snapshot fields accept undefined so merged state patches can explicitly clear them. */
  session?: NativeSnapshotSession | undefined;
  snapshot?: { position: number; revision: number } | undefined;
  /** Canonical message identities awaiting a revision-pinned native snapshot. */
  pendingSnapshotMessageIDs?: string[] | undefined;
  assetURLs?: Readonly<Record<string, string>> | undefined;
  /**
   * Keys, in kilo2AssetKey form, that no authorization can bind. The snapshot reported them, so
   * recovery must not chase them and the transcript stays readable.
   */
  unavailableAssetKeys?: string[] | undefined;
  messages: NativeSnapshotMessage[];
  pending: NativePendingRequests;
  events: NativeEvent[];
  commands: Record<string, z.infer<typeof commandStatusSchema>>;
  error?: string | undefined;
  /**
   * Set when automatic transcript reads stopped after repeated failures. The transport does
   * not reconnect until `refresh()` asks for one read cycle again.
   */
  snapshotFailure?: { error: string } | undefined;
};
export type NativeInstanceReply = {
  commandID: string;
  instanceID: string;
  status: 'replied' | 'unknown';
  body?: unknown;
};
export type NativeInstanceCommand =
  | 'create_session'
  | 'list_directories'
  | 'list_models'
  | 'list_agents';
export type NativePresenceConnection = {
  command(
    instanceID: string,
    type: NativeInstanceCommand,
    body?: unknown
  ): Promise<NativeInstanceReply>;
  close(): void;
};
export type NativeSessionConnection = {
  sendMessage(
    text: string,
    options?: { queueIfOffline?: boolean; ttlMs?: number }
  ): Promise<string>;
  interrupt(): Promise<string>;
  respondPermission(requestID: string, reply: 'once' | 'always' | 'reject'): Promise<string>;
  replyQuestion(requestID: string, answers: string[][]): Promise<string>;
  rejectQuestion(requestID: string): Promise<string>;
  sendCommand(command: string, args?: string): Promise<string>;
  getCommandStatus(commandID: string): Promise<z.infer<typeof commandStatusSchema>>;
  /** Retries missing transcript parts over the live socket without reconnecting. */
  requestRecovery(): Promise<void>;
  clear(): void;
  /** Retry the transcript after a latched snapshot failure with one fresh read cycle. */
  refresh(): void;
  close(): void;
};
export type NativeSocket = {
  readyState: number;
  onopen: WebSocket['onopen'];
  onmessage: WebSocket['onmessage'];
  onclose: WebSocket['onclose'];
  onerror: WebSocket['onerror'];
  send(data: string): void;
  close(code?: number, reason?: string): void;
};
export type NativeSocketConstructor = new (url: string, protocols: string[]) => NativeSocket;
export type NativeSyncOptions = {
  baseUrl: string;
  getCredential: (signal?: AbortSignal) => Promise<string>;
  fetch?: typeof fetch;
  WebSocket?: NativeSocketConstructor;
};
export class NativeSyncError extends Error {
  constructor(
    public readonly code: string,
    public readonly status = 0,
    public readonly retryAfterMs = 0
  ) {
    super(code);
    this.name = 'NativeSyncError';
  }
}
const recordSchema = z.record(z.string(), z.unknown());
function record(value: unknown) {
  const parsed = recordSchema.safeParse(value);
  return parsed.success ? parsed.data : {};
}
const reason = (error: unknown) =>
  error instanceof Error ? error['message'] : 'Native connection failed';
/**
 * Authorization failures and deleted sessions cannot recover by reconnecting. A missing-session
 * 404 stays retryable within its per-session registration budget: a just-created session is
 * briefly unknown until its runner registers it. `snapshot_unavailable` is the latched failure:
 * only an explicit refresh retries.
 */
const isPermanent = (error: unknown) =>
  (error instanceof NativeSyncError && (error.status === 401 || error.status === 403)) ||
  (error instanceof Error &&
    'code' in error &&
    (error.code === 'session_deleted' || error.code === 'snapshot_unavailable'));
const isMissingSession = (error: unknown) =>
  error instanceof NativeSyncError && error.status === 404 && error.code === 'session_not_found';

/**
 * Settles with `operation` unless the signal aborts first, then rejects with `failure()`.
 * The fetcher may ignore the abort signal, so the deadline must win the race; the operation
 * keeps a rejection handler so a late failure is never unhandled. A value that arrives after
 * the abort is handed to `discard`, so a late response can release its body.
 */
function raceAbort<T>(
  signal: AbortSignal,
  failure: () => Error,
  operation: () => Promise<T>,
  discard?: (value: T) => void
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) {
      reject(failure());
      return;
    }
    const abort = () => reject(failure());
    signal.addEventListener('abort', abort, { once: true });
    void operation().then(
      value => {
        signal.removeEventListener('abort', abort);
        if (signal.aborted) {
          discard?.(value);
          reject(failure());
        } else resolve(value);
      },
      error => {
        signal.removeEventListener('abort', abort);
        reject(error);
      }
    );
  });
}

async function readJson(
  response: Response,
  maxBytes: number = NATIVE_SYNC_JSON_MAX_BYTES
): Promise<unknown> {
  const text = await readBoundedResponseText(response, maxBytes);
  if (text === null) throw new NativeSyncError('response_too_large', response.status);
  return JSON.parse(text);
}

/** Read one authorized asset body, bounded to the advertised blob size and never left locked. */
async function readAssetBytes(response: Response, advertisedBytes: number): Promise<ArrayBuffer> {
  const reader = response.body?.getReader();
  try {
    const length = response.headers.get('Content-Length');
    if (length !== null) {
      if (!/^\d+$/.test(length) || !Number.isSafeInteger(Number(length))) {
        throw new NativeSyncError('invalid_content_length');
      }
      if (Number(length) > advertisedBytes) {
        throw new NativeSyncError('blob_hash_mismatch');
      }
    }
    if (!reader) {
      if (advertisedBytes === 0) return new ArrayBuffer(0);
      throw new NativeSyncError('blob_hash_mismatch');
    }
    const bytes = new Uint8Array(advertisedBytes);
    let offset = 0;
    while (true) {
      const result = await reader.read();
      if (result.done) {
        if (offset !== advertisedBytes) throw new NativeSyncError('blob_hash_mismatch');
        return bytes.buffer;
      }
      if (result.value.byteLength > advertisedBytes - offset) {
        throw new NativeSyncError('blob_hash_mismatch');
      }
      bytes.set(result.value, offset);
      offset += result.value.byteLength;
    }
  } catch (error) {
    try {
      await reader?.cancel();
    } catch {
      // The bounded read fails closed even if the stream cannot be canceled.
    }
    throw error;
  } finally {
    reader?.releaseLock();
  }
}

// Count UTF-16 storage conservatively for raw frames and retained parsed replay.
const liveFrameBytes = 512 * 1024;
const SNAPSHOT_FAILURE_LIMIT = 3;
// Registration tolerance: a just-created session is briefly unknown, so a hello or a
// successful ticket mint proves nothing until an authoritative snapshot succeeds.
const MISSING_SESSION_FAILURE_LIMIT = 6;
// Bounds for a connect that never reaches hello: a failing ticket mint, an offline fetch, or an
// immediate close.
const connectBackoffFloorMs = LIVE_RECONNECT_BOUNDS_MS.min;
const connectBackoffCeilMs = LIVE_RECONNECT_BOUNDS_MS.max;
type SocketEpoch = {
  signal: AbortSignal;
  current: () => boolean;
  retain: (bytes: number) => boolean;
  release: (bytes: number) => void;
  fail: (error: unknown) => void;
};

type NativeRecoveryRequirement = {
  frame: NativeEvent;
  messageID: string;
  revision: number;
  position: number;
  files: Kilo2FileReference[];
};

/** A newer unrelated snapshot is not proof that a missing native tool was stored. */
function snapshotCoversLiveGap(
  snapshot: NativeSnapshot,
  requirement: NativeRecoveryRequirement
): boolean {
  if (snapshot.revision <= requirement.revision || snapshot.position < requirement.position)
    return false;
  const item = snapshot.messages.find(item => item.message.id === requirement.messageID);
  const unavailable = new Set<string>(snapshot.unavailableAssetKeys);
  if (
    !item ||
    item.incomplete ||
    hasUnresolvedKilo2Assets(item.message, snapshot.assetURLs, unavailable)
  )
    return false;
  const files = readKilo2FileReferences(item.message);
  if (
    requirement.files.some(
      expected =>
        !files.some(
          file =>
            file.id === expected.id && file.uri === expected.uri && file.mime === expected.mime
        )
    )
  )
    return false;
  const native = record(record(requirement.frame.body)['data']);
  const data = record(native['data']);
  const created = native['created'];
  if (requirement.frame.type.startsWith('session.tool.')) {
    let part: NonNullable<NativeSnapshotMessage['message']['content']>[number] | undefined;
    for (let index = (item.message.content?.length ?? 0) - 1; index >= 0; index--) {
      const candidate = item.message.content?.[index];
      if (candidate?.type === 'tool' && candidate.id === data['id']) {
        part = candidate;
        break;
      }
    }
    if (!part?.state) return false;
    if (requirement.frame.type === 'session.tool.called')
      return (
        typeof created === 'number' && (part.time?.ran ?? part.time?.completed ?? -1) >= created
      );
    if (
      requirement.frame.type === 'session.tool.success' ||
      requirement.frame.type === 'session.tool.failed'
    )
      return (
        typeof created === 'number' &&
        (part.time?.completed ?? -1) >= created &&
        (part.state.status === 'completed' || part.state.status === 'error')
      );
    return (
      part.state.status !== 'streaming' ||
      (requirement.frame.type === 'session.tool.input.ended' && part.state.input === data['text'])
    );
  }
  if (/^session\.(text|reasoning)\./.test(requirement.frame.type))
    return item.message.time.completed !== undefined;
  if (requirement.frame.type === 'session.inbox.enqueued')
    return typeof created === 'number' && item.message.time.created >= created;
  return true;
}

/** First snapshot entry per message id, matching the first-match semantics of Array.find. */
function indexNativeMessages(
  messages: NativeSnapshotMessage[]
): Map<string, NativeSnapshotMessage> {
  const byID = new Map<string, NativeSnapshotMessage>();
  for (const item of messages) if (!byID.has(item.message.id)) byID.set(item.message.id, item);
  return byID;
}

/**
 * Reported entries are new ids when every entry after the old transcript is absent from the
 * previous first-entry map and distinct, preserving first-match indexing for duplicates.
 */
function appendedIDsAreNew(
  previousByID: ReadonlyMap<string, NativeSnapshotMessage>,
  messages: readonly NativeSnapshotMessage[],
  previousLength: number
): boolean {
  if (messages.length < previousLength) return false;
  if (messages.length === previousLength) return true;
  const appended = new Set<string>();
  for (let index = previousLength; index < messages.length; index++) {
    const id = messages[index]?.message.id;
    if (typeof id !== 'string' || previousByID.has(id) || appended.has(id)) return false;
    appended.add(id);
  }
  return true;
}

/** Non-content-addressed native files need fresh authorization after their content is replaced. */
function nativeAssetURLsAfterMessages(
  previousByID: ReadonlyMap<string, NativeSnapshotMessage>,
  messages: NativeSnapshotMessage[],
  assetURLs: Readonly<Record<string, string>> | undefined
) {
  if (!assetURLs) return assetURLs;
  let changed: Record<string, string> | undefined;
  for (const item of messages) {
    const before = previousByID.get(item.message.id);
    if (before?.message === item.message) continue;
    for (const file of readKilo2FileReferences(item.message)) {
      const key = kilo2AssetKey(file.id, file.uri, file.mime);
      if (/^(media:|data:)/.test(file.uri) || assetURLs[key] === undefined) continue;
      const replaced =
        file.contentIndex === undefined
          ? before?.message.files !== item.message.files
          : before?.message.content?.[file.contentIndex]?.state?.content !==
            item.message.content?.[file.contentIndex]?.state?.content;
      if (!replaced) continue;
      changed ??= { ...assetURLs };
      delete changed[key];
    }
  }
  return changed ?? assetURLs;
}

/**
 * Snapshot items whose content the current frame cannot certify, in messages order. A
 * replaced asset URL set invalidates keys shared by otherwise unchanged messages, so the
 * caller retries them too.
 */
function nativeGapMessages(
  messages: NativeSnapshotMessage[],
  previousByID: ReadonlyMap<string, NativeSnapshotMessage>,
  assetURLs: Readonly<Record<string, string>> | undefined,
  isPending: (messageID: string) => boolean,
  recheckUnchanged: boolean,
  unavailable: ReadonlySet<string>
): NativeSnapshotMessage[] {
  const gaps: NativeSnapshotMessage[] = [];
  for (const item of messages) {
    const previous = previousByID.get(item.message.id);
    const missingDependency =
      item.incomplete &&
      (!previous?.incomplete || (item !== previous && item.message === previous.message));
    if (missingDependency) {
      gaps.push(item);
      continue;
    }
    if (!recheckUnchanged && previous?.message === item.message) continue;
    if (
      !item.incomplete &&
      hasUnresolvedKilo2Assets(item.message, assetURLs, unavailable) &&
      !isPending(item.message.id)
    )
      gaps.push(item);
  }
  return gaps;
}

/** A set is built only once some candidate gap actually asks about pending identities. */
function pendingLookup(pendingIDs: readonly string[] | undefined): (messageID: string) => boolean {
  let known: Set<string> | undefined;
  return messageID => {
    if (!pendingIDs?.length) return false;
    known ??= new Set(pendingIDs);
    return known.has(messageID);
  };
}

/**
 * Live frames the published ring retains beside the current remote state: the frame being
 * published plus the 498 before it, which is the window this transport has always published.
 */
const EVENT_RING_LIMIT = 499;

/** A transcript entry the client can certify: complete, and every private asset resolved. */
function certifiedTranscriptEntry(
  item: NativeSnapshotMessage,
  assetURLs: Readonly<Record<string, string>> | undefined,
  unavailable: ReadonlySet<string>
): boolean {
  return !item.incomplete && !hasUnresolvedKilo2Assets(item.message, assetURLs, unavailable);
}

/**
 * Pending identities a snapshot still owes. An identity is settled by a certified message with the
 * same id, unless a live replay still requires it; one with no certified message stays owed.
 */
function owedPendingSnapshotIDs(
  pendingIDs: readonly string[] | undefined,
  messages: NativeSnapshotMessage[],
  assetURLs: Readonly<Record<string, string>> | undefined,
  liveRequirementIDs: ReadonlySet<string> | undefined,
  unavailable: ReadonlySet<string>
): string[] | undefined {
  return pendingIDs?.filter(
    id =>
      liveRequirementIDs?.has(id) === true ||
      !messages.some(
        item => item.message.id === id && certifiedTranscriptEntry(item, assetURLs, unavailable)
      )
  );
}

type NativeTranscriptFacts = {
  session: NativeSnapshotSession | undefined;
  messages: NativeSnapshotMessage[];
  assetURLs: Readonly<Record<string, string>> | undefined;
  pendingSnapshotMessageIDs: readonly string[] | undefined;
  quarantinedFrames: number;
  unavailableAssetKeys: readonly string[] | undefined;
};

/**
 * Whether the transcript still has unrecovered content. Every recovery decision uses this one
 * rule: recovery starts, recovery completes, pending identities are pruned, and the integrity
 * notice clears only while it reports no gap.
 *
 * A gap is any of: no session yet, a frame the client could not project, a listed pending
 * identity, an incomplete message, or a private asset with no authorized bytes. An unresolved
 * asset is a gap because the transcript cannot render that reference until its bytes arrive.
 *
 * `integrityGap` is deliberately not an input: it means live replay was lost, which only a
 * canonical snapshot read can repair, so it never blocks a recovery. Callers apply it where it
 * matters, as the reason the notice is not cleared.
 */
function transcriptHasGap(facts: NativeTranscriptFacts): boolean {
  if (facts.session === undefined || facts.quarantinedFrames > 0) return true;
  const unavailable = new Set<string>(facts.unavailableAssetKeys);
  if (facts.messages.some(item => !certifiedTranscriptEntry(item, facts.assetURLs, unavailable)))
    return true;
  // Every listed identity renders as pending in the shared projection until a snapshot or its
  // live replay settles it, so the list itself is the gap signal; `owedPendingSnapshotIDs`
  // decides which entries may leave it.
  return (facts.pendingSnapshotMessageIDs?.length ?? 0) > 0;
}

const projectedFrameGap =
  'Native live sync skipped an event it could not read and is restoring the transcript from a canonical snapshot.';

/** A grant and the cached entry that answered it, so a caller can evict only what it used. */
type NativeGrantEntry = {
  entry: Promise<z.infer<typeof grantSchema>>;
  grant: z.infer<typeof grantSchema>;
};

/** Native v2 only. The legacy session-ingest/cloud-agent transport is deliberately unchanged. */
export class NativeSyncClient {
  private readonly fetcher: typeof fetch;
  private readonly socketConstructor: NativeSocketConstructor;
  private readonly grants = new Map<string, Promise<z.infer<typeof grantSchema>>>();
  private readonly snapshotBlobs = new NativeSnapshotBlobCache(NATIVE_SNAPSHOT_BLOB_CACHE_BYTES);
  constructor(private readonly options: NativeSyncOptions) {
    this.fetcher = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.socketConstructor = options.WebSocket ?? globalThis.WebSocket;
  }
  private async grant(organizationID?: string): Promise<NativeGrantEntry> {
    const key = organizationID ?? '';
    const existing = this.grants.get(key);
    if (existing) {
      const grant = await existing;
      if (Date.parse(grant.expiresAt) > Date.now() + 30_000) return { entry: existing, grant };
    }
    const pending = (async () => {
      const credential = await this.credential();
      return grantSchema.parse(
        await this.exchange(
          '/v1/auth/exchange',
          {
            method: 'POST',
            headers: { Authorization: `Bearer ${credential}` },
            body: JSON.stringify({ version: 1, ...(organizationID ? { organizationID } : {}) }),
          },
          readJson
        )
      );
    })();
    this.grants.set(key, pending);
    try {
      return { entry: pending, grant: await pending };
    } catch (error) {
      // Two callers can mint at once: both await the same expired entry, then each replaces it.
      // Delete only this exchange, so a newer cached grant survives its predecessor's failure.
      if (this.grants.get(key) === pending) this.grants.delete(key);
      throw error;
    }
  }
  /**
   * Both consumers fetch the credential over the network, so a lookup that black-holes would
   * leave the cached mint pending forever: it could never settle, its catch could never evict
   * it, and every later caller would join the dead entry. Bound it like the exchange itself,
   * and hand the deadline's signal to the source so it can cancel its own request instead of
   * leaving it in flight, because each reconnect can otherwise leave another one behind.
   */
  private async credential(): Promise<string> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), NATIVE_SYNC_REQUEST_DEADLINE_MS);
    try {
      return await raceAbort(
        controller.signal,
        () => new NativeSyncError('request_timeout'),
        () => this.options.getCredential(controller.signal)
      );
    } finally {
      clearTimeout(timer);
    }
  }
  private async exchange<T>(
    path: string,
    init: RequestInit | undefined,
    read: (response: Response) => Promise<T>
  ): Promise<T> {
    const controller = new AbortController();
    let failure = new NativeSyncError('request_canceled');
    const timer = setTimeout(() => {
      failure = new NativeSyncError('request_timeout');
      controller.abort();
    }, NATIVE_SYNC_REQUEST_DEADLINE_MS);
    const cancel = () => {
      failure = new NativeSyncError('request_canceled');
      controller.abort();
    };
    init?.signal?.addEventListener('abort', cancel, { once: true });
    if (init?.signal?.aborted) cancel();
    try {
      const response = await raceAbort(
        controller.signal,
        () => failure,
        () =>
          this.fetcher(new URL(path, this.options.baseUrl).href, {
            ...init,
            signal: controller.signal,
            headers: { 'Content-Type': 'application/json', ...init?.headers },
          }),
        // A fetcher that ignores the abort signal can still answer, so release its body now
        // rather than at collection.
        late => void late.body?.cancel().catch(() => undefined)
      );
      if (!response.ok) {
        const body = record(
          await raceAbort(
            controller.signal,
            () => failure,
            () => readJson(response, NATIVE_SYNC_ERROR_MAX_BYTES).catch(() => null)
          )
        );
        const error = record(body['error']);
        const retry = response.headers.get('Retry-After');
        const retryAfterMs = retry
          ? /^\d+$/.test(retry)
            ? Number(retry) * 1000
            : Math.max(0, Date.parse(retry) - Date.now())
          : 0;
        throw new NativeSyncError(
          typeof error['code'] === 'string' ? error['code'] : `HTTP ${response.status}`,
          response.status,
          retryAfterMs
        );
      }
      return await raceAbort(
        controller.signal,
        () => failure,
        () => read(response)
      );
    } finally {
      clearTimeout(timer);
      init?.signal?.removeEventListener('abort', cancel);
    }
  }
  /**
   * The grant is shared across callers, so one caller's cancellation must not abort it; it
   * stops waiting instead, and the exchange stays bounded by its own deadline.
   */
  private async grantFor(
    organizationID: string | undefined,
    signal: AbortSignal | null | undefined
  ): Promise<NativeGrantEntry> {
    if (!signal) return await this.grant(organizationID);
    return await raceAbort(
      signal,
      () => new NativeSyncError('request_canceled'),
      () => this.grant(organizationID)
    );
  }
  private async authorized<T>(
    path: string,
    init: RequestInit | undefined,
    organizationID: string | undefined,
    read: (response: Response) => Promise<T>
  ): Promise<T> {
    const used = await this.grantFor(organizationID, init?.signal);
    if (init?.signal?.aborted) throw new NativeSyncError('request_canceled');
    try {
      return await this.exchange(
        path,
        { ...init, headers: { ...init?.headers, Authorization: `Bearer ${used.grant.token}` } },
        read
      );
    } catch (error) {
      if (init?.signal?.aborted) throw new NativeSyncError('request_canceled');
      if (!(error instanceof NativeSyncError) || error['status'] !== 401) throw error;
      // A concurrent 401 may already have replaced the entry with an in-flight renewal, and
      // deleting that would make both callers exchange again.
      if (this.grants.get(organizationID ?? '') === used.entry)
        this.grants.delete(organizationID ?? '');
      const renewed = await this.grantFor(organizationID, init?.signal);
      if (init?.signal?.aborted) throw new NativeSyncError('request_canceled');
      return await this.exchange(
        path,
        { ...init, headers: { ...init?.headers, Authorization: `Bearer ${renewed.grant.token}` } },
        read
      );
    }
  }
  async request<T>(path: string, init?: RequestInit, organizationID?: string): Promise<T> {
    // Snapshot parsing lives at its canonical boundary; other callers validate below.
    try {
      return (await this.authorized(path, init, organizationID, readJson)) as T;
    } catch (error) {
      if (init?.signal?.aborted) throw new NativeSyncError('request_canceled');
      throw error;
    }
  }
  private async requestAsset(
    path: string,
    advertisedBytes: number,
    init?: RequestInit,
    organizationID?: string
  ): Promise<ArrayBuffer> {
    try {
      return await this.authorized(path, init, organizationID, response =>
        readAssetBytes(response, advertisedBytes)
      );
    } catch (error) {
      if (init?.signal?.aborted) throw new NativeSyncError('request_canceled');
      throw error;
    }
  }
  async listSessions(cursor?: string, organizationID?: string | null) {
    return listSchema.parse(
      await this.request(
        `/v1/sessions?limit=50${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
        undefined,
        organizationID ?? undefined
      )
    );
  }
  private socket(
    path: string,
    ticketPath: string,
    organizationID: string | undefined,
    onFrame: (
      frame: NativeEvent,
      send: (value: unknown) => boolean,
      epoch: SocketEpoch,
      bytes: number
    ) => Promise<void> | void,
    onConnection: (state: NativeConnection, error?: string) => void,
    onFailure?: (error: unknown) => unknown
  ) {
    const failure = (error: unknown) => onFailure?.(error) ?? error;
    let stopped = false;
    let socket: NativeSocket | undefined;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    let renewalTimer: ReturnType<typeof setTimeout> | undefined;
    let reconnectAfterMs: number = LIVE_RECONNECT_BOUNDS_MS.min;
    let connectBackoffMs: number = connectBackoffFloorMs;
    let greeted = false;
    let generation = 0;
    let retire: (() => void) | undefined;
    const send = (value: unknown) => {
      if (stopped || socket?.readyState !== 1) return false;
      socket.send(JSON.stringify(value));
      return true;
    };
    /**
     * One ticket mint: the credential lookup, the grant exchange and the ticket POST, bounded
     * end to end. Each hop carries its own deadline, yet three slow hops would still hold a
     * connect for their sum, so the whole chain races one mint deadline. The deadline's signal
     * is the one the ticket POST carries, so that request is cancelled when the bound fires.
     * The credential lookup and the grant exchange are shared with every other caller of this
     * client, so they keep their own deadlines and are not cancelled with this mint.
     */
    const mint = ({ signal }: { signal?: AbortSignal } = {}) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), NATIVE_SYNC_TICKET_MINT_DEADLINE_MS);
      // ES2022/Hermes consumers do not provide AbortSignal.any: each source aborts the mint.
      const cancel = () => controller.abort();
      signal?.addEventListener('abort', cancel, { once: true });
      if (signal?.aborted) cancel();
      return raceAbort(
        controller.signal,
        () => new NativeSyncError('request_timeout'),
        async () =>
          ticketSchema.parse(
            await this.request(
              ticketPath,
              {
                method: 'POST',
                body: JSON.stringify({ role: 'controller' }),
                signal: controller.signal,
              },
              organizationID
            )
          )
      ).finally(() => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
      });
    };
    const scheduleRenewal = (body: Record<string, unknown>) => {
      clearTimeout(renewalTimer);
      const deadline =
        typeof body['reauthAt'] === 'string'
          ? Date.parse(body['reauthAt'])
          : typeof body['expiresAt'] === 'string'
            ? Date.parse(body['expiresAt']) - 30_000
            : NaN;
      if (!Number.isFinite(deadline)) return;
      const current = generation;
      renewalTimer = setTimeout(
        () => {
          void mint()
            .then(ticket => {
              if (current === generation && !stopped)
                send({ type: 'reauth', ticket: ticket.ticket });
            })
            .catch((error: unknown) => {
              if (current === generation && !stopped) reconnect(failure(error));
            });
        },
        Math.max(0, deadline - Date.now())
      );
    };
    const reconnect = (error?: unknown) => {
      if (stopped) return;
      generation++;
      retire?.();
      retire = undefined;
      clearTimeout(renewalTimer);
      socket?.close();
      socket = undefined;
      onConnection('disconnected', error ? reason(error) : undefined);
      clearTimeout(reconnectTimer);
      if (isPermanent(error)) {
        stopped = true;
        return;
      }
      const retry = error instanceof NativeSyncError ? error['retryAfterMs'] : 0;
      const delay = Math.max(retry, reconnectAfterMs, connectBackoffMs);
      // Without hello there is no server retry budget to honour, so each miss doubles the wait.
      if (!greeted) connectBackoffMs = Math.min(connectBackoffCeilMs, connectBackoffMs * 2);
      reconnectTimer = setTimeout(
        () => {
          void connect();
        },
        delay + Math.random() * reconnectAfterMs
      );
    };
    const connect = async () => {
      if (stopped) return;
      const current = ++generation;
      const controller = new AbortController();
      const queue: { data: string; bytes: number }[] = [];
      let retainedBytes = 0;
      let retainedCount = 0;
      let draining = false;
      // The connect mint needs its own controller: aborting the epoch controller makes
      // `epoch.current()` false, so the failed mint's `epoch.fail` would stop calling `reconnect`
      // and the client would sit in `connecting` for ever with no backoff.
      const connectMint = new AbortController();
      // One `reauth_required` mint per connection; later frames join it instead of starting
      // another POST or holding the queue.
      let reauthMint: AbortController | undefined;
      const epoch: SocketEpoch = {
        signal: controller.signal,
        current: () => !stopped && current === generation && !controller.signal.aborted,
        retain: bytes => {
          if (
            !epoch.current() ||
            retainedCount >= NATIVE_SYNC_RETAINED_WORK_FRAMES ||
            retainedBytes + bytes > NATIVE_SYNC_RETAINED_WORK_BYTES
          )
            return false;
          retainedCount++;
          retainedBytes += bytes;
          return true;
        },
        release: bytes => {
          retainedCount--;
          retainedBytes -= bytes;
        },
        fail: error => {
          if (epoch.current()) reconnect(error);
        },
      };
      retire = () => {
        for (const item of queue) epoch.release(item.bytes);
        queue.length = 0;
        reauthMint?.abort();
        connectMint.abort();
        controller.abort();
      };
      greeted = false;
      onConnection('connecting');
      try {
        const ticket = await mint({ signal: connectMint.signal });
        if (!epoch.current()) return;
        const url = new URL(path, this.options.baseUrl);
        url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
        const next = new this.socketConstructor(url.href, [liveTicketSubprotocol(ticket.ticket)]);
        socket = next;
        const sendCurrent = (value: unknown) => epoch.current() && send(value);
        // Starts the one ticket mint this connection may have in flight and returns at once, so
        // later queued frames keep draining. The mint owns its deadline because the fetcher may
        // ignore the abort signal; `retire` cancels it together with the epoch.
        const requestReauth = () => {
          if (reauthMint) return;
          const controller = new AbortController();
          reauthMint = controller;
          void mint({ signal: controller.signal })
            .then(
              value => sendCurrent({ type: 'reauth', ticket: value.ticket }),
              (error: unknown) => {
                if (epoch.current()) reconnect(failure(error));
              }
            )
            .finally(() => {
              if (reauthMint === controller) reauthMint = undefined;
            });
        };
        const drain = async () => {
          if (draining) return;
          draining = true;
          try {
            while (epoch.current() && queue.length > 0) {
              const item = queue.shift();
              if (!item) return;
              epoch.release(item.bytes);
              const frame = liveEnvelopeSchema.parse(JSON.parse(item.data));
              item.data = '';
              if (frame.channel === 'control') {
                const body = record(frame.body);
                if (frame.type === 'hello') {
                  if (typeof body['reconnectAfterMs'] === 'number')
                    reconnectAfterMs = clampLiveReconnectAfterMs(body['reconnectAfterMs']);
                  greeted = true;
                  connectBackoffMs = connectBackoffFloorMs;
                  onConnection('connected');
                  scheduleRenewal(body);
                }
                if (frame.type === 'reauth_required') requestReauth();
                if (frame.type === 'reauthorized') scheduleRenewal(body);
              }
              await onFrame(frame, sendCurrent, epoch, item.bytes);
            }
          } catch (error) {
            epoch.fail(error);
          } finally {
            draining = false;
          }
        };
        next.onerror = () => {
          if (epoch.current()) next.close();
        };
        next.onclose = () => epoch.fail(undefined);
        next.onmessage = event => {
          if (!epoch.current() || typeof event['data'] !== 'string') return;
          const data = event['data'];
          const bytes = data.length * 2;
          if (bytes > liveFrameBytes || !epoch.retain(bytes)) {
            epoch.fail(
              new NativeSyncError(
                bytes > liveFrameBytes ? 'live_frame_too_large' : 'live_backlog_overflow'
              )
            );
            return;
          }
          queue.push({ data, bytes });
          void drain();
        };
      } catch (error) {
        if (epoch.current()) epoch.fail(failure(error));
      }
    };
    void connect();
    return {
      send,
      restart: () => {
        stopped = false;
        generation++;
        connectBackoffMs = connectBackoffFloorMs;
        retire?.();
        retire = undefined;
        clearTimeout(reconnectTimer);
        clearTimeout(renewalTimer);
        socket?.close();
        socket = undefined;
        void connect();
      },
      close: () => {
        stopped = true;
        generation++;
        retire?.();
        retire = undefined;
        clearTimeout(reconnectTimer);
        clearTimeout(renewalTimer);
        socket?.close();
        socket = undefined;
      },
    };
  }
  connectPresence(
    listener: (state: NativePresenceState) => void,
    organizationID?: string
  ): NativePresenceConnection {
    let state: NativePresenceState = { connection: 'connecting', instances: [] };
    const pending = new Map<
      string,
      {
        resolve: (value: NativeInstanceReply) => void;
        timer: ReturnType<typeof setTimeout>;
        instanceID: string;
      }
    >();
    const publish = (patch: Partial<NativePresenceState>) => {
      state = { ...state, ...patch };
      listener(state);
    };
    const settleUnknown = () => {
      for (const [commandID, call] of pending) {
        clearTimeout(call.timer);
        call.resolve({ commandID, instanceID: call.instanceID, status: 'unknown' });
      }
      pending.clear();
    };
    const connection = this.socket(
      '/v1/presence',
      '/v1/presence/ticket',
      organizationID,
      (frame, send) => {
        if (frame.channel !== 'control') return;
        const body = record(frame.body);
        if (frame.type === 'hello') send({ type: 'subscribe' });
        if (frame.type === 'instances')
          publish({ instances: z.array(instanceSchema).parse(body['instances']) });
        if (
          frame.type === 'reply' ||
          (frame.type === 'command_status' && body['status'] === 'unknown')
        ) {
          if (typeof body['commandID'] !== 'string') return;
          const call = pending.get(body['commandID']);
          if (!call || body['instanceID'] !== call.instanceID) return;
          clearTimeout(call.timer);
          pending.delete(body['commandID']);
          call.resolve({
            commandID: body['commandID'],
            instanceID: call.instanceID,
            status: frame.type === 'reply' ? 'replied' : 'unknown',
            body: body['payload'],
          });
        }
        if (frame.type === 'error')
          publish({
            error: typeof body['code'] === 'string' ? body['code'] : 'Presence command failed',
          });
      },
      (connection, error) => {
        if (connection === 'disconnected') settleUnknown();
        publish({ connection, error, ...(connection === 'disconnected' ? { instances: [] } : {}) });
      }
    );
    return {
      command: (instanceID: string, type: NativeInstanceCommand, body: unknown = {}) => {
        if (
          state.connection !== 'connected' ||
          !state.instances.some(entry => entry.instanceID === instanceID && entry.online)
        ) {
          return Promise.reject<NativeInstanceReply>(new NativeSyncError('instance_offline'));
        }
        const commandID = cloudAgentSdkRuntime.randomUUID();
        // ES2022/Hermes consumers do not provide Promise.withResolvers.
        return new Promise<NativeInstanceReply>((resolve, reject) => {
          const timer = setTimeout(() => {
            pending.delete(commandID);
            resolve({ commandID, instanceID, status: 'unknown' });
          }, 10_000);
          pending.set(commandID, { resolve, timer, instanceID });
          if (!connection.send({ channel: 'commands', type, instanceID, commandID, body })) {
            clearTimeout(timer);
            pending.delete(commandID);
            reject(new NativeSyncError('instance_offline'));
          }
        });
      },
      close: () => {
        connection.close();
        settleUnknown();
      },
    };
  }
  /** Read canonical native history using the same tenant-scoped grant as live control. */
  getSnapshot(
    sessionID: string,
    organizationID?: string,
    signal?: AbortSignal
  ): Promise<NativeSnapshot> {
    return fetchNativeSnapshot(
      <T>(route: string, init?: RequestInit) => this.request<T>(route, init, organizationID),
      sessionID,
      signal,
      (route: string, advertisedBytes: number, init?: RequestInit) =>
        this.requestAsset(route, advertisedBytes, init, organizationID),
      this.snapshotBlobs
    );
  }

  connectSession(
    sessionID: string,
    listener: (state: NativeSessionState) => void,
    organizationID?: string
  ): NativeSessionConnection {
    const path = `/v1/sessions/${encodeURIComponent(sessionID)}`;
    let state: NativeSessionState = {
      connection: 'connecting',
      runnerConnected: false,
      messages: [],
      pending: {
        permissions: [],
        questions: [],
        unreadableQuestions: [],
        unreadablePermissions: [],
      },
      events: [],
      commands: {},
    };
    let lastSeq: number | undefined;
    let snapshotPosition = -1;
    let identity: { incarnation: string; runID?: string } | undefined;
    let closed = false;
    type Recovery = {
      attempt: number;
      replay: { frame: NativeEvent; bytes: number }[];
      requirements: Map<number, NativeRecoveryRequirement>;
      completed: boolean;
      cancel: () => void;
      /** Settles when this run stops, whether it recovered or gave up. */
      done: Promise<void>;
    };
    let recovery: Recovery | undefined;
    let liveEpoch: SocketEpoch | undefined;
    let integrityError: string | undefined;
    let failureError: string | undefined;
    let snapshotFailures = 0;
    let snapshotFailure: string | undefined;
    let missingSessionFailures = 0;
    let integrityGap = false;
    let quarantined: { seq: number; position: number }[] = [];
    let remoteState: NativeEvent | undefined;
    const clearedIDs = new Set<string>();
    /**
     * The published transcript's first entry per id: the previous-entry source for the entries
     * one frame reports. It mirrors `state.messages` exactly, so a frame that reports nothing
     * leaves it untouched.
     */
    let known = new Map<string, NativeSnapshotMessage>();
    /** The retained live frames, oldest first, bounded by count and by raw frame bytes. */
    const ring: { frame: NativeEvent; bytes: number }[] = [];
    let ringBytes = 0;
    /** Commands this client issued or asked about; the service cannot add any other. */
    const trackedCommands = new Set<string>();
    /** Active POST/poll requests per command id so one failing poll never untracks another. */
    const inFlightCommands = new Map<string, number>();
    const indexPublished = (messages: NativeSnapshotMessage[]) => {
      known = indexNativeMessages(messages);
      return messages;
    };
    /** The published ring: the current remote state, then the retained live frames. */
    const publishedEvents = (): NativeEvent[] => {
      const recent = ring.map(item => item.frame);
      return remoteState ? [remoteState, ...recent] : recent;
    };
    const recordEvent = (frame: NativeEvent, bytes: number) => {
      if (frame.type === 'remote.state') {
        ring.length = 0;
        ringBytes = 0;
        remoteState = frame;
        return;
      }
      ring.push({ frame, bytes });
      ringBytes += bytes;
      // The newest frame always stays, whatever its size.
      while (
        ring.length > 1 &&
        (ring.length > EVENT_RING_LIMIT || ringBytes > NATIVE_SYNC_EVENT_RING_BYTES)
      )
        ringBytes -= ring.shift()?.bytes ?? 0;
    };
    const publish = (patch: Partial<NativeSessionState>) => {
      if (closed) return;
      if ('error' in patch) failureError = patch.error;
      const error =
        integrityError && failureError && integrityError !== failureError
          ? `${integrityError} ${failureError}`
          : (integrityError ?? failureError);
      state = { ...state, ...patch, error };
      listener(state);
    };
    const pruneTrackedCommands = (keepID?: string) => {
      if (trackedCommands.size <= NATIVE_SYNC_TRACKED_COMMANDS) return;
      // Only a settled command with no active request leaves: dropping one in flight loses its outcome.
      const commands = { ...state.commands };
      let evicted = false;
      for (const id of trackedCommands) {
        if (trackedCommands.size <= NATIVE_SYNC_TRACKED_COMMANDS) break;
        const status = commands[id];
        if (
          id === keepID ||
          (inFlightCommands.get(id) ?? 0) > 0 ||
          status === undefined ||
          status === 'queued'
        )
          continue;
        trackedCommands.delete(id);
        delete commands[id];
        evicted = true;
      }
      if (evicted) publish({ commands });
    };
    const trackCommand = (commandID: string) => {
      trackedCommands.add(commandID);
      inFlightCommands.set(commandID, (inFlightCommands.get(commandID) ?? 0) + 1);
      pruneTrackedCommands(commandID);
    };
    const releaseCommandRequest = (commandID: string) => {
      const remaining = (inFlightCommands.get(commandID) ?? 1) - 1;
      if (remaining > 0) {
        inFlightCommands.set(commandID, remaining);
        return remaining;
      }
      inFlightCommands.delete(commandID);
      pruneTrackedCommands(commandID);
      return 0;
    };
    /** A command whose request failed has no status to wait for, so it must not hold a place. */
    const untrackFailedCommand = (commandID: string) => {
      if (releaseCommandRequest(commandID) === 0 && state.commands[commandID] === undefined)
        trackedCommands.delete(commandID);
    };
    /** An acknowledgement of another command says nothing about the one that was asked. */
    const readCommandAck = (value: unknown, commandID: string) => {
      const ack = commandAckSchema.parse(value);
      if (ack.commandID !== commandID) throw new NativeSyncError('invalid_command_ack');
      return ack;
    };
    // Status moves only forward: a late POST/poll answer must not regress a frame-reported delivery.
    const recordCommandStatus = (
      commandID: string,
      status: z.infer<typeof commandStatusSchema>
    ): z.infer<typeof commandStatusSchema> => {
      if (!trackedCommands.has(commandID)) return status;
      const current = state.commands[commandID];
      if (current !== undefined && commandStatusRank[current] >= commandStatusRank[status]) {
        if (current !== 'queued') pruneTrackedCommands();
        return current;
      }
      publish({ commands: { ...state.commands, [commandID]: status } });
      if (status !== 'queued') pruneTrackedCommands(commandID);
      return status;
    };
    /**
     * Published messages never carry a cleared id, so only a frame that reports a cleared entry
     * can make the filter necessary; a frame that reports nothing keeps the full filter.
     */
    const visible = (
      messages: NativeSnapshotMessage[],
      changed: NativeSnapshotMessage[] | undefined
    ) => {
      if (clearedIDs.size === 0) return messages;
      if (changed !== undefined && !changed.some(item => clearedIDs.has(item.message.id)))
        return messages;
      return messages.filter(item => !clearedIDs.has(item.message.id));
    };
    const beyond = (frame: NativeEvent, position: number) => {
      const syncPosition = record(frame.body)['syncPosition'];
      const ephemeral = frame.type.endsWith('.delta') || frame.type === 'session.tool.progress';
      return (
        typeof syncPosition !== 'number' ||
        syncPosition > position ||
        (ephemeral && syncPosition === position)
      );
    };
    const readSnapshot = (epoch: SocketEpoch, signal = epoch.signal) =>
      this.getSnapshot(sessionID, organizationID, signal);
    const snapshot = async (epoch: SocketEpoch) => {
      const next = await readSnapshot(epoch);
      if (!epoch.current() || next.position < snapshotPosition) return;
      missingSessionFailures = 0;
      snapshotPosition = next.position;
      pruneQuarantined(next.position);
      integrityError =
        quarantined.length === 0 && integrityError === projectedFrameGap
          ? undefined
          : integrityError;
      const messages = indexPublished(visible(next.messages, undefined));
      publish({
        session: next.session,
        snapshot: { position: next.position, revision: next.revision },
        messages,
        assetURLs: next.assetURLs,
        unavailableAssetKeys: next.unavailableAssetKeys,
        pendingSnapshotMessageIDs: owedPendingSnapshotIDs(
          state.pendingSnapshotMessageIDs,
          next.messages,
          next.assetURLs,
          undefined,
          new Set<string>(next.unavailableAssetKeys)
        ),
      });
    };
    const markGap = () => {
      if (snapshotFailure) return;
      integrityGap = true;
      integrityError = 'Native transcript may be incomplete because live replay is unavailable.';
      publish({});
    };
    /**
     * One failed snapshot cycle. At the limit this returns the permanent error that settles
     * the connection, and `refresh()` starts the streak again.
     */
    const noteSnapshotFailure = (error: unknown) => {
      if (isPermanent(error)) return undefined;
      if (error instanceof NativeSyncError && error.status === 404) return undefined;
      // A canceled read says nothing about the transcript, whichever signal canceled it.
      if (
        (error instanceof NativeSyncError && error.code === 'request_canceled') ||
        (error instanceof Error && error.name === 'AbortError')
      )
        return undefined;
      snapshotFailures += 1;
      if (snapshotFailures < SNAPSHOT_FAILURE_LIMIT) return undefined;
      const cause = reason(error);
      const message = `Native transcript is unavailable: ${/[.!?]$/.test(cause) ? cause : `${cause}.`} Open the session again to retry.`;
      snapshotFailure = message;
      integrityError = undefined;
      publish({ snapshotFailure: { error: message }, error: message });
      return Object.assign(new Error(message), { code: 'snapshot_unavailable' });
    };
    const noteMissingSession = (error: unknown) => {
      if (!isMissingSession(error)) return undefined;
      missingSessionFailures += 1;
      if (missingSessionFailures < MISSING_SESSION_FAILURE_LIMIT) return undefined;
      const cause = reason(error);
      const message = `Native session is unavailable: ${/[.!?]$/.test(cause) ? cause : `${cause}.`} Open the session again to retry.`;
      snapshotFailure = message;
      integrityError = undefined;
      publish({ snapshotFailure: { error: message }, error: message });
      return Object.assign(new Error(message), { code: 'snapshot_unavailable' });
    };
    const pruneQuarantined = (position: number) => {
      quarantined = quarantined.filter(entry => entry.position > position);
    };
    /** The live transcript facts every recovery decision shares. */
    const transcriptFacts = (): NativeTranscriptFacts => ({
      session: state.session,
      messages: state.messages,
      assetURLs: state.assetURLs,
      pendingSnapshotMessageIDs: state.pendingSnapshotMessageIDs,
      quarantinedFrames: quarantined.length,
      unavailableAssetKeys: state.unavailableAssetKeys,
    });
    /**
     * A snapshot cycle is successful only when nothing it could not certify remains: a read
     * that returns, yet still leaves a gap, is a failure cycle.
     */
    const transcriptSettled = () => !transcriptHasGap(transcriptFacts());
    /** A settled transcript owns no terminal failure, so the published marker goes with it. */
    const settleSnapshotStreak = () => {
      snapshotFailures = 0;
      if (snapshotFailure === undefined) return;
      snapshotFailure = undefined;
      publish({ snapshotFailure: undefined, error: undefined });
    };
    const recoverIncomplete = (epoch: SocketEpoch, force = false) => {
      if (recovery || !epoch.current() || (!force && !transcriptHasGap(transcriptFacts()))) return;
      const controller = new AbortController();
      // ES2022/Hermes consumers do not provide Promise.withResolvers.
      let settle: () => void = () => {};
      const done = new Promise<void>(resolve => {
        settle = resolve;
      });
      const current: Recovery = {
        attempt: 0,
        replay: [],
        requirements: new Map(),
        completed: false,
        done,
        cancel: () => {
          if (current.replay.length > 0) markGap();
          dispose();
        },
      };
      recovery = current;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let wake: (() => void) | undefined;
      const dispose = () => {
        clearTimeout(timer);
        controller.abort();
        wake?.();
        for (const item of current.replay) epoch.release(item.bytes);
        current.replay.length = 0;
        current.requirements.clear();
        if (recovery === current) recovery = undefined;
        // A cancelled run still answers its caller; settling twice is a no-op.
        settle();
      };
      epoch.signal.addEventListener('abort', current.cancel, { once: true });
      void (async () => {
        for (;;) {
          // ES2022/Hermes consumers do not provide Promise.withResolvers.
          await new Promise<void>(resolve => {
            wake = resolve;
            timer = setTimeout(resolve, 250 * 2 ** current.attempt++);
          });
          if (!epoch.current() || recovery !== current) return;
          let next: NativeSnapshot;
          try {
            next = await readSnapshot(epoch, controller.signal);
          } catch (error) {
            if (!epoch.current() || recovery !== current) return;
            if (isPermanent(error)) {
              epoch.fail(error);
              return;
            }
            const missing = noteMissingSession(error);
            if (missing) {
              epoch.fail(missing);
              return;
            }
            if (current.attempt >= 4) {
              const stop = noteSnapshotFailure(error);
              if (stop) {
                epoch.fail(stop);
                return;
              }
              integrityError = `Native transcript recovery is incomplete: ${reason(error)}`;
              publish({});
              return;
            }
            continue;
          }
          if (!epoch.current() || recovery !== current) return;
          missingSessionFailures = 0;
          const stale = next.position < snapshotPosition;
          let messages = next.messages;
          let session = next.session;
          let assetURLs = next.assetURLs;
          let ownedMessages = false;
          let messagesByID = indexNativeMessages(messages);
          let messagesUnique = messagesByID.size === messages.length;
          const requiredReplay = new Set(current.requirements.keys());
          if (!stale) {
            for (const [seq, requirement] of current.requirements)
              if (snapshotCoversLiveGap(next, requirement)) current.requirements.delete(seq);
          }
          for (const item of current.replay) {
            const ephemeral =
              item.frame.type.endsWith('.delta') || item.frame.type === 'session.tool.progress';
            if (
              !ephemeral &&
              requiredReplay.has(item.frame.seq) &&
              !current.requirements.has(item.frame.seq)
            )
              continue;
            if (
              !beyond(item.frame, next.position) &&
              !current.requirements.has(item.frame.seq) &&
              !(ephemeral && requiredReplay.has(item.frame.seq))
            )
              continue;
            const previousLength = messages.length;
            const previousMessages = messages;
            const projection = ownedMessages
              ? projectNativeEvent(messages, item.frame, session, { mutable: true })
              : projectNativeEvent(messages, item.frame, session);
            messages = projection.messages;
            if (messages !== previousMessages) ownedMessages = true;
            if (
              projection.changed !== undefined &&
              messagesUnique &&
              appendedIDsAreNew(messagesByID, messages, previousLength)
            ) {
              assetURLs = nativeAssetURLsAfterMessages(messagesByID, projection.changed, assetURLs);
              for (const entry of projection.changed) messagesByID.set(entry.message.id, entry);
              messagesUnique = messagesByID.size === messages.length;
            } else {
              assetURLs = nativeAssetURLsAfterMessages(messagesByID, messages, assetURLs);
              messagesByID = indexNativeMessages(messages);
              messagesUnique = messagesByID.size === messages.length;
            }
            session = applyNativeSessionEvent(session, item.frame);
          }
          if (!stale) {
            snapshotPosition = next.position;
            const requiredMessageIDs = new Set(
              [...current.requirements.values()].map(requirement => requirement.messageID)
            );
            const published = indexPublished(visible(messages, undefined));
            publish({
              session,
              snapshot: { position: next.position, revision: next.revision },
              messages: published,
              assetURLs,
              unavailableAssetKeys: next.unavailableAssetKeys,
              pendingSnapshotMessageIDs: owedPendingSnapshotIDs(
                state.pendingSnapshotMessageIDs,
                next.messages,
                next.assetURLs,
                requiredMessageIDs,
                new Set<string>(next.unavailableAssetKeys)
              ),
            });
          }
          // A stale snapshot cannot prune replay needed by a later consistent read.
          if (!stale) {
            current.replay = current.replay.filter(item => {
              if (beyond(item.frame, next.position) || current.requirements.has(item.frame.seq))
                return true;
              epoch.release(item.bytes);
              return false;
            });
            pruneQuarantined(next.position);
          }
          if (!transcriptHasGap(transcriptFacts())) {
            // A snapshot read cannot prove live replay loss is repaired, so the notice stays
            // until `refresh()` reads the transcript again.
            if (!integrityGap) {
              integrityError = undefined;
              publish({ error: undefined });
            }
            current.completed = true;
            if (transcriptSettled()) settleSnapshotStreak();
            return;
          }
          if (current.attempt >= 4) {
            const stop = noteSnapshotFailure(
              new Error('Native transcript recovery is incomplete.')
            );
            if (stop) {
              epoch.fail(stop);
              return;
            }
            integrityError = 'Native transcript recovery is incomplete.';
            publish({});
            return;
          }
        }
      })()
        .catch((error: unknown) => {
          if (epoch.current() && recovery === current) publish({ error: reason(error) });
        })
        .finally(() => {
          epoch.signal.removeEventListener('abort', current.cancel);
          if (!current.completed && current.replay.length > 0 && epoch.current()) markGap();
          dispose();
          settle();
        });
    };
    const connection = this.socket(
      `${path}/live`,
      `${path}/live-ticket`,
      organizationID,
      async (frame, send, epoch, bytes) => {
        liveEpoch = epoch;
        const body = record(frame.body);
        if (frame.channel === 'control') {
          if (frame.type === 'hello') {
            publish({ runnerConnected: body['runnerConnected'] === true });
            if (lastSeq === undefined) {
              try {
                await snapshot(epoch);
              } catch (error) {
                // A read the retiring socket canceled never described the transcript.
                if (!epoch.current()) throw error;
                throw noteMissingSession(error) ?? noteSnapshotFailure(error) ?? error;
              }
              if (!epoch.current()) return;
              if (transcriptSettled()) settleSnapshotStreak();
              lastSeq = frame.seq;
            }
            send({ type: 'subscribe', afterSeq: lastSeq });
            recoverIncomplete(epoch);
          }
          if (frame.type === 'reset_required') {
            markGap();
            recovery?.cancel();
            try {
              await snapshot(epoch);
            } catch (error) {
              if (!epoch.current()) throw error;
              throw noteMissingSession(error) ?? noteSnapshotFailure(error) ?? error;
            }
            if (!epoch.current()) return;
            if (transcriptSettled()) settleSnapshotStreak();
            lastSeq = typeof body['seq'] === 'number' ? body['seq'] : frame.seq;
            send({ type: 'subscribe', afterSeq: lastSeq });
            recoverIncomplete(epoch);
          }
          if (
            frame.type === 'subscribed' &&
            state.session &&
            !integrityGap &&
            !transcriptHasGap(transcriptFacts())
          ) {
            integrityError = undefined;
            publish({ error: undefined });
          }
          if (frame.type === 'runner_status') {
            if (body['runnerConnected'] !== true) identity = undefined;
            publish({ runnerConnected: body['runnerConnected'] === true });
          }
          if (frame.type === 'command_status' && typeof body['commandID'] === 'string') {
            const parsed = commandAckSchema.safeParse({
              commandID: body['commandID'],
              status: body['status'],
            });
            if (parsed.success) recordCommandStatus(parsed.data.commandID, parsed.data.status);
          }
          if (frame.type === 'error')
            publish({
              error: typeof body['code'] === 'string' ? body['code'] : 'Session command failed',
            });
          return;
        }
        if (frame.channel !== 'events' || (lastSeq !== undefined && frame.seq <= lastSeq)) return;
        // A frame this client cannot project is retained as an integrity-gap record
        // before its cursor advances; the transcript is repaired from a canonical snapshot.
        const projectEventsFrame = () => {
          const projection = beyond(frame, snapshotPosition)
            ? projectNativeEvent(state.messages, frame, state.session)
            : undefined;
          const changed = projection?.changed;
          const messages = projection ? visible(projection.messages, changed) : state.messages;
          const pending = reduceNativePendingRequests(state.pending, frame);
          const session = applyNativeSessionEvent(state.session, frame);
          const isPending = pendingLookup(state.pendingSnapshotMessageIDs);
          const unavailable = new Set<string>(state.unavailableAssetKeys);
          // A frame that reports the entries it touched, none of them hidden by a local clear,
          // only needs those entries examined. An entry the frame did not touch keeps its
          // identity, so today's scan skips it too unless an asset key disappeared — which
          // instead takes the whole-transcript path below. Anything else keeps that path, and
          // it also refreshes the per-id bookkeeping.
          const tracked =
            changed !== undefined &&
            known.size === state.messages.length &&
            appendedIDsAreNew(known, messages, state.messages.length) &&
            !changed.some(item => clearedIDs.has(item.message.id));
          const changedAssets = tracked
            ? nativeAssetURLsAfterMessages(known, changed, state.assetURLs)
            : state.assetURLs;
          const fast = tracked && changedAssets === state.assetURLs;
          let assetURLs: Readonly<Record<string, string>> | undefined;
          let newGaps: NativeSnapshotMessage[];
          if (fast) {
            assetURLs = changedAssets;
            newGaps = nativeGapMessages(changed, known, assetURLs, isPending, false, unavailable);
          } else {
            const previousByID = indexNativeMessages(state.messages);
            assetURLs = nativeAssetURLsAfterMessages(previousByID, messages, state.assetURLs);
            newGaps = nativeGapMessages(
              messages,
              previousByID,
              assetURLs,
              isPending,
              assetURLs !== state.assetURLs,
              unavailable
            );
          }
          let pendingSnapshotMessageIDs = state.pendingSnapshotMessageIDs;
          if (newGaps.length)
            pendingSnapshotMessageIDs = [
              ...new Set([
                ...(pendingSnapshotMessageIDs ?? []),
                ...newGaps.map(item => item.message.id),
              ]),
            ];
          if (frame.type === 'session.moved') {
            const messageID = messageIDFromEventID(record(body['data'])['id']);
            if (!messages.some(item => item.message.id === messageID && !item.incomplete))
              pendingSnapshotMessageIDs = [
                ...new Set([...(pendingSnapshotMessageIDs ?? []), messageID]),
              ];
          }
          return {
            messages,
            pending,
            session,
            assetURLs,
            newGaps,
            pendingSnapshotMessageIDs,
            changed,
            fast,
          };
        };
        const projected = (() => {
          try {
            return projectEventsFrame();
          } catch {
            quarantined.push({
              seq: frame.seq,
              position:
                typeof body['syncPosition'] === 'number'
                  ? body['syncPosition']
                  : snapshotPosition + 1,
            });
            lastSeq = frame.seq;
            integrityError = projectedFrameGap;
            publish({});
            if (!recovery) recoverIncomplete(epoch, true);
            return undefined;
          }
        })();
        if (!projected) return;
        const {
          messages,
          pending,
          session,
          assetURLs,
          newGaps,
          pendingSnapshotMessageIDs,
          changed,
          fast,
        } = projected;
        if (!recovery && (!session || newGaps.length || pendingSnapshotMessageIDs?.length))
          recoverIncomplete(epoch, true);
        if (recovery) {
          if (!epoch.retain(bytes)) {
            epoch.fail(new NativeSyncError('live_backlog_overflow'));
            return;
          }
          recovery.replay.push({ frame, bytes });
          for (const item of newGaps)
            recovery.requirements.set(frame.seq, {
              frame,
              messageID: item.message.id,
              revision: state.snapshot?.revision ?? -1,
              position:
                typeof body['syncPosition'] === 'number' ? body['syncPosition'] : snapshotPosition,
              files: readKilo2FileReferences(item.message),
            });
        }
        if (typeof body['incarnation'] === 'string')
          identity = {
            incarnation: body['incarnation'],
            ...(typeof body['runID'] === 'string' ? { runID: body['runID'] } : {}),
          };
        if (fast && changed) {
          for (const item of changed) known.set(item.message.id, item);
        } else indexPublished(messages);
        recordEvent(frame, bytes);
        // The frame is retained: acknowledge the cursor before notifying a consumer, so a
        // throwing listener cannot replay the same sequence for ever.
        lastSeq = frame.seq;
        publish({
          events: publishedEvents(),
          session,
          pending,
          messages,
          assetURLs,
          pendingSnapshotMessageIDs,
        });
        if (
          frame.type === 'session.moved' ||
          (frame.type.startsWith('session.execution.') &&
            frame.type !== 'session.execution.started') ||
          newGaps.length ||
          !session
        )
          recoverIncomplete(epoch);
      },
      (connection, error) => {
        const backlog = error === 'live_backlog_overflow' || error === 'live_frame_too_large';
        if (backlog) {
          if (lastSeq === undefined) integrityGap = true;
          const exceeded =
            error === 'live_frame_too_large'
              ? 'live frame exceeded the size limit'
              : 'live backlog exceeded the limit';
          integrityError = integrityGap
            ? `Native transcript may be incomplete because its ${exceeded}.`
            : `Native ${exceeded}. Recovering ordered replay.`;
        }
        publish({
          connection,
          error: backlog ? undefined : error,
          ...(connection !== 'connected' ? { runnerConnected: false } : {}),
        });
      },
      noteMissingSession
    );
    const command = async (
      type: string,
      body: unknown,
      options: { liveOnly?: boolean; ttlMs?: number } = {}
    ) => {
      if (closed) throw new NativeSyncError('connection_closed');
      if (options.liveOnly && (state.connection !== 'connected' || !state.runnerConnected))
        throw new NativeSyncError('runner_offline');
      const commandID = cloudAgentSdkRuntime.randomUUID();
      trackCommand(commandID);
      try {
        const result = readCommandAck(
          await this.request(
            `${path}/commands`,
            {
              method: 'POST',
              body: JSON.stringify({ channel: 'commands', commandID, type, body, ...options }),
            },
            organizationID
          ),
          commandID
        );
        releaseCommandRequest(commandID);
        recordCommandStatus(result.commandID, result.status);
        return result.commandID;
      } catch (error) {
        untrackFailedCommand(commandID);
        throw error;
      }
    };
    const live = (type: string, body: Record<string, unknown> = {}) => {
      if (!identity?.runID)
        return Promise.reject<string>(new NativeSyncError('active_run_unknown'));
      return command(type, { ...body, ...identity }, { liveOnly: true });
    };
    /** A local clear hides every published id, so the per-id bookkeeping goes with them. */
    const clearTranscript = () => {
      for (const item of state.messages) clearedIDs.add(item.message.id);
      known.clear();
      clearNativeConversationProjectionCache(sessionID);
      publish({ messages: [] });
    };
    return {
      sendMessage: (text: string, options: { queueIfOffline?: boolean; ttlMs?: number } = {}) => {
        if (!text.trim()) return Promise.reject<string>(new NativeSyncError('empty_message'));
        return command(
          'send_message',
          { text },
          {
            liveOnly: !options.queueIfOffline,
            ...(options.ttlMs === undefined ? {} : { ttlMs: options.ttlMs }),
          }
        );
      },
      interrupt: () => live('interrupt'),
      respondPermission: (requestID: string, reply: 'once' | 'always' | 'reject') =>
        live('permission_respond', { requestID, reply }),
      replyQuestion: (requestID: string, answers: string[][]) =>
        live('question_reply', { requestID, answers }),
      rejectQuestion: (requestID: string) => live('question_reject', { requestID }),
      sendCommand: (input: string, args?: string) => {
        const name = input.trim().replace(/^\//, '').split(/\s+/, 1)[0];
        if (name === 'clear') {
          clearTranscript();
          return Promise.resolve('local-clear');
        }
        if (!isNativeCommand(name))
          return Promise.reject<string>(new NativeSyncError('unsafe_command'));
        return command(
          'send_command',
          { command: input, ...(args === undefined ? {} : { args }) },
          { liveOnly: true }
        );
      },
      getCommandStatus: async (commandID: string) => {
        trackCommand(commandID);
        try {
          const result = readCommandAck(
            await this.request(
              `${path}/commands/${encodeURIComponent(commandID)}`,
              undefined,
              organizationID
            ),
            commandID
          );
          releaseCommandRequest(commandID);
          return recordCommandStatus(result.commandID, result.status);
        } catch (error) {
          untrackFailedCommand(commandID);
          throw error;
        }
      },
      requestRecovery: async () => {
        if (closed) return;
        // Already whole: nothing to fetch, so the retry resolves at once.
        const unavailable = new Set<string>(state.unavailableAssetKeys);
        if (
          state.session &&
          !state.messages.some(
            item =>
              item.incomplete ||
              hasUnresolvedKilo2Assets(item.message, state.assetURLs, unavailable)
          ) &&
          !state.pendingSnapshotMessageIDs?.length
        )
          return;
        const epoch = liveEpoch;
        if (!epoch?.current()) return;
        // Re-enters the recovery loop over the live socket; the socket stays open.
        recoverIncomplete(epoch, true);
        await recovery?.done;
      },
      clear: () => {
        clearTranscript();
      },
      refresh: () => {
        if (closed) return;
        // Retire any in-flight recovery first: its cancel path publishes the replay-loss notice,
        // which this reset then supersedes instead of leaving it set behind the retry.
        recovery?.cancel();
        snapshotFailures = 0;
        snapshotFailure = undefined;
        missingSessionFailures = 0;
        lastSeq = undefined;
        snapshotPosition = -1;
        integrityGap = false;
        // A frame the client could not project keeps its warning until a snapshot read covers it.
        integrityError ??= quarantined.length === 0 ? undefined : projectedFrameGap;
        publish({ snapshotFailure: undefined, error: undefined });
        // A retry is a clean read of the authoritative transcript: the next hello reads it
        // again instead of resuming from the cursor that preceded the failure, and a reset
        // transcript at a lower position is accepted.
        connection.restart();
      },
      close: () => {
        closed = true;
        connection.close();
        recovery?.cancel();
        // The closed session's snapshot history is gone, so its retained attachment bodies
        // leave with it instead of occupying the shared budget.
        this.snapshotBlobs.forgetSession(sessionID);
        clearNativeConversationProjectionCache(sessionID);
        state = {
          ...state,
          session: undefined,
          snapshot: undefined,
          pendingSnapshotMessageIDs: undefined,
          assetURLs: undefined,
          unavailableAssetKeys: undefined,
          messages: [],
          pending: {
            permissions: [],
            questions: [],
            unreadableQuestions: [],
            unreadablePermissions: [],
          },
          events: [],
          commands: {},
          snapshotFailure: undefined,
        };
        clearedIDs.clear();
        known.clear();
        remoteState = undefined;
        ring.length = 0;
        ringBytes = 0;
        trackedCommands.clear();
        inFlightCommands.clear();
        identity = undefined;
        liveEpoch = undefined;
      },
    };
  }
}
