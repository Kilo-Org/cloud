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

function hashEntryPrefix(entries: CursorableSessionLogEntry[], count: number): string {
  let hash = FNV_OFFSET_BASIS;
  for (let index = 0; index < count; index += 1) {
    const entry = entries[index];
    hash = hashString(hash, entry.timestamp);
    hash = hashString(hash, '\u0000');
    hash = hashString(hash, entry.eventType);
    hash = hashString(hash, '\u0000');
    hash = hashString(hash, entry.message);
    hash = hashString(hash, '\u0000');
    hash = hashString(hash, entry.content ?? '');
    hash = hashString(hash, '\u0001');
  }
  return (hash >>> 0).toString(36);
}

function encodeSessionLogCursor(
  entries: CursorableSessionLogEntry[],
  count: number = entries.length
): string {
  const bounded = Math.max(0, Math.min(count, entries.length));
  return `${CURSOR_VERSION}:${bounded}:${hashEntryPrefix(entries, bounded)}`;
}

function decodeSessionLogCursor(cursor: string): { count: number; hash: string } | null {
  const [version, rawCount, hash, ...rest] = cursor.split(':');
  if (version !== CURSOR_VERSION || rest.length > 0 || !hash) return null;
  const count = Number(rawCount);
  if (!Number.isInteger(count) || count < 0) return null;
  return { count, hash };
}

export function applySessionLogCursor<T extends CursorableSessionLogEntry>(
  entries: T[],
  cursor?: string
): SessionLogCursorPage<T> {
  const nextCursor = encodeSessionLogCursor(entries);
  if (!cursor) {
    return { entries, incremental: false, fromIndex: 0, nextCursor };
  }

  const decoded = decodeSessionLogCursor(cursor);
  if (!decoded || decoded.count > entries.length) {
    return { entries, incremental: false, fromIndex: 0, nextCursor };
  }
  if (hashEntryPrefix(entries, decoded.count) !== decoded.hash) {
    return { entries, incremental: false, fromIndex: 0, nextCursor };
  }

  return {
    entries: entries.slice(decoded.count),
    incremental: true,
    fromIndex: decoded.count,
    nextCursor,
  };
}
