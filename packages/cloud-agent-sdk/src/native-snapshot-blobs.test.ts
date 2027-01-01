import { NativeSnapshotBlobCache } from './native-snapshot-blobs';

const hash = 'a'.repeat(64);
const other = 'b'.repeat(64);
const third = 'c'.repeat(64);
// A four-character body in `ses_a` with a 64-character hash costs 4 * 2 + (5 + 64) * 2 = 146
// UTF-16 bytes: eight for the body text and 138 for its keys.
const body = { bytes: 3, base64: 'AQID' };
const otherBody = { bytes: 3, base64: 'BAUG' };
const thirdBody = { bytes: 3, base64: 'BwgJ' };

it('forgets only the closed session’s bodies', () => {
  const cache = new NativeSnapshotBlobCache(1024);
  cache.write('ses_a', hash, body);
  cache.write('ses_b', hash, otherBody);
  cache.forgetSession('ses_a');
  expect(cache.read('ses_a', hash, 3)).toBeUndefined();
  // The same content hash in another session is a different entry, not shared state.
  expect(cache.read('ses_b', hash, 3)).toEqual(otherBody);
});

it('keeps one budget across every session, evicting the least recently read body', () => {
  // Two entries of 146 bytes fit in 300; a third would not.
  const cache = new NativeSnapshotBlobCache(300);
  cache.write('ses_a', hash, body);
  cache.write('ses_b', other, otherBody);
  // Reading `ses_a` makes `ses_b` the oldest entry.
  expect(cache.read('ses_a', hash, 3)).toEqual(body);
  cache.write('ses_c', hash, thirdBody);
  expect(cache.read('ses_b', other, 3)).toBeUndefined();
  expect(cache.read('ses_a', hash, 3)).toEqual(body);
  expect(cache.read('ses_c', hash, 3)).toEqual(thirdBody);
});

it('never retains a body larger than the whole budget, and does not evict fitting bodies for it', () => {
  // A fitting entry costs 146; the oversized one costs 80 * 2 + 138 = 298.
  const cache = new NativeSnapshotBlobCache(200);
  cache.write('ses_a', hash, body);
  expect(cache.read('ses_a', hash, 3)).toEqual(body);
  // A body that cannot fit alone is rejected instead of evicting the bodies that do fit.
  cache.write('ses_a', other, { bytes: 40, base64: 'A'.repeat(80) });
  expect(cache.read('ses_a', other, 40)).toBeUndefined();
  expect(cache.read('ses_a', hash, 3)).toEqual(body);
});

it('retains nothing when the budget is below one entry’s cost', () => {
  // One byte short of the 146 bytes a single entry keeps, keys included.
  const cache = new NativeSnapshotBlobCache(145);
  cache.write('ses_a', hash, body);
  expect(cache.read('ses_a', hash, 3)).toBeUndefined();
});

it('charges an empty body its keys, so a tiny budget cannot accumulate empty bodies', () => {
  // An empty body still costs (5 + 64) * 2 = 138 bytes, so two fit in 300 and a third evicts.
  const cache = new NativeSnapshotBlobCache(300);
  const empty = { bytes: 0, base64: '' };
  cache.write('ses_a', hash, empty);
  cache.write('ses_a', other, empty);
  // Reading each entry in insertion order leaves `hash` the oldest of the two.
  expect(cache.read('ses_a', hash, 0)).toEqual(empty);
  expect(cache.read('ses_a', other, 0)).toEqual(empty);
  cache.write('ses_a', third, empty);
  expect(cache.read('ses_a', hash, 0)).toBeUndefined();
  expect(cache.read('ses_a', other, 0)).toEqual(empty);
  expect(cache.read('ses_a', third, 0)).toEqual(empty);
});

it('drops a body whose advertised size disagrees with the settled one', () => {
  const cache = new NativeSnapshotBlobCache(1024);
  cache.write('ses_a', hash, body);
  expect(cache.read('ses_a', hash, 4)).toBeUndefined();
  // The disagreement drops the entry instead of leaving a body the caller cannot use.
  expect(cache.read('ses_a', hash, 3)).toBeUndefined();
});

it('keeps entity JSON entries separate from attachment bodies for the same session and hash', () => {
  const cache = new NativeSnapshotBlobCache(1024);
  cache.write('ses_a', hash, body);
  expect(cache.readEntity('ses_a', hash, 3)).toBeUndefined();
  const value = { text: 'entity' };
  cache.writeEntity('ses_a', hash, 3, value);
  expect(cache.read('ses_a', hash, 3)).toEqual(body);
  expect(cache.readEntity('ses_a', hash, 3)).toEqual({ value });
});

it('parses a fresh entity copy on every read and distinguishes JSON null from a miss', () => {
  const cache = new NativeSnapshotBlobCache(1024);
  const value = { nested: { count: 1 } };
  cache.writeEntity('ses_a', hash, 20, value);
  const first = cache.readEntity('ses_a', hash, 20);
  expect(first).toEqual({ value });
  if (!first) throw new Error('expected cached entity');
  (first.value as { nested: { count: number } }).nested.count = 2;
  expect(cache.readEntity('ses_a', hash, 20)).toEqual({ value });
  cache.writeEntity('ses_a', other, 4, null);
  expect(cache.readEntity('ses_a', other, 4)).toEqual({ value: null });
  expect(cache.readEntity('ses_a', hash, 4)).toBeUndefined();
});

it('preserves JSON negative zero through cache reads', () => {
  const cache = new NativeSnapshotBlobCache(1024);
  cache.writeEntity('ses_a', hash, 4, -0);
  const scalar = cache.readEntity('ses_a', hash, 4);
  expect(scalar && Object.is(scalar.value, -0)).toBe(true);
  cache.writeEntity('ses_a', other, 10, { values: [-0, 0] });
  const nested = cache.readEntity('ses_a', other, 10);
  expect(nested && Object.is((nested.value as { values: number[] }).values[0], -0)).toBe(true);
  expect(nested && Object.is((nested.value as { values: number[] }).values[1], 0)).toBe(true);
});

it('preserves an own __proto__ key without changing the value prototype', () => {
  const cache = new NativeSnapshotBlobCache(1024);
  const value = JSON.parse('{"__proto__":{"polluted":true},"safe":1}') as Record<string, unknown>;
  cache.writeEntity('ses_a', hash, 25, value);
  const cached = cache.readEntity('ses_a', hash, 25);
  expect(cached).toBeDefined();
  if (!cached) throw new Error('expected cached entity');
  expect(Object.getPrototypeOf(cached.value)).toBe(Object.prototype);
  expect(Object.prototype.hasOwnProperty.call(cached.value, '__proto__')).toBe(true);
  expect(cached.value).toEqual(value);
  expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
});

it('normalizes non-JSON values like a JSON round-trip on cache reads', () => {
  const cache = new NativeSnapshotBlobCache(1024);
  cache.writeEntity('ses_a', hash, 10, {
    keep: 1,
    drop: undefined,
    nan: NaN,
    infinite: Infinity,
    negativeInfinite: -Infinity,
    list: [undefined, 1],
  });
  expect(cache.readEntity('ses_a', hash, 10)).toEqual({
    value: {
      keep: 1,
      nan: null,
      infinite: null,
      negativeInfinite: null,
      list: [null, 1],
    },
  });
  const date = new Date('2020-01-02T03:04:05.000Z');
  cache.writeEntity('ses_a', other, 3, date);
  expect(cache.readEntity('ses_a', other, 3)).toEqual({ value: date.toISOString() });
  cache.writeEntity('ses_a', other, 3, undefined);
  expect(cache.readEntity('ses_a', other, 3)).toEqual({ value: date.toISOString() });
  cache.writeEntity('ses_a', third, 3, undefined);
  expect(cache.readEntity('ses_a', third, 3)).toBeUndefined();
});

it('unboxes boxed primitives like a JSON round-trip on cache reads', () => {
  const cache = new NativeSnapshotBlobCache(1024);
  cache.writeEntity('ses_a', hash, 10, {
    no: new Boolean(false),
    yes: new Boolean(true),
    text: new String('value'),
    number: new Number(-0),
  });
  const cached = cache.readEntity('ses_a', hash, 10);
  expect(cached).toEqual({ value: { no: false, yes: true, text: 'value', number: -0 } });
  expect(cached && Object.is((cached.value as { number: number }).number, -0)).toBe(true);
});

it('shares one budget between attachments and entity entries, evicting the least recently read', () => {
  // Attachment costs 146 bytes; each `"x"` entity costs 3 * 2 + 138 = 144 bytes.
  const cache = new NativeSnapshotBlobCache(300);
  cache.write('ses_a', hash, body);
  cache.writeEntity('ses_a', other, 3, 'x');
  // Touch the attachment so the entity entry is the oldest.
  expect(cache.read('ses_a', hash, 3)).toEqual(body);
  cache.writeEntity('ses_a', third, 3, 'y');
  expect(cache.readEntity('ses_a', other, 3)).toBeUndefined();
  expect(cache.read('ses_a', hash, 3)).toEqual(body);
  expect(cache.readEntity('ses_a', third, 3)).toEqual({ value: 'y' });
});

it('rejects an oversized entity entry without evicting fitting entries', () => {
  const cache = new NativeSnapshotBlobCache(200);
  cache.write('ses_a', hash, body);
  cache.writeEntity('ses_a', other, 3, 'A'.repeat(80));
  expect(cache.readEntity('ses_a', other, 3)).toBeUndefined();
  expect(cache.read('ses_a', hash, 3)).toEqual(body);
});

it('drops an entity entry whose advertised size disagrees with the settled one', () => {
  const cache = new NativeSnapshotBlobCache(1024);
  cache.writeEntity('ses_a', hash, 10, { text: 'entity' });
  expect(cache.readEntity('ses_a', hash, 11)).toBeUndefined();
  expect(cache.readEntity('ses_a', hash, 10)).toBeUndefined();
});

it('expires entries after the default sliding TTL and sweeps expired entries on write', () => {
  let now = 0;
  const spy = jest.spyOn(Date, 'now').mockImplementation(() => now);
  try {
    const cache = new NativeSnapshotBlobCache(4096);
    cache.write('ses_a', hash, body);
    cache.writeEntity('ses_a', other, 3, 'x');
    // Halfway through the default ten-minute TTL, reading the attachment slides only its TTL.
    now = 5 * 60 * 1000;
    expect(cache.read('ses_a', hash, 3)).toEqual(body);
    // At ten minutes the untouched entity entry is expired and the write sweeps it.
    now = 10 * 60 * 1000;
    cache.writeEntity('ses_a', third, 3, 'y');
    expect(cache.readEntity('ses_a', other, 3)).toBeUndefined();
    expect(cache.read('ses_a', hash, 3)).toEqual(body);
    // The attachment was read at ten minutes, so its sliding TTL now ends twenty minutes in.
    now = 20 * 60 * 1000;
    expect(cache.read('ses_a', hash, 3)).toBeUndefined();
    expect(cache.readEntity('ses_a', third, 3)).toBeUndefined();
  } finally {
    spy.mockRestore();
  }
});

it('clears every attachment and entity entry', () => {
  const cache = new NativeSnapshotBlobCache(1024);
  cache.write('ses_a', hash, body);
  cache.writeEntity('ses_a', other, 3, 'x');
  cache.clear();
  expect(cache.read('ses_a', hash, 3)).toBeUndefined();
  expect(cache.readEntity('ses_a', other, 3)).toBeUndefined();
  cache.write('ses_a', hash, otherBody);
  expect(cache.read('ses_a', hash, 3)).toEqual(otherBody);
});
