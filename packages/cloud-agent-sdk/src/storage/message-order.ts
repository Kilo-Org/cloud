import type { MessageInfo } from '../types';

function compareIds(left: string, right: string): number {
  if (left < right) return -1;
  return left > right ? 1 : 0;
}

/**
 * The transcript's row order, one turn after another.
 *
 * A turn is a user row and the assistant rows that answer it (`parentID`,
 * followed through assistant parents). Turns are ordered by the time of the
 * row that opens them, and the other rows of a turn follow it in their own time
 * order. So a turn stays together: a prompt queued while an earlier turn still
 * runs sorts after every step of that turn, and a reply never sorts above the
 * prompt it answers. An assistant row whose prompt is not in the store (an
 * older page, another session) opens a turn of its own.
 *
 * The store keeps `messageIds` sorted by id because that order is the only one
 * it can maintain incrementally. A session written by another client, an
 * import, or an older id scheme holds ids in any order, and the worker's
 * history read orders every page by `time.created`
 * (`compareKiloSdkMessageInfo`), so the id order never stands in for the
 * transcript's order.
 *
 * A row is placed by server time: `time.created` of a stored row, and
 * `queuedAt` (the server queue time) of a client-materialised `synthetic` row.
 * A synthetic row without `queuedAt` carries only the device clock, which
 * cannot be ranked against server times. It is the newest submission, so its
 * turn sorts after every placed turn.
 *
 * Returns `ids` itself while the array already follows that order, so an
 * unchanged transcript keeps its reference. While a placed row has no readable
 * time, turns keep the array's order: the wire boundary rejects such a row,
 * and a guess would reorder a transcript on data the store cannot place.
 */
function orderMessageIds(
  ids: readonly string[],
  messages: ReadonlyMap<string, MessageInfo>
): readonly string[] {
  const length = ids.length;
  const positions = new Map<string, number>();
  const infos: Array<MessageInfo | undefined> = new Array(length);
  const keys = new Float64Array(length);
  let unplaced: Uint8Array | undefined;
  let timesReadable = true;

  for (let index = 0; index < length; index += 1) {
    const id = ids[index] ?? '';
    positions.set(id, index);
    const info = messages.get(id);
    infos[index] = info;
    const created: unknown = info?.time?.created;
    const readableCreated = typeof created === 'number' && Number.isFinite(created) ? created : 0;
    if (info?.role === 'user' && info.synthetic === true) {
      const queuedAt: unknown = info.queuedAt;
      if (typeof queuedAt === 'number' && Number.isFinite(queuedAt)) {
        keys[index] = queuedAt;
      } else {
        keys[index] = readableCreated;
        unplaced ??= new Uint8Array(length);
        unplaced[index] = 1;
      }
    } else if (typeof created === 'number' && Number.isFinite(created)) {
      keys[index] = created;
    } else {
      timesReadable = false;
    }
  }

  if (!timesReadable) {
    for (let index = 0; index < length; index += 1) keys[index] = index;
    unplaced = undefined;
  }

  const turns = resolveTurns(ids, infos, positions);
  const unplacedRows = unplaced;

  const compareOrdered = (left: number, right: number): number => {
    const leftUnplaced = unplacedRows?.[left] === 1;
    const rightUnplaced = unplacedRows?.[right] === 1;
    if (leftUnplaced !== rightUnplaced) return leftUnplaced ? 1 : -1;
    const leftKey = keys[left] ?? 0;
    const rightKey = keys[right] ?? 0;
    if (leftKey !== rightKey) return leftKey < rightKey ? -1 : 1;
    return compareIds(ids[left] ?? '', ids[right] ?? '');
  };
  const compareRows = (left: number, right: number): number => {
    const leftTurn = turns[left] ?? left;
    const rightTurn = turns[right] ?? right;
    if (leftTurn !== rightTurn) return compareOrdered(leftTurn, rightTurn);
    if (left === right) return 0;
    if (left === leftTurn) return -1;
    if (right === rightTurn) return 1;
    return compareOrdered(left, right);
  };

  for (let index = 1; index < length; index += 1) {
    if (compareRows(index - 1, index) > 0) {
      const order = new Array<number>(length);
      for (let i = 0; i < length; i += 1) order[i] = i;
      order.sort(compareRows);
      let same = true;
      for (let i = 0; i < length; i += 1) {
        if (ids[order[i] ?? i] !== ids[i]) {
          same = false;
          break;
        }
      }
      if (same) return ids;
      const ordered = new Array<string>(length);
      for (let i = 0; i < length; i += 1) ordered[i] = ids[order[i] ?? i] ?? '';
      return ordered;
    }
  }
  return ids;
}

/**
 * The array position of the row that opens each row's turn. A missing parent,
 * a self reference, a parent in another session, or a parent cycle ends the
 * chain at the row itself, so no row is ever hidden: cyclic rows and rows whose
 * chain leads into a cycle each open their own turn.
 *
 * Each index is visited at most once across all walks, so the whole pass is
 * O(N) even on deep assistant chains or parent cycles.
 */
function resolveTurns(
  ids: readonly string[],
  infos: ReadonlyArray<MessageInfo | undefined>,
  positions: ReadonlyMap<string, number>
): Int32Array {
  const length = ids.length;
  const turns = new Int32Array(length);
  const state = new Uint8Array(length);
  const cyclic = new Uint8Array(length);
  const path: number[] = [];

  const next = (current: number): number => {
    const info = infos[current];
    if (info?.role !== 'assistant') return -1;
    const parent = positions.get(info.parentID);
    if (parent === undefined || parent === current) return -1;
    if (infos[parent]?.sessionID !== info.sessionID) return -1;
    return parent;
  };

  for (let start = 0; start < length; start += 1) {
    if (state[start] === 2) continue;
    path.length = 0;
    let current = start;
    let terminated = false;
    while (state[current] === 0) {
      state[current] = 1;
      path.push(current);
      const parent = next(current);
      if (parent === -1) {
        for (let i = 0; i < path.length; i += 1) {
          const node = path[i] ?? current;
          turns[node] = current;
          cyclic[node] = 0;
          state[node] = 2;
        }
        terminated = true;
        break;
      }
      current = parent;
    }
    if (terminated) continue;
    const resolvesToSelf = state[current] === 1 || cyclic[current] === 1;
    const root = resolvesToSelf ? -1 : (turns[current] ?? current);
    for (let i = 0; i < path.length; i += 1) {
      const node = path[i] ?? current;
      turns[node] = resolvesToSelf ? node : root;
      cyclic[node] = resolvesToSelf ? 1 : 0;
      state[node] = 2;
    }
  }

  return turns;
}

/**
 * Whether replacing `previous` with `next` can change transcript order.
 *
 * Only the fields `orderMessageIds` reads for placement and turn grouping
 * matter: a row's role, creation time, parent, session, synthetic flag, and
 * server queue time. Metadata-only updates such as model, cost, error,
 * status, or `time.completed` leave the transcript order untouched.
 */
function messageOrderingChanged(previous: MessageInfo, next: MessageInfo): boolean {
  const previousParentID = 'parentID' in previous ? previous.parentID : undefined;
  const nextParentID = 'parentID' in next ? next.parentID : undefined;
  const previousSynthetic = 'synthetic' in previous ? previous.synthetic : undefined;
  const nextSynthetic = 'synthetic' in next ? next.synthetic : undefined;
  const previousQueuedAt = 'queuedAt' in previous ? previous.queuedAt : undefined;
  const nextQueuedAt = 'queuedAt' in next ? next.queuedAt : undefined;
  return (
    previous.role !== next.role ||
    previous.time?.created !== next.time?.created ||
    previousParentID !== nextParentID ||
    previous.sessionID !== next.sessionID ||
    previousSynthetic !== nextSynthetic ||
    previousQueuedAt !== nextQueuedAt
  );
}

const ORDERED_MESSAGE_IDS_CACHE_TTL_MS = 5 * 60_000;

/**
 * Bounded single-entry memo for the transcript order. The result is keyed by
 * the active storage identity, the message id list reference, and the ordering
 * revision, and expires after a TTL so a cache entry never outlives the
 * session state it was derived from.
 */
function createOrderedMessageIdsCache(options?: {
  now?: () => number;
  ttlMs?: number;
}): (
  storage: object | null,
  messageIds: readonly string[] | null,
  messages: ReadonlyMap<string, MessageInfo> | null,
  orderingRevision: number
) => readonly string[] {
  const now = options?.now ?? Date.now;
  const ttlMs = options?.ttlMs ?? ORDERED_MESSAGE_IDS_CACHE_TTL_MS;
  let cachedStorage: object | null | undefined;
  let cachedMessageIds: readonly string[] | null = null;
  let cachedOrderingRevision = -1;
  let cachedAt = -Infinity;
  let previous: readonly string[] = [];

  return (storage, messageIds, messages, orderingRevision) => {
    if (
      cachedStorage === storage &&
      cachedMessageIds === messageIds &&
      cachedOrderingRevision === orderingRevision &&
      now() - cachedAt <= ttlMs
    ) {
      return previous;
    }
    const next =
      storage !== null && messageIds !== null && messages !== null
        ? orderMessageIds(messageIds, messages)
        : [];
    cachedStorage = storage;
    cachedMessageIds = messageIds;
    cachedOrderingRevision = orderingRevision;
    cachedAt = now();
    if (next.length === previous.length && next.every((id, index) => id === previous[index])) {
      return previous;
    }
    previous = next;
    return previous;
  };
}

export { createOrderedMessageIdsCache, messageOrderingChanged, orderMessageIds };
