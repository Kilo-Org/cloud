import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { archiveObjectKey } from '../src/relay/archive';
import { directBatchPrefix } from '../src/relay/direct-archive';
import { recheckPageCandidate, scanHoles, type HoleScanState } from '../src/relay/holes';

const BASE = Date.UTC(2026, 10, 30);
const HOUR = 60 * 60 * 1000;
const archive = (env as typeof env & { AUDIT_ARCHIVE: R2Bucket }).AUDIT_ARCHIVE;

function fixture(legacyFloor = 0, pageSize?: number) {
  const stream = `sts:local:holes:${crypto.randomUUID()}`;
  const prefix = directBatchPrefix(stream);
  const lists: R2ListOptions[] = [];
  const listOnly = {
    list(options: R2ListOptions = {}) {
      lists.push(options);
      return archive.list({ ...options, limit: pageSize ?? options.limit });
    },
  };
  return {
    stream,
    prefix,
    lists,
    async put(fromSeq: number, toSeq: number, digest = 'a'.repeat(64)) {
      const from = String(fromSeq).padStart(16, '0');
      const to = String(toSeq).padStart(16, '0');
      await archive.put(`${prefix}${from}-${to}-${digest}.gz`, 'not read by the metadata scan');
    },
    scan(nowMs = BASE, state?: HoleScanState, maxPages?: number) {
      return scanHoles(listOnly, { stream, legacyFloor, nowMs, state, maxPages });
    },
  };
}

describe('scanHoles', () => {
  it('uses the established legacy floor and unions out-of-order, split, overlapping and duplicate batches', async () => {
    const f = fixture(900);
    await archive.put(archiveObjectKey(f.stream, 900), 'legacy');
    await f.put(905, 907);
    await f.put(899, 902);
    await f.put(907, 908);
    await f.put(904, 904);
    await f.put(904, 904, 'b'.repeat(64));

    const result = await f.scan();
    expect(result.state.highSeq).toBe(908);
    expect(result.state.holes).toEqual([{ fromSeq: 903, toSeq: 903, firstSeenAtMs: BASE }]);
    expect(result.agedHoles).toEqual([]);
    expect(f.lists.map(options => options.prefix)).toEqual([f.prefix, f.prefix]);
  });

  it('rechecks behind the forward lookback and keeps the age of both sides of a partly filled hole', async () => {
    const f = fixture();
    await f.put(1, 1);
    await f.put(8, 507);
    await f.put(508, 1007);
    await f.put(1008, 1507);
    const initial = await f.scan();
    expect(initial.state.holes).toEqual([{ fromSeq: 2, toSeq: 7, firstSeenAtMs: BASE }]);

    await f.put(4, 5);
    const partial = await f.scan(BASE + HOUR, initial.state);
    expect(partial.state.holes).toEqual([
      { fromSeq: 2, toSeq: 3, firstSeenAtMs: BASE },
      { fromSeq: 6, toSeq: 7, firstSeenAtMs: BASE },
    ]);
    expect(partial.agedHoles).toEqual(partial.state.holes);
    await f.put(1, 4);
    await f.put(5, 8);
    const filled = await f.scan(BASE + 24 * HOUR, partial.state);
    expect(filled.state.holes).toEqual([]);
    expect(filled.agedHoles).toEqual([]);
    expect(filled.pageCandidate).toBeNull();
  });

  it('finds a maximum-width resegmented batch that starts before the previous last key and extends the high sequence', async () => {
    const f = fixture();
    await f.put(1, 500);
    await f.put(501, 900);
    await f.put(901, 1000);
    const initial = await f.scan();
    expect(initial.state.highSeq).toBe(1000);

    await f.put(502, 1001);
    const extended = await f.scan(BASE + HOUR, initial.state);
    expect(extended.state.highSeq).toBe(1001);
    expect(extended.state.holes).toEqual([]);
  });

  it('does not invent an empty tail, scan legacy keys, or trust a key for an impossible batch range', async () => {
    const f = fixture(500);
    await archive.put(archiveObjectKey(f.stream, 500), 'legacy');
    await f.put(501, 1001);
    await archive.put(`${f.prefix}malformed.gz`, 'not a direct key');
    const initial = await f.scan();
    const result = await f.scan(BASE + 48 * HOUR, initial.state);
    expect(result.state.highSeq).toBe(500);
    expect(result.state.holes).toEqual([]);
    expect(result.agedHoles).toEqual([]);
    expect(result.pageCandidate).toBeNull();
  });

  it('returns confirmed one-hour holes and selects the oldest hole only once it reaches 24 hours', async () => {
    const f = fixture();
    await f.put(2, 2);
    const initial = await f.scan();
    await f.put(4, 4);
    const second = await f.scan(BASE + HOUR / 2, initial.state);

    expect((await f.scan(BASE + HOUR - 1, second.state)).agedHoles).toEqual([]);
    const firstHour = await f.scan(BASE + HOUR, second.state);
    expect(firstHour.agedHoles).toEqual([{ fromSeq: 1, toSeq: 1, firstSeenAtMs: BASE }]);
    expect((await f.scan(BASE + 24 * HOUR - 1, firstHour.state)).pageCandidate).toBeNull();

    const firstDay = await f.scan(BASE + 24 * HOUR, firstHour.state);
    expect(firstDay.agedHoles).toEqual(second.state.holes);
    expect(firstDay.pageCandidate).toEqual({ fromSeq: 1, toSeq: 1, firstSeenAtMs: BASE });
    await f.put(1, 1);
    const filled = await f.scan(BASE + 24 * HOUR, firstDay.state);
    expect(filled.pageCandidate).toBeNull();
    const secondDay = await f.scan(BASE + 24.5 * HOUR, filled.state);
    expect(secondDay.pageCandidate).toEqual({
      fromSeq: 3,
      toSeq: 3,
      firstSeenAtMs: BASE + HOUR / 2,
    });
  });

  it('revisits the range deferred by a split during the final recheck at capacity', async () => {
    const f = fixture();
    for (let seq = 4; seq <= 522; seq += 2) await f.put(seq, seq);
    const initial = await f.scan();
    const oldest = { fromSeq: 1, toSeq: 3, firstSeenAtMs: BASE };
    expect(initial.state.highSeq).toBe(514);
    expect(initial.state.holes).toEqual([
      oldest,
      ...Array.from({ length: 255 }, (_, i) => ({
        fromSeq: 5 + i * 2,
        toSeq: 5 + i * 2,
        firstSeenAtMs: BASE,
      })),
    ]);

    const aged = await f.scan(BASE + 24 * HOUR, initial.state);
    expect(aged.pageCandidate).toEqual(oldest);
    await f.put(2, 2);
    expect(await recheckPageCandidate(archive, f.stream, aged.state, oldest)).toBe('changed');
    expect(aged.state).toMatchObject({
      highSeq: 512,
      holes: [
        { ...oldest, toSeq: 1 },
        { ...oldest, fromSeq: 3 },
        ...initial.state.holes.slice(1, -1),
      ],
    });

    await f.put(1, 1);
    const freed = await f.scan(BASE + 25 * HOUR, aged.state);
    const resumed = await f.scan(BASE + 26 * HOUR, freed.state);
    expect(resumed.state.holes.at(-1)).toEqual({
      fromSeq: 513,
      toSeq: 513,
      firstSeenAtMs: BASE + 26 * HOUR,
    });
  });

  it('bounds both scans, resumes their cursors, and does not promote a partial or too-early recheck', async () => {
    const f = fixture(0, 1);
    await f.put(2, 2);
    await f.put(4, 4);
    const first = await f.scan(BASE, undefined, 1);
    expect(f.lists).toHaveLength(1);
    expect(first.state.highSeq).toBe(2);
    expect(first.state.forwardCursor).toBeDefined();
    const intervening = await f.scan(BASE, first.state, 1);
    expect(f.lists).toHaveLength(2);
    const caughtUp = await f.scan(BASE, intervening.state, 1);
    expect(f.lists).toHaveLength(3);
    expect(f.lists[2].cursor).toBe(first.state.forwardCursor);
    expect(caughtUp.state.highSeq).toBe(4);
    expect(caughtUp.state.forwardCursor).toBeUndefined();

    const beforeThreshold = await f.scan(BASE + 24 * HOUR - 1, caughtUp.state, 1);
    expect(f.lists).toHaveLength(4);
    expect(beforeThreshold.state.recheck?.cursor).toBeDefined();
    expect(beforeThreshold.agedHoles).toEqual([]);
    expect(beforeThreshold.pageCandidate).toBeNull();
    const tail = await f.scan(BASE + 24 * HOUR, beforeThreshold.state, 1);
    expect(f.lists).toHaveLength(5);
    expect(tail.pageCandidate).toBeNull();
    const confirmed = await f.scan(BASE + 24 * HOUR, tail.state, 1);
    expect(f.lists).toHaveLength(6);
    expect(f.lists[5].cursor).toBe(beforeThreshold.state.recheck?.cursor);
    expect(confirmed.agedHoles).toEqual(caughtUp.state.holes);
    expect(confirmed.pageCandidate).toBeNull();

    const fresh = await f.scan(BASE + 24 * HOUR, confirmed.state);
    expect(fresh.pageCandidate).toEqual({ fromSeq: 1, toSeq: 1, firstSeenAtMs: BASE });
  });

  it('seeks between distant open holes rather than listing the covered interval again', async () => {
    const f = fixture(0, 2);
    await f.put(1, 1);
    for (let from = 3; from < 3003; from += 500) await f.put(from, from + 499);
    await f.put(3004, 3004);
    const initial = await f.scan(BASE, undefined, 16);
    expect(initial.state.holes).toEqual([
      { fromSeq: 2, toSeq: 2, firstSeenAtMs: BASE },
      { fromSeq: 3003, toSeq: 3003, firstSeenAtMs: BASE },
    ]);

    f.lists.length = 0;
    const result = await f.scan(BASE + HOUR, initial.state, 3);
    expect(result.agedHoles).toEqual(initial.state.holes);
    expect(f.lists.map(options => options.startAfter)).toContain(`${f.prefix}0000000000002504`);
  });
});
