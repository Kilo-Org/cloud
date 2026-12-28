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
import * as z from 'zod';

export const EXPORT_MESSAGE_SCHEMA_VERSION = 1;

export const EXPORT_MESSAGE_OPERATION = 'generate' as const;

export type ExportMessageOperation = typeof EXPORT_MESSAGE_OPERATION;

export const ExportQueueMessageSchema = z
  .object({
    version: z.literal(EXPORT_MESSAGE_SCHEMA_VERSION),
    operation: z.literal(EXPORT_MESSAGE_OPERATION),
    exportId: z.string().uuid(),
    generation: z.number().int().nonnegative(),
  })
  .strict();

export type ExportQueueMessage = z.infer<typeof ExportQueueMessageSchema>;

export const AdmitExportSchema = ExportQueueMessageSchema;

export const DownloadRequestSchema = z
  .object({
    version: z.literal(EXPORT_MESSAGE_SCHEMA_VERSION),
    exportId: z.string().uuid(),
  })
  .strict();

export type DownloadRequest = z.infer<typeof DownloadRequestSchema>;

export const DownloadResponseSchema = z.object({
  downloadUrl: z.string().url().startsWith('https://'),
  expiresAt: z.string().datetime(),
});

export type DownloadResponse = z.infer<typeof DownloadResponseSchema>;
