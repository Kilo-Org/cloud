import { jsonEscapedStringUtf8ByteLength } from '@kilocode/session-ingest-contracts';
import { SessionItemSchema, type SessionDataItem } from '../types/session-sync';
import { MAX_SINGLE_ITEM_BYTES } from '../util/ingest-limits';
import { createItemExtractor } from './item-extractor';

type DataArrayState = 'present' | 'missing' | 'wrong_type';

export type IngestPayloadValidationResult =
  | {
      ok: true;
      items: SessionDataItem[];
      dataArray: DataArrayState;
      uniqueDataArray: boolean;
      validItemCount: number;
      skippedItemCount: number;
      /** Item types and reasons behind `skippedItemCount`, for logs. */
      skippedItemTypes: string[];
      skippedItemReasons: string[];
      totalValidItemBytes: number;
      maxValidItemBytes: number;
    }
  | { ok: false; error: 'malformed_json' };

/** Bound the diagnostic values: a producer must not be able to inflate a log line. */
const MAX_SKIPPED_DIAGNOSTICS = 8;

/**
 * Item types the schema accepts. Derived from the union so a new member needs no
 * second list here, and a producer-supplied string that only looks like a type
 * (for example a user or session value) is never copied into telemetry.
 */
const SESSION_ITEM_TYPES: ReadonlySet<string> = new Set(
  SessionItemSchema.options.map(option => option.shape.type.value)
);

function skippedItemType(rawItem: Record<string, unknown>): string {
  const type = rawItem['type'];
  return typeof type === 'string' && SESSION_ITEM_TYPES.has(type) ? type : 'unknown';
}

/**
 * Zod issue codes are a closed vocabulary that describes the failed rule, never
 * the received value. Anything outside the shape is reported as `unknown`.
 */
const ISSUE_CODE_PATTERN = /^[a-z][a-z_]{0,39}$/;

function skippedIssueReason(issue: { code: string }): string {
  return ISSUE_CODE_PATTERN.test(issue.code) ? issue.code : 'unknown';
}

function boundedDiagnostics(values: Set<string>): string[] {
  return Array.from(values).sort().slice(0, MAX_SKIPPED_DIAGNOSTICS);
}

/** UTF-8 byte length of `JSON.stringify(value)` for a string, including quotes. */
function serializedJsonStringUtf8ByteLength(value: string): number {
  return jsonEscapedStringUtf8ByteLength(value) + 2;
}

/**
 * UTF-8 byte length of `JSON.stringify(value)` without allocating the
 * intermediate JSON string or UTF-8 buffer.
 */
function serializedJsonUtf8ByteLength(value: unknown): number {
  if (value === null) return 4;
  if (typeof value === 'string') return serializedJsonStringUtf8ByteLength(value);
  if (typeof value === 'number') return Number.isFinite(value) ? String(value).length : 4;
  if (typeof value === 'boolean') return value ? 4 : 5;
  if (typeof value !== 'object') return 0;

  if (Array.isArray(value)) {
    let bytes = 2;
    for (let i = 0; i < value.length; i += 1) {
      if (i > 0) bytes += 1;
      const element: unknown = value[i];
      const elementType = typeof element;
      if (element === undefined || elementType === 'function' || elementType === 'symbol') {
        bytes += 4;
      } else {
        bytes += serializedJsonUtf8ByteLength(element);
      }
    }
    return bytes;
  }

  let bytes = 2;
  let first = true;
  for (const key of Object.keys(value)) {
    const entry = (value as Record<string, unknown>)[key];
    const entryType = typeof entry;
    if (entry === undefined || entryType === 'function' || entryType === 'symbol') continue;
    if (!first) bytes += 1;
    first = false;
    bytes += serializedJsonStringUtf8ByteLength(key) + 1 + serializedJsonUtf8ByteLength(entry);
  }
  return bytes;
}

export function validateAndParseIngestPayload(bytes: Uint8Array): IngestPayloadValidationResult {
  const extractor = createItemExtractor('buffered-ingest-validation', {
    logErrors: false,
    logOversizedItems: false,
    validateStructure: true,
  });
  extractor.tokenizer.write(bytes);
  extractor.tokenizer.end();

  if (extractor.getParseError() || !extractor.isComplete()) {
    return { ok: false, error: 'malformed_json' };
  }

  const items: SessionDataItem[] = [];
  let skippedItemCount = extractor.getSkippedItemCount();
  let totalValidItemBytes = 0;
  let maxValidItemBytes = 0;
  const skippedItemTypes = new Set<string>();
  const skippedItemReasons = new Set<string>();

  const oversizedItemCount = extractor.getOversizedItemCount();
  if (oversizedItemCount > 0) {
    skippedItemTypes.add('oversized_item');
    skippedItemReasons.add('oversized_item');
  }
  if (skippedItemCount - oversizedItemCount > 0) {
    skippedItemTypes.add('non_object_item');
    skippedItemReasons.add('non_object_item');
  }

  for (const rawItem of extractor.pending) {
    const parsed = SessionItemSchema.safeParse(rawItem);
    if (!parsed.success) {
      skippedItemCount += 1;
      skippedItemTypes.add(skippedItemType(rawItem));
      const issue = parsed.error.issues[0];
      if (issue !== undefined) {
        skippedItemReasons.add(skippedIssueReason(issue));
      }
      continue;
    }

    const itemBytes = serializedJsonUtf8ByteLength(parsed.data.data);
    items.push(parsed.data);
    totalValidItemBytes += itemBytes;
    maxValidItemBytes = Math.max(maxValidItemBytes, itemBytes);
  }

  return {
    ok: true,
    items,
    dataArray: extractor.getDataArray(),
    uniqueDataArray: extractor.hasUniqueDataArray(),
    validItemCount: items.length,
    skippedItemCount,
    skippedItemTypes: boundedDiagnostics(skippedItemTypes),
    skippedItemReasons: boundedDiagnostics(skippedItemReasons),
    totalValidItemBytes,
    maxValidItemBytes:
      extractor.getOversizedItemCount() > 0 ? MAX_SINGLE_ITEM_BYTES + 1 : maxValidItemBytes,
  };
}
