import type { Part } from '@kilocode/app-shared/opencode';
import type { MessageInfo, ReadonlyPart } from '../types';

/**
 * Storage for a single cloud agent session.
 * One instance per session — no sessionId params needed.
 */
type SessionStorage = {
  // Messages (kept in lexicographic ID order for incremental storage; this is
  // not transcript or guaranteed time order — `orderMessageIds` derives
  // transcript order from message timestamps)
  upsertMessage(info: MessageInfo): void;
  getMessageIds(): string[];
  getMessageInfo(messageId: string): MessageInfo | undefined;

  // Parts (sorted by ID within their message)
  /**
   * `authoritative` bypasses the tool lifecycle stale-update guard.
   * `preserveOrderingEvidence` keeps the ordering evidence already stored for
   * an existing part instead of deriving it from this update, for
   * metadata-only rewrites.
   */
  upsertPart(
    messageId: string,
    part: Part,
    eventTime?: number,
    authoritative?: boolean,
    preserveOrderingEvidence?: boolean
  ): void;
  /**
   * Append one streamed chunk to a text part, seeding the part when it is not
   * stored yet.
   *
   * An implementation may coalesce: it need not apply the chunk or publish it
   * to `parts:{messageId}` subscribers before this call returns, as long as
   * `getParts`, `getPart`, `hasPart`, and `getPartIds` reflect the deltas it
   * has already accepted.
   */
  applyPartDelta(messageId: string, partId: string, field: string, delta: string): void;
  deletePart(messageId: string, partId: string): void;
  getParts(messageId: string): readonly ReadonlyPart[];
  /**
   * Look up one stored part by id inside the message. Reading several parts in
   * one pass is `getParts`; this call must answer from the stored parts
   * without rebuilding the `getParts` snapshot. Seeing the deltas
   * `applyPartDelta` already accepted is required, matching `getParts`. The
   * returned view aliases storage, including nested values inside the part:
   * copy a field before writing it elsewhere.
   */
  getPart(messageId: string, partId: string): ReadonlyPart | undefined;
  /**
   * Whether the message stores the part, including deltas `applyPartDelta`
   * already accepted. Same visibility as `getPart`/`getParts`. Optional so
   * existing custom storage implementations remain compatible; callers fall
   * back to `getPart`.
   */
  hasPart?(messageId: string, partId: string): boolean;
  /**
   * Ids of the message's stored parts in storage order, without rebuilding the
   * `getParts` snapshot. The array is a copy, safe to iterate while storage
   * mutates. Same visibility of already accepted deltas as `getParts`.
   */
  getPartIds(messageId: string): readonly string[];
  /**
   * Ids of every message that has stored parts, including messages without a
   * message-info row. Optional so existing custom storage implementations
   * remain compatible; callers fall back to `getMessageIds`.
   */
  getPartMessageIds?(): readonly string[];

  // Granular subscriptions. Channels: "messageIds", "message:{id}",
  // "parts:{messageId}" (`SessionSubscriptionKey`).
  subscribe(key: SessionSubscriptionKey, callback: () => void): () => void;

  // Bulk operations
  clear(): void;

  // Delete a message and all its parts
  deleteMessage(messageId: string): void;

  /**
   * Run `fn` with storage mutations applied as one batch. Implementations may
   * defer derived-atom commits, id-list rebuilds, and subscriber notifications
   * until the outermost batch exits; reads inside the batch observe mutations
   * already applied. Partial writes still commit if `fn` throws.
   */
  batch?<T>(fn: () => T): T;
};

/** Channel of a granular storage subscription. */
type SessionSubscriptionKey = 'messageIds' | `message:${string}` | `parts:${string}`;

export type { SessionStorage, SessionSubscriptionKey };
