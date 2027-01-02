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

function isCombiningMark(codePoint: number): boolean {
  if (
    (codePoint >= 0x0300 && codePoint <= 0x036f) ||
    (codePoint >= 0x1ab0 && codePoint <= 0x1aff) ||
    (codePoint >= 0x1dc0 && codePoint <= 0x1dff) ||
    (codePoint >= 0x20d0 && codePoint <= 0x20ff) ||
    (codePoint >= 0xfe20 && codePoint <= 0xfe2f) ||
    (codePoint >= 0xfe00 && codePoint <= 0xfe0f) ||
    (codePoint >= 0xe0100 && codePoint <= 0xe01ef)
  ) {
    return true;
  }
  return false;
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
  const Segmenter = (Intl as { Segmenter?: typeof Intl.Segmenter }).Segmenter;
  if (Segmenter) {
    const probeEnd = Math.min(value.length, maxCodeUnits + GRAPHEME_PROBE_EXTRA_UNITS);
    const probe = value.slice(0, probeEnd);
    const truncated = probeEnd < value.length;
    const segmenter = new Segmenter(undefined, { granularity: 'grapheme' });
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

  let end = maxCodeUnits;
  if (end > 0 && isHighSurrogate(value.charCodeAt(end - 1))) {
    end -= 1;
  }
  while (end > 0) {
    const unit = value.charCodeAt(end - 1);
    let codePoint = unit;
    let units = 1;
    if (unit >= 0xdc00 && unit <= 0xdfff && end >= 2) {
      codePoint = value.codePointAt(end - 2) ?? unit;
      units = 2;
    }
    if (isCombiningMark(codePoint)) {
      end -= units;
      continue;
    }
    const previous = end - units > 0 ? value.codePointAt(end - units - 1) : undefined;
    if (previous === 0x200d) {
      end -= units;
      continue;
    }
    break;
  }
  return value.slice(0, end);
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
  return readToolDiagnostics(metadata?.['diagnostics'], filePath);
}
