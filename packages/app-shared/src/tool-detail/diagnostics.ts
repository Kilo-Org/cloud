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

function isGraphemeExtend(codePoint: number): boolean {
  return (
    (codePoint >= 0x0300 && codePoint <= 0x036f) ||
    (codePoint >= 0x0900 && codePoint <= 0x0903) ||
    (codePoint >= 0x093a && codePoint <= 0x094f) ||
    (codePoint >= 0x0951 && codePoint <= 0x0957) ||
    (codePoint >= 0x0962 && codePoint <= 0x0963) ||
    (codePoint >= 0x1ab0 && codePoint <= 0x1aff) ||
    (codePoint >= 0x1dc0 && codePoint <= 0x1dff) ||
    codePoint === 0x200c ||
    (codePoint >= 0x20d0 && codePoint <= 0x20ff) ||
    (codePoint >= 0xfe20 && codePoint <= 0xfe2f) ||
    (codePoint >= 0xfe00 && codePoint <= 0xfe0f) ||
    (codePoint >= 0xe0100 && codePoint <= 0xe01ef) ||
    (codePoint >= 0x1f3fb && codePoint <= 0x1f3ff)
  );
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
