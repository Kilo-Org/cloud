import { z } from 'zod';

/**
 * Shared wire contract between `apps/web` (`POST /api/internal/operator/imp19-kms-backfill`)
 * and the three Worker backfill endpoints (`POST /internal/operator/kms-backfill` on
 * `git-token-service` / `cloud-agent-next` and `POST /api/platform/operator/kms-backfill` on
 * `kiloclaw`). Plaintext secrets never cross this boundary; responses carry only non-PII counts
 * and opaque pagination cursors.
 */

export const KmsBackfillModeSchema = z.enum(['dry-run', 'apply']);
export type KmsBackfillMode = z.infer<typeof KmsBackfillModeSchema>;

export const KmsBackfillActionSchema = z.enum(['backfill', 'verify']);
export type KmsBackfillAction = z.infer<typeof KmsBackfillActionSchema>;

export const KmsBackfillRequestSchema = z
  .object({
    action: KmsBackfillActionSchema,
    mode: KmsBackfillModeSchema,
    table: z
      .string()
      .regex(/^[a-z0-9_-]{1,64}$/)
      .optional(),
    cursor: z.string().min(1).max(256).optional(),
    batchSize: z.number().int().min(1).max(50).optional(),
  })
  .strict();

export type KmsBackfillRequest = z.infer<typeof KmsBackfillRequestSchema>;

export const KmsBackfillResponseSchema = z
  .object({
    nextCursor: z.string().nullable(),
    counts: z.record(z.string().regex(/^[a-z][a-z0-9_]{0,63}$/), z.number().int().min(0)),
  })
  .strict();

export type KmsBackfillResponse = z.infer<typeof KmsBackfillResponseSchema>;

export type KmsBackfillCounts = Record<string, number>;

/** Accumulates non-negative integer counts into `target` in place. */
export function addKmsBackfillCount(target: KmsBackfillCounts, key: string, delta = 1): void {
  if (delta <= 0) return;
  target[key] = (target[key] ?? 0) + delta;
}

/**
 * Composite pagination cursor `<tableName>:<lastId>` used by multi-table Worker backfill routes.
 * Table names match `^[a-z0-9_-]+$` (no colons), so the first colon unambiguously splits them.
 */
export function encodeKmsBackfillCursor(table: string, lastId: string): string {
  return `${table}:${lastId}`;
}

export function decodeKmsBackfillCursor(
  cursor: string,
  allowedTables: readonly string[]
): { table: string; lastId: string } | null {
  const sep = cursor.indexOf(':');
  if (sep <= 0) return null;
  const table = cursor.slice(0, sep);
  const lastId = cursor.slice(sep + 1);
  if (!allowedTables.includes(table) || lastId.length === 0) return null;
  return { table, lastId };
}
