import type { Context } from 'hono';
import { and, asc, gt, isNull } from 'drizzle-orm';
import { z } from 'zod';
import {
  addKmsBackfillCount,
  decodeKmsBackfillCursor,
  encodeKmsBackfillCursor,
  KmsBackfillRequestSchema,
  mapWithKmsConcurrency,
  type KmsBackfillCounts,
  type KmsBackfillResponse,
} from '@kilocode/encryption';
import { kiloclaw_instances } from '@kilocode/db/schema';
import { getWorkerDb } from '../db';
import { doKeyFromActiveInstance } from '../lib/instance-routing';
import type { KmsBackfillInput } from '../durable-objects/kiloclaw-instance/kms-backfill';
import type { AppEnv } from '../types';

export const KMS_BACKFILL_TABLE = 'kiloclaw_instances';
/** Each row fans out to one Durable Object RPC that itself runs up to 8 KMS calls. */
export const KMS_BACKFILL_MAX_BATCH = 20;

const NO_STORE = { 'Cache-Control': 'no-store' };
const InstanceIdSchema = z.uuid();

type InstanceRow = { id: string; sandboxId: string };

async function backfillInstance(
  env: AppEnv['Bindings'],
  row: InstanceRow,
  input: KmsBackfillInput
): Promise<KmsBackfillCounts> {
  let doKey: string;
  try {
    doKey = doKeyFromActiveInstance(row);
  } catch {
    // A sandboxId that maps to no DO key cannot reach a DO through any platform route either.
    console.warn(JSON.stringify({ event: 'kms_backfill_unroutable_instance', instanceId: row.id }));
    return { scanned: 1, skipped: 1 };
  }
  const stub = env.KILOCLAW_INSTANCE.get(env.KILOCLAW_INSTANCE.idFromName(doKey));
  const { counts } = await stub.backfillOrVerifyKmsSecrets(input);
  return counts;
}

/**
 * `POST /api/platform/operator/kms-backfill` (IMP-19 Phase 4). Pages active `kiloclaw_instances`
 * rows by id and runs the backfill or verification in each row's Instance DO. The response holds
 * only aggregate counts and an opaque cursor.
 */
export async function kmsBackfillHandler(c: Context<AppEnv>): Promise<Response> {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'Malformed JSON body' }, 400, NO_STORE);
  }
  const parsed = KmsBackfillRequestSchema.safeParse(body);
  if (!parsed.success) return c.json({ error: 'Invalid request' }, 400, NO_STORE);
  const { action, mode, table, cursor, batchSize } = parsed.data;
  if (table !== undefined && table !== KMS_BACKFILL_TABLE) {
    return c.json({ error: 'Unknown table' }, 400, NO_STORE);
  }
  let afterId: string | undefined;
  if (cursor !== undefined) {
    const decoded = decodeKmsBackfillCursor(cursor, [KMS_BACKFILL_TABLE]);
    if (!decoded || !InstanceIdSchema.safeParse(decoded.lastId).success) {
      return c.json({ error: 'Invalid cursor' }, 400, NO_STORE);
    }
    afterId = decoded.lastId;
  }
  const connectionString = c.env.HYPERDRIVE?.connectionString;
  if (!connectionString) return c.json({ error: 'Database is not configured' }, 503, NO_STORE);

  const limit = Math.min(batchSize ?? KMS_BACKFILL_MAX_BATCH, KMS_BACKFILL_MAX_BATCH);
  let rows: InstanceRow[];
  try {
    rows = await getWorkerDb(connectionString)
      .select({ id: kiloclaw_instances.id, sandboxId: kiloclaw_instances.sandbox_id })
      .from(kiloclaw_instances)
      .where(
        and(
          isNull(kiloclaw_instances.destroyed_at),
          afterId === undefined ? undefined : gt(kiloclaw_instances.id, afterId)
        )
      )
      .orderBy(asc(kiloclaw_instances.id))
      .limit(limit);
  } catch (err) {
    console.error(
      JSON.stringify({
        event: 'kms_backfill_page_failed',
        error: err instanceof Error ? err.name : 'unknown',
      })
    );
    return c.json({ error: 'Database unavailable' }, 503, NO_STORE);
  }

  const counts: KmsBackfillCounts = {};
  try {
    // Any DO failure (KMS unavailable included) fails the page without advancing the cursor.
    const results = await mapWithKmsConcurrency(rows, row =>
      backfillInstance(c.env, row, { action, mode })
    );
    for (const result of results) {
      for (const [key, value] of Object.entries(result)) addKmsBackfillCount(counts, key, value);
    }
  } catch (err) {
    console.error(
      JSON.stringify({
        event: 'kms_backfill_batch_failed',
        action,
        mode,
        error: err instanceof Error ? err.name : 'unknown',
      })
    );
    return c.json({ error: 'KMS backfill batch failed' }, 502, NO_STORE);
  }

  const last = rows.at(-1);
  const response: KmsBackfillResponse = {
    nextCursor:
      rows.length === limit && last ? encodeKmsBackfillCursor(KMS_BACKFILL_TABLE, last.id) : null,
    counts,
  };
  return c.json(response, 200, NO_STORE);
}
