import { cloudAgentFileLabel } from '../cloud-agent';
import type { ToolPart } from '../opencode';

export const MAX_TOOL_DIAGNOSTICS = 3;
export const MAX_TOOL_DIAGNOSTIC_MESSAGE_LENGTH = 400;

export type ToolDiagnostic = {
  severity: 1;
  message: string;
  range?: { start: { line: number; character: number } };
};

export type ToolFilePartContext = {
  metadata: Record<string, unknown> | undefined;
  filePath: string | undefined;
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- tool metadata arrives as decoded JSON; plain-record shape cannot be established statically
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function readRangeStart(value: unknown): { line: number; character: number } | undefined {
  if (!isPlainRecord(value)) {
    return undefined;
  }
  const line = value['line'];
  const character = value['character'];
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- decoded JSON coordinates need runtime number checks
  if (typeof line !== 'number' || typeof character !== 'number') {
    return undefined;
  }
  if (!Number.isInteger(line) || !Number.isInteger(character) || line < 0 || character < 0) {
    return undefined;
  }
  return { line, character };
}

function truncateDiagnosticMessage(message: string, maxLength: number): string {
  const head = message.slice(0, maxLength);
  const last = head.charCodeAt(head.length - 1);
  // Step back when the cut lands between a high and low surrogate pair.
  return last >= 0xd800 && last <= 0xdbff ? head.slice(0, -1) : head;
}

function readRange(value: unknown): ToolDiagnostic['range'] {
  if (!isPlainRecord(value)) {
    return undefined;
  }
  const start = readRangeStart(value['start']);
  return start ? { start } : undefined;
}

function readDiagnosticEntry(entry: unknown): ToolDiagnostic | undefined {
  if (!isPlainRecord(entry) || entry['severity'] !== 1) {
    return undefined;
  }
  const rawMessage = entry['message'];
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- decoded JSON message field needs a runtime string check
  if (typeof rawMessage !== 'string') {
    return undefined;
  }
  const message = rawMessage.trim();
  if (message.length === 0) {
    return undefined;
  }
  const diagnostic: ToolDiagnostic = {
    severity: 1,
    message:
      message.length > MAX_TOOL_DIAGNOSTIC_MESSAGE_LENGTH
        ? `${truncateDiagnosticMessage(message, MAX_TOOL_DIAGNOSTIC_MESSAGE_LENGTH)}…`
        : message,
  };
  const range = readRange(entry['range']);
  if (range) {
    diagnostic.range = range;
  }
  return diagnostic;
}

/**
 * Pure projection of the file diagnostics attached to Edit and Write tool
 * metadata: plain records only, prototype-safe exact-then-normalized path
 * lookup, strict severity-1 errors, bounded count, and code-unit truncated
 * messages shared across web and mobile.
 */
export function readToolDiagnostics(
  value: unknown,
  filePath: string | undefined
): ToolDiagnostic[] {
  if (!isPlainRecord(value) || !filePath) {
    return [];
  }
  const normalizedPath = filePath.replaceAll('\\', '/');
  const direct = Object.hasOwn(value, filePath) ? value[filePath] : undefined;
  const fallback = Object.hasOwn(value, normalizedPath) ? value[normalizedPath] : undefined;
  const entries = direct ?? fallback;
  if (!Array.isArray(entries)) {
    return [];
  }

  const diagnostics: ToolDiagnostic[] = [];
  for (const entry of entries) {
    if (diagnostics.length >= MAX_TOOL_DIAGNOSTICS) {
      break;
    }
    const diagnostic = readDiagnosticEntry(entry);
    if (diagnostic) {
      diagnostics.push(diagnostic);
    }
  }
  return diagnostics;
}

function readFilediffFile(metadata: Record<string, unknown> | undefined): string | undefined {
  if (!metadata) {
    return undefined;
  }
  const filediff = metadata['filediff'];
  if (!isPlainRecord(filediff)) {
    return undefined;
  }
  const file = filediff['file'];
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- decoded JSON file field needs a runtime string check
  return typeof file === 'string' && file.trim().length > 0 ? file : undefined;
}

function isUsableFilePath(path: unknown): path is string {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- decoded JSON path field needs a runtime string check
  return typeof path === 'string' && path.trim().length > 0 && cloudAgentFileLabel(path) !== '.';
}

function readMetadataRecord(value: unknown): Record<string, unknown> | undefined {
  return isPlainRecord(value) ? value : undefined;
}

function readToolPartInput(part: ToolPart): Record<string, unknown> {
  const { input } = part.state;
  return isPlainRecord(input) ? input : {};
}

/**
 * Resolve the target file path and raw metadata from an Edit/Write tool part.
 * Pending parts ignore state metadata while still resolving input.filePath, and
 * a usable `filediff.file` takes precedence over `input.filePath`, falling back
 * to `filediff.file`.
 */
export function readFileToolPartContext(part: ToolPart): ToolFilePartContext {
  const metadata =
    part.state.status === 'pending' ? undefined : readMetadataRecord(part.state.metadata);
  const filediffFile = readFilediffFile(metadata);
  const inputFilePath = readToolPartInput(part)['filePath'];
  const filePath =
    [filediffFile, inputFilePath].find((path): path is string => isUsableFilePath(path)) ??
    filediffFile;
  return { metadata, filePath };
}

/** File diagnostics for an Edit/Write tool part, using the shared target path. */
export function readToolPartDiagnostics(part: ToolPart): ToolDiagnostic[] {
  const { metadata, filePath } = readFileToolPartContext(part);
  return readToolDiagnostics(metadata?.['diagnostics'], filePath);
}
