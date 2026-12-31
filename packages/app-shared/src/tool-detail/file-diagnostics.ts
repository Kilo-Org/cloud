import { cloudAgentFileLabel } from '../cloud-agent';
import type { ToolPart } from '../opencode';

const MAX_DIAGNOSTICS = 3;
const MAX_DIAGNOSTIC_MESSAGE_LENGTH = 400;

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

function truncateMessage(message: string): string {
  if (message.length <= MAX_DIAGNOSTIC_MESSAGE_LENGTH) return message;
  if (typeof Intl.Segmenter === 'function') {
    const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
    let text = '';
    let count = 0;
    for (const { segment } of segmenter.segment(message)) {
      if (count === MAX_DIAGNOSTIC_MESSAGE_LENGTH) return `${text}…`;
      text += segment;
      count++;
    }
    return message;
  }
  const characters = Array.from(message);
  return characters.length > MAX_DIAGNOSTIC_MESSAGE_LENGTH
    ? `${characters.slice(0, MAX_DIAGNOSTIC_MESSAGE_LENGTH).join('')}…`
    : message;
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
