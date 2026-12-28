/* eslint-disable max-lines -- Condensing, cache boundaries, and carried-key identity share one transcript builder. */
import { isNoOpCompletedPreparationAttempt } from '@kilocode/cloud-agent-sdk/preparation-attempts';
import {
  type MessageDeliveryState,
  type Part,
  type PreparationAttempt,
  type SessionCommit,
  type StoredMessage,
  type ToolPart,
} from '@kilocode/cloud-agent-sdk';

import { parseTimestamp } from '@/lib/utils';

import { isSameLocalDay, isValidTranscriptTime } from './message-time-label';
import { messageRendersContent, partRendersContent } from './message-visibility';
import {
  memoizedCommitItem,
  memoizedMessageFragment,
  memoizedMessageItem,
  memoizedPreparationItem,
  memoizedToolRunItem,
  memoizedToolRunItemWithId,
  memoizedVisibleParts,
} from './session-transcript-memo';
import {
  type SessionTranscriptItem,
  type SessionTranscriptTimeMarker,
  type TranscriptItemKeysByPart,
} from './session-transcript-types';
import { isCondensableToolPart } from './session-tool-run';

export type { SessionTranscriptItem, TranscriptItemKeysByPart } from './session-transcript-types';

/**
 * A time marker opens a run of messages. Below this gap the messages belong to the
 * same working burst and repeat the same minute, so a second marker adds nothing.
 * Evidence: in the user's transcript one agent turn stepped 3:37 → 3:42 → 3:49 →
 * 3:53, so the largest gap inside a live turn was 7 minutes. Ten minutes keeps a
 * live turn under one marker and still marks a real pause.
 */
export const TRANSCRIPT_TIME_MARKER_GAP_MS = 10 * 60 * 1000;

/**
 * Whether this row is client-materialised for a prompt the server has not
 * confirmed: the send-time optimistic insert and the `cloud.message.queued`
 * synthesize both write `info.synthetic` (the same Kilo extension their
 * placeholder parts carry). The authoritative `message.updated` replaces the
 * info and clears the flag; when that update never lands — production has
 * shown the wrapper's event publications rejected wholesale
 * (`event_batch_rejected`) — the row stays unconfirmed for a submission the
 * server may never have accepted.
 */
function isUnconfirmedSubmission(message: StoredMessage): boolean {
  return message.info.role === 'user' && message.info.synthetic === true;
}

export function getSessionTranscriptItemKey(item: SessionTranscriptItem): string {
  if (item.type === 'message') {
    // A split message emits one item per plain stretch of its visible parts, so
    // the key must distinguish those items; the message id alone is not unique.
    return item.parts === undefined
      ? item.message.info.id
      : `message-parts:${item.message.info.id}:${item.parts[0]?.id ?? ''}`;
  }
  if (item.type === 'preparation') {
    return `preparation:${item.attempt.id}`;
  }
  if (item.type === 'commit') {
    return `commit:${item.commit.commitHash}`;
  }
  return item.id;
}

/**
 * Records, for every part an item renders, the key of the item that renders it.
 * A `message` item maps the subset it actually renders (`item.parts` when a
 * condensed run split the message, else every content-rendering part); a
 * `tool-run` item maps the parts it holds; a preparation attempt renders no part
 * and is skipped.
 */
export function collectTranscriptItemKeysByPart(
  items: readonly SessionTranscriptItem[]
): TranscriptItemKeysByPart {
  const cached = collectedPartKeysByOutput.get(items);
  if (cached !== undefined) {
    condensedOutputDescriptors.delete(items);
    return cached;
  }
  const descriptor = condensedOutputDescriptors.get(items);
  if (descriptor?.prefixSource !== undefined && descriptor.prefixCount > 0) {
    const prefixMap = collectedPartKeysByOutput.get(descriptor.prefixSource);
    if (prefixMap !== undefined) {
      const keysByPart = collectFromCondensedPrefix({
        items,
        prefixSource: descriptor.prefixSource,
        prefixCount: descriptor.prefixCount,
        prefixMap,
      });
      collectedPartKeysByOutput.set(items, keysByPart);
      condensedOutputDescriptors.delete(items);
      return keysByPart;
    }
  }
  const keysByPart = collectAllPartKeys(items, descriptor !== undefined);
  collectedPartKeysByOutput.set(items, keysByPart);
  condensedOutputDescriptors.delete(items);
  return keysByPart;
}

/**
 * FlashList's recycling bucket. A row's view shape follows its kind and, for a
 * message, its role and failure state: a user bubble and an assistant bubble
 * share no layout, and a failed turn adds a footer with Retry. Recycling across
 * those shapes would reuse the wrong view, so the bucket names them separately.
 * The time marker never changes the bucket: its presence flips for the boundary
 * row on every prepend, and a changing bucket would only defeat recycling.
 */
export function getSessionTranscriptItemType(item: SessionTranscriptItem): string {
  if (item.type === 'message') {
    const info = item.message.info;
    if (info.role === 'assistant' && info.error) {
      return 'message-error';
    }
    return info.role === 'user' ? 'message-user' : 'message-assistant';
  }
  return item.type;
}

/**
 * The message id a resume anchor matches this item by: a message row's own id
 * (the burst marker now rides on that row, so it adds no case of its own), or a
 * condensed run's first part's message. A preparation attempt has no message row
 * of its own, so it can never be an anchor target.
 */
export function getSessionTranscriptItemMessageId(item: SessionTranscriptItem): string | null {
  if (item.type === 'message') {
    return item.message.info.id;
  }
  if (item.type === 'tool-run') {
    return item.messageId;
  }
  return null;
}

export type SessionTranscriptOptions = {
  /**
   * Delivery state per message id, for a client that tracks its own sends.
   * Read once per build; the transcript rules below depend on it.
   */
  deliveryStates?: ReadonlyMap<string, MessageDeliveryState>;
  /**
   * Drop a user message that renders no content, even if it is confirmed.
   * Set only while a stored session resolves read-only; a later live resolution
   * rebuilds with the default streaming behavior.
   */
  dropUnrenderableUserRows?: boolean;
  /**
   * Auto-commit records to anchor after their assistant message or completed
   * user turn. Omitted keeps the transcript's existing message-only output.
   */
  commits?: readonly SessionCommit[];
};

/**
 * Whether `mergeSessionTranscript` emits a row for this message: visible
 * content or a failure footer. A response can fail before producing any parts;
 * its stored assistant error must keep the failure and Retry visible on reopen.
 *
 * An unconfirmed row with no parts at all stays invisible: unlike a confirmed
 * user row (whose parts may still stream in, so a zero-part row stays
 * transient), a client-materialised row that never received its parts will not
 * gain content on its own. A synthetic row whose parts exist but render nothing
 * is already dropped by `messageRendersContent`, so this rule only has to name
 * the zero-part case. The row is keyed by the id the client sent (the server
 * honors `messageId`), so the run that failed it attaches here and a failed
 * submission keeps its one row with the typed footer. Two rows with the same
 * prompt are two submissions and stay two rows. If the server later confirms
 * the id, the authoritative record replaces the info and the row re-renders
 * through the normal path.
 *
 * For a read-only stored session, no live writer is currently supplying parts.
 * A user row that renders nothing would stay an empty bubble under a time marker
 * that never gains content, so the row is omitted. If the session later resolves
 * to a live transport, the default streaming behavior applies on the next build.
 */
export function transcriptRendersMessage(
  message: StoredMessage,
  deliveryStates?: ReadonlyMap<string, MessageDeliveryState>,
  dropUnrenderableUserRows?: boolean
): boolean {
  const failed =
    (message.info.role === 'assistant' && message.info.error !== undefined) ||
    deliveryStates?.get(message.info.id)?.status === 'failed';
  if (failed) {
    return true;
  }
  if (dropUnrenderableUserRows === true && message.info.role === 'user') {
    return message.parts.some(partRendersContent);
  }
  const unconfirmedWithoutParts = isUnconfirmedSubmission(message) && message.parts.length === 0;
  return !unconfirmedWithoutParts && messageRendersContent(message);
}

type AssistantTurnMessage = { id: string; incomplete: boolean };
type AssistantTurns = Map<string, Map<string, AssistantTurnMessage[]>>;

function commitAnchorTime(commit: SessionCommit): number {
  const parsed = parseTimestamp(commit.committedAt).getTime();
  return Number.isFinite(parsed) ? parsed : 0;
}

function resolveCommitAnchor(
  messagesById: ReadonlyMap<string, StoredMessage>,
  assistantTurns: AssistantTurns,
  commit: SessionCommit
): string | undefined {
  const directInfo = messagesById.get(commit.messageId)?.info;
  if (directInfo?.role === 'assistant') {
    return directInfo.id;
  }
  if (commit.messageId !== commit.userMessageId) {
    return undefined;
  }
  const userInfo = messagesById.get(commit.userMessageId)?.info;
  if (userInfo?.role !== 'user') {
    return undefined;
  }
  const turn = assistantTurns.get(userInfo.sessionID)?.get(userInfo.id);
  if (turn?.some(message => message.incomplete)) {
    return undefined;
  }
  return turn?.at(-1)?.id ?? userInfo.id;
}

/**
 * Mirrors the web transcript's commit anchoring: dedupe by commit hash, order
 * by commit time then hash, and attach each commit to the assistant message it
 * names, or to the last completed assistant message of a user turn when the
 * commit names the user's message for both ids.
 */
function commitsByMessageAnchor(
  messages: readonly StoredMessage[],
  commits: readonly SessionCommit[]
): Map<string, SessionCommit[]> {
  const byAnchor = new Map<string, SessionCommit[]>();
  if (commits.length === 0) {
    return byAnchor;
  }
  const messagesById = new Map<string, StoredMessage>();
  const assistantTurns: AssistantTurns = new Map();
  for (const message of messages) {
    const info = message.info;
    messagesById.set(info.id, message);
    if (info.role === 'assistant') {
      let byParent = assistantTurns.get(info.sessionID);
      if (!byParent) {
        byParent = new Map();
        assistantTurns.set(info.sessionID, byParent);
      }
      let turn = byParent.get(info.parentID);
      if (!turn) {
        turn = [];
        byParent.set(info.parentID, turn);
      }
      turn.push({ id: info.id, incomplete: info.time.completed === undefined });
    }
  }
  const ordered = commits
    .map(commit => ({ commit, time: commitAnchorTime(commit) }))
    .sort((a, b) => a.time - b.time || a.commit.commitHash.localeCompare(b.commit.commitHash))
    .map(entry => entry.commit);
  const seen = new Set<string>();
  for (const commit of ordered) {
    if (!seen.has(commit.commitHash)) {
      seen.add(commit.commitHash);
      const anchor = resolveCommitAnchor(messagesById, assistantTurns, commit);
      if (anchor !== undefined) {
        const anchored = byAnchor.get(anchor) ?? [];
        anchored.push(commit);
        byAnchor.set(anchor, anchored);
      }
    }
  }
  return byAnchor;
}

export function mergeSessionTranscript(
  messages: readonly StoredMessage[],
  preparationAttempts: readonly PreparationAttempt[],
  options?: SessionTranscriptOptions
): SessionTranscriptItem[] {
  // `ensureWrapper` records a completed attempt for every message delivery,
  // even warm reuse. Drop no-op completed attempts so "Environment prepared"
  // surfaces only for genuine cold starts. Running and failed attempts are
  // always kept: live progress may still arrive, and failures must stay visible.
  //
  // The server sends the newest attempts with the first history page, which
  // holds only the latest turn. A completed attempt whose trigger message is not
  // loaded therefore belongs to an older turn: see the trailing loop below.
  const visibleAttempts = preparationAttempts.filter(
    attempt => !isNoOpCompletedPreparationAttempt(attempt)
  );

  const byMessageId = new Map<string, PreparationAttempt[]>();
  for (const attempt of visibleAttempts) {
    const attempts = byMessageId.get(attempt.triggerMessageId) ?? [];
    byMessageId.set(attempt.triggerMessageId, [...attempts, attempt]);
  }

  const items: SessionTranscriptItem[] = [];
  const messageIds = new Set<string>();
  const deliveryStates = options?.deliveryStates;
  const commits = options?.commits;
  const commitsByAnchor =
    commits !== undefined && commits.length > 0
      ? commitsByMessageAnchor(messages, commits)
      : undefined;
  let previousCreated: number | undefined = undefined;
  for (const message of messages) {
    messageIds.add(message.info.id);
    if (transcriptRendersMessage(message, deliveryStates, options?.dropUnrenderableUserRows)) {
      const created = message.info.time.created;
      // One validity rule, shared with the marker component: a timestamp the label
      // cannot format must never produce a marker.
      let timeMarker: SessionTranscriptTimeMarker | undefined = undefined;
      if (isValidTranscriptTime(created)) {
        const dayChanged =
          previousCreated !== undefined && !isSameLocalDay(created, previousCreated);
        if (
          previousCreated === undefined ||
          dayChanged ||
          created - previousCreated >= TRANSCRIPT_TIME_MARKER_GAP_MS
        ) {
          timeMarker = { created, dayChanged };
        }
        previousCreated = created;
      }
      items.push(
        memoizedMessageItem(message, timeMarker, deliveryStates?.get(message.info.id)?.status)
      );
    }
    for (const attempt of byMessageId.get(message.info.id) ?? []) {
      items.push(memoizedPreparationItem(attempt));
    }
    for (const commit of commitsByAnchor?.get(message.info.id) ?? []) {
      items.push(memoizedCommitItem(commit));
    }
  }
  // An orphan attempt has no loaded row to sit under, so it trails the
  // transcript. Only a running or failed one belongs there: live progress for a
  // just-sent prompt and a failure that must stay visible. A completed orphan
  // belongs to an older turn (the first page holds only the latest), and
  // emitting it would stack stale completed rows below the newest reply.
  for (const attempt of visibleAttempts) {
    if (!messageIds.has(attempt.triggerMessageId) && attempt.status !== 'completed') {
      items.push(memoizedPreparationItem(attempt));
    }
  }
  return items;
}

type CondenseCheckpoint = {
  /** Number of input items consumed at a state boundary independent of the suffix. */
  inputCount: number;
  /** Number of condensed output items emitted by those input items. */
  outputCount: number;
};

type CondenseCacheEntry = {
  inputItems: readonly SessionTranscriptItem[];
  baseOutput: readonly SessionTranscriptItem[];
  checkpoints: readonly CondenseCheckpoint[];
  /** The array returned to the caller last time, for carried-map provenance. */
  lastOutput: SessionTranscriptItem[] | undefined;
  /** Whether lastOutput matches baseOutput across the cached prefix. */
  lastOutputMatchesBase: boolean;
  expiresAt: number;
};

const CONDENSE_CACHE_MAX_ENTRIES = 8;
/** TTL for a cached prefix; streaming deltas arrive well inside this window. */
export const CONDENSE_TRANSCRIPT_CACHE_TTL_MS = 30_000;

const condenseCache = new Map<number, CondenseCacheEntry>();
let nextCondenseCacheId = 1;
const transcriptKeysMapSource = new WeakMap<
  TranscriptItemKeysByPart,
  readonly SessionTranscriptItem[]
>();
const collectedPartKeysByOutput = new WeakMap<
  readonly SessionTranscriptItem[],
  TranscriptItemKeysByPart
>();
type CondensedOutputDescriptor = {
  prefixSource: readonly SessionTranscriptItem[] | undefined;
  prefixCount: number;
};
const condensedOutputDescriptors = new WeakMap<
  readonly SessionTranscriptItem[],
  CondensedOutputDescriptor
>();
const itemVisiblePartIdsMemo = new WeakMap<SessionTranscriptItem, readonly string[]>();
const PART_KEYS_OVERLAY_MAX_DEPTH = 8;

class PartKeysOverlayMap implements ReadonlyMap<string, string> {
  readonly depth: number;
  readonly size: number;
  private readonly base: TranscriptItemKeysByPart;
  private readonly overrides: ReadonlyMap<string, string | undefined>;

  constructor({
    base,
    overrides,
    size,
    depth,
  }: {
    base: TranscriptItemKeysByPart;
    overrides: ReadonlyMap<string, string | undefined>;
    size: number;
    depth: number;
  }) {
    this.base = base;
    this.overrides = overrides;
    this.size = size;
    this.depth = depth;
  }

  get(key: string): string | undefined {
    if (this.overrides.has(key)) {
      return this.overrides.get(key);
    }
    return this.base.get(key);
  }

  has(key: string): boolean {
    if (this.overrides.has(key)) {
      return this.overrides.get(key) !== undefined;
    }
    return this.base.has(key);
  }

  forEach(
    callbackfn: (value: string, key: string, map: ReadonlyMap<string, string>) => void,
    thisArg?: unknown
  ): void {
    for (const [key, value] of this.iterEntries()) {
      callbackfn.call(thisArg, value, key, this);
    }
  }

  /** Replays the overlay chain in iteration order onto a mutable map. */
  applyEntriesTo(target: Map<string, string>): void {
    if (this.base instanceof PartKeysOverlayMap) {
      this.base.applyEntriesTo(target);
    } else {
      for (const [key, value] of this.base) {
        target.set(key, value);
      }
    }
    for (const [key, value] of this.overrides) {
      if (value === undefined) {
        target.delete(key);
      } else {
        target.set(key, value);
      }
    }
  }

  private *iterBaseEntries(): Generator<[string, string]> {
    yield* this.base instanceof PartKeysOverlayMap ? this.base.iterEntries() : this.base;
  }

  private *iterEntries(): Generator<[string, string]> {
    for (const [key, value] of this.iterBaseEntries()) {
      if (!this.overrides.has(key)) {
        yield [key, value];
      } else {
        const overridden = this.overrides.get(key);
        if (overridden !== undefined) {
          yield [key, overridden];
        }
      }
    }
    for (const [key, value] of this.overrides) {
      if (value !== undefined && !this.base.has(key)) {
        yield [key, value];
      }
    }
  }

  private *iterKeys(): Generator<string> {
    for (const [key] of this.iterEntries()) {
      yield key;
    }
  }

  private *iterValues(): Generator<string> {
    for (const [, value] of this.iterEntries()) {
      yield value;
    }
  }

  entries(): MapIterator<[string, string]> {
    return this.iterEntries();
  }

  keys(): MapIterator<string> {
    return this.iterKeys();
  }

  values(): MapIterator<string> {
    return this.iterValues();
  }

  [Symbol.iterator](): MapIterator<[string, string]> {
    return this.entries();
  }
}

function renderedPartsForItem(
  item: SessionTranscriptItem,
  trustCondensedSplitParts: boolean
): readonly Part[] {
  if (item.type === 'preparation' || item.type === 'commit') {
    return [];
  }
  if (item.type === 'tool-run') {
    return item.parts;
  }
  if (trustCondensedSplitParts && item.parts !== undefined) {
    return item.parts;
  }
  return memoizedVisibleParts(item.parts ?? item.message.parts);
}

function collectAllPartKeys(
  items: readonly SessionTranscriptItem[],
  trustCondensedSplitParts: boolean
): TranscriptItemKeysByPart {
  const keysByPart = new Map<string, string>();
  for (const item of items) {
    if (item.type !== 'preparation' && item.type !== 'commit') {
      const key = getSessionTranscriptItemKey(item);
      const partIds: string[] = [];
      for (const part of renderedPartsForItem(item, trustCondensedSplitParts)) {
        partIds.push(part.id);
        keysByPart.set(part.id, key);
      }
      itemVisiblePartIdsMemo.set(item, partIds);
    }
  }
  transcriptKeysMapSource.set(keysByPart, items);
  return keysByPart;
}

function partIdsForCondensedItem(item: SessionTranscriptItem): readonly string[] {
  const cached = itemVisiblePartIdsMemo.get(item);
  if (cached !== undefined) {
    return cached;
  }
  const partIds = renderedPartsForItem(item, true).map(part => part.id);
  itemVisiblePartIdsMemo.set(item, partIds);
  return partIds;
}

function collectFromCondensedPrefix({
  items,
  prefixSource,
  prefixCount,
  prefixMap,
}: {
  items: readonly SessionTranscriptItem[];
  prefixSource: readonly SessionTranscriptItem[];
  prefixCount: number;
  prefixMap: TranscriptItemKeysByPart;
}): TranscriptItemKeysByPart {
  const overrides = new Map<string, string | undefined>();
  for (let index = prefixCount; index < prefixSource.length; index += 1) {
    const oldItem = prefixSource[index];
    if (oldItem !== undefined && oldItem.type !== 'preparation' && oldItem.type !== 'commit') {
      for (const partId of partIdsForCondensedItem(oldItem)) {
        overrides.set(partId, undefined);
      }
    }
  }
  for (let index = prefixCount; index < items.length; index += 1) {
    const item = items[index];
    if (item !== undefined && item.type !== 'preparation' && item.type !== 'commit') {
      const key = getSessionTranscriptItemKey(item);
      const partIds: string[] = [];
      for (const part of renderedPartsForItem(item, true)) {
        partIds.push(part.id);
        overrides.set(part.id, key);
      }
      itemVisiblePartIdsMemo.set(item, partIds);
    }
  }
  let size = prefixMap.size;
  for (const [partId, key] of overrides) {
    const had = prefixMap.has(partId);
    if (key === undefined) {
      if (had) {
        size -= 1;
      }
    } else if (!had) {
      size += 1;
    }
  }
  const baseDepth = prefixMap instanceof PartKeysOverlayMap ? prefixMap.depth : 0;
  const keysByPart =
    baseDepth >= PART_KEYS_OVERLAY_MAX_DEPTH
      ? flattenPartKeys(prefixMap, overrides)
      : new PartKeysOverlayMap({
          base: prefixMap,
          overrides,
          size,
          depth: baseDepth + 1,
        });
  transcriptKeysMapSource.set(keysByPart, items);
  return keysByPart;
}

function flattenPartKeys(
  prefixMap: TranscriptItemKeysByPart,
  overrides: ReadonlyMap<string, string | undefined>
): TranscriptItemKeysByPart {
  const flat = new Map<string, string>();
  if (prefixMap instanceof PartKeysOverlayMap) {
    prefixMap.applyEntriesTo(flat);
  } else {
    for (const [partId, key] of prefixMap) {
      flat.set(partId, key);
    }
  }
  for (const [partId, key] of overrides) {
    if (key === undefined) {
      flat.delete(partId);
    } else {
      flat.set(partId, key);
    }
  }
  return flat;
}

/** Drop every cached transcript prefix. */
export function clearCondenseTranscriptCache(): void {
  condenseCache.clear();
}

function applyCarriedRunIds({
  baseCondensed,
  carriedKeysByPart,
  prefixOutput,
  prefixCount,
}: {
  baseCondensed: readonly SessionTranscriptItem[];
  carriedKeysByPart: TranscriptItemKeysByPart;
  prefixOutput: readonly SessionTranscriptItem[] | undefined;
  prefixCount: number;
}) {
  const result = [...baseCondensed];
  let firstChangedIndex = Number.POSITIVE_INFINITY;
  const markChanged = (index: number) => {
    if (index < firstChangedIndex) {
      firstChangedIndex = index;
    }
  };
  if (prefixOutput !== undefined) {
    for (let index = 0; index < prefixCount; index += 1) {
      const adopted = prefixOutput[index];
      if (adopted !== undefined && adopted !== result[index]) {
        result[index] = adopted;
        markChanged(index);
      }
    }
  }
  // Reserve every current row's key before reusing old ones. A run can carry a
  // later message's id (or another run's fallback key) after a prepend, then
  // split away from that row on the next build.
  const reservedKeys = new Set(baseCondensed.map(item => getSessionTranscriptItemKey(item)));
  const emittedKeys = new Set<string>();
  if (prefixOutput !== undefined) {
    for (let index = 0; index < prefixCount; index += 1) {
      const item = prefixOutput[index];
      if (item?.type === 'tool-run') {
        emittedKeys.add(item.id);
      }
    }
  }
  for (let index = prefixCount; index < result.length; index += 1) {
    const item = result[index];
    if (item?.type === 'tool-run') {
      const carriedKey = item.parts
        .map(part => carriedKeysByPart.get(part.id))
        .find(
          key =>
            key !== undefined &&
            !emittedKeys.has(key) &&
            (!reservedKeys.has(key) || key === item.id)
        );
      const id = carriedKey ?? item.id;
      emittedKeys.add(id);
      if (id !== item.id) {
        result[index] = memoizedToolRunItemWithId(item, id);
        markChanged(index);
      }
    }
  }
  return { result, firstChangedIndex };
}

function commonPrefixLength(
  left: readonly SessionTranscriptItem[],
  right: readonly SessionTranscriptItem[],
  limit: number
): number {
  let common = 0;
  while (common < limit && left[common] === right[common]) {
    common += 1;
  }
  return common;
}

function findReusableCheckpoint(
  checkpoints: readonly CondenseCheckpoint[],
  common: number
): CondenseCheckpoint | undefined {
  for (let index = checkpoints.length - 1; index >= 0; index -= 1) {
    const checkpoint = checkpoints[index];
    if (checkpoint !== undefined && checkpoint.inputCount <= common) {
      return checkpoint;
    }
  }
  return undefined;
}

type CondenseCacheMatch = {
  matchedId: number | undefined;
  matched: CondenseCacheEntry | undefined;
  reuseInputCount: number;
  reuseOutputCount: number;
};

function findCondenseCacheMatch(items: readonly SessionTranscriptItem[]): CondenseCacheMatch {
  let matchedId: number | undefined = undefined;
  let matched: CondenseCacheEntry | undefined = undefined;
  let reuseInputCount = 0;
  let reuseOutputCount = 0;
  for (const [id, entry] of condenseCache) {
    const maxInput = entry.checkpoints.at(-1)?.inputCount ?? 0;
    if (maxInput > 0) {
      const limit = Math.min(items.length, maxInput);
      const common = commonPrefixLength(items, entry.inputItems, limit);
      const checkpoint = findReusableCheckpoint(entry.checkpoints, common);
      if (checkpoint !== undefined && checkpoint.inputCount > reuseInputCount) {
        matchedId = id;
        matched = entry;
        reuseInputCount = checkpoint.inputCount;
        reuseOutputCount = checkpoint.outputCount;
      }
    }
  }
  return { matchedId, matched, reuseInputCount, reuseOutputCount };
}

function prefixOutputForCarriedKeys({
  baseCondensed,
  carriedKeysByPart,
  matched,
  reuseOutputCount,
}: {
  baseCondensed: readonly SessionTranscriptItem[];
  carriedKeysByPart: TranscriptItemKeysByPart;
  matched: CondenseCacheEntry | undefined;
  reuseOutputCount: number;
}): readonly SessionTranscriptItem[] | undefined {
  const priorOutput = matched?.lastOutput;
  if (
    matched === undefined ||
    reuseOutputCount === 0 ||
    priorOutput === undefined ||
    transcriptKeysMapSource.get(carriedKeysByPart) !== priorOutput
  ) {
    return undefined;
  }
  const suffixKeys = new Set<string>();
  for (let index = reuseOutputCount; index < baseCondensed.length; index += 1) {
    const suffixItem = baseCondensed[index];
    if (suffixItem !== undefined) {
      suffixKeys.add(getSessionTranscriptItemKey(suffixItem));
    }
  }
  for (let index = 0; index < reuseOutputCount; index += 1) {
    const baseItem = baseCondensed[index];
    const priorItem = priorOutput[index];
    if (baseItem === undefined || priorItem === undefined || baseItem.type !== priorItem.type) {
      return undefined;
    }
    if (
      baseItem.type === 'tool-run' &&
      priorItem.type === 'tool-run' &&
      priorItem.id !== baseItem.id &&
      suffixKeys.has(priorItem.id)
    ) {
      return undefined;
    }
  }
  return priorOutput;
}

/**
 * Merges consecutive condensable tool parts across the ordered visible part
 * stream into one `tool-run` item. Walking parts rather than whole messages means
 * a run that straddles a message containing visible text still reads as one
 * condensed row: a message's trailing tool run joins the following message's
 * leading run, and vice versa. A run of one re-renders its part through the
 * message's plain fragment, exactly as the per-part path would.
 *
 * A message whose visible parts all stay plain is re-emitted unchanged. A message
 * split around a run is emitted as one `message` item per plain stretch, carrying
 * the subset of parts to render in `parts`. Every other item — a preparation
 * attempt, a user message, or a message-level failure (`info.error`) — flushes the
 * run and passes through whole, so a failed turn keeps its failure footer and
 * Retry. Without `carriedKeysByPart` the id is derived from the run's first part,
 * so it stays stable while later parts stream into the same run.
 *
 * `carriedKeysByPart` is the previous build's part→item-key map (see
 * `collectTranscriptItemKeysByPart`). When a run of two or more holds a part that
 * an earlier build rendered under its own key — a lone tool part that has just
 * become a run, or a run whose earlier parts a prepend pushed behind it — the run
 * reuses that key instead of re-keying. FlashList anchors the viewport on the
 * first visible row's key, so keeping the key is what stops the jump when an older
 * page prepends.
 *
 * A time marker now rides on the message that opens its burst. It stays a run
 * boundary here, exactly as the standalone marker item was, and moves onto the
 * first item that message emits: condensing changes neither the rows nor the
 * markers the reader saw before the marker was folded into the message.
 */
export function condenseTranscriptToolRuns(
  items: readonly SessionTranscriptItem[],
  carriedKeysByPart?: TranscriptItemKeysByPart
): SessionTranscriptItem[] {
  const now = Date.now();
  for (const [id, entry] of condenseCache) {
    if (now >= entry.expiresAt) {
      condenseCache.delete(id);
    }
  }

  // Find the longest cached prefix matching this input by item identity. Cached
  // entries are keyed by a state boundary where no run or fragment is open, so
  // the suffix can be condensed independently and concatenated.
  const { matchedId, matched, reuseInputCount, reuseOutputCount } = findCondenseCacheMatch(items);
  if (matchedId !== undefined) {
    condenseCache.delete(matchedId);
  }

  const condensed: SessionTranscriptItem[] =
    matched === undefined ? [] : matched.baseOutput.slice(0, reuseOutputCount);
  const checkpoints: CondenseCheckpoint[] =
    matched === undefined
      ? []
      : matched.checkpoints.filter(checkpoint => checkpoint.inputCount <= reuseInputCount);

  const sourceItemsByMessage = new WeakMap<
    StoredMessage,
    Extract<SessionTranscriptItem, { type: 'message' }>
  >();

  const emit = (item: SessionTranscriptItem) => {
    condensed.push(item);
  };

  // The maximal run of consecutive condensable tool parts, each with its source
  // message so a run of one can fall back to that message's plain rendering. The
  // message's visible-part count rides on every entry too: a run can straddle
  // messages, so a run of one must fall back with its own message's count, and
  // counting it here reuses the filter `appendVisibleParts` already ran.
  let run: { message: StoredMessage; part: ToolPart; visibleCount: number }[] = [];

  // The marker of the message that opened the current run, moved onto the run
  // item when it closes.
  let runMarker: SessionTranscriptTimeMarker | undefined = undefined;

  // The marker of the message being processed that has not reached an item yet.
  // A marked message emits at most one item that can open it — its first tool
  // run or its first plain fragment — and the marker lands on that one.
  let pendingMarker: SessionTranscriptTimeMarker | undefined = undefined;

  // The pending plain stretch of one message: the visible parts that are not in
  // the current run, emitted as a `message` item once the run closes.
  let fragment: {
    message: StoredMessage;
    parts: Part[];
    visibleCount: number;
    marker?: SessionTranscriptTimeMarker;
  } | null = null;

  const flushFragment = () => {
    if (fragment === null) {
      return;
    }
    const { message, parts, visibleCount, marker } = fragment;
    fragment = null;
    if (parts.length === 0) {
      return;
    }
    emit(
      memoizedMessageFragment({
        message,
        parts,
        visibleCount,
        marker,
        sourceItem: sourceItemsByMessage.get(message),
      })
    );
  };

  const appendPlain = (message: StoredMessage, part: Part, visibleCount: number) => {
    if (fragment !== null && fragment.message !== message) {
      flushFragment();
    }
    if (fragment === null) {
      fragment = {
        message,
        parts: [part],
        visibleCount,
        ...(pendingMarker ? { marker: pendingMarker } : {}),
      };
      pendingMarker = undefined;
    } else {
      fragment.parts.push(part);
    }
  };

  const flushRun = () => {
    if (run.length === 0) {
      return;
    }
    if (run.length >= 2) {
      flushFragment();
      const first = run[0];
      emit(
        memoizedToolRunItem(
          first?.message.info.id ?? '',
          run.map(entry => entry.part),
          runMarker
        )
      );
    } else {
      const only = run[0];
      if (only) {
        // A run of one falls back to its message's plain rendering. Forward the
        // marker that opened the run onto that fallback fragment, or a marked
        // message whose first visible part is a single tool call loses its
        // marker. `pendingMarker` is always clear here (starting the run
        // consumed it), so resetting it after the append cannot drop a live
        // marker meant for the next message.
        pendingMarker = runMarker;
        appendPlain(only.message, only.part, only.visibleCount);
        pendingMarker = undefined;
      }
    }
    run = [];
    runMarker = undefined;
  };

  const appendVisibleParts = (item: Extract<SessionTranscriptItem, { type: 'message' }>) => {
    const { message } = item;
    sourceItemsByMessage.set(message, item);
    pendingMarker = item.timeMarker;
    const visible = memoizedVisibleParts(message.parts);
    if (visible.length === 0) {
      const marker = pendingMarker;
      pendingMarker = undefined;
      flushRun();
      flushFragment();
      emit(
        marker ? { type: 'message', message, timeMarker: marker } : { type: 'message', message }
      );
      return;
    }
    for (const part of visible) {
      if (isCondensableToolPart(part)) {
        if (run.length === 0) {
          runMarker = pendingMarker;
          pendingMarker = undefined;
        }
        run.push({ message, part, visibleCount: visible.length });
      } else {
        flushRun();
        appendPlain(message, part, visible.length);
      }
    }
  };

  const isAtBoundary = () => run.length === 0 && fragment === null;

  for (let index = reuseInputCount; index < items.length; index += 1) {
    const item = items[index];
    if (item !== undefined) {
      if (
        item.type === 'message' &&
        item.message.info.role === 'assistant' &&
        !item.message.info.error
      ) {
        // A marker opens a burst, so it ends the previous run before its own
        // message can join one — the split the standalone marker item forced.
        if (item.timeMarker) {
          flushRun();
          flushFragment();
        }
        appendVisibleParts(item);
        // With no open run a plain stretch belongs only to its own message, so
        // flushing it now yields the same output and makes this a safe boundary
        // the next streaming delta can reuse.
        if (run.length === 0 && !isAtBoundary()) {
          flushFragment();
        }
      } else {
        flushRun();
        flushFragment();
        emit(item);
      }
      if (isAtBoundary()) {
        checkpoints.push({ inputCount: index + 1, outputCount: condensed.length });
      }
    }
  }
  flushRun();
  flushFragment();
  const baseCondensed = condensed;
  let result = baseCondensed;
  let firstChangedIndex = Number.POSITIVE_INFINITY;
  let prefixOutput: readonly SessionTranscriptItem[] | undefined = undefined;

  if (carriedKeysByPart) {
    prefixOutput = prefixOutputForCarriedKeys({
      baseCondensed,
      carriedKeysByPart,
      matched,
      reuseOutputCount,
    });
    const applied = applyCarriedRunIds({
      baseCondensed,
      carriedKeysByPart,
      prefixOutput,
      prefixCount: prefixOutput === undefined ? 0 : reuseOutputCount,
    });
    result = applied.result;
    firstChangedIndex = applied.firstChangedIndex;
  }

  let prefixSource: readonly SessionTranscriptItem[] | undefined = undefined;
  if (reuseOutputCount > 0) {
    if (carriedKeysByPart) {
      if (prefixOutput !== undefined) {
        prefixSource = prefixOutput;
      }
    } else if (matched?.lastOutputMatchesBase) {
      prefixSource = matched.lastOutput;
    }
  }
  condensedOutputDescriptors.set(result, {
    prefixSource,
    prefixCount: prefixSource === undefined ? 0 : reuseOutputCount,
  });

  const lastCheckpoint = checkpoints.at(-1);
  if (lastCheckpoint !== undefined && lastCheckpoint.inputCount > 0) {
    const outputCount = lastCheckpoint.outputCount;
    const entry: CondenseCacheEntry = {
      inputItems: items.slice(0, lastCheckpoint.inputCount),
      baseOutput: baseCondensed.slice(0, outputCount),
      checkpoints,
      lastOutput: result,
      lastOutputMatchesBase: firstChangedIndex >= outputCount,
      expiresAt: now + CONDENSE_TRANSCRIPT_CACHE_TTL_MS,
    };
    const id = nextCondenseCacheId;
    nextCondenseCacheId += 1;
    condenseCache.set(id, entry);
    while (condenseCache.size > CONDENSE_CACHE_MAX_ENTRIES) {
      const oldest = condenseCache.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      condenseCache.delete(oldest);
    }
  }
  return result;
}
