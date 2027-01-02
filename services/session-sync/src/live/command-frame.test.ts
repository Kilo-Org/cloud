import { expect, it } from 'vitest';

import {
  CommandFrameCache,
  commandFrame,
  commandFrameBody,
  commandFrameFromBody,
  type CommandFrameRow,
} from './command-frame';

const base: CommandFrameRow = {
  commandID: 'cmd-1',
  from: 'user-1',
  type: 'send_message',
  payload: '{"prompt":"hello"}',
  expiresAt: 1_700_000_000_123,
  liveOnly: false,
  createdAt: 1_700_000_000_000,
};

function historical(row: CommandFrameRow, seq: number): string {
  return JSON.stringify({
    v: 1,
    channel: 'commands',
    seq,
    from: row.from,
    at: row.createdAt,
    type: row.type,
    body: {
      commandID: row.commandID,
      payload: JSON.parse(row.payload),
      expiresAt: new Date(row.expiresAt).toISOString(),
      liveOnly: row.liveOnly,
    },
  });
}

function countedRow(
  row: Omit<CommandFrameRow, 'payload'> & { payload: string },
  counts: { payload: number; expiresAt: number }
): CommandFrameRow {
  return {
    ...row,
    get payload() {
      counts.payload++;
      return row.payload;
    },
    get expiresAt() {
      counts.expiresAt++;
      return row.expiresAt;
    },
  };
}

it.each<[string, CommandFrameRow, number]>([
  ['null body', { ...base, payload: 'null' }, 7],
  [
    'nested values',
    { ...base, payload: '{"a":[1,2.5,-3e-7,true,false,null],"b":{"c":"d"}}' },
    1025,
  ],
  [
    'unicode and escapes',
    { ...base, payload: '{"text":"line\\nquote\\" tab\\t emoji \u{1F600}"}' },
    0,
  ],
  ['empty containers', { ...base, payload: '[[],{},""]' }, Number.MAX_SAFE_INTEGER],
  ['live only', { ...base, liveOnly: true }, 42],
  ['escaped identifiers', { ...base, commandID: 'a"b', from: 'c\\d', type: 'e\\u0000f' }, 3],
])('matches the commands envelope encoding for %s', (_label, row, seq) => {
  expect(commandFrame(row, seq)).toBe(historical(row, seq));
  const built = commandFrameBody(row);
  expect(commandFrameFromBody(row, built.body, seq)).toBe(historical(row, seq));
  expect(built.bytes).toBe(
    new TextEncoder().encode(historical(row, Number.MAX_SAFE_INTEGER)).byteLength
  );
});

it('reuses a cached immutable body without rereading or reformatting the command', () => {
  const counts = { payload: 0, expiresAt: 0 };
  const row = countedRow(base, counts);
  const cache = new CommandFrameCache();
  const now = base.expiresAt - 1;
  const first = cache.get(row, now);
  const payloadReads = counts.payload;
  const expiryReads = counts.expiresAt;
  expect(payloadReads).toBe(1);
  expect(expiryReads).toBeGreaterThan(0);
  const second = cache.get(row, now);
  expect(second).toBe(first);
  expect(counts).toEqual({ payload: payloadReads, expiresAt: expiryReads });
  expect(commandFrameFromBody(row, second.body, 9)).toBe(historical(row, 9));
});

it('evicts the oldest entry once the cache reaches its bound', () => {
  const cache = new CommandFrameCache(2);
  const counts = { payload: 0, expiresAt: 0 };
  const rows = ['a', 'b', 'c'].map(id =>
    countedRow({ ...base, commandID: id, expiresAt: base.expiresAt + 10_000 }, counts)
  );
  const now = base.expiresAt;
  const a = cache.get(rows[0], now);
  cache.get(rows[1], now);
  expect(cache.size).toBe(2);
  cache.get(rows[2], now);
  expect(cache.size).toBe(2);
  const readsBefore = counts.payload;
  const rebuilt = cache.get(rows[0], now);
  expect(counts.payload).toBe(readsBefore + 1);
  expect(rebuilt).not.toBe(a);
  expect(cache.size).toBe(2);
});

it('expires cached bodies at the command deadline and invalidates explicitly', () => {
  const cache = new CommandFrameCache(2);
  const counts = { payload: 0, expiresAt: 0 };
  const row = countedRow({ ...base, expiresAt: 1_000 }, counts);
  const cached = cache.get(row, 999);
  expect(cache.size).toBe(1);
  const expired = cache.get(row, 1_000);
  expect(expired).not.toBe(cached);
  expect(cache.size).toBe(0);
  expect(counts.payload).toBe(2);

  const fresh = cache.get(row, 500);
  cache.delete(row.commandID);
  expect(cache.size).toBe(0);
  expect(cache.get(row, 500)).not.toBe(fresh);
  expect(counts.payload).toBe(4);

  cache.get(row, 500);
  cache.clear();
  expect(cache.size).toBe(0);
});
