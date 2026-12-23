import { describe, expect, it, vi } from 'vitest';
import { decodePprofProfile } from '../../src/perf-profile/pprof';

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
});
