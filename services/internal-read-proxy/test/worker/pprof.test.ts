import { describe, expect, it, vi } from 'vitest';
import { decodePprofProfile } from '../../src/perf-profile/pprof';
import { redactSensitive } from '../../src/upstream';

const ENCODER = new TextEncoder();
const BIG_ID = 9_007_199_254_740_993n;

function varint(value: bigint): Uint8Array {
  const bytes: number[] = [];
  let current = value;
  do {
    let byte = Number(current & 0x7fn);
    current >>= 7n;
    if (current !== 0n) byte |= 0x80;
    bytes.push(byte);
  } while (current !== 0n);
  return new Uint8Array(bytes);
}

function concatBytes(...parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    joined.set(part, offset);
    offset += part.byteLength;
  }
  return joined;
}

function fieldVarint(fieldNumber: number, value: bigint): Uint8Array {
  return concatBytes(varint(BigInt((fieldNumber << 3) | 0)), varint(value));
}

function fieldBytes(fieldNumber: number, payload: Uint8Array): Uint8Array {
  return concatBytes(
    varint(BigInt((fieldNumber << 3) | 2)),
    varint(BigInt(payload.byteLength)),
    payload
  );
}

function packedVarints(values: readonly bigint[]): Uint8Array {
  return concatBytes(...values.map(varint));
}

function sample(locationIds: readonly bigint[], value: bigint): Uint8Array {
  return concatBytes(
    fieldBytes(1, packedVarints(locationIds)),
    fieldBytes(2, packedVarints([value]))
  );
}

function location(id: bigint, functionId: bigint, line: bigint): Uint8Array {
  const lineRecord = concatBytes(fieldVarint(1, functionId), fieldVarint(2, line));
  return concatBytes(fieldVarint(1, id), fieldBytes(4, lineRecord));
}

function fn(id: bigint, name: number, filename: number): Uint8Array {
  return concatBytes(
    fieldVarint(1, id),
    fieldVarint(2, BigInt(name)),
    fieldVarint(4, BigInt(filename))
  );
}

type ProfileInput = {
  strings: readonly string[];
  functions: readonly Uint8Array[];
  locations: readonly Uint8Array[];
  samples: readonly Uint8Array[];
};

function profile(input: ProfileInput): Uint8Array {
  const sampleType = concatBytes(fieldVarint(1, 1n), fieldVarint(2, 2n));
  return concatBytes(
    fieldBytes(1, sampleType),
    ...input.samples.map(value => fieldBytes(2, value)),
    ...input.locations.map(value => fieldBytes(4, value)),
    ...input.functions.map(value => fieldBytes(5, value)),
    ...input.strings.map(value => fieldBytes(6, ENCODER.encode(value)))
  );
}

describe('pprof decoder frame caching', () => {
  it('resolves each sample location once and deduplicates recursive and aliased frames per sample', async () => {
    const raw = profile({
      strings: ['', 'cpu', 'nanoseconds', 'symbol', 'apps/example/src/route.ts'],
      functions: [fn(1n, 3, 4)],
      locations: [location(1n, 1n, 42n), location(2n, 1n, 42n), location(3n, 1n, 99n)],
      samples: [
        // Recursive stack: location 1 appears twice in one sample.
        sample([1n, 3n, 1n], 10n),
        // Aliased location 2 resolves to the same frame as location 1.
        sample([1n, 2n], 5n),
        sample([2n, 3n], 7n),
      ],
    });

    const spy = vi.spyOn(BigInt.prototype, 'toString');
    try {
      const outcome = await decodePprofProfile(raw, 'cpu', 'service', value => value);
      expect(spy).not.toHaveBeenCalled();
      expect(outcome.kind).toBe('ok');
      if (outcome.kind !== 'ok') return;
      expect(outcome.profile.totalValue).toBe(22);
      expect(outcome.profile.frames).toEqual([
        {
          cumulativeValue: 22,
          file: 'apps/example/src/route.ts',
          line: 42,
          selfValue: 22,
          symbol: 'symbol',
        },
        {
          cumulativeValue: 17,
          file: 'apps/example/src/route.ts',
          line: 99,
          selfValue: 0,
          symbol: 'symbol',
        },
      ]);
    } finally {
      spy.mockRestore();
    }
  });

  it('keys bigint IDs exactly and skips unresolved or unreferenced locations lazily', async () => {
    const redact = vi.fn((value: string) => value);
    const raw = profile({
      strings: ['', 'cpu', 'nanoseconds', 'symbol', 'apps/example/src/route.ts'],
      // Function name index 99 is out of range, but its location is never referenced.
      functions: [fn(BIG_ID, 3, 4), fn(2n, 99, 4)],
      locations: [
        location(BIG_ID, BIG_ID, 12n),
        location(2n, 2n, 12n),
        // Referenced below, but its function is missing.
        location(3n, 777n, 12n),
      ],
      samples: [
        // Leaf is unresolved, so the next frame is non-leaf and gets no selfValue.
        sample([3n, BIG_ID], 4n),
        sample([BIG_ID, 3n], 6n),
      ],
    });

    const outcome = await decodePprofProfile(raw, 'cpu', 'service', redact);
    expect(outcome.kind).toBe('ok');
    if (outcome.kind !== 'ok') return;
    expect(outcome.profile.totalValue).toBe(10);
    expect(outcome.profile.frames).toEqual([
      {
        cumulativeValue: 10,
        file: 'apps/example/src/route.ts',
        line: 12,
        selfValue: 6,
        symbol: 'symbol',
      },
    ]);
    expect(redact.mock.calls.map(call => call[0])).toEqual([
      'symbol',
      'apps',
      'example',
      'src',
      'route.ts',
      'service',
    ]);
  });

  it('reports malformed when an unreferenced function name is out of range only if referenced', async () => {
    const unreferenced = profile({
      strings: ['', 'cpu', 'nanoseconds', 'symbol', 'apps/example/src/route.ts'],
      functions: [fn(1n, 3, 4), fn(2n, 99, 4)],
      locations: [location(1n, 1n, 12n), location(2n, 2n, 12n)],
      samples: [sample([1n], 1n)],
    });
    const ok = await decodePprofProfile(unreferenced, 'cpu', 'service', value => value);
    expect(ok.kind).toBe('ok');

    const referenced = profile({
      strings: ['', 'cpu', 'nanoseconds', 'symbol', 'apps/example/src/route.ts'],
      functions: [fn(1n, 3, 4), fn(2n, 99, 4)],
      locations: [location(1n, 1n, 12n), location(2n, 2n, 12n)],
      samples: [sample([2n], 1n)],
    });
    const malformed = await decodePprofProfile(referenced, 'cpu', 'service', value => value);
    expect(malformed).toEqual({ kind: 'malformed' });
  });

  it('uses the first Line entry when a Location carries multiple inlined lines within the bound', async () => {
    const firstLine = concatBytes(fieldVarint(1, 1n), fieldVarint(2, 42n));
    const secondLine = concatBytes(fieldVarint(1, 2n), fieldVarint(2, 99n));
    const multiLineLocation = concatBytes(
      fieldVarint(1, 1n),
      fieldBytes(4, firstLine),
      fieldBytes(4, secondLine)
    );
    const raw = profile({
      strings: ['', 'cpu', 'nanoseconds', 'firstFn', 'secondFn', 'apps/example/src/route.ts'],
      functions: [fn(1n, 3, 5), fn(2n, 4, 5)],
      locations: [multiLineLocation],
      samples: [sample([1n], 5n)],
    });

    const outcome = await decodePprofProfile(raw, 'cpu', 'service', value => value);
    expect(outcome.kind).toBe('ok');
    if (outcome.kind !== 'ok') return;
    expect(outcome.profile.frames).toEqual([
      {
        cumulativeValue: 5,
        file: 'apps/example/src/route.ts',
        line: 42,
        selfValue: 5,
        symbol: 'firstFn',
      },
    ]);
  });

  it('rejects a Location with more than MAX_LOCATION_LINES nested Line entries', async () => {
    const emptyLine = fieldBytes(4, new Uint8Array(0));
    const validLine = fieldBytes(4, concatBytes(fieldVarint(1, 1n), fieldVarint(2, 10n)));
    const oversizedLocation = concatBytes(
      fieldVarint(1, 1n),
      validLine,
      ...Array.from({ length: 64 }, () => emptyLine)
    );
    const raw = profile({
      strings: ['', 'cpu', 'nanoseconds', 'symbol', 'apps/example/src/route.ts'],
      functions: [fn(1n, 3, 4)],
      locations: [oversizedLocation],
      samples: [sample([1n], 1n)],
    });

    const outcome = await decodePprofProfile(raw, 'cpu', 'service', value => value);
    expect(outcome).toEqual({ kind: 'malformed' });
  });

  it('enforces a profile-wide field budget across nested Location messages', async () => {
    const emptyLine = fieldBytes(4, new Uint8Array(0));
    const validLine = fieldBytes(4, concatBytes(fieldVarint(1, 1n), fieldVarint(2, 10n)));
    // 60 Line entries per Location is under MAX_LOCATION_LINES (64), and 9,000 Locations is under
    // MAX_LOCATIONS (50,000), but 9,000 * 62 nested fields (> 550,000) exceeds MAX_PB_FIELDS (500,000).
    const repeatedEmptyLines = concatBytes(...Array.from({ length: 59 }, () => emptyLine));
    const locations: Uint8Array[] = [];
    for (let index = 1; index <= 9_000; index += 1) {
      locations.push(concatBytes(fieldVarint(1, BigInt(index)), validLine, repeatedEmptyLines));
    }
    const raw = profile({
      strings: ['', 'cpu', 'nanoseconds', 'symbol', 'apps/example/src/route.ts'],
      functions: [fn(1n, 3, 4)],
      locations,
      samples: [sample([1n], 1n)],
    });

    const outcome = await decodePprofProfile(raw, 'cpu', 'service', value => value);
    expect(outcome).toEqual({ kind: 'malformed' });
  });

  it('rejects repeated Location records sharing the same id past MAX_LOCATIONS', async () => {
    const dupLocation = location(1n, 1n, 12n);
    const raw = profile({
      strings: ['', 'cpu', 'nanoseconds', 'symbol', 'apps/example/src/route.ts'],
      functions: [fn(1n, 3, 4)],
      locations: Array.from({ length: 50_001 }, () => dupLocation),
      samples: [sample([1n], 1n)],
    });

    const outcome = await decodePprofProfile(raw, 'cpu', 'service', value => value);
    expect(outcome).toEqual({ kind: 'malformed' });
  });

  it('rejects profiles with more than MAX_SAMPLE_TYPES sample types', async () => {
    const sampleType = concatBytes(fieldVarint(1, 1n), fieldVarint(2, 2n));
    const raw = concatBytes(
      ...Array.from({ length: 65 }, () => fieldBytes(1, sampleType)),
      fieldBytes(2, sample([1n], 1n)),
      fieldBytes(4, location(1n, 1n, 12n)),
      fieldBytes(5, fn(1n, 3, 4)),
      ...['', 'cpu', 'nanoseconds', 'symbol', 'apps/example/src/route.ts'].map(value =>
        fieldBytes(6, ENCODER.encode(value))
      )
    );

    const outcome = await decodePprofProfile(raw, 'cpu', 'service', value => value);
    expect(outcome).toEqual({ kind: 'malformed' });
  });

  it('memoizes symbol and filename projection by string-table index and caps raw string scanning', async () => {
    const hugeSymbol = `sym_${'a'.repeat(50_000)}`;
    const hugePath = `apps/example/${'seg/'.repeat(5_000)}route.ts`;
    const functionCount = 200;
    const functions = Array.from({ length: functionCount }, (_, index) =>
      fn(BigInt(index + 1), 3, 4)
    );
    const locations = Array.from({ length: functionCount }, (_, index) =>
      location(BigInt(index + 1), BigInt(index + 1), BigInt(index + 1))
    );
    const samples = Array.from({ length: functionCount }, (_, index) =>
      sample([BigInt(index + 1)], 1n)
    );
    const raw = profile({
      strings: ['', 'cpu', 'nanoseconds', hugeSymbol, hugePath],
      functions,
      locations,
      samples,
    });

    const redact = vi.fn((value: string) => value);
    const outcome = await decodePprofProfile(raw, 'cpu', 'service', redact);
    expect(outcome.kind).toBe('ok');
    if (outcome.kind !== 'ok') return;
    expect(outcome.profile.totalValue).toBe(functionCount);
    // Each string-table entry is scanned once (not once per Function record) and raw inputs are
    // capped at MAX_RAW_STRING_CHARS (4,096) before redact() or path.split('/') runs.
    expect(redact.mock.calls.every(call => call[0].length <= 4_096)).toBe(true);
    // hugePath capped at 4,096 chars has ~1,024 "seg" segments + 2 prefix segments + 1 symbol + 1 service;
    // without memoization + raw cap, 200 functions * 5,003 segments would exceed 1,000,000 calls.
    expect(redact.mock.calls.length).toBeLessThan(1_500);
  });

  it('normalizes URL paths before splitting path segments', async () => {
    const withUserinfo = (scheme: string, userinfo: string, rest: string) =>
      [scheme, '://', userinfo, '@', rest].join('');
    const userinfo = ['sample', 'value'].join(':');
    const oddUserinfo = `${userinfo}/a?b#c`;
    const host = 'localhost';
    const files = [
      withUserinfo('https', userinfo, `${host}/src/file.ts`),
      withUserinfo('https', oddUserinfo, `${host}/src/other.ts`),
      withUserinfo('file', userinfo, `${host}/src/third.ts`),
      withUserinfo('https', '0000', 'example.test/42/src/app.ts'),
    ];
    const raw = profile({
      strings: ['', 'cpu', 'nanoseconds', 'symbol', ...files],
      functions: [fn(1n, 3, 4), fn(2n, 3, 5), fn(3n, 3, 6), fn(4n, 3, 7)],
      locations: [
        location(1n, 1n, 1n),
        location(2n, 2n, 2n),
        location(3n, 3n, 3n),
        location(4n, 4n, 4n),
      ],
      samples: [sample([1n], 1n), sample([2n], 1n), sample([3n], 1n), sample([4n], 1n)],
    });

    const outcome = await decodePprofProfile(raw, 'cpu', 'service', redactSensitive);
    expect(outcome.kind).toBe('ok');
    if (outcome.kind !== 'ok') return;
    const emitted = outcome.profile.frames.map(frame => frame.file ?? '');
    expect(emitted).toContain(`https://[secret]@${host}/src/file.ts`);
    expect(emitted).toContain(`https://[secret]@${host}/src/other.ts`);
    expect(emitted).toContain(`[secret]@${host}/src/third.ts`);
    expect(emitted).toContain('[secret]/src/app.ts');
    for (const file of emitted) {
      expect(file).not.toContain(userinfo);
      expect(file).not.toContain(oddUserinfo);
      expect(file).not.toContain(['0000', 'example.test'].join('@'));
    }
  });

  it('fails closed with [truncated] on oversized raw strings instead of emitting unredacted prefixes', async () => {
    const longJwt = `eyJhbGciOiJIUzI1NiJ9.${'a'.repeat(5_000)}.sig`;
    const longUrl = `https://user:${'s'.repeat(5_000)}@internal.example/apps/web/src/index.ts`;
    const longJson = `{"token":"${'x'.repeat(5_000)}"}`;
    const raw = profile({
      strings: ['', 'cpu', 'nanoseconds', longJwt, longUrl, longJson],
      functions: [fn(1n, 3, 4), fn(2n, 5, 4)],
      locations: [location(1n, 1n, 12n), location(2n, 2n, 13n)],
      samples: [sample([1n], 1n), sample([2n], 1n)],
    });

    const outcome = await decodePprofProfile(raw, 'cpu', 'service', value => value);
    expect(outcome.kind).toBe('ok');
    if (outcome.kind !== 'ok') return;
    for (const frame of outcome.profile.frames) {
      expect(frame.symbol).toBe('[truncated]');
      expect(frame.file).toBe('[truncated]');
    }
  });
});
