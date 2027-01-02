import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CHAT_EVENT_DELTA_COALESCE_MS,
  chatFeedStatus,
  createChatEventWaiters,
  pollChatEvents,
  readChatEventPage,
  resolveFeedStart,
  type ChatEventItem,
  type ChatEventPollDeps,
  type ChatFeedStatus,
} from './chat-event-feed.js';

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('chat event waiters', () => {
  it('settles each waiter once, and clears its timer on a wake', async () => {
    const waiters = createChatEventWaiters({ max: 8, onEvict: () => {} });
    const first = waiters.register(1000, true);
    waiters.wake('changed');
    await expect(first.promise).resolves.toBe('changed');
    expect(waiters.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('times out a waiter that nothing wakes', async () => {
    const waiters = createChatEventWaiters({ max: 8, onEvict: () => {} });
    const waiter = waiters.register(500, true);
    await vi.advanceTimersByTimeAsync(500);
    await expect(waiter.promise).resolves.toBe('timeout');
    expect(waiters.size).toBe(0);
  });

  it('coalesces a live delta into one delayed wake', async () => {
    const waiters = createChatEventWaiters({ max: 8, onEvict: () => {} });
    const waiter = waiters.register(5000, true);
    waiters.wake('delta');
    let settled = false;
    void waiter.promise.then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(CHAT_EVENT_DELTA_COALESCE_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(waiter.promise).resolves.toBe('delta');
    expect(waiters.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('skips a waiter that does not accept live deltas', async () => {
    const waiters = createChatEventWaiters({ max: 8, onEvict: () => {} });
    const coalescing = waiters.register(1000, false);
    waiters.wake('delta');
    expect(waiters.size).toBe(1);
    waiters.wake('changed');
    await expect(coalescing.promise).resolves.toBe('changed');
  });

  it('evicts the oldest waiter at the cap and reports it', async () => {
    const onEvict = vi.fn();
    const waiters = createChatEventWaiters({ max: 2, onEvict });
    const oldest = waiters.register(10_000, true);
    waiters.register(10_000, true);
    waiters.register(10_000, true);
    await expect(oldest.promise).resolves.toBe('evicted');
    expect(onEvict).toHaveBeenCalledTimes(1);
    expect(waiters.size).toBe(2);
  });

  it('removes a cancelled waiter and its timer', () => {
    const waiters = createChatEventWaiters({ max: 8, onEvict: () => {} });
    waiters.register(1000, true).cancel();
    expect(waiters.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('resolveFeedStart', () => {
  const base = {
    epoch: 'e1',
    updateCursor: 50,
    prunedThrough: 10,
    hasCursor: () => false,
  };

  it('starts at the beginning without a cursor', () => {
    expect(resolveFeedStart({ ...base, cursor: null })).toEqual({ after: 0, expired: false });
  });

  it('resumes after a current cursor', () => {
    const cursor = { mutationCursor: 20, prunedThrough: 0, epoch: 'e1' };
    expect(resolveFeedStart({ ...base, cursor })).toEqual({ after: 20, expired: false });
  });

  it('resumes a cursor below the watermark while its row is retained', () => {
    const cursor = { mutationCursor: 9, prunedThrough: 10, epoch: 'e1' };
    expect(resolveFeedStart({ ...base, cursor, hasCursor: value => value === 9 })).toEqual({
      after: 9,
      expired: false,
    });
  });

  it('expires a retained cursor issued before a later prune', () => {
    const cursor = { mutationCursor: 9, prunedThrough: 10, epoch: 'e1' };
    expect(
      resolveFeedStart({
        ...base,
        prunedThrough: 12,
        cursor,
        hasCursor: value => value === 9,
      })
    ).toEqual({ after: 0, expired: true });
  });

  it.each([
    ['another epoch', { mutationCursor: 20, prunedThrough: 0, epoch: 'e0' }],
    ['a cursor ahead of the log', { mutationCursor: 51, prunedThrough: 0, epoch: 'e1' }],
    ['a cursor behind pruned rows', { mutationCursor: 9, prunedThrough: 0, epoch: 'e1' }],
  ])('expires %s', (_name, cursor) => {
    expect(resolveFeedStart({ ...base, cursor })).toEqual({ after: 0, expired: true });
  });
});

describe('chatFeedStatus', () => {
  it('reports needs_input over running', () => {
    expect(chatFeedStatus([{ state: 'accepted' }], { questions: [{}], permissions: [] })).toBe(
      'needs_input'
    );
  });

  it('reports running for queued or accepted work, else idle', () => {
    expect(chatFeedStatus([{ state: 'queued' }], undefined)).toBe('running');
    expect(chatFeedStatus([{ state: 'completed' }], { questions: [], permissions: [] })).toBe(
      'idle'
    );
  });
});

type Row = { cursor: number; item: ChatEventItem };

/** A fake Session DO: rows by cursor, a text buffer that `flush` stores, and real waiters. */
function fakeFeed() {
  const rows: Row[] = [];
  const durable = new Set<number>();
  let cursor = 0;
  let prunedThrough = 0;
  let buffered: string | null = null;
  let status: ChatFeedStatus = 'idle';
  let exists = true;
  let afterFirstRead: (() => void) | null = null;
  const waiters = createChatEventWaiters({ max: 8, onEvict: () => {} });
  const add = (text: string, keep = false) => {
    cursor += 1;
    if (keep) durable.add(cursor);
    rows.push({
      cursor,
      item: { entityId: `e/${cursor}`, type: 'kilocode', timestamp: '', data: text },
    });
  };
  let revised: { cursor: number; text: string } | null = null;
  const flush = vi.fn(() => {
    if (revised !== null) {
      const { cursor: oldCursor, text } = revised;
      revised = null;
      const index = rows.findIndex(row => row.cursor === oldCursor);
      if (index >= 0) rows.splice(index, 1);
      cursor += 1;
      rows.push({
        cursor,
        item: { entityId: `e/${oldCursor}`, type: 'kilocode', timestamp: '', data: text },
      });
      return;
    }
    if (buffered === null) return;
    add(buffered);
    buffered = null;
  });
  const deps: ChatEventPollDeps = {
    exists: () => exists,
    epoch: () => 'epoch-1',
    updateCursor: () => cursor,
    prunedThrough: () => prunedThrough,
    hasCursor: value => rows.some(row => row.cursor === value),
    flush,
    read: (after, limit) => {
      const page = rows.filter(row => row.cursor > after);
      const items = page.slice(0, limit);
      const hook = afterFirstRead;
      afterFirstRead = null;
      hook?.();
      return {
        items: items.map(row => row.item),
        lastCursor: items.at(-1)?.cursor ?? null,
        hasMore: page.length > limit,
      };
    },
    status: () => status,
    waiters,
    now: () => Date.now(),
  };
  return {
    deps,
    flush,
    waiters,
    /** A stored change: a new row, then the wake that `broadcast` sends. */
    store(text: string) {
      add(text);
      waiters.wake('changed');
    },
    /** A durable entity: retention keeps it even when the watermark moves past it. */
    storeDurable(text: string) {
      add(text, true);
      waiters.wake('changed');
    },
    /** Retention deletes prunable rows up to `through` and remembers the watermark. */
    prune(through: number) {
      prunedThrough = Math.max(prunedThrough, through);
      for (let index = rows.length - 1; index >= 0; index -= 1) {
        const row = rows[index];
        if (row !== undefined && row.cursor <= through && !durable.has(row.cursor)) {
          rows.splice(index, 1);
        }
      }
    },
    /** A live text delta: buffered only, with the wake that `broadcast` sends for id 0. */
    stream(text: string) {
      buffered = (buffered ?? '') + text;
      waiters.wake('delta');
    },
    /** A buffered delta for a retained entity: its flush re-upserts that row at a new cursor. */
    reviseRetained(cursorValue: number, text: string) {
      revised = { cursor: cursorValue, text };
    },
    setStatus(next: ChatFeedStatus) {
      status = next;
      waiters.wake('changed');
    },
    remove() {
      exists = false;
      waiters.wake('deleted');
    },
    /** Runs once, right after the first read: a change after the read and before the wait. */
    onFirstRead(hook: () => void) {
      afterFirstRead = hook;
    },
  };
}

const poll = (deps: ChatEventPollDeps, cursor: number | null, waitMs: number) =>
  pollChatEvents(deps, {
    cursor:
      cursor === null
        ? null
        : { mutationCursor: cursor, prunedThrough: deps.prunedThrough(), epoch: 'epoch-1' },
    waitMs,
    limit: 100,
  });

describe('pollChatEvents', () => {
  it('returns stored rows at once with the next cursor', async () => {
    const feed = fakeFeed();
    feed.store('a');
    feed.store('b');
    const page = await poll(feed.deps, null, 25_000);
    expect(page).toMatchObject({
      type: 'page',
      items: [{ data: 'a' }, { data: 'b' }],
      cursor: { mutationCursor: 2, epoch: 'epoch-1' },
      cursorExpired: false,
      hasMore: false,
    });
  });

  it('reads once and never registers a waiter when waitMs is 0', async () => {
    const feed = fakeFeed();
    feed.store('a');
    const read = vi.fn(feed.deps.read);
    feed.deps.read = read;
    const register = vi.spyOn(feed.waiters, 'register');
    const page = await poll(feed.deps, null, 0);
    expect(page).toMatchObject({ items: [{ data: 'a' }] });
    expect(read).toHaveBeenCalledTimes(1);
    expect(register).not.toHaveBeenCalled();
    expect(feed.waiters.size).toBe(0);
  });

  it('reads once before awaiting a caught-up long poll', async () => {
    const feed = fakeFeed();
    feed.store('a');
    const read = vi.fn(feed.deps.read);
    feed.deps.read = read;
    const result = poll(feed.deps, 1, 25_000);
    // The poll has run up to its wait: one page read and one registered waiter.
    expect(read).toHaveBeenCalledTimes(1);
    expect(feed.waiters.size).toBe(1);
    await vi.advanceTimersByTimeAsync(25_000);
    await expect(result).resolves.toMatchObject({ items: [] });
  });

  it('flushes buffered streamed text before it reads', async () => {
    const feed = fakeFeed();
    feed.stream('partial');
    const page = await poll(feed.deps, null, 0);
    expect(feed.flush).toHaveBeenCalled();
    expect(page).toMatchObject({ items: [{ data: 'partial' }] });
  });

  it('restarts an expired cursor and says so', async () => {
    const feed = fakeFeed();
    feed.store('a');
    const page = await pollChatEvents(feed.deps, {
      cursor: { mutationCursor: 1, prunedThrough: 0, epoch: 'epoch-0' },
      waitMs: 25_000,
      limit: 100,
    });
    expect(page).toMatchObject({ cursorExpired: true, items: [{ data: 'a' }] });
  });

  it('keeps the cursor and returns an empty page at the deadline', async () => {
    const feed = fakeFeed();
    feed.store('a');
    const result = poll(feed.deps, 1, 2000);
    await vi.advanceTimersByTimeAsync(2000);
    await expect(result).resolves.toMatchObject({
      items: [],
      cursor: { mutationCursor: 1 },
      hasMore: false,
    });
    expect(feed.waiters.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('returns a buffered delta that arrives at the deadline', async () => {
    const feed = fakeFeed();
    const result = poll(feed.deps, null, 25_000);
    await vi.advanceTimersByTimeAsync(24_950);
    feed.stream('late');
    await vi.advanceTimersByTimeAsync(60);
    await expect(result).resolves.toMatchObject({ items: [{ data: 'late' }] });
  });

  it('wakes on a stored change while it waits', async () => {
    const feed = fakeFeed();
    const result = poll(feed.deps, null, 25_000);
    await vi.advanceTimersByTimeAsync(100);
    feed.store('late');
    await expect(result).resolves.toMatchObject({ items: [{ data: 'late' }] });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not lose a change made between its first read and its wait', async () => {
    const feed = fakeFeed();
    // The change lands during the first page read: the wake generation changes, so the poll
    // re-reads instead of waiting on the stale page.
    feed.onFirstRead(() => feed.store('raced'));
    const result = poll(feed.deps, null, 25_000);
    await expect(result).resolves.toMatchObject({ items: [{ data: 'raced' }] });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('coalesces streamed deltas into one flushed row', async () => {
    const feed = fakeFeed();
    const result = poll(feed.deps, null, 25_000);
    await vi.advanceTimersByTimeAsync(10);
    feed.stream('a');
    feed.stream('b');
    let settled = false;
    void result.then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(CHAT_EVENT_DELTA_COALESCE_MS - 20);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(20);
    await expect(result).resolves.toMatchObject({ items: [{ data: 'ab' }] });
  });

  it('returns when the chat status changes without a new row', async () => {
    const feed = fakeFeed();
    const result = poll(feed.deps, null, 25_000);
    await vi.advanceTimersByTimeAsync(10);
    feed.setStatus('needs_input');
    await expect(result).resolves.toMatchObject({ items: [], chatStatus: 'needs_input' });
  });

  it('reports a chat deleted mid-wait as not found', async () => {
    const feed = fakeFeed();
    const result = poll(feed.deps, null, 25_000);
    await vi.advanceTimersByTimeAsync(10);
    feed.remove();
    await expect(result).resolves.toEqual({ type: 'not-found' });
  });

  it('returns the current page to a waiter evicted at the cap', async () => {
    const feed = fakeFeed();
    const first = poll(feed.deps, null, 25_000);
    const others = Array.from({ length: 8 }, () => poll(feed.deps, null, 25_000));
    await expect(first).resolves.toMatchObject({ type: 'page', items: [] });
    feed.store('x');
    for (const other of others) await expect(other).resolves.toMatchObject({ items: [{}] });
  });

  it('does not register or evict a waiter when the initial read throws', async () => {
    const feed = fakeFeed();
    feed.deps.read = () => {
      throw new Error('read failed');
    };
    await expect(poll(feed.deps, null, 25_000)).rejects.toThrow('read failed');
    expect(feed.waiters.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not evict an active waiter for an immediate-return poll at the cap', async () => {
    const feed = fakeFeed();
    feed.store('a');
    const active = Array.from({ length: 8 }, () => poll(feed.deps, 1, 25_000));
    let firstSettled = false;
    void active[0]?.then(() => {
      firstSettled = true;
    });
    const immediate = await poll(feed.deps, null, 25_000);
    expect(immediate).toMatchObject({ items: [{ data: 'a' }] });
    expect(feed.waiters.size).toBe(8);
    expect(firstSettled).toBe(false);
    await vi.advanceTimersByTimeAsync(25_000);
    await Promise.all(active);
    expect(feed.waiters.size).toBe(0);
  });

  it('bounds limit and wait', async () => {
    const feed = fakeFeed();
    for (let index = 0; index < 3; index += 1) feed.store(String(index));
    const page = await pollChatEvents(feed.deps, { cursor: null, waitMs: 0, limit: 2 });
    expect(page).toMatchObject({ items: [{}, {}], hasMore: true, cursor: { mutationCursor: 2 } });
  });
});

describe('pollChatEvents across pruned ranges', () => {
  it('pages a durable row below the watermark and then advances past it', async () => {
    const feed = fakeFeed();
    feed.storeDurable('kept');
    feed.prune(2);
    feed.store('later');
    const first = await pollChatEvents(feed.deps, { cursor: null, waitMs: 0, limit: 1 });
    expect(first).toMatchObject({
      items: [{ data: 'kept' }],
      cursor: { mutationCursor: 1 },
      cursorExpired: false,
    });
    if (first.type !== 'page') throw new Error('expected a page');
    const second = await pollChatEvents(feed.deps, {
      cursor: first.cursor,
      waitMs: 0,
      limit: 1,
    });
    expect(second).toMatchObject({
      items: [{ data: 'later' }],
      cursor: { mutationCursor: 2 },
      cursorExpired: false,
    });
  });

  it('expires a cursor when a prune crosses it during the wait', async () => {
    const feed = fakeFeed();
    feed.store('a');
    feed.store('b');
    const result = poll(feed.deps, 2, 25_000);
    await vi.advanceTimersByTimeAsync(10);
    // Retention prunes through the waited cursor, then a durable change wakes the poll.
    feed.prune(3);
    feed.store('c');
    await expect(result).resolves.toMatchObject({
      items: [{ data: 'c' }],
      cursorExpired: true,
    });
  });

  it('expires a cursor pruned during the final wait', async () => {
    const feed = fakeFeed();
    feed.storeDurable('kept');
    feed.store('gone');
    const result = poll(feed.deps, 2, 25_000);
    await vi.advanceTimersByTimeAsync(10);
    // Retention crosses the waited cursor with no change to wake the poll; the deadline return
    // must still resolve the cursor against the new watermark.
    feed.prune(3);
    await vi.advanceTimersByTimeAsync(25_000);
    await expect(result).resolves.toMatchObject({
      items: [{ data: 'kept' }],
      cursorExpired: true,
    });
  });

  it('keeps a retained cursor whose own row a flush moves', async () => {
    const feed = fakeFeed();
    feed.storeDurable('old');
    feed.prune(2);
    feed.reviseRetained(1, 'new');
    const page = await pollChatEvents(feed.deps, {
      cursor: { mutationCursor: 1, prunedThrough: 2, epoch: 'epoch-1' },
      waitMs: 0,
      limit: 100,
    });
    expect(page).toMatchObject({ items: [{ data: 'new' }], cursorExpired: false });
  });

  it('issues a watermark continuation for an empty restart page', async () => {
    const feed = fakeFeed();
    feed.prune(5);
    const first = await pollChatEvents(feed.deps, { cursor: null, waitMs: 0, limit: 1 });
    expect(first).toMatchObject({
      items: [],
      cursor: { mutationCursor: 5 },
      cursorExpired: false,
    });
    const second = await pollChatEvents(feed.deps, {
      cursor: { mutationCursor: 5, prunedThrough: 5, epoch: 'epoch-1' },
      waitMs: 0,
      limit: 1,
    });
    expect(second).toMatchObject({
      items: [],
      cursor: { mutationCursor: 5 },
      cursorExpired: false,
    });
  });
});

function pageRow(cursor: number, payload: string) {
  return {
    entity_id: `entity-${cursor}`,
    stream_event_type: 'other',
    payload,
    timestamp: 1000 + cursor,
    mutation_cursor: cursor,
  };
}

function fakePageInput(rows: ReturnType<typeof pageRow>[]) {
  const limitCalls: number[] = [];
  const execCalls: { sql: string; params: unknown[] }[] = [];
  const chain: Record<string, unknown> = {};
  chain.select = () => chain;
  chain.from = () => chain;
  chain.where = () => chain;
  chain.orderBy = () => chain;
  chain.limit = (value: number) => {
    limitCalls.push(value);
    return chain;
  };
  chain.toSQL = () => ({ sql: 'select ... order by mutation_cursor asc limit ?', params: [] });
  const db = chain as unknown as Parameters<typeof readChatEventPage>[0];
  const storage = {
    sql: {
      exec: (sql: string, ...params: unknown[]) => {
        execCalls.push({ sql, params });
        return rows;
      },
    },
  } as unknown as Parameters<typeof readChatEventPage>[1];
  return { db, storage, limitCalls, execCalls };
}

function itemBytes(item: ChatEventItem): number {
  return Buffer.byteLength(JSON.stringify(item), 'utf8');
}

describe('readChatEventPage', () => {
  it('bounds the events query to limit + 1 rows and reports hasMore', () => {
    const { db, storage, limitCalls, execCalls } = fakePageInput([
      pageRow(1, '"a"'),
      pageRow(2, '"b"'),
      pageRow(3, '"c"'),
    ]);
    const page = readChatEventPage(db, storage, { after: 0, limit: 2, maxBytes: 1024 });
    expect(limitCalls).toEqual([3]);
    expect(execCalls).toHaveLength(1);
    expect(page).toMatchObject({
      items: [{ data: 'a' }, { data: 'b' }],
      lastCursor: 2,
      hasMore: true,
    });
  });

  it('sizes items in UTF-8 without TextEncoder allocations and honors the byte budget', () => {
    const encode = vi.spyOn(TextEncoder.prototype, 'encode');
    try {
      const rows = [pageRow(1, '"héllo😀"'), pageRow(2, '"héllo😀"')];
      const item: ChatEventItem = {
        entityId: 'entity-1',
        type: 'other',
        timestamp: new Date(1001).toISOString(),
        data: 'héllo😀',
      };
      const size = itemBytes(item);
      const fits = fakePageInput(rows);
      const both = readChatEventPage(fits.db, fits.storage, {
        after: 0,
        limit: 2,
        maxBytes: size * 2,
      });
      expect(both.items).toHaveLength(2);
      expect(both.hasMore).toBe(false);

      const overflow = fakePageInput(rows);
      const one = readChatEventPage(overflow.db, overflow.storage, {
        after: 0,
        limit: 2,
        maxBytes: size * 2 - 1,
      });
      expect(one).toMatchObject({ items: [{ data: 'héllo😀' }], lastCursor: 1, hasMore: true });
      expect(encode).not.toHaveBeenCalled();
    } finally {
      encode.mockRestore();
    }
  });

  it('sizes escaped, non-ASCII, and lone-surrogate items exactly with native UTF-8 sizing', () => {
    const payloads = [
      JSON.stringify('quote " slash \\ newline \n tab \t control \u0001'),
      JSON.stringify('héllo😀'),
      JSON.stringify('lone \ud800 surrogate'),
      JSON.stringify('literal \\ud83d\\ude00 escapes'),
      JSON.stringify({ nested: ['a', 'é', '😀', 1, true, null] }),
    ];
    for (const [index, payload] of payloads.entries()) {
      const cursor = index * 2 + 1;
      const row = pageRow(cursor, payload);
      const rows = [row, { ...row, mutation_cursor: cursor + 1 }];
      const item: ChatEventItem = {
        entityId: row.entity_id,
        type: row.stream_event_type,
        timestamp: new Date(row.timestamp).toISOString(),
        data: JSON.parse(payload),
      };
      const size = itemBytes(item);
      const exact = fakePageInput(rows);
      const fits = readChatEventPage(exact.db, exact.storage, {
        after: 0,
        limit: 2,
        maxBytes: size * 2,
      });
      expect(fits.items).toHaveLength(2);
      expect(fits).toMatchObject({ lastCursor: cursor + 1, hasMore: false });
      const under = fakePageInput(rows);
      const overflow = readChatEventPage(under.db, under.storage, {
        after: 0,
        limit: 2,
        maxBytes: size * 2 - 1,
      });
      expect(overflow).toMatchObject({ items: [item], lastCursor: cursor, hasMore: true });
    }
  });

  it('measures non-canonical stored JSON from the serialized item', () => {
    const payloads = [
      '{ "nested": [ "a", 1 ] }',
      '"a\\/b"',
      '"\\u0041"',
      '"\\ud83d\\ude00"',
      '"\ud800"',
      '[1.0,1e2,-0]',
    ];
    for (const [index, payload] of payloads.entries()) {
      const cursor = index * 2 + 1;
      const row = pageRow(cursor, payload);
      const rows = [row, { ...row, mutation_cursor: cursor + 1 }];
      const item: ChatEventItem = {
        entityId: row.entity_id,
        type: row.stream_event_type,
        timestamp: new Date(row.timestamp).toISOString(),
        data: JSON.parse(payload),
      };
      const size = itemBytes(item);
      const exact = fakePageInput(rows);
      const fits = readChatEventPage(exact.db, exact.storage, {
        after: 0,
        limit: 2,
        maxBytes: size * 2,
      });
      expect(fits.items).toHaveLength(2);
      expect(fits).toMatchObject({ lastCursor: cursor + 1, hasMore: false });
      const under = fakePageInput(rows);
      const overflow = readChatEventPage(under.db, under.storage, {
        after: 0,
        limit: 2,
        maxBytes: size * 2 - 1,
      });
      expect(overflow).toMatchObject({ items: [item], lastCursor: cursor, hasMore: true });
    }
  });

  it('sizes stored payloads natively with no JavaScript character walk', () => {
    const charCodeAt = vi.spyOn(String.prototype, 'charCodeAt');
    const byteLength = vi.spyOn(Buffer, 'byteLength');
    const firstPayload = JSON.stringify('héllo😀'.repeat(100));
    const secondPayload = JSON.stringify('second');
    try {
      const rows = [pageRow(1, firstPayload), pageRow(2, secondPayload)];
      const input = fakePageInput(rows);
      const page = readChatEventPage(input.db, input.storage, {
        after: 0,
        limit: 2,
        maxBytes: 1024 * 1024,
      });
      expect(page.items).toHaveLength(2);
      expect(charCodeAt).not.toHaveBeenCalled();
      const payloadSizes = byteLength.mock.calls.filter(
        ([value]) => value === firstPayload || value === secondPayload
      );
      expect(payloadSizes).toHaveLength(2);
    } finally {
      byteLength.mockRestore();
      charCodeAt.mockRestore();
    }
  });

  it('returns a single oversized row alone so the feed moves forward', () => {
    const firstInput = fakePageInput([pageRow(1, '"huge"'), pageRow(2, '"next"')]);
    const first = readChatEventPage(firstInput.db, firstInput.storage, {
      after: 0,
      limit: 2,
      maxBytes: 1,
    });
    expect(first).toMatchObject({ items: [{ data: 'huge' }], lastCursor: 1, hasMore: true });
    const secondInput = fakePageInput([pageRow(2, '"next"')]);
    const second = readChatEventPage(secondInput.db, secondInput.storage, {
      after: 1,
      limit: 2,
      maxBytes: 1,
    });
    expect(second).toMatchObject({ items: [{ data: 'next' }], lastCursor: 2, hasMore: false });
  });
});
