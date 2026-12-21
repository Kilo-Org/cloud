import type {
  InternalReadProxyPprofFrame,
  InternalReadProxyPprofProfile,
} from '@kilocode/sts-contracts';

/**
 * Minimal, bounded decoder for gzip-compressed pprof profiles returned by Cloudflare's
 * on-demand Workers/DO profiling API. Only the fields required to build a flamegraph are read:
 * sample types, samples, locations, functions, and the string table. Invalid, oversized, or
 * decompression-bomb payloads fail closed (`null`).
 */

const DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });
const MAX_DECOMPRESSED_BYTES = 8 * 1024 * 1024;
const MAX_PB_FIELDS = 500_000;
const MAX_STRINGS = 200_000;
const MAX_SAMPLES = 50_000;
const MAX_LOCATIONS = 50_000;
const MAX_FUNCTIONS = 50_000;
const MAX_ACCUMULATED_FRAMES = 50_000;
const MAX_PACKED_VARINTS = 4_096;
const MAX_SAMPLE_VALUES = 64;
const MAX_FRAMES = 500;
const MIN_CAPTURED_AT_MS = Date.UTC(2000, 0, 1);
const MAX_CAPTURED_AT_MS = Date.UTC(2200, 0, 1);
const MAX_SYMBOL_CHARS = 240;
const MAX_SERVICE_CHARS = 120;
const MAX_LINE = 10_000_000;
const REPO_PATH_PREFIXES = ['apps/', 'services/', 'packages/'] as const;

class PprofDecodeError extends Error {}

type WireField = {
  field: number;
  wire: number;
  varint: bigint;
  bytes: Uint8Array;
};

function readVarint(bytes: Uint8Array, start: number): { next: number; value: bigint } {
  let value = 0n;
  let shift = 0n;
  let pos = start;
  for (let i = 0; i < 10; i += 1) {
    if (pos >= bytes.length) throw new PprofDecodeError('truncated varint');
    const byte = bytes[pos] ?? 0;
    pos += 1;
    if (i === 9 && (byte & 0xfe) !== 0) {
      throw new PprofDecodeError('varint exceeds 64 bits');
    }
    value |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return { next: pos, value };
    shift += 7n;
  }
  throw new PprofDecodeError('varint too long');
}

function* fieldsOf(bytes: Uint8Array): Generator<WireField> {
  let pos = 0;
  let count = 0;
  while (pos < bytes.length) {
    count += 1;
    if (count > MAX_PB_FIELDS) throw new PprofDecodeError('too many fields');
    const tag = readVarint(bytes, pos);
    pos = tag.next;
    const fieldBig = tag.value >> 3n;
    const wire = Number(tag.value & 0x7n);
    if (fieldBig < 1n || fieldBig > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new PprofDecodeError('invalid field number');
    }
    const field = Number(fieldBig);
    if (wire === 0) {
      const value = readVarint(bytes, pos);
      pos = value.next;
      yield { bytes: new Uint8Array(0), field, varint: value.value, wire };
    } else if (wire === 2) {
      const length = readVarint(bytes, pos);
      pos = length.next;
      if (length.value < 0n || length.value > BigInt(bytes.length - pos)) {
        throw new PprofDecodeError('truncated length-delimited field');
      }
      const size = Number(length.value);
      yield { bytes: bytes.subarray(pos, pos + size), field, varint: 0n, wire };
      pos += size;
    } else if (wire === 1 || wire === 5) {
      const size = wire === 1 ? 8 : 4;
      if (bytes.length - pos < size) throw new PprofDecodeError('truncated fixed field');
      yield { bytes: new Uint8Array(0), field, varint: 0n, wire };
      pos += size;
    } else {
      throw new PprofDecodeError('unsupported wire type');
    }
  }
}

function requireWire(field: WireField, wire: number): void {
  if (field.wire !== wire) throw new PprofDecodeError('unexpected wire type');
}

function safeNonNegativeInt(value: bigint): number {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new PprofDecodeError('integer out of range');
  }
  return Number(value);
}

function signed64(value: bigint): bigint {
  return value >= 1n << 63n ? value - (1n << 64n) : value;
}

function* packedVarints(bytes: Uint8Array): Generator<bigint> {
  let pos = 0;
  while (pos < bytes.length) {
    const read = readVarint(bytes, pos);
    pos = read.next;
    yield read.value;
  }
}

type ValueType = { type: number; unit: number };
type Sample = { locationIds: bigint[]; values: bigint[] };
type FunctionRecord = { filename: number; name: number; systemName: number };
type LineRecord = { functionId: bigint; line: bigint };
type LocationRecord = { id: bigint; lines: LineRecord[] };

function parseValueType(bytes: Uint8Array): ValueType {
  let type = 0;
  let unit = 0;
  for (const field of fieldsOf(bytes)) {
    requireWire(field, 0);
    const value = safeNonNegativeInt(field.varint);
    if (field.field === 1) type = value;
    else if (field.field === 2) unit = value;
  }
  return { type, unit };
}

function parseSample(bytes: Uint8Array): Sample {
  const locationIds: bigint[] = [];
  const values: bigint[] = [];
  for (const field of fieldsOf(bytes)) {
    if (field.field === 1) {
      if (field.wire === 0) {
        if (locationIds.length >= MAX_PACKED_VARINTS) {
          throw new PprofDecodeError('too many sample locations');
        }
        locationIds.push(field.varint);
      } else if (field.wire === 2) {
        for (const value of packedVarints(field.bytes)) {
          if (locationIds.length >= MAX_PACKED_VARINTS) {
            throw new PprofDecodeError('too many sample locations');
          }
          locationIds.push(value);
        }
      } else throw new PprofDecodeError('invalid sample location');
    } else if (field.field === 2) {
      if (field.wire === 0) {
        if (values.length >= MAX_SAMPLE_VALUES) {
          throw new PprofDecodeError('too many sample values');
        }
        values.push(signed64(field.varint));
      } else if (field.wire === 2) {
        for (const value of packedVarints(field.bytes)) {
          if (values.length >= MAX_SAMPLE_VALUES) {
            throw new PprofDecodeError('too many sample values');
          }
          values.push(signed64(value));
        }
      } else throw new PprofDecodeError('invalid sample value');
    }
  }
  return { locationIds, values };
}

function parseLine(bytes: Uint8Array): LineRecord {
  let functionId = 0n;
  let line = 0n;
  for (const field of fieldsOf(bytes)) {
    requireWire(field, 0);
    if (field.field === 1) functionId = field.varint;
    else if (field.field === 2) line = signed64(field.varint);
  }
  return { functionId, line };
}

function parseLocation(bytes: Uint8Array): LocationRecord {
  let id = 0n;
  const lines: LineRecord[] = [];
  for (const field of fieldsOf(bytes)) {
    if (field.field === 1) {
      requireWire(field, 0);
      id = field.varint;
    } else if (field.field === 4) {
      requireWire(field, 2);
      lines.push(parseLine(field.bytes));
    }
  }
  return { id, lines };
}

function parseFunction(bytes: Uint8Array): { id: bigint; value: FunctionRecord } {
  let id = 0n;
  let name = 0;
  let systemName = 0;
  let filename = 0;
  for (const field of fieldsOf(bytes)) {
    requireWire(field, 0);
    const value = safeNonNegativeInt(field.varint);
    if (field.field === 1) id = field.varint;
    else if (field.field === 2) name = value;
    else if (field.field === 3) systemName = value;
    else if (field.field === 4) filename = value;
  }
  return { id, value: { filename, name, systemName } };
}

function pickValueIndex(
  sampleTypes: readonly ValueType[],
  strings: readonly string[],
  kind: 'cpu' | 'heap'
): number {
  if (sampleTypes.length === 0) return 0;
  const names = sampleTypes.map(sampleType => {
    const type = strings[sampleType.type] ?? '';
    const unit = strings[sampleType.unit] ?? '';
    return `${type}/${unit}`.trim().toLowerCase();
  });
  const preferences =
    kind === 'cpu'
      ? [/^cpu(?:\/|$)/, /^samples(?:\/|$)/, /^time(?:\/|$)/]
      : [
          /^alloc_space(?:\/|$)/,
          /^inuse_space(?:\/|$)/,
          /^alloc_objects(?:\/|$)/,
          /^bytes(?:\/|$)/,
        ];
  for (const preference of preferences) {
    const index = names.findIndex(name => preference.test(name));
    if (index !== -1) return index;
  }
  return sampleTypes.length > 1 ? sampleTypes.length - 1 : 0;
}

function truncate(value: string, maxChars: number): string {
  return value.trim().slice(0, maxChars);
}

function normalizeFile(raw: string, redact: (value: string) => string): string | undefined {
  let path = raw.trim().replaceAll('\\', '/');
  path = path.replace(/^file:\/\/\/?/i, '').replace(/^webpack:\/\/\/?/i, '');
  const query = path.indexOf('?');
  if (query !== -1) path = path.slice(0, query);
  const hash = path.indexOf('#');
  if (hash !== -1) path = path.slice(0, hash);
  for (const prefix of REPO_PATH_PREFIXES) {
    if (path.startsWith(prefix)) break;
    const nested = path.lastIndexOf(`/${prefix}`);
    if (nested !== -1) {
      path = path.slice(nested + 1);
      break;
    }
  }
  if (path.startsWith('./')) path = path.slice(2);
  const redacted = path
    .split('/')
    .map(segment => (segment.length === 0 ? segment : redact(segment)))
    .join('/');
  const safe = truncate(redacted, MAX_SYMBOL_CHARS);
  return safe.length === 0 ? undefined : safe;
}

async function readAtMost(
  stream: ReadableStream<Uint8Array>,
  limit: number
): Promise<Uint8Array | null> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return joined;
}

async function inflateIfGzip(bytes: Uint8Array): Promise<Uint8Array | null> {
  if (bytes.byteLength < 2 || bytes[0] !== 0x1f || bytes[1] !== 0x8b) return bytes;
  try {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const source = new ReadableStream<BufferSource>({
      start(controller) {
        controller.enqueue(copy);
        controller.close();
      },
    });
    return await readAtMost(
      source.pipeThrough(new DecompressionStream('gzip')),
      MAX_DECOMPRESSED_BYTES
    );
  } catch {
    return null;
  }
}

export type PprofDecodeOutcome =
  | { kind: 'ok'; profile: InternalReadProxyPprofProfile }
  | { kind: 'empty' }
  | { kind: 'malformed' };

function decodeProfile(
  bytes: Uint8Array,
  kind: 'cpu' | 'heap',
  service: string,
  redact: (value: string) => string
): PprofDecodeOutcome {
  try {
    const strings: string[] = [];
    const sampleTypes: ValueType[] = [];
    const samples: Sample[] = [];
    const locations = new Map<string, LocationRecord>();
    const functions = new Map<string, FunctionRecord>();
    let timeNanos = 0n;

    for (const field of fieldsOf(bytes)) {
      if (field.field === 1) {
        requireWire(field, 2);
        sampleTypes.push(parseValueType(field.bytes));
      } else if (field.field === 2) {
        requireWire(field, 2);
        if (samples.length >= MAX_SAMPLES) return { kind: 'malformed' };
        samples.push(parseSample(field.bytes));
      } else if (field.field === 4) {
        requireWire(field, 2);
        const location = parseLocation(field.bytes);
        const key = location.id.toString();
        if (!locations.has(key) && locations.size >= MAX_LOCATIONS) return { kind: 'malformed' };
        locations.set(key, location);
      } else if (field.field === 5) {
        requireWire(field, 2);
        const fn = parseFunction(field.bytes);
        const key = fn.id.toString();
        if (!functions.has(key) && functions.size >= MAX_FUNCTIONS) return { kind: 'malformed' };
        functions.set(key, fn.value);
      } else if (field.field === 6) {
        requireWire(field, 2);
        if (strings.length >= MAX_STRINGS) return { kind: 'malformed' };
        strings.push(DECODER.decode(field.bytes));
      } else if (field.field === 9) {
        requireWire(field, 0);
        timeNanos = signed64(field.varint);
      }
    }

    const stringAt = (index: number): string => {
      if (!Number.isInteger(index) || index < 0 || index >= strings.length) {
        throw new PprofDecodeError('string index out of range');
      }
      return strings[index] ?? '';
    };

    if (bytes.length === 0 || strings.length === 0 || strings[0] !== '') {
      return { kind: 'malformed' };
    }
    if (
      sampleTypes.length === 0 ||
      sampleTypes.some(
        st =>
          st.type <= 0 ||
          st.unit <= 0 ||
          stringAt(st.type).length === 0 ||
          stringAt(st.unit).length === 0
      )
    ) {
      return { kind: 'malformed' };
    }

    const valueIndex = pickValueIndex(sampleTypes, strings, kind);
    type FrameAccumulator = {
      cumulativeValue: number;
      file?: string;
      line?: number;
      selfValue: number;
      symbol: string;
    };
    type ProjectedFunction = { file?: string; symbol: string };
    type ProjectedLocation = { file?: string; line?: number; symbol: string };
    const functionProjections = new Map<string, ProjectedFunction>();
    const locationProjections = new Map<string, ProjectedLocation | null>();
    const frames = new Map<string, FrameAccumulator>();
    let totalValue = 0;

    for (const sample of samples) {
      if (sample.locationIds.length === 0) continue;
      const rawWeight = sample.values[valueIndex] ?? 0n;
      if (rawWeight <= 0n) continue;
      const weight = Number(rawWeight);
      if (!Number.isFinite(weight) || weight < 0)
        throw new PprofDecodeError('invalid sample value');
      totalValue += weight;
      if (!Number.isFinite(totalValue)) throw new PprofDecodeError('total value overflow');

      const seen = new Set<string>();
      for (let index = 0; index < sample.locationIds.length; index += 1) {
        const locationId = sample.locationIds[index];
        if (locationId === undefined) continue;
        const locationKey = locationId.toString();
        let projected = locationProjections.get(locationKey);
        if (projected === undefined) {
          const location = locations.get(locationKey);
          const line = location?.lines[0];
          const fn = line === undefined ? undefined : functions.get(line.functionId.toString());
          if (location === undefined || line === undefined || fn === undefined) {
            projected = null;
          } else {
            const functionKey = line.functionId.toString();
            let functionProjection = functionProjections.get(functionKey);
            if (functionProjection === undefined) {
              const rawSymbol = stringAt(fn.name) || stringAt(fn.systemName) || 'unknown';
              const symbol = truncate(redact(rawSymbol), MAX_SYMBOL_CHARS) || 'unknown';
              const rawFile = fn.filename === 0 ? '' : stringAt(fn.filename);
              const file = rawFile.length === 0 ? undefined : normalizeFile(rawFile, redact);
              functionProjection = file === undefined ? { symbol } : { file, symbol };
              functionProjections.set(functionKey, functionProjection);
            }
            const lineNumber = Number(line.line);
            const lineValue =
              Number.isInteger(lineNumber) && lineNumber > 0 && lineNumber <= MAX_LINE
                ? lineNumber
                : undefined;
            projected = {
              ...(functionProjection.file === undefined ? {} : { file: functionProjection.file }),
              ...(lineValue === undefined ? {} : { line: lineValue }),
              symbol: functionProjection.symbol,
            };
          }
          locationProjections.set(locationKey, projected);
        }
        if (projected === null) continue;
        const key = `${projected.symbol}\0${projected.file ?? ''}\0${String(projected.line ?? '')}`;
        let frame = frames.get(key);
        if (frame === undefined) {
          if (frames.size >= MAX_ACCUMULATED_FRAMES) return { kind: 'malformed' };
          frame = { cumulativeValue: 0, selfValue: 0, symbol: projected.symbol };
          if (projected.file !== undefined) frame.file = projected.file;
          if (projected.line !== undefined) frame.line = projected.line;
          frames.set(key, frame);
        }
        const isLeaf = index === 0;
        if (!seen.has(key)) {
          seen.add(key);
          frame.cumulativeValue += weight;
        }
        if (isLeaf) frame.selfValue += weight;
      }
    }

    if (samples.length === 0) return { kind: 'empty' };
    if (totalValue <= 0 || frames.size === 0) return { kind: 'malformed' };
    const ordered: InternalReadProxyPprofFrame[] = [...frames.values()]
      .toSorted(
        (left, right) =>
          right.cumulativeValue - left.cumulativeValue ||
          right.selfValue - left.selfValue ||
          left.symbol.localeCompare(right.symbol)
      )
      .slice(0, MAX_FRAMES)
      .map(frame => {
        const projected: {
          cumulativeValue: number;
          file?: string;
          line?: number;
          selfValue: number;
          symbol: string;
        } = {
          cumulativeValue: frame.cumulativeValue,
          selfValue: frame.selfValue,
          symbol: frame.symbol,
        };
        if (frame.file !== undefined) projected.file = frame.file;
        if (frame.line !== undefined) projected.line = frame.line;
        return projected;
      });

    const serviceName = truncate(redact(service), MAX_SERVICE_CHARS) || 'unknown';
    let capturedAt: string | undefined;
    if (timeNanos > 0n) {
      const ms = Number(timeNanos / 1_000_000n);
      if (Number.isSafeInteger(ms) && ms >= MIN_CAPTURED_AT_MS && ms <= MAX_CAPTURED_AT_MS) {
        capturedAt = new Date(ms).toISOString();
      }
    }
    return {
      kind: 'ok',
      profile: {
        ...(capturedAt === undefined ? {} : { capturedAt }),
        frames: ordered,
        kind,
        service: serviceName,
        totalValue,
      },
    };
  } catch {
    return { kind: 'malformed' };
  }
}

/**
 * Decodes a Cloudflare pprof response (gzip-compressed or raw protobuf) into a bounded profile
 * projection, distinguishing valid empty captures (0 samples during a quiet window) from
 * malformed or oversized input.
 */
export async function decodePprofProfile(
  input: Uint8Array,
  kind: 'cpu' | 'heap',
  service: string,
  redact: (value: string) => string
): Promise<PprofDecodeOutcome> {
  const inflated = await inflateIfGzip(input);
  if (inflated === null) return { kind: 'malformed' };
  return decodeProfile(inflated, kind, service, redact);
}
