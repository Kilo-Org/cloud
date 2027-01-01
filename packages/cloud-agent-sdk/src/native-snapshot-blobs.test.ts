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

it('caches entity JSON bodies under a separate namespace, including falsy values', () => {
  const cache = new NativeSnapshotBlobCache(1024);
  cache.write('ses_a', hash, body);
  cache.writeEntity('ses_a', hash, 3, false);
  expect(cache.read('ses_a', hash, 3)).toEqual(body);
  expect(cache.readEntity('ses_a', hash, 3)).toEqual({ bytes: 3, value: false });

  for (const [key, value] of [
    [other, null],
    [third, 0],
    ['d'.repeat(64), ''],
  ] as const) {
    cache.writeEntity('ses_a', key, 4, value);
    expect(cache.readEntity('ses_a', key, 4)).toEqual({ bytes: 4, value });
  }
});

it('forgets a session’s entity bodies without affecting another session’s identical hash', () => {
  const cache = new NativeSnapshotBlobCache(1024);
  cache.writeEntity('ses_a', hash, 3, { owner: 'a' });
  cache.writeEntity('ses_b', hash, 3, { owner: 'b' });
  cache.forgetSession('ses_a');
  expect(cache.readEntity('ses_a', hash, 3)).toBeUndefined();
  expect(cache.readEntity('ses_b', hash, 3)).toEqual({ bytes: 3, value: { owner: 'b' } });
});

it('shares one LRU budget across asset and entity entries', () => {
  // The asset entry costs 146 bytes; `{ cached: true }` parses to 24 + (16 + 12 + 8) + 8 = 68
  // bytes plus 138 for its keys, so the two fit in 360 while a second entity entry does not.
  const cache = new NativeSnapshotBlobCache(360);
  cache.write('ses_a', hash, body);
  cache.writeEntity('ses_a', other, 3, { cached: true });
  // Refreshing the asset leaves the entity entry the oldest.
  expect(cache.read('ses_a', hash, 3)).toEqual(body);
  cache.writeEntity('ses_a', third, 3, { evicted: false });
  expect(cache.readEntity('ses_a', other, 3)).toBeUndefined();
  expect(cache.read('ses_a', hash, 3)).toEqual(body);
  expect(cache.readEntity('ses_a', third, 3)).toEqual({ bytes: 3, value: { evicted: false } });
});

it('rejects an oversized entity entry without evicting fitting entries', () => {
  // `{ tooLarge: true }` parses to 24 + (16 + 16 + 8) + 8 = 72 bytes plus 138 for its keys,
  // above the 200-byte budget.
  const cache = new NativeSnapshotBlobCache(200);
  cache.write('ses_a', hash, body);
  cache.writeEntity('ses_a', other, 40, { tooLarge: true });
  expect(cache.readEntity('ses_a', other, 40)).toBeUndefined();
  expect(cache.read('ses_a', hash, 3)).toEqual(body);
});

it('charges entity entries for the retained parsed value rather than only wire bytes', () => {
  // A compact number-heavy JSON body parses into a much larger object graph than its wire size.
  const cache = new NativeSnapshotBlobCache(500);
  cache.writeEntity(
    'ses_a',
    hash,
    3,
    Array.from({ length: 100 }, () => 0)
  );
  expect(cache.readEntity('ses_a', hash, 3)).toBeUndefined();
});

it('charges zero-byte entity bodies their keys so a tiny budget cannot accumulate them', () => {
  // Each zero-byte primitive entity still costs its 8-byte value slot plus 138 key bytes, so two
  // fit in 300 and a third evicts the oldest.
  const cache = new NativeSnapshotBlobCache(300);
  cache.writeEntity('ses_a', hash, 0, null);
  cache.writeEntity('ses_a', other, 0, false);
  expect(cache.readEntity('ses_a', hash, 0)).toEqual({ bytes: 0, value: null });
  expect(cache.readEntity('ses_a', other, 0)).toEqual({ bytes: 0, value: false });
  cache.writeEntity('ses_a', third, 0, 0);
  expect(cache.readEntity('ses_a', hash, 0)).toBeUndefined();
  expect(cache.readEntity('ses_a', other, 0)).toEqual({ bytes: 0, value: false });
  expect(cache.readEntity('ses_a', third, 0)).toEqual({ bytes: 0, value: 0 });
});

it('drops an entity body whose advertised size disagrees with the settled one', () => {
  const cache = new NativeSnapshotBlobCache(1024);
  cache.writeEntity('ses_a', hash, 3, { settled: true });
  expect(cache.readEntity('ses_a', hash, 4)).toBeUndefined();
  expect(cache.readEntity('ses_a', hash, 3)).toBeUndefined();
});

it('expires idle entries with a sliding TTL refreshed on hits', () => {
  let now = 1_000;
  const cache = new NativeSnapshotBlobCache(1024, 100, () => now);
  cache.writeEntity('ses_a', hash, 3, { body: true });
  cache.write('ses_a', other, otherBody);
  now = 1_050;
  expect(cache.readEntity('ses_a', hash, 3)).toEqual({ bytes: 3, value: { body: true } });
  now = 1_100;
  // The asset was last touched at 1_000, so its deadline has passed.
  expect(cache.read('ses_a', other, 3)).toBeUndefined();
  // The entity was refreshed at 1_050 and again at 1_100, so it expires at 1_200.
  expect(cache.readEntity('ses_a', hash, 3)).toEqual({ bytes: 3, value: { body: true } });
  now = 1_200;
  expect(cache.readEntity('ses_a', hash, 3)).toBeUndefined();
});
