export type CursorableSessionLogEntry = {
  timestamp: string;
  eventType: string;
  message: string;
  content?: string;
};

export type SessionLogCursorPage<T extends CursorableSessionLogEntry> = {
  entries: T[];
  incremental: boolean;
  fromIndex: number;
  nextCursor: string;
};

const CURSOR_VERSION = 'v1';
const FNV_OFFSET_BASIS = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

function hashString(hash: number, value: string): number {
  let next = hash;
  for (let index = 0; index < value.length; index += 1) {
    next ^= value.charCodeAt(index);
    next = Math.imul(next, FNV_PRIME);
  }
  return next;
}

function toHashString(hash: number): string {
  return (hash >>> 0).toString(36);
}

/**
 * Hashes every entry once, optionally capturing the running hash after the
 * first `prefixCount` entries so prefix verification and the next cursor share
 * a single pass over the transcript.
 */
function hashSessionLogEntries(
  entries: CursorableSessionLogEntry[],
  prefixCount?: number
): { prefix: string | undefined; full: string } {
  let hash = FNV_OFFSET_BASIS;
  let prefix = prefixCount === 0 ? toHashString(hash) : undefined;
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    hash = hashString(hash, entry.timestamp);
    hash = hashString(hash, '\u0000');
    hash = hashString(hash, entry.eventType);
    hash = hashString(hash, '\u0000');
    hash = hashString(hash, entry.message);
    hash = hashString(hash, '\u0000');
    hash = hashString(hash, entry.content ?? '');
    hash = hashString(hash, '\u0001');
    if (prefixCount !== undefined && index + 1 === prefixCount) {
      prefix = toHashString(hash);
    }
  }
  return { prefix, full: toHashString(hash) };
}

function decodeSessionLogCursor(cursor: string): { count: number; hash: string } | null {
  const [version, rawCount, hash, ...rest] = cursor.split(':');
  if (version !== CURSOR_VERSION || rest.length > 0 || !hash) return null;
  const count = Number(rawCount);
  if (!Number.isInteger(count) || count < 0) return null;
  return { count, hash };
}

/**
 * Returns the entries that changed since the cursor, or a full snapshot when
 * the cursor is missing, malformed, or no longer matches the transcript.
 *
 * The cursor hash covers every delivered entry, so growth of the mutable tail
 * entry (for example a streaming assistant message) changes the prefix hash
 * and intentionally falls back to a full snapshot. That trades a larger
 * payload for the guarantee that an incremental delta is only sent when its
 * base prefix is unchanged.
 */
export function applySessionLogCursor<T extends CursorableSessionLogEntry>(
  entries: T[],
  cursor?: string
): SessionLogCursorPage<T> {
  const decoded = cursor ? decodeSessionLogCursor(cursor) : null;
  const canIncrement = decoded !== null && decoded.count <= entries.length;
  const prefixCount = decoded !== null && canIncrement ? decoded.count : undefined;
  const { prefix, full } = hashSessionLogEntries(entries, prefixCount);
  const nextCursor = `${CURSOR_VERSION}:${entries.length}:${full}`;

  if (!cursor || !decoded || !canIncrement) {
    return { entries, incremental: false, fromIndex: 0, nextCursor };
  }
  if (prefix !== decoded.hash) {
    return { entries, incremental: false, fromIndex: 0, nextCursor };
  }

  return {
    entries: entries.slice(decoded.count),
    incremental: true,
    fromIndex: decoded.count,
    nextCursor,
  };
}
