import { cloudAgentFileLabel } from '../cloud-agent';
import type { ToolPart } from '../opencode';

const MAX_DIAGNOSTICS = 3;
const MAX_DIAGNOSTIC_MESSAGE_LENGTH = 400;
/**
 * How many code units a probe reads before segmenting, and how many code units
 * one user-perceived character may span before the probe stops growing. The
 * segmenter polyfill on mobile copies the rest of its input per segment, so the
 * input is always bounded before it reaches `segment`.
 */
const PROBE_STEP = 256;
const MAX_CLUSTER_CODE_UNITS = 64;
const MAX_SEGMENT_INPUT_CODE_UNITS = Math.max(
  PROBE_STEP,
  MAX_DIAGNOSTIC_MESSAGE_LENGTH * MAX_CLUSTER_CODE_UNITS
);
const COMBINING_MARK = /^\p{M}$/u;
const VARIATION_SELECTOR = /^[\uFE00-\uFE0F\u{E0100}-\u{E01EF}]$/u;
const REGIONAL_INDICATOR = /^[\u{1F1E6}-\u{1F1FF}]$/u;
const EMOJI_MODIFIER = /^[\u{1F3FB}-\u{1F3FF}]$/u;

export type ToolDiagnostic = {
  severity: 1;
  message: string;
  range?: { start: { line: number; character: number } };
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function readRangeStart(value: unknown): { line: number; character: number } | undefined {
  if (!isPlainRecord(value)) return undefined;
  const { line, character } = value;
  if (typeof line !== 'number' || typeof character !== 'number') return undefined;
  if (!Number.isInteger(line) || !Number.isInteger(character) || line < 0 || character < 0) {
    return undefined;
  }
  return { line, character };
}

function readRange(value: unknown): ToolDiagnostic['range'] {
  if (!isPlainRecord(value)) return undefined;
  const start = readRangeStart(value['start']);
  return start ? { start } : undefined;
}

function boundedGraphemes(
  message: string,
  count: number,
  segmenter: Intl.Segmenter
): { text: string; more: boolean } {
  const limit = Math.min(message.length, MAX_SEGMENT_INPUT_CODE_UNITS);
  let probe = Math.min(limit, Math.max(PROBE_STEP, count * 2));
  for (;;) {
    const truncated = probe < message.length;
    let text = '';
    let seen = 0;
    let index = 0;
    for (const { segment } of segmenter.segment(message.slice(0, probe))) {
      const next = index + segment.length;
      // A segment ending at a truncated probe's edge may have been cut by the
      // probe itself, so it is not a whole character of the message.
      if (truncated && next === probe) break;
      index = next;
      if (seen === count) return { text, more: true };
      text += segment;
      seen += 1;
    }
    if (!truncated) return { text, more: false };
    if (probe === limit) return { text, more: true };
    probe = Math.min(limit, probe * 4);
  }
}

function startsNewCluster(current: string, next: string): boolean {
  if (current.length === 0) return true;
  if (current.endsWith('\u200D')) return false;
  if (next === '\u200D' || COMBINING_MARK.test(next) || VARIATION_SELECTOR.test(next)) {
    return false;
  }
  if (EMOJI_MODIFIER.test(next)) return false;
  if (REGIONAL_INDICATOR.test(next)) {
    let indicators = 0;
    for (const character of current) {
      if (REGIONAL_INDICATOR.test(character)) indicators += 1;
    }
    return indicators % 2 === 0;
  }
  return true;
}

function fallbackGraphemes(message: string, count: number): { text: string; more: boolean } {
  const limit = Math.min(message.length, MAX_SEGMENT_INPUT_CODE_UNITS);
  const truncated = limit < message.length;
  const clusters: string[] = [];
  let current = '';
  for (const character of message.slice(0, limit)) {
    if (startsNewCluster(current, character)) {
      if (current.length > 0) {
        if (clusters.length === count) return { text: clusters.join(''), more: true };
        clusters.push(current);
      }
      current = character;
    } else {
      current += character;
    }
  }
  // A cluster cut by the probe's edge is not known to be whole, so drop it.
  if (!truncated && current.length > 0) {
    if (clusters.length === count) return { text: clusters.join(''), more: true };
    clusters.push(current);
  }
  if (truncated) return { text: clusters.join(''), more: true };
  return { text: clusters.join(''), more: false };
}

function truncateMessage(message: string): string {
  if (message.length <= MAX_DIAGNOSTIC_MESSAGE_LENGTH) return message;
  const head =
    typeof Intl.Segmenter === 'function'
      ? boundedGraphemes(
          message,
          MAX_DIAGNOSTIC_MESSAGE_LENGTH,
          new Intl.Segmenter(undefined, { granularity: 'grapheme' })
        )
      : fallbackGraphemes(message, MAX_DIAGNOSTIC_MESSAGE_LENGTH);
  return head.more ? `${head.text}…` : message;
}

function readDiagnosticEntry(entry: unknown): ToolDiagnostic | undefined {
  if (!isPlainRecord(entry) || entry['severity'] !== 1) return undefined;
  const rawMessage = entry['message'];
  if (typeof rawMessage !== 'string') return undefined;
  const message = rawMessage.trim();
  if (message.length === 0) return undefined;
  const diagnostic: ToolDiagnostic = {
    severity: 1,
    message: truncateMessage(message),
  };
  const range = readRange(entry['range']);
  if (range) diagnostic.range = range;
  return diagnostic;
}

/**
 * Pure projection of the file diagnostics attached to Edit and Write tool
 * metadata: plain records only, prototype-safe exact-then-normalized file path
 * lookup, strict severity-1 errors, bounded count, and truncated messages.
 */
export function readToolDiagnostics(
  value: unknown,
  filePath: string | undefined
): ToolDiagnostic[] {
  if (!isPlainRecord(value) || !filePath) return [];
  const normalizedPath = filePath.replaceAll('\\', '/');
  const direct = Object.hasOwn(value, filePath) ? value[filePath] : undefined;
  const fallback = Object.hasOwn(value, normalizedPath) ? value[normalizedPath] : undefined;
  const entries = direct ?? fallback;
  if (!Array.isArray(entries)) return [];

  const diagnostics: ToolDiagnostic[] = [];
  for (const entry of entries) {
    if (diagnostics.length >= MAX_DIAGNOSTICS) break;
    const diagnostic = readDiagnosticEntry(entry);
    if (diagnostic) diagnostics.push(diagnostic);
  }
  return diagnostics;
}

function readFilediffFile(metadata: unknown): string | undefined {
  if (!isPlainRecord(metadata)) return undefined;
  const filediff = metadata['filediff'];
  if (!isPlainRecord(filediff)) return undefined;
  const file = filediff['file'];
  return typeof file === 'string' && file.trim().length > 0 ? file : undefined;
}

function isUsableFilePath(path: unknown): path is string {
  return typeof path === 'string' && path.trim().length > 0 && cloudAgentFileLabel(path) !== '.';
}

/**
 * Resolve the Edit/Write target path: a non-empty, non-dot `filediff.file`
 * takes precedence over `input.filePath`, with `filediff.file` retained as the
 * fallback when neither path is usable.
 */
export function resolveToolFilePath(metadata: unknown, inputFilePath: unknown): string | undefined {
  const filediffFile = readFilediffFile(metadata);
  return (
    [filediffFile, inputFilePath].find((path): path is string => isUsableFilePath(path)) ??
    filediffFile
  );
}

function readInputFilePath(input: unknown): unknown {
  return isPlainRecord(input) ? input['filePath'] : undefined;
}

function readPartMetadata(part: Pick<ToolPart, 'state'>): unknown {
  return part.state.status === 'pending' ? undefined : part.state.metadata;
}

/** Resolve the target file path for an Edit or Write tool part. */
export function resolveToolPartFilePath(part: Pick<ToolPart, 'state'>): string | undefined {
  const metadata = readPartMetadata(part);
  return resolveToolFilePath(metadata, readInputFilePath(part.state.input));
}

/**
 * Resolve the target file path and diagnostics from a tool part: pending parts
 * ignore state metadata, and `filediff.file` takes precedence over
 * `input.filePath`.
 */
export function readToolPartDiagnostics(part: Pick<ToolPart, 'state'>): ToolDiagnostic[] {
  const metadata = readPartMetadata(part);
  const filePath = resolveToolFilePath(metadata, readInputFilePath(part.state.input));
  const diagnostics = isPlainRecord(metadata) ? metadata['diagnostics'] : undefined;
  return readToolDiagnostics(diagnostics, filePath);
}
