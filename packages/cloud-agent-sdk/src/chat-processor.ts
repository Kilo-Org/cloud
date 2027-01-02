import {
  normalizeMissingPartText,
  normalizeMissingPatchFiles,
  normalizeToolPartState,
  shouldEmitToolAttachment,
  stripPartContentIfFile,
  toolPartAttachments,
} from './part-utils';
import type { ChatEvent } from './normalizer';
import type { SessionStorage } from './storage/types';
import {
  storageVersions,
  createStorageVersions,
  setRowVersion,
  messageVersionKey,
  rowVersionKey,
  canonicalSessionId,
  type StorageVersions,
} from './storage/versions';
import type { UserMessage, TextPart, Part } from '@kilocode/app-shared/opencode';

type ChatProcessor = {
  process(event: ChatEvent): boolean;
  /**
   * Materialize a synthetic user message from a `cloud.message.queued` server
   * event, unless an authoritative message with the same id already exists.
   * The synthetic message is overwritten when the wrapper later emits the
   * real `message.updated` payload for the same id. The server queue time is
   * recorded as `queuedAt`, also on an existing optimistic row, so the row is
   * ordered by server time until its native row arrives.
   */
  synthesizeQueuedUserMessage(input: {
    messageId: string;
    sessionId: string;
    content: string | undefined;
    createdAt?: number | undefined;
  }): void;
  /**
   * Re-key stored rows and version state onto the current canonical session
   * id after a caller reports one (for example a native root id discovered
   * after earlier events used the route alias).
   */
  reconcileCanonicalSession(): void;
};

type SessionIdMatcher = (a: string, b: string) => boolean;

const EXACT_SESSION_ID: SessionIdMatcher = (a, b) => a === b;

function nonEmptySessionId(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function conflictsWithOwner(
  owner: unknown,
  sessionId: string | undefined,
  matchesSessionId: SessionIdMatcher
): boolean {
  const normalized = nonEmptySessionId(owner);
  if (normalized === undefined || normalized === sessionId) return false;
  if (sessionId === undefined) return true;
  return !matchesSessionId(normalized, sessionId);
}

function eventIdentity(event: ChatEvent): { sessionId: string; messageId: string } {
  switch (event.type) {
    case 'message.updated':
      return { sessionId: event.info.sessionID, messageId: event.info.id };
    case 'message.part.updated':
      return { sessionId: event.part.sessionID, messageId: event.part.messageID };
    default:
      return { sessionId: event.sessionId, messageId: event.messageId };
  }
}

function hasConflictingStoredPart(
  sessionStorage: SessionStorage,
  messageId: string,
  sessionId: string | undefined,
  matchesSessionId: SessionIdMatcher
): boolean {
  for (const partId of sessionStorage.getPartIds(messageId)) {
    const part = sessionStorage.getPart(messageId, partId);
    if (conflictsWithOwner(part?.sessionID, sessionId, matchesSessionId)) return true;
  }
  return false;
}

function conflictsWithSessionOwner(
  sessionStorage: SessionStorage,
  event: ChatEvent,
  versions: StorageVersions | undefined,
  matchesSessionId: SessionIdMatcher
): boolean {
  const { sessionId, messageId } = eventIdentity(event);
  const incoming = nonEmptySessionId(sessionId);
  const owners = versions?.sessionsByMessageId.get(messageId);
  let trackedMatch = false;
  if (owners) {
    for (const owner of owners) {
      if (!nonEmptySessionId(owner)) continue;
      if (conflictsWithOwner(owner, incoming, matchesSessionId)) return true;
      trackedMatch = true;
    }
  }
  const info = sessionStorage.getMessageInfo(messageId);
  if (info) {
    const owner = nonEmptySessionId(info.sessionID);
    if (owner !== undefined) return conflictsWithOwner(owner, incoming, matchesSessionId);
    return hasConflictingStoredPart(sessionStorage, messageId, incoming, matchesSessionId);
  }
  // A same-session tracked version already names the session; skip scanning
  // parts so versioned streaming stays snapshot-free.
  if (trackedMatch) return false;
  return hasConflictingStoredPart(sessionStorage, messageId, incoming, matchesSessionId);
}

function acceptVersion(
  sessionStorage: SessionStorage,
  event: ChatEvent,
  matchesSessionId: SessionIdMatcher,
  preferredSessionId: string | undefined
): boolean {
  const info = event.type === 'message.updated' ? event.info : undefined;
  const part = event.type === 'message.part.updated' ? event.part : undefined;
  const sessionId =
    info?.sessionID ?? part?.sessionID ?? ('sessionId' in event ? event.sessionId : '');
  const messageId = info?.id ?? part?.messageID ?? ('messageId' in event ? event.messageId : '');
  const partId = part?.id ?? ('partId' in event ? event.partId : undefined);
  let versions = storageVersions.get(sessionStorage);
  if (conflictsWithSessionOwner(sessionStorage, event, versions, matchesSessionId)) return false;
  if (!versions && !event.version) return true;
  if (!versions) {
    versions = createStorageVersions();
    storageVersions.set(sessionStorage, versions);
  }
  const preferred =
    preferredSessionId !== undefined &&
    (preferredSessionId === sessionId || matchesSessionId(preferredSessionId, sessionId))
      ? preferredSessionId
      : undefined;
  const versionSessionId = canonicalSessionId(versions, sessionId, matchesSessionId, preferred);
  const messageKey = messageVersionKey(versionSessionId, messageId);
  const key = rowVersionKey(messageKey, partId);
  const previous = versions.rows.get(key);
  const removedMessage = versions.rows.get(messageKey);
  const version = event.version;
  const floors = versions.removalFloors.get(versionSessionId);
  if (!version) return previous === undefined && !removedMessage?.removed && !floors;
  // Evicted tombstones conservatively fence older pages, not newer history reloads.
  if (
    !previous &&
    floors &&
    (version.cursor <= (floors.get(version.sourceId) ?? -1) ||
      (version.eventId === undefined && !floors.has(version.sourceId)))
  ) {
    return false;
  }

  const current =
    event.type === 'message.removed'
      ? (versions.messages.get(messageKey) ?? previous?.version)
      : previous?.version;
  if (current) {
    if (current.sourceId === version.sourceId) {
      if (version.cursor < current.cursor) return false;
      // Presence is only read here, so resolve it lazily: most events move the
      // cursor and can never dedupe, and resolving it eagerly would read (and
      // on the snapshot backends, rebuild) the message's whole part list per
      // event.
      if (version.cursor === current.cursor) {
        if (previous?.removed) return false;
        const rowPresent =
          partId === undefined
            ? sessionStorage.getMessageInfo(messageId) !== undefined
            : sessionStorage.hasPart
              ? sessionStorage.hasPart(messageId, partId)
              : sessionStorage.getPart(messageId, partId) !== undefined;
        if (rowPresent) return false;
      }
    } else if (current.eventId !== undefined && version.eventId === undefined) {
      return false;
    }
  }
  if (partId !== undefined && removedMessage?.removed) {
    if (
      removedMessage.version.sourceId !== version.sourceId ||
      version.cursor <= removedMessage.version.cursor
    )
      return false;
  }
  const row = {
    version,
    removed: event.type === 'message.removed' || event.type === 'message.part.removed',
    messageId,
    sessionId: versionSessionId,
  };
  setRowVersion(versions, key, row);
  return true;
}

type ChatProcessorOptions = {
  /**
   * Optional sink for tool attachment bytes, called just before the chat
   * processor strips completed tool part attachment data URLs for storage.
   *
   * - Images (any tool): emitted unchanged.
   * - Non-images: emitted only when `part.tool === 'send_file'`.
   *
   * The callback receives the raw data URL exactly once per processor pass;
   * consumers use it to persist bytes outside the in-memory store (e.g.
   * mobile's file-system cache). Web never passes it, so web behaviour is
   * unchanged. Sink failures are caught and must not interrupt processing.
   */
  onToolAttachment?:
    | ((partId: string, attachment: { mime: string; filename?: string; dataUrl: string }) => void)
    | undefined;
  /**
   * Optional sink for top-level file part URLs, called just before the chat
   * processor strips a file part's `url` and `source.text` for storage.
   * Receives the raw URL exactly once per processor pass; consumers use it to
   * preview the file later (e.g. mobile). Web never passes it, so web
   * behaviour is unchanged. Sink failures are caught and must not interrupt
   * processing.
   */
  onFilePart?:
    | ((partId: string, file: { mime: string; filename?: string; url: string }) => void)
    | undefined;
  /**
   * Optional equivalence check for session ids that name the same logical
   * session, such as a route id and the native id reported by its snapshot.
   * Defaults to exact string equality.
   */
  isSameSessionId?: SessionIdMatcher | undefined;
  /**
   * Returns the id that stored rows should carry for the active root session.
   * Rows accepted under an alias of this id are normalized to it, and existing
   * rows and version state move when this id changes.
   */
  getCanonicalSessionId?: (() => string | undefined) | undefined;
};

function hasTextField(part: unknown): part is { text: string } {
  return (
    typeof part === 'object' && part !== null && 'text' in part && typeof part.text === 'string'
  );
}

function isSyntheticPart(part: unknown): boolean {
  return (
    typeof part === 'object' && part !== null && 'synthetic' in part && part.synthetic === true
  );
}

/**
 * The placeholder text-part id used by synthetic user messages. Optimistic
 * send and queued synthesis share it so they produce the same part; the
 * `synthetic: true` flag, not this id suffix, drives reconciliation when a
 * non-synthetic part of the same type arrives.
 */
export function syntheticUserTextPartId(messageId: string): string {
  return `${messageId}-text`;
}

/**
 * Build the synthetic user message and placeholder text part shared by
 * optimistic sends and queued-message synthesis. `time.created` prefers an
 * explicit creation time, then `queuedAt`, then now; `queuedAt` is only
 * included when known.
 */
export function createSyntheticUserMessage(input: {
  messageId: string;
  sessionId: string;
  text: string;
  createdAt?: number | undefined;
  queuedAt?: number | undefined;
}): { message: UserMessage; part: TextPart } {
  const message: UserMessage = {
    id: input.messageId,
    sessionID: input.sessionId,
    role: 'user',
    time: { created: input.createdAt ?? input.queuedAt ?? Date.now() },
    agent: '',
    model: { providerID: '', modelID: '' },
    synthetic: true,
    ...(input.queuedAt === undefined ? {} : { queuedAt: input.queuedAt }),
  };
  const part: TextPart = {
    id: syntheticUserTextPartId(input.messageId),
    sessionID: input.sessionId,
    messageID: input.messageId,
    type: 'text',
    text: input.text,
    synthetic: true,
  };
  return { message, part };
}

function emitToolAttachmentsBeforeStrip(
  part: Part,
  onToolAttachment: NonNullable<ChatProcessorOptions['onToolAttachment']>
): void {
  if (part.type !== 'tool') return;
  // Reads the state defensively: an un-normalized part can carry no usable
  // `state` at all, and the emitter must not throw on one.
  for (const attachment of toolPartAttachments(part)) {
    if (!shouldEmitToolAttachment(part.tool, attachment.mime)) continue;
    if (attachment.url === '') continue;
    try {
      onToolAttachment(part.id, {
        mime: attachment.mime,
        ...(attachment.filename ? { filename: attachment.filename } : {}),
        dataUrl: attachment.url,
      });
    } catch {
      // Sink failures must not break chat processing.
    }
  }
}

function emitFilePartBeforeStrip(
  part: Part,
  onFilePart: NonNullable<ChatProcessorOptions['onFilePart']>
): void {
  if (part.type !== 'file') return;
  if (part.url === '') return;
  try {
    onFilePart(part.id, {
      mime: part.mime,
      ...(part.filename ? { filename: part.filename } : {}),
      url: part.url,
    });
  } catch {
    // Sink failures must not break chat processing.
  }
}

function rewriteStoredParts(
  sessionStorage: SessionStorage,
  messageId: string,
  targetSessionId: string,
  matchesSessionId: SessionIdMatcher
): void {
  for (const partId of sessionStorage.getPartIds(messageId)) {
    const part = sessionStorage.getPart(messageId, partId);
    if (
      part?.sessionID !== undefined &&
      part.sessionID !== targetSessionId &&
      matchesSessionId(part.sessionID, targetSessionId)
    ) {
      sessionStorage.upsertPart(
        messageId,
        { ...part, sessionID: targetSessionId },
        undefined,
        true,
        true
      );
    }
  }
}

function rewriteStoredSessionAliases(
  sessionStorage: SessionStorage,
  targetSessionId: string,
  matchesSessionId: SessionIdMatcher
): void {
  const messageIds = new Set(sessionStorage.getMessageIds());
  for (const messageId of sessionStorage.getPartMessageIds?.() ?? []) {
    messageIds.add(messageId);
  }
  for (const messageId of messageIds) {
    const info = sessionStorage.getMessageInfo(messageId);
    if (
      info &&
      info.sessionID !== targetSessionId &&
      matchesSessionId(info.sessionID, targetSessionId)
    ) {
      sessionStorage.upsertMessage({ ...info, sessionID: targetSessionId });
    }
    rewriteStoredParts(sessionStorage, messageId, targetSessionId, matchesSessionId);
  }
}

function createChatProcessor(
  sessionStorage: SessionStorage,
  options?: ChatProcessorOptions
): ChatProcessor {
  const matchesSessionId = options?.isSameSessionId ?? EXACT_SESSION_ID;
  const getCanonicalSessionId = options?.getCanonicalSessionId;
  let reconciledCanonicalId: string | undefined;

  const reconcileCanonicalSessionId = (): string | undefined => {
    const canonical = getCanonicalSessionId?.();
    if (canonical === undefined || canonical === reconciledCanonicalId) return canonical;
    const versions = storageVersions.get(sessionStorage);
    if (versions) canonicalSessionId(versions, canonical, matchesSessionId, canonical);
    rewriteStoredSessionAliases(sessionStorage, canonical, matchesSessionId);
    reconciledCanonicalId = canonical;
    return canonical;
  };

  const normalizeRootAlias = (sessionId: string, canonical: string | undefined): string =>
    canonical !== undefined && sessionId !== canonical && matchesSessionId(sessionId, canonical)
      ? canonical
      : sessionId;

  return {
    reconcileCanonicalSession() {
      reconcileCanonicalSessionId();
    },
    process(event) {
      const canonicalSessionId = reconcileCanonicalSessionId();
      if (!acceptVersion(sessionStorage, event, matchesSessionId, canonicalSessionId)) return false;
      switch (event.type) {
        case 'message.updated': {
          const sessionID = normalizeRootAlias(event.info.sessionID, canonicalSessionId);
          sessionStorage.upsertMessage(
            sessionID === event.info.sessionID ? event.info : { ...event.info, sessionID }
          );
          if (canonicalSessionId !== undefined && sessionID === canonicalSessionId) {
            rewriteStoredParts(sessionStorage, event.info.id, canonicalSessionId, matchesSessionId);
          }
          break;
        }
        case 'message.part.updated': {
          // Normalize BEFORE the strip/guard logic: the wire can omit `text` on
          // text/reasoning parts (KILO-APP-99) and `files` on patch parts
          // (KILO-APP-BZ), and the empty-text guard below must also see
          // textless updates so they cannot clobber already streamed text.
          // A `tool` part with no readable state is skipped.
          // Identity-preserving for everything else.
          const normalized = normalizeToolPartState(
            normalizeMissingPatchFiles(normalizeMissingPartText(event.part))
          );
          if (normalized === null) {
            break;
          }
          const textOmitted =
            event.textOmitted === true ||
            ((event.part.type === 'text' || event.part.type === 'reasoning') &&
              typeof event.part.text !== 'string');
          if (options?.onToolAttachment) {
            emitToolAttachmentsBeforeStrip(normalized, options.onToolAttachment);
          }
          if (options?.onFilePart) {
            emitFilePartBeforeStrip(normalized, options.onFilePart);
          }
          let stripped = stripPartContentIfFile(normalized);
          const partSessionId = normalizeRootAlias(stripped.sessionID, canonicalSessionId);
          if (partSessionId !== stripped.sessionID) {
            stripped = { ...stripped, sessionID: partSessionId };
          }
          if (
            (!event.version || textOmitted) &&
            hasTextField(stripped) &&
            stripped.text === '' &&
            !isSyntheticPart(stripped)
          ) {
            const existing = sessionStorage.getPart(stripped.messageID, stripped.id);
            if (existing && hasTextField(existing) && existing.text.length > 0) {
              if (!event.version) break;
              stripped = { ...stripped, text: existing.text };
            }
          }
          sessionStorage.upsertPart(
            stripped.messageID,
            stripped,
            event.time,
            event.version !== undefined
          );
          break;
        }
        case 'message.part.delta':
          sessionStorage.applyPartDelta(event.messageId, event.partId, event.field, event.delta);
          break;
        case 'message.part.removed':
          sessionStorage.deletePart(event.messageId, event.partId);
          break;
        // The CLI drops messages it no longer serves (compaction scaffolding,
        // reverted turns). Keep the local store in step with the durable
        // transcript so a removed message cannot keep supplying state — e.g. a
        // context reading — that a reopened session no longer has.
        case 'message.removed':
          sessionStorage.deleteMessage(event.messageId);
          break;
      }
      return true;
    },

    synthesizeQueuedUserMessage({ messageId, sessionId, content, createdAt }) {
      const canonicalSessionId = reconcileCanonicalSessionId();
      const normalizedSessionId = normalizeRootAlias(sessionId, canonicalSessionId);
      const existing = sessionStorage.getMessageInfo(messageId);
      if (existing) {
        if (
          createdAt !== undefined &&
          existing.role === 'user' &&
          matchesSessionId(existing.sessionID, normalizedSessionId) &&
          existing.synthetic === true &&
          existing.queuedAt === undefined
        ) {
          sessionStorage.upsertMessage({ ...existing, queuedAt: createdAt });
        }
        return;
      }
      // Empty or missing content can't form a renderable user message; wait for
      // the authoritative `message.updated` payload from the wrapper instead.
      if (!content) return;
      const versions = storageVersions.get(sessionStorage);
      const owners = versions?.sessionsByMessageId.get(messageId);
      if (owners) {
        for (const owner of owners) {
          if (conflictsWithOwner(owner, normalizedSessionId, matchesSessionId)) return;
        }
      }
      if (
        hasConflictingStoredPart(sessionStorage, messageId, normalizedSessionId, matchesSessionId)
      )
        return;

      // Same unconfirmed marker as the optimistic send-time row: the
      // authoritative `message.updated` for this id replaces the info (role and
      // synthetic flag) and its non-synthetic parts drop this placeholder part
      // (`upsertPartDroppingStaleSyntheticParts`), so a confirmed record wins
      // the role and the parts.
      const { message: syntheticMessage, part: syntheticPart } = createSyntheticUserMessage({
        messageId,
        sessionId: normalizedSessionId,
        text: content,
        createdAt,
        queuedAt: createdAt,
      });
      const synthesize = () => {
        sessionStorage.upsertMessage(syntheticMessage);
        sessionStorage.upsertPart(messageId, syntheticPart);
      };
      if (sessionStorage.batch) sessionStorage.batch(synthesize);
      else synthesize();
    },
  };
}

export { createChatProcessor };
export type { ChatProcessor, ChatProcessorOptions };
