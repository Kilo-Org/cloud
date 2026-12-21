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

  const encoder = new TextEncoder();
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

    const itemBytes = encoder.encode(JSON.stringify(parsed.data.data)).byteLength;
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
