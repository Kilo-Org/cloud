import * as z from 'zod';
import {
  EXPORT_MESSAGE_OPERATION,
  EXPORT_MESSAGE_SCHEMA_VERSION,
} from '@kilocode/db/user-data-export-file';

/**
 * The queue and download message contract, not the export file's format.
 *
 * Pinned with `z.literal` below, so raising it makes every in-flight message fail
 * validation and be acknowledged and dropped by `consumeExportBatch` (`export_queue_message_invalid`),
 * not dead-lettered. It changes only when the message shape does.
 */
export const EXPORT_SCHEMA_VERSION = EXPORT_MESSAGE_SCHEMA_VERSION;

/**
 * Re-exported from `@kilocode/db` so the Worker and the web router cannot disagree about
 * the format of a file one writes and the other records. See that module for what the
 * versions mean and why this one is safe to raise while `EXPORT_SCHEMA_VERSION` is not.
 */
export { EXPORT_FILE_SCHEMA_VERSION } from '@kilocode/db/user-data-export-file';
export { EXPORT_MESSAGE_OPERATION };

export const ExportQueueMessageSchema = z
  .object({
    version: z.literal(EXPORT_SCHEMA_VERSION),
    operation: z.literal(EXPORT_MESSAGE_OPERATION),
    exportId: z.string().uuid(),
    generation: z.number().int().nonnegative(),
  })
  .strict();

export type ExportQueueMessage = z.infer<typeof ExportQueueMessageSchema>;

export const AdmitExportSchema = ExportQueueMessageSchema;

export const DownloadRequestSchema = z
  .object({
    version: z.literal(EXPORT_SCHEMA_VERSION),
    exportId: z.string().uuid(),
  })
  .strict();

/**
 * Ordinal cursor for the warehouse sources, which have no `created_at` column.
 * Values are the cursor columns in ORDER BY order, always as strings so bigint
 * journal positions survive JSON without losing precision.
 */
export type KeyCursor = { key: string[] };

export type ExportCursor = KeyCursor;

/**
 * Cursor values for a warehouse query's bind parameters, or nulls for a first page.
 *
 * A cursor of the wrong arity restarts the source rather than paging from a position
 * that cannot be interpreted. That can repeat rows already written to the file, which is
 * acceptable; paging from a misread position could skip the user's data, which is not.
 */
export function keyCursorValues(cursor: ExportCursor | null, arity: number): (string | null)[] {
  if (!cursor || cursor.key.length !== arity) {
    return new Array<string | null>(arity).fill(null);
  }
  return cursor.key;
}
