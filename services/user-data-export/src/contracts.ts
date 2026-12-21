/**
 * The export wire contract lives in `@kilocode/db` so the Worker, web router, outbox
 * writer, and database schema cannot disagree about the queue and download payloads.
 * The file schema version is re-exported alongside it for existing Worker callers.
 */
export {
  AdmitExportSchema,
  DownloadRequestSchema,
  EXPORT_FILE_SCHEMA_VERSION,
  EXPORT_QUEUE_OPERATION,
  EXPORT_SCHEMA_VERSION,
  ExportQueueMessageSchema,
  type ExportQueueMessage,
  type ExportQueueOperation,
} from '@kilocode/db/user-data-export-file';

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
