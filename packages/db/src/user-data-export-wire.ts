import { z } from 'zod';

/**
 * The queue and download message contract, not the export file's format.
 *
 * Pinned with `z.literal` below, so raising it makes every in-flight message fail
 * validation and be acknowledged and dropped by `consumeExportBatch` (`export_queue_message_invalid`),
 * not dead-lettered. It changes only when the message shape does.
 */
export const EXPORT_SCHEMA_VERSION = 1;

/** The only outbox operation today, shared by every producer and consumer. */
export const EXPORT_QUEUE_OPERATION = 'generate' as const;

export type ExportQueueOperation = typeof EXPORT_QUEUE_OPERATION;

export const ExportQueueMessageSchema = z
  .object({
    version: z.literal(EXPORT_SCHEMA_VERSION),
    operation: z.literal(EXPORT_QUEUE_OPERATION),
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
