import { cloudAgentFileLabel } from '@kilocode/app-shared/cloud-agent';
import { type ToolPart } from '@kilocode/cloud-agent-sdk';
import { View } from 'react-native';

import { i18n } from '@/i18n';
import { Text } from '@/components/ui/text';
import { isolateLtrBidiText } from '@/lib/bidi';
import { LTR_TEXT_DIRECTION } from '@/lib/rtl-text';

import { truncateText } from '../tool-card-utils';
import { toolPartInput } from '../tool-part-input';

const MAX_DIAGNOSTICS = 3;
const MAX_DIAGNOSTIC_MESSAGE_LENGTH = 400;

type ToolDiagnostic = {
  severity: 1;
  message: string;
  range?: { start: { line: number; character: number } };
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- tool metadata arrives as decoded JSON; plain-record shape cannot be established statically
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function readRangeStart(value: unknown): { line: number; character: number } | undefined {
  if (!isPlainRecord(value)) {
    return undefined;
  }
  const line = value.line;
  const character = value.character;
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
  const start = readRangeStart(value.start);
  return start ? { start } : undefined;
}

function readDiagnosticEntry(entry: unknown): ToolDiagnostic | undefined {
  if (!isPlainRecord(entry) || entry.severity !== 1) {
    return undefined;
  }
  const rawMessage = entry.message;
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
    message: truncateText(message, MAX_DIAGNOSTIC_MESSAGE_LENGTH),
  };
  const range = readRange(entry.range);
  if (range) {
    diagnostic.range = range;
  }
  return diagnostic;
}

/**
 * Pure projection of the file diagnostics attached to Edit and Write tool
 * metadata. Mirrors the web `readToolDiagnostics` contract: plain records only,
 * prototype-safe exact-then-normalized file path lookup, strict severity-1
 * errors, bounded count, and truncated messages.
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

function readFilediffFile(metadata: Record<string, unknown> | undefined): string | undefined {
  if (!metadata) {
    return undefined;
  }
  const filediff = metadata.filediff;
  if (!isPlainRecord(filediff)) {
    return undefined;
  }
  const file = filediff.file;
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

/**
 * Resolve the target file path and diagnostics from a tool part, matching the
 * web Edit/Write cards: pending parts ignore state metadata, and a non-empty,
 * non-dot `filediff.file` takes precedence over `input.filePath`.
 */
export function readToolPartDiagnostics(part: ToolPart): ToolDiagnostic[] {
  const metadata =
    part.state.status === 'pending' ? undefined : readMetadataRecord(part.state.metadata);
  const filediffFile = readFilediffFile(metadata);
  const inputFilePath = toolPartInput(part).filePath;
  const filePath =
    [filediffFile, inputFilePath].find((path): path is string => isUsableFilePath(path)) ??
    filediffFile;
  return readToolDiagnostics(metadata?.diagnostics, filePath);
}

function diagnosticRangeLabel(range: NonNullable<ToolDiagnostic['range']>): string {
  return `[${range.start.line + 1}:${range.start.character + 1}]`;
}

/**
 * Compact list of severity-1 file diagnostics for the Edit and Write detail
 * sheets. Renders nothing when the part carries no valid diagnostics.
 */
export function ToolDiagnostics({ part }: Readonly<{ part: ToolPart }>) {
  const diagnostics = readToolPartDiagnostics(part);
  if (diagnostics.length === 0) {
    return null;
  }

  const diagnosticLines = diagnostics
    .map(diagnostic => {
      const range = diagnostic.range ? ` ${diagnosticRangeLabel(diagnostic.range)}` : '';
      return `${i18n.t('agentChat.partDetail.diagnosticError')}${range} ${diagnostic.message}`;
    })
    .join('\n');
  const accessibilityLabel = `${i18n.t('agentChat.partDetail.fileDiagnostics')}\n${diagnosticLines}`;

  return (
    <View accessible accessibilityLabel={accessibilityLabel} className="gap-1">
      {diagnostics.map((diagnostic, index) => (
        <Text key={index} className="text-xs text-muted-foreground">
          <Text className="text-xs text-destructive">
            {i18n.t('agentChat.partDetail.diagnosticError')}
          </Text>
          {diagnostic.range ? (
            <Text className="font-mono text-xs" style={LTR_TEXT_DIRECTION}>
              {` ${isolateLtrBidiText(diagnosticRangeLabel(diagnostic.range))}`}
            </Text>
          ) : null}{' '}
          <Text className="text-xs font-medium text-muted-foreground">
            {isolateLtrBidiText(diagnostic.message)}
          </Text>
        </Text>
      ))}
    </View>
  );
}
