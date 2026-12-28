import { describe, it, expect } from 'vitest';
import type { SessionDataItem } from '../types/session-sync';
import {
  MESSAGE_ITEM_ID_PREFIX,
  MESSAGE_ITEM_ID_RANGE,
  MESSAGE_ITEM_ID_ROOT,
  RESERVED_ITEM_ID_ROOTS,
  getAgentNotificationItemIdentity,
  getAgentNotificationItemIdentityRange,
  getItemIdentity,
  getMessageItemIdentity,
  getMessageItemIdentityRange,
  getPartItemIdentityPrefixRange,
  getPartItemIdentityRange,
  getPartItemIdentityRanges,
  getPreviousPartItemIdentity,
  getPreviousPartItemIdentityRange,
  isReservedItemIdRoot,
  parseMessageItemIdentity,
  parsePartItemIdentity,
  previousPartLayoutOverlapsPartPrefix,
  streamMessagePartRows,
  type PartItemIdentityRange,
} from './compaction';

function item(type: string, data: Record<string, unknown> = {}): SessionDataItem {
  return { type, data } as SessionDataItem;
}

describe('getPartItemIdentityRange', () => {
  it('returns the exact binary prefix range of the part layout', () => {
    expect(getPartItemIdentityRange('msg_parent')).toEqual({
      start: 'part/msg_parent/',
      end: 'part/msg_parent0',
    });
  });

  it('returns the exact binary prefix range of the older layout', () => {
    expect(getPreviousPartItemIdentityRange('msg_parent')).toEqual({
      start: 'msg_parent/',
      end: 'msg_parent0',
    });
  });

  it('lists the current layout range first', () => {
    expect(getPartItemIdentityRanges('msg_parent')).toEqual([
      { start: 'part/msg_parent/', end: 'part/msg_parent0' },
      { start: 'msg_parent/', end: 'msg_parent0' },
    ]);
  });

  it('returns both ranges for every message id', () => {
    const [current, previous] = getPartItemIdentityRanges('part');
    expect(current).toEqual({ start: 'part/part/', end: 'part/part0' });
    expect(previous).toEqual({ start: 'part/', end: 'part0' });
    const currentLayoutItemId = 'part/part/prt_1';
    expect(currentLayoutItemId >= previous.start && currentLayoutItemId < previous.end).toBe(true);
  });

  it('returns the prefix range covering every current-layout part', () => {
    expect(getPartItemIdentityPrefixRange()).toEqual({ start: 'part/', end: 'part0' });
  });

  it('detects message ids whose previous layout overlaps the current part prefix', () => {
    expect(previousPartLayoutOverlapsPartPrefix('part')).toBe(true);
    expect(previousPartLayoutOverlapsPartPrefix('part/msg_a')).toBe(true);
    expect(previousPartLayoutOverlapsPartPrefix('msg_a')).toBe(false);
    expect(previousPartLayoutOverlapsPartPrefix('par')).toBe(false);
  });
});

describe('message and agent_notification identities', () => {
  it('builds and parses message identities', () => {
    expect(getMessageItemIdentity('msg_42')).toBe(`${MESSAGE_ITEM_ID_PREFIX}msg_42`);
    expect(getMessageItemIdentity('msg_42')).toBe('message/msg_42');
    expect(parseMessageItemIdentity('message/msg_42')).toBe('msg_42');
    expect(parseMessageItemIdentity('part/msg_42/prt_1')).toBeNull();
    expect(parseMessageItemIdentity('message/msg_42/extra')).toBeNull();
    expect(parseMessageItemIdentity('message/')).toBeNull();
  });

  it('returns the exact binary prefix range of message identities', () => {
    expect(MESSAGE_ITEM_ID_ROOT).toBe('message');
    expect(MESSAGE_ITEM_ID_PREFIX).toBe('message/');
    expect(MESSAGE_ITEM_ID_RANGE).toEqual({ start: 'message/', end: 'message0' });
    expect(getMessageItemIdentityRange()).toEqual(MESSAGE_ITEM_ID_RANGE);
  });

  it('builds agent_notification identities and returns their prefix range', () => {
    expect(getAgentNotificationItemIdentity('note_1')).toBe('agent_notification/note_1');
    expect(getAgentNotificationItemIdentityRange()).toEqual({
      start: 'agent_notification/',
      end: 'agent_notification0',
    });
  });

  it('marks exactly the declared item roots as reserved identity segments', () => {
    expect(RESERVED_ITEM_ID_ROOTS).toEqual(['message', 'part', 'agent_notification']);
    for (const root of RESERVED_ITEM_ID_ROOTS) {
      expect(isReservedItemIdRoot(root)).toBe(true);
    }
    expect(isReservedItemIdRoot('session')).toBe(false);
    expect(isReservedItemIdRoot('toString')).toBe(false);
  });
});

describe('parsePartItemIdentity', () => {
  it('splits an id stored under the current layout', () => {
    expect(parsePartItemIdentity('part/msg_42/prt_1')).toEqual({
      messageId: 'msg_42',
      partId: 'prt_1',
      layout: 'current',
    });
  });

  it('splits an id stored under the older layout', () => {
    expect(parsePartItemIdentity('msg_42/prt_1')).toEqual({
      messageId: 'msg_42',
      partId: 'prt_1',
      layout: 'previous',
    });
  });

  it('splits an older-layout id whose message id is a single segment', () => {
    expect(parsePartItemIdentity('part/prt_1')).toEqual({
      messageId: 'part',
      partId: 'prt_1',
      layout: 'previous',
    });
  });

  it('rejects ids with no part identity', () => {
    expect(parsePartItemIdentity('part')).toBeNull();
    expect(parsePartItemIdentity('msg_42')).toBeNull();
    expect(parsePartItemIdentity('msg_42/nested/prt_1')).toBeNull();
    expect(parsePartItemIdentity('part/msg_42/prt_1/extra')).toBeNull();
    expect(parsePartItemIdentity('')).toBeNull();
  });
});

describe('getItemIdentity', () => {
  it('returns fixed id for session item', () => {
    expect(getItemIdentity(item('session'))).toEqual({
      item_id: 'session',
      item_type: 'session',
    });
  });

  it('returns message/{id} for message item', () => {
    expect(getItemIdentity(item('message', { id: 'msg-42' }))).toEqual({
      item_id: 'message/msg-42',
      item_type: 'message',
    });
  });

  it('returns part/{messageID}/{id} for part item', () => {
    expect(getItemIdentity(item('part', { id: 'p-1', messageID: 'msg-42' }))).toEqual({
      item_id: 'part/msg-42/p-1',
      item_type: 'part',
    });
  });

  it('keys a part under the part root', () => {
    const partIdentity = getItemIdentity(item('part', { id: 'p-1', messageID: 'message' }));
    const messageIdentity = getItemIdentity(item('message', { id: 'p-1' }));
    expect(partIdentity.item_id).not.toBe(messageIdentity.item_id);
    expect(getPreviousPartItemIdentity('message', 'p-1')).toBe(messageIdentity.item_id);
  });

  it('returns fixed id for session_diff item', () => {
    expect(getItemIdentity(item('session_diff'))).toEqual({
      item_id: 'session_diff',
      item_type: 'session_diff',
    });
  });

  it('returns fixed id for model item', () => {
    expect(getItemIdentity(item('model'))).toEqual({
      item_id: 'model',
      item_type: 'model',
    });
  });

  it('returns fixed id for kilo_meta item', () => {
    expect(getItemIdentity(item('kilo_meta'))).toEqual({
      item_id: 'kilo_meta',
      item_type: 'kilo_meta',
    });
  });

  it('returns fixed id for session_open item', () => {
    expect(getItemIdentity(item('session_open'))).toEqual({
      item_id: 'session_open',
      item_type: 'session_open',
    });
  });

  it('returns fixed id for session_close item', () => {
    expect(getItemIdentity(item('session_close'))).toEqual({
      item_id: 'session_close',
      item_type: 'session_close',
    });
  });

  it('returns fixed id for session_pr_link item', () => {
    expect(getItemIdentity(item('session_pr_link'))).toEqual({
      item_id: 'session_pr_link',
      item_type: 'session_pr_link',
    });
  });

  it('throws for unknown item type', () => {
    expect(() => getItemIdentity(item('unknown_type'))).toThrow('Unknown item type: unknown_type');
  });
});

describe('getItemIdentity agent_notification', () => {
  it('returns agent_notification/{id} for a notification item', () => {
    expect(
      getItemIdentity(item('agent_notification', { id: 'note_1', message: 'Build done' }))
    ).toEqual({
      item_id: 'agent_notification/note_1',
      item_type: 'agent_notification',
    });
  });

  it('keeps several distinct notifications in one batch from colliding', () => {
    const items = [
      item('agent_notification', { id: 'a', message: 'one' }),
      item('agent_notification', { id: 'b', message: 'two' }),
      item('agent_notification', { id: 'c', message: 'three' }),
    ];
    const identities = items.map(getItemIdentity);
    expect(identities).toEqual([
      { item_id: 'agent_notification/a', item_type: 'agent_notification' },
      { item_id: 'agent_notification/b', item_type: 'agent_notification' },
      { item_id: 'agent_notification/c', item_type: 'agent_notification' },
    ]);
  });
});

type TestRow = { id: number; ingested_at: number | null; item_id: string };

/**
 * Stands in for the indexed per-layout query: rows inside one identity range, after the cursor,
 * in the requested order, capped at the batch size.
 */
function pageRows(
  rows: TestRow[],
  order: 'row-id' | 'ingest',
  range: PartItemIdentityRange,
  after: TestRow | undefined,
  limit: number
): TestRow[] {
  const inRange = rows.filter(row => row.item_id >= range.start && row.item_id < range.end);
  const ordered = [...inRange].sort((left, right) =>
    order === 'row-id'
      ? left.id - right.id
      : (left.ingested_at ?? -Infinity) - (right.ingested_at ?? -Infinity) || left.id - right.id
  );
  const afterIndex = after === undefined ? 0 : ordered.findIndex(row => row.id === after.id) + 1;
  return ordered.slice(afterIndex, afterIndex + limit);
}

function collectRows(
  messageId: string,
  order: 'row-id' | 'ingest',
  rows: TestRow[],
  batchSize: number,
  includePreviousLayout?: boolean
): TestRow[] {
  return [
    ...streamMessagePartRows<TestRow>({
      messageId,
      order,
      batchSize,
      includePreviousLayout,
      fetchPage: (range, after, limit) => pageRows(rows, order, range, after, limit),
    }),
  ];
}

describe('streamMessagePartRows', () => {
  const previousRows: TestRow[] = Array.from({ length: 12 }, (_unused, index) => ({
    id: index + 1,
    ingested_at: 1000 + index,
    item_id: `msg_a/prt_${String(index).padStart(2, '0')}`,
  }));
  const currentRows: TestRow[] = Array.from({ length: 12 }, (_unused, index) => ({
    id: 100 + index,
    ingested_at: 2000 + index,
    item_id: `part/msg_a/prt_${String(index).padStart(2, '0')}`,
  }));

  it('pages both layouts independently', () => {
    const rows = collectRows('msg_a', 'row-id', [...previousRows, ...currentRows], 4);
    expect(rows.map(row => row.id)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 100, 101, 102, 103, 104, 105, 106, 107, 108, 109, 110,
      111,
    ]);
  });

  it('orders rows from both layouts by ingest time', () => {
    const rows = collectRows('msg_a', 'ingest', [...currentRows, ...previousRows], 5);
    expect(rows.map(row => row.ingested_at)).toEqual([
      1000, 1001, 1002, 1003, 1004, 1005, 1006, 1007, 1008, 1009, 1010, 1011, 2000, 2001, 2002,
      2003, 2004, 2005, 2006, 2007, 2008, 2009, 2010, 2011,
    ]);
  });

  it('passes an id with no part identity through to the caller', () => {
    const rows = collectRows(
      'msg_a',
      'row-id',
      [
        { id: 1, ingested_at: 1000, item_id: 'msg_a/child/prt_1' },
        { id: 2, ingested_at: 1001, item_id: 'msg_a/prt_1' },
      ],
      10
    );
    expect(rows.map(row => row.item_id)).toEqual(['msg_a/child/prt_1', 'msg_a/prt_1']);
  });

  it('keeps reading a layout whose pages are skipped in full', () => {
    const rows = collectRows(
      'part',
      'row-id',
      [
        ...Array.from({ length: 8 }, (_unused, index) => ({
          id: index + 1,
          ingested_at: 1000 + index,
          item_id: `part/msg_b/prt_${String(index).padStart(2, '0')}`,
        })),
        { id: 9, ingested_at: 1100, item_id: 'part/prt_own_a' },
        { id: 10, ingested_at: 1101, item_id: 'part/prt_own_b' },
      ],
      4
    );
    expect(rows.map(row => row.item_id)).toEqual(['part/prt_own_a', 'part/prt_own_b']);
  });

  it('skips rows of the other layout', () => {
    const rows = collectRows(
      'part',
      'row-id',
      [
        { id: 1, ingested_at: 1000, item_id: 'part/prt_legacy' },
        { id: 2, ingested_at: 2000, item_id: 'part/msg_b/prt_new' },
        { id: 3, ingested_at: 2001, item_id: 'part/msg_c/prt_other' },
      ],
      10
    );
    expect(rows.map(row => row.item_id)).toEqual(['part/prt_legacy']);
  });

  it('queries only the current range when the previous layout is excluded', () => {
    const queried: PartItemIdentityRange[] = [];
    const rows = [
      ...streamMessagePartRows<TestRow>({
        messageId: 'msg_a',
        order: 'row-id',
        batchSize: 100,
        includePreviousLayout: false,
        fetchPage: (range, after, limit) => {
          queried.push(range);
          return pageRows([...previousRows, ...currentRows], 'row-id', range, after, limit);
        },
      }),
    ];
    expect(queried).toEqual([{ start: 'part/msg_a/', end: 'part/msg_a0' }]);
    expect(rows.map(row => row.id)).toEqual(currentRows.map(row => row.id));
  });

  it('keeps the previous layout when the message id overlaps the part prefix', () => {
    const queried: PartItemIdentityRange[] = [];
    const rows = [
      ...streamMessagePartRows<TestRow>({
        messageId: 'part',
        order: 'row-id',
        batchSize: 10,
        includePreviousLayout: false,
        fetchPage: (range, after, limit) => {
          queried.push(range);
          return pageRows(
            [{ id: 1, ingested_at: 1000, item_id: 'part/prt_legacy' }],
            'row-id',
            range,
            after,
            limit
          );
        },
      }),
    ];
    expect(queried).toEqual([
      { start: 'part/part/', end: 'part/part0' },
      { start: 'part/', end: 'part0' },
    ]);
    expect(rows.map(row => row.item_id)).toEqual(['part/prt_legacy']);
  });
});
