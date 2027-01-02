import { cloudAgentFileLabel } from '../cloud-agent';

const MAX_DIAGNOSTICS = 3;
const MAX_DIAGNOSTIC_MESSAGE_LENGTH = 400;
const GRAPHEME_PROBE_EXTRA_UNITS = 64;

export type ToolDiagnostic = {
  severity: 1;
  message: string;
  range?: { start: { line: number; character: number } } | undefined;
};

type ToolPartTarget = {
  state: { status: string; input?: unknown; metadata?: unknown };
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- tool metadata arrives as decoded JSON; plain-record shape cannot be established statically
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.hasOwn(record, key);
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

const ZERO_WIDTH_JOINER = 0x200d;
const REGIONAL_INDICATOR_FIRST = 0x1f1e6;
const REGIONAL_INDICATOR_LAST = 0x1f1ff;

// Sorted inclusive [start, end] code-point range pairs for Unicode
// Grapheme_Extend and SpacingMark (excluding ZWJ, which is handled separately),
// covering combining marks, spacing marks, variation selectors, emoji
// modifiers, and tag characters across all scripts.
const GRAPHEME_EXTEND_RANGES: readonly number[] = [
  0x300, 0x36f, 0x483, 0x489, 0x591, 0x5bd, 0x5bf, 0x5bf, 0x5c1, 0x5c2, 0x5c4, 0x5c5, 0x5c7, 0x5c7,
  0x610, 0x61a, 0x64b, 0x65f, 0x670, 0x670, 0x6d6, 0x6dc, 0x6df, 0x6e4, 0x6e7, 0x6e8, 0x6ea, 0x6ed,
  0x711, 0x711, 0x730, 0x74a, 0x7a6, 0x7b0, 0x7eb, 0x7f3, 0x7fd, 0x7fd, 0x816, 0x819, 0x81b, 0x823,
  0x825, 0x827, 0x829, 0x82d, 0x859, 0x85b, 0x897, 0x89f, 0x8ca, 0x8e1, 0x8e3, 0x903, 0x93a, 0x93c,
  0x93e, 0x94f, 0x951, 0x957, 0x962, 0x963, 0x981, 0x983, 0x9bc, 0x9bc, 0x9be, 0x9c4, 0x9c7, 0x9c8,
  0x9cb, 0x9cd, 0x9d7, 0x9d7, 0x9e2, 0x9e3, 0x9fe, 0x9fe, 0xa01, 0xa03, 0xa3c, 0xa3c, 0xa3e, 0xa42,
  0xa47, 0xa48, 0xa4b, 0xa4d, 0xa51, 0xa51, 0xa70, 0xa71, 0xa75, 0xa75, 0xa81, 0xa83, 0xabc, 0xabc,
  0xabe, 0xac5, 0xac7, 0xac9, 0xacb, 0xacd, 0xae2, 0xae3, 0xafa, 0xaff, 0xb01, 0xb03, 0xb3c, 0xb3c,
  0xb3e, 0xb44, 0xb47, 0xb48, 0xb4b, 0xb4d, 0xb55, 0xb57, 0xb62, 0xb63, 0xb82, 0xb82, 0xbbe, 0xbc2,
  0xbc6, 0xbc8, 0xbca, 0xbcd, 0xbd7, 0xbd7, 0xc00, 0xc04, 0xc3c, 0xc3c, 0xc3e, 0xc44, 0xc46, 0xc48,
  0xc4a, 0xc4d, 0xc55, 0xc56, 0xc62, 0xc63, 0xc81, 0xc83, 0xcbc, 0xcbc, 0xcbe, 0xcc4, 0xcc6, 0xcc8,
  0xcca, 0xccd, 0xcd5, 0xcd6, 0xce2, 0xce3, 0xcf3, 0xcf3, 0xd00, 0xd03, 0xd3b, 0xd3c, 0xd3e, 0xd44,
  0xd46, 0xd48, 0xd4a, 0xd4d, 0xd57, 0xd57, 0xd62, 0xd63, 0xd81, 0xd83, 0xdca, 0xdca, 0xdcf, 0xdd4,
  0xdd6, 0xdd6, 0xdd8, 0xddf, 0xdf2, 0xdf3, 0xe31, 0xe31, 0xe33, 0xe3a, 0xe47, 0xe4e, 0xeb1, 0xeb1,
  0xeb3, 0xebc, 0xec8, 0xece, 0xf18, 0xf19, 0xf35, 0xf35, 0xf37, 0xf37, 0xf39, 0xf39, 0xf3e, 0xf3f,
  0xf71, 0xf84, 0xf86, 0xf87, 0xf8d, 0xf97, 0xf99, 0xfbc, 0xfc6, 0xfc6, 0x102b, 0x102c, 0x102d,
  0x1037, 0x1038, 0x1038, 0x1039, 0x103e, 0x1056, 0x1059, 0x105e, 0x1060, 0x1062, 0x1064, 0x1067,
  0x106d, 0x1071, 0x1074, 0x1082, 0x1082, 0x1083, 0x1083, 0x1084, 0x1086, 0x1087, 0x108c, 0x108d,
  0x108d, 0x108f, 0x108f, 0x109a, 0x109d, 0x135d, 0x135f, 0x1712, 0x1715, 0x1732, 0x1734, 0x1752,
  0x1753, 0x1772, 0x1773, 0x17b4, 0x17d3, 0x17dd, 0x17dd, 0x180b, 0x180d, 0x180f, 0x180f, 0x1885,
  0x1886, 0x18a9, 0x18a9, 0x1920, 0x192b, 0x1930, 0x193b, 0x1a17, 0x1a1b, 0x1a55, 0x1a5e, 0x1a60,
  0x1a60, 0x1a61, 0x1a61, 0x1a62, 0x1a64, 0x1a65, 0x1a7c, 0x1a7f, 0x1a7f, 0x1ab0, 0x1add, 0x1ae0,
  0x1aeb, 0x1b00, 0x1b04, 0x1b34, 0x1b44, 0x1b6b, 0x1b73, 0x1b80, 0x1b82, 0x1ba1, 0x1bad, 0x1be6,
  0x1bf3, 0x1c24, 0x1c37, 0x1cd0, 0x1cd2, 0x1cd4, 0x1ce8, 0x1ced, 0x1ced, 0x1cf4, 0x1cf4, 0x1cf7,
  0x1cf9, 0x1dc0, 0x1dff, 0x200c, 0x200c, 0x20d0, 0x20f0, 0x2cef, 0x2cf1, 0x2d7f, 0x2d7f, 0x2de0,
  0x2dff, 0x302a, 0x302f, 0x3099, 0x309a, 0xa66f, 0xa672, 0xa674, 0xa67d, 0xa69e, 0xa69f, 0xa6f0,
  0xa6f1, 0xa802, 0xa802, 0xa806, 0xa806, 0xa80b, 0xa80b, 0xa823, 0xa827, 0xa82c, 0xa82c, 0xa880,
  0xa881, 0xa8b4, 0xa8c5, 0xa8e0, 0xa8f1, 0xa8ff, 0xa8ff, 0xa926, 0xa92d, 0xa947, 0xa953, 0xa980,
  0xa983, 0xa9b3, 0xa9c0, 0xa9e5, 0xa9e5, 0xaa29, 0xaa36, 0xaa43, 0xaa43, 0xaa4c, 0xaa4d, 0xaa7b,
  0xaa7d, 0xaab0, 0xaab0, 0xaab2, 0xaab4, 0xaab7, 0xaab8, 0xaabe, 0xaabf, 0xaac1, 0xaac1, 0xaaeb,
  0xaaef, 0xaaf5, 0xaaf6, 0xabe3, 0xabea, 0xabec, 0xabed, 0xfb1e, 0xfb1e, 0xfe00, 0xfe0f, 0xfe20,
  0xfe2f, 0xff9e, 0xff9f, 0x101fd, 0x101fd, 0x102e0, 0x102e0, 0x10376, 0x1037a, 0x10a01, 0x10a03,
  0x10a05, 0x10a06, 0x10a0c, 0x10a0f, 0x10a38, 0x10a3a, 0x10a3f, 0x10a3f, 0x10ae5, 0x10ae6, 0x10d24,
  0x10d27, 0x10d69, 0x10d6d, 0x10eab, 0x10eac, 0x10efa, 0x10eff, 0x10f46, 0x10f50, 0x10f82, 0x10f85,
  0x11000, 0x11002, 0x11038, 0x11046, 0x11070, 0x11070, 0x11073, 0x11074, 0x1107f, 0x11082, 0x110b0,
  0x110ba, 0x110c2, 0x110c2, 0x11100, 0x11102, 0x11127, 0x11134, 0x11145, 0x11146, 0x11173, 0x11173,
  0x11180, 0x11182, 0x111b3, 0x111c0, 0x111c9, 0x111cc, 0x111ce, 0x111cf, 0x1122c, 0x11237, 0x1123e,
  0x1123e, 0x11241, 0x11241, 0x112df, 0x112ea, 0x11300, 0x11303, 0x1133b, 0x1133c, 0x1133e, 0x11344,
  0x11347, 0x11348, 0x1134b, 0x1134d, 0x11357, 0x11357, 0x11362, 0x11363, 0x11366, 0x1136c, 0x11370,
  0x11374, 0x113b8, 0x113c0, 0x113c2, 0x113c2, 0x113c5, 0x113c5, 0x113c7, 0x113ca, 0x113cc, 0x113d0,
  0x113d2, 0x113d2, 0x113e1, 0x113e2, 0x11435, 0x11446, 0x1145e, 0x1145e, 0x114b0, 0x114c3, 0x115af,
  0x115b5, 0x115b8, 0x115c0, 0x115dc, 0x115dd, 0x11630, 0x11640, 0x116ab, 0x116b7, 0x1171d, 0x11721,
  0x11722, 0x1172b, 0x1182c, 0x1183a, 0x11930, 0x11935, 0x11937, 0x11938, 0x1193b, 0x1193e, 0x11940,
  0x11940, 0x11942, 0x11943, 0x119d1, 0x119d7, 0x119da, 0x119e0, 0x119e4, 0x119e4, 0x11a01, 0x11a0a,
  0x11a33, 0x11a39, 0x11a3b, 0x11a3e, 0x11a47, 0x11a47, 0x11a51, 0x11a5b, 0x11a8a, 0x11a99, 0x11b60,
  0x11b67, 0x11c2f, 0x11c36, 0x11c38, 0x11c3f, 0x11c92, 0x11ca7, 0x11ca9, 0x11cb6, 0x11d31, 0x11d36,
  0x11d3a, 0x11d3a, 0x11d3c, 0x11d3d, 0x11d3f, 0x11d45, 0x11d47, 0x11d47, 0x11d8a, 0x11d8e, 0x11d90,
  0x11d91, 0x11d93, 0x11d97, 0x11ef3, 0x11ef6, 0x11f00, 0x11f01, 0x11f03, 0x11f03, 0x11f34, 0x11f3a,
  0x11f3e, 0x11f42, 0x11f5a, 0x11f5a, 0x13440, 0x13440, 0x13447, 0x13455, 0x1611e, 0x1612f, 0x16af0,
  0x16af4, 0x16b30, 0x16b36, 0x16f4f, 0x16f4f, 0x16f51, 0x16f87, 0x16f8f, 0x16f92, 0x16fe4, 0x16fe4,
  0x16ff0, 0x16ff1, 0x1bc9d, 0x1bc9e, 0x1cf00, 0x1cf2d, 0x1cf30, 0x1cf46, 0x1d165, 0x1d169, 0x1d16d,
  0x1d172, 0x1d17b, 0x1d182, 0x1d185, 0x1d18b, 0x1d1aa, 0x1d1ad, 0x1d242, 0x1d244, 0x1da00, 0x1da36,
  0x1da3b, 0x1da6c, 0x1da75, 0x1da75, 0x1da84, 0x1da84, 0x1da9b, 0x1da9f, 0x1daa1, 0x1daaf, 0x1e000,
  0x1e006, 0x1e008, 0x1e018, 0x1e01b, 0x1e021, 0x1e023, 0x1e024, 0x1e026, 0x1e02a, 0x1e08f, 0x1e08f,
  0x1e130, 0x1e136, 0x1e2ae, 0x1e2ae, 0x1e2ec, 0x1e2ef, 0x1e4ec, 0x1e4ef, 0x1e5ee, 0x1e5ef, 0x1e6e3,
  0x1e6e3, 0x1e6e6, 0x1e6e6, 0x1e6ee, 0x1e6ef, 0x1e6f5, 0x1e6f5, 0x1e8d0, 0x1e8d6, 0x1e944, 0x1e94a,
  0x1f3fb, 0x1f3ff, 0xe0020, 0xe007f, 0xe0100, 0xe01ef,
];

function isGraphemeExtend(codePoint: number): boolean {
  let low = 0;
  let high = GRAPHEME_EXTEND_RANGES.length / 2 - 1;
  while (low <= high) {
    const middle = (low + high) >>> 1;
    const start = GRAPHEME_EXTEND_RANGES[middle * 2];
    const end = GRAPHEME_EXTEND_RANGES[middle * 2 + 1];
    if (start === undefined || end === undefined) {
      return false;
    }
    if (codePoint < start) {
      high = middle - 1;
    } else if (codePoint > end) {
      low = middle + 1;
    } else {
      return true;
    }
  }
  return false;
}

function isRegionalIndicator(codePoint: number): boolean {
  return codePoint >= REGIONAL_INDICATOR_FIRST && codePoint <= REGIONAL_INDICATOR_LAST;
}

function isExtendedPictographic(codePoint: number): boolean {
  return (
    (codePoint >= 0x1f000 && codePoint <= 0x1faff) ||
    (codePoint >= 0x2300 && codePoint <= 0x23ff) ||
    (codePoint >= 0x2600 && codePoint <= 0x27bf) ||
    (codePoint >= 0x2b00 && codePoint <= 0x2bff)
  );
}

let cachedGraphemeSegmenter: Intl.Segmenter | undefined;

/**
 * A reusable grapheme segmenter when the runtime provides one. A missing one
 * is not remembered: Hermes installs its polyfill after startup, so the next
 * truncation must read the segmenter that is present then.
 */
function graphemeSegmenter(): Intl.Segmenter | null {
  if (cachedGraphemeSegmenter) {
    return cachedGraphemeSegmenter;
  }
  const Segmenter = (Intl as { Segmenter?: typeof Intl.Segmenter }).Segmenter;
  if (!Segmenter) {
    return null;
  }
  cachedGraphemeSegmenter = new Segmenter(undefined, { granularity: 'grapheme' });
  return cachedGraphemeSegmenter;
}

/**
 * Fallback cut for runtimes without `Intl.Segmenter`: walk the code points up
 * to the cut and remember the last grapheme boundary, covering combining and
 * spacing marks, emoji modifiers, ZWJ sequences, regional-indicator flags,
 * and lone or paired surrogates.
 */
function fallbackPrefixOnGraphemeBoundary(value: string, maxCodeUnits: number): string {
  let end = 0;
  let index = 0;
  let previousWasZwj = false;
  let clusterHasPictographic = false;
  let regionalIndicatorRun = 0;
  while (index < value.length && index <= maxCodeUnits) {
    const unit = value.charCodeAt(index);
    const nextUnit = index + 1 < value.length ? value.charCodeAt(index + 1) : 0;
    const isPair = isHighSurrogate(unit) && nextUnit >= 0xdc00 && nextUnit <= 0xdfff;
    const codePoint = isPair ? (unit - 0xd800) * 0x400 + (nextUnit - 0xdc00) + 0x10000 : unit;
    const isExtend = isGraphemeExtend(codePoint);
    const isZwj = codePoint === ZERO_WIDTH_JOINER;
    const isRegional = isRegionalIndicator(codePoint);
    const isPictographic = isExtendedPictographic(codePoint);

    let breaksBefore = index === 0;
    if (index > 0) {
      if (isExtend || isZwj) {
        breaksBefore = false;
      } else if (previousWasZwj && clusterHasPictographic && isPictographic) {
        breaksBefore = false;
      } else if (isRegional && regionalIndicatorRun % 2 === 1) {
        breaksBefore = false;
      } else {
        breaksBefore = true;
      }
    }

    if (breaksBefore) {
      end = index;
      regionalIndicatorRun = 0;
      clusterHasPictographic = isPictographic;
    } else if (isPictographic) {
      clusterHasPictographic = true;
    }

    if (isRegional) {
      regionalIndicatorRun += 1;
    } else if (!isExtend && !isZwj) {
      regionalIndicatorRun = 0;
    }
    previousWasZwj = isZwj;
    index += isPair ? 2 : 1;
  }
  return value.slice(0, end);
}

/**
 * The longest prefix of `value` at most `maxCodeUnits` UTF-16 code units long
 * that ends on a grapheme cluster boundary. Only a bounded probe around the cut
 * is segmented, so a multi-megabyte message never pays to segment its length.
 */
function prefixOnGraphemeBoundary(value: string, maxCodeUnits: number): string {
  if (value.length <= maxCodeUnits) {
    return value;
  }
  const segmenter = graphemeSegmenter();
  if (segmenter) {
    const probeEnd = Math.min(value.length, maxCodeUnits + GRAPHEME_PROBE_EXTRA_UNITS);
    const probe = value.slice(0, probeEnd);
    const truncated = probeEnd < value.length;
    let end = 0;
    for (const { index, segment } of segmenter.segment(probe)) {
      const next = index + segment.length;
      // A segment touching the probe's cut edge may continue past the probe;
      // it is not a trusted cluster boundary of the whole value.
      if (truncated && next === probe.length) {
        break;
      }
      if (next > maxCodeUnits) {
        break;
      }
      end = next;
    }
    return value.slice(0, end);
  }

  return fallbackPrefixOnGraphemeBoundary(value, maxCodeUnits);
}

function truncateDiagnosticMessage(message: string): string {
  if (message.length <= MAX_DIAGNOSTIC_MESSAGE_LENGTH) {
    return message;
  }
  return `${prefixOnGraphemeBoundary(message, MAX_DIAGNOSTIC_MESSAGE_LENGTH)}\u2026`;
}

function readRangeStart(value: unknown): { line: number; character: number } | undefined {
  if (!isPlainRecord(value)) {
    return undefined;
  }
  const line = hasOwn(value, 'line') ? value['line'] : undefined;
  const character = hasOwn(value, 'character') ? value['character'] : undefined;
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- decoded JSON coordinates need runtime number checks
  if (typeof line !== 'number' || typeof character !== 'number') {
    return undefined;
  }
  if (!Number.isInteger(line) || !Number.isInteger(character) || line < 0 || character < 0) {
    return undefined;
  }
  return { line, character };
}

function readRange(value: unknown): ToolDiagnostic['range'] {
  if (!isPlainRecord(value)) {
    return undefined;
  }
  const startValue = hasOwn(value, 'start') ? value['start'] : undefined;
  const start = readRangeStart(startValue);
  return start ? { start } : undefined;
}

function readDiagnosticEntry(entry: unknown): ToolDiagnostic | undefined {
  if (!isPlainRecord(entry)) {
    return undefined;
  }
  const severity = hasOwn(entry, 'severity') ? entry['severity'] : undefined;
  if (severity !== 1) {
    return undefined;
  }
  const rawMessage = hasOwn(entry, 'message') ? entry['message'] : undefined;
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- decoded JSON message field needs a runtime string check
  if (typeof rawMessage !== 'string') {
    return undefined;
  }
  const message = rawMessage.trim();
  if (message.length === 0) {
    return undefined;
  }
  return {
    severity: 1,
    message: truncateDiagnosticMessage(message),
    range: readRange(hasOwn(entry, 'range') ? entry['range'] : undefined),
  };
}

/**
 * Pure projection of the file diagnostics attached to Edit and Write tool
 * metadata: plain records only, prototype-safe exact-then-normalized file path
 * lookup, strict severity-1 errors, bounded count, and grapheme-safe message
 * truncation.
 */
export function readToolDiagnostics(
  value: unknown,
  filePath: string | undefined
): ToolDiagnostic[] {
  if (!isPlainRecord(value) || !filePath) {
    return [];
  }
  const normalizedPath = filePath.replaceAll('\\', '/');
  const direct = hasOwn(value, filePath) ? value[filePath] : undefined;
  const fallback = hasOwn(value, normalizedPath) ? value[normalizedPath] : undefined;
  const entries = direct ?? fallback;
  if (!Array.isArray(entries)) {
    return [];
  }

  const diagnostics: ToolDiagnostic[] = [];
  for (const entry of entries) {
    if (diagnostics.length >= MAX_DIAGNOSTICS) {
      break;
    }
    const diagnostic = readDiagnosticEntry(entry);
    if (diagnostic) {
      diagnostics.push(diagnostic);
    }
  }
  return diagnostics;
}

function isUsableFilePath(path: unknown): path is string {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- decoded JSON path field needs a runtime string check
  return typeof path === 'string' && path.trim().length > 0 && cloudAgentFileLabel(path) !== '.';
}

function readMetadataRecord(part: ToolPartTarget): Record<string, unknown> | undefined {
  if (part.state.status === 'pending') {
    return undefined;
  }
  return isPlainRecord(part.state.metadata) ? part.state.metadata : undefined;
}

function readFilediffFile(metadata: Record<string, unknown> | undefined): string | undefined {
  if (!metadata) {
    return undefined;
  }
  const filediffValue = hasOwn(metadata, 'filediff') ? metadata['filediff'] : undefined;
  if (!isPlainRecord(filediffValue)) {
    return undefined;
  }
  const file = hasOwn(filediffValue, 'file') ? filediffValue['file'] : undefined;
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- decoded JSON file field needs a runtime string check
  return typeof file === 'string' && file.trim().length > 0 ? file : undefined;
}

function readInputFilePath(part: ToolPartTarget): unknown {
  const input = part.state.input;
  if (!isPlainRecord(input)) {
    return undefined;
  }
  return hasOwn(input, 'filePath') ? input['filePath'] : undefined;
}

function resolveTarget(part: ToolPartTarget): {
  metadata: Record<string, unknown> | undefined;
  filePath: string | undefined;
} {
  const metadata = readMetadataRecord(part);
  const filediffFile = readFilediffFile(metadata);
  const inputFilePath = readInputFilePath(part);
  const filePath =
    [filediffFile, inputFilePath].find(path => isUsableFilePath(path)) ?? filediffFile;
  return { metadata, filePath };
}

/**
 * Resolve the target file path of an Edit/Write tool part. Pending parts ignore
 * state metadata; otherwise a non-empty, non-dot `filediff.file` takes
 * precedence over `input.filePath`, with `filediff.file` as the final fallback.
 */
export function resolveFileToolTarget(part: ToolPartTarget): string | undefined {
  return resolveTarget(part).filePath;
}

/**
 * Resolve the target file path and diagnostics from a tool part. Returns no
 * diagnostics for pending parts, and otherwise combines `resolveFileToolTarget`
 * with `readToolDiagnostics` so every surface agrees on both path and result.
 */
export function readToolPartDiagnostics(part: ToolPartTarget): ToolDiagnostic[] {
  if (part.state.status === 'pending') {
    return [];
  }
  const { metadata, filePath } = resolveTarget(part);
  const diagnostics =
    metadata && hasOwn(metadata, 'diagnostics') ? metadata['diagnostics'] : undefined;
  return readToolDiagnostics(diagnostics, filePath);
}
