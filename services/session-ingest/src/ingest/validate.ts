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
 * UTF-8 byte length of `JSON.stringify(value)` for a plain JSON value, without
 * allocating the intermediate JSON string, UTF-8 buffer, or per-object key
 * arrays, and without recursing on the JS call stack. Validation only passes
 * values parsed from the request JSON.
 */
export function serializedJsonUtf8ByteLength(root: unknown): number {
  if (root === null) return 4;
  if (typeof root === 'string') return serializedJsonStringUtf8ByteLength(root);
  if (typeof root === 'number') return Number.isFinite(root) ? String(root).length : 4;
  if (typeof root === 'boolean') return root ? 4 : 5;
  if (typeof root !== 'object') return 0;

  let bytes = 0;
  const stack: object[] = [root];

  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined) break;

    if (Array.isArray(current)) {
      const length = current.length;
      bytes += length > 1 ? length + 1 : 2;
      for (let i = 0; i < length; i += 1) {
        const element: unknown = current[i];
        if (element === null) {
          bytes += 4;
        } else if (typeof element === 'string') {
          bytes += serializedJsonStringUtf8ByteLength(element);
        } else if (typeof element === 'number') {
          bytes += Number.isFinite(element) ? String(element).length : 4;
        } else if (typeof element === 'boolean') {
          bytes += element ? 4 : 5;
        } else if (typeof element === 'object') {
          stack.push(element);
        } else {
          bytes += 4;
        }
      }
      continue;
    }

    bytes += 2;
    let first = true;
    for (const key in current) {
      if (!Object.hasOwn(current, key)) continue;
      const entry = (current as Record<string, unknown>)[key];
      if (entry === undefined || typeof entry === 'function' || typeof entry === 'symbol') {
        continue;
      }
      if (!first) bytes += 1;
      first = false;
      bytes += serializedJsonStringUtf8ByteLength(key) + 1;
      if (entry === null) {
        bytes += 4;
      } else if (typeof entry === 'string') {
        bytes += serializedJsonStringUtf8ByteLength(entry);
      } else if (typeof entry === 'number') {
        bytes += Number.isFinite(entry) ? String(entry).length : 4;
      } else if (typeof entry === 'boolean') {
        bytes += entry ? 4 : 5;
      } else if (typeof entry === 'object') {
        stack.push(entry);
      }
    }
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

  const rawItemByteLengths = extractor.pendingItemByteLengths;
  const rawSpansAligned = rawItemByteLengths.length === extractor.pending.length;
  for (let index = 0; index < extractor.pending.length; index += 1) {
    const rawItem = extractor.pending[index];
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

    let itemBytes = rawSpansAligned ? rawItemByteLengths[index] : undefined;
    if (itemBytes === undefined) {
      itemBytes = serializedJsonUtf8ByteLength(parsed.data.data);
    }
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
