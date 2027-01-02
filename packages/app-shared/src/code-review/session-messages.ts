export type SessionMessagesStreamInfoCarrier<TStreamInfo> = {
  streamInfo?: TStreamInfo;
};

export type SessionMessagesResult<TEntry, TStreamInfo = unknown> =
  | ({
      success: true;
      entries: TEntry[];
      nextCursor?: string;
      incremental?: boolean;
      fromIndex?: number;
    } & SessionMessagesStreamInfoCarrier<TStreamInfo>)
  | ({ success: false; error: string } & SessionMessagesStreamInfoCarrier<TStreamInfo>);

export type SessionMessagesEntriesAdapter<TEntry> = {
  create: (entries: readonly TEntry[]) => TEntry[];
  applyIncremental: (
    base: readonly TEntry[],
    fromIndex: number,
    incoming: readonly TEntry[]
  ) => TEntry[];
};

function clampFromIndex(fromIndex: number | undefined, length: number): number {
  if (fromIndex === undefined || !Number.isFinite(fromIndex)) {
    return length;
  }
  return Math.min(Math.max(fromIndex, 0), length);
}

/** Extract the latest stream metadata from a transcript success or failure. */
export function readSessionMessagesStreamInfo<TStreamInfo>(
  data: object | undefined
): TStreamInfo | undefined {
  return data === undefined
    ? undefined
    : (data as SessionMessagesStreamInfoCarrier<TStreamInfo>).streamInfo;
}

/** Extract the incremental cursor from a successful cached transcript response. */
export function readSessionMessagesCursor(
  data: { success: boolean } | undefined
): string | undefined {
  if (!data?.success) {
    return undefined;
  }
  return (data as { nextCursor?: string }).nextCursor;
}

/**
 * Merge an incremental transcript delta onto the cached transcript. Idle polls
 * return the cached result object so memoized consumers do no work, an empty
 * delta with mismatched metadata retains the cached entries, and a transient
 * empty full snapshot keeps the last non-empty transcript and cursor.
 */
export function mergeSessionMessages<TEntry, TStreamInfo>(
  previous: SessionMessagesResult<TEntry, TStreamInfo> | undefined,
  incoming: SessionMessagesResult<TEntry, TStreamInfo>,
  adapter: SessionMessagesEntriesAdapter<TEntry>
): SessionMessagesResult<TEntry, TStreamInfo> {
  const streamInfo = incoming.streamInfo ?? previous?.streamInfo;
  const preserveStreamInfo = <T extends SessionMessagesResult<TEntry, TStreamInfo>>(result: T): T =>
    streamInfo !== undefined && result.streamInfo !== streamInfo
      ? { ...result, streamInfo }
      : result;
  if (!incoming.success) {
    return preserveStreamInfo(incoming);
  }
  if (previous === undefined || !previous.success) {
    const entries = adapter.create(incoming.entries);
    return preserveStreamInfo(entries === incoming.entries ? incoming : { ...incoming, entries });
  }
  const cached = previous;
  const cachedLength = cached.entries.length;
  if (incoming.incremental === true) {
    const fromIndex = clampFromIndex(incoming.fromIndex, cachedLength);
    if (incoming.entries.length === 0) {
      if (fromIndex === cachedLength && incoming.nextCursor === cached.nextCursor) {
        return preserveStreamInfo(cached);
      }
      if (cachedLength > 0) {
        return preserveStreamInfo({ ...incoming, entries: cached.entries });
      }
      return preserveStreamInfo({ ...incoming, entries: adapter.create(incoming.entries) });
    }
    const entries = adapter.applyIncremental(cached.entries, fromIndex, incoming.entries);
    return preserveStreamInfo(entries === incoming.entries ? incoming : { ...incoming, entries });
  }
  if (incoming.entries.length === 0 && cachedLength > 0) {
    return preserveStreamInfo(cached);
  }
  const entries = adapter.create(incoming.entries);
  return preserveStreamInfo(entries === incoming.entries ? incoming : { ...incoming, entries });
}
