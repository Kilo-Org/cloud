/**
 * Runtime-neutral wire contract for the user data export queue and download requests.
 *
 * This is the single source of truth shared by the Worker Zod schemas, the scheduled
 * outbox dispatcher, the database schema/outbox SQL, and the web worker client. It is
 * distinct from `EXPORT_FILE_SCHEMA_VERSION`, which versions the exported file's format.
 *
 * Raising the message version fails validation for every in-flight message, so it
 * changes only when the message shape does.
 */
export const EXPORT_MESSAGE_SCHEMA_VERSION = 1;

export const EXPORT_MESSAGE_OPERATION = 'generate' as const;

export type ExportMessageOperation = typeof EXPORT_MESSAGE_OPERATION;
