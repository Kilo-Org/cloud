import { coding_plan_key_inventory } from '@kilocode/db/schema';
import type { ByokDataKey } from '@kilocode/web-shared/lib/ai-gateway/byok/kms-client';
import { Client, db, pool } from '@kilocode/web-shared/lib/drizzle';
import {
  TEST_BYOK_DATA_KEY,
  isFakeByokKmsRequest,
} from '@kilocode/web-shared/tests/helpers/byok-kms.helper';
import { codingPlanCredentialFingerprint } from '@/lib/coding-plans/credential-fingerprint';
import {
  sealCodingPlanInventoryCredential,
  type CodingPlanInventoryCredentialColumns,
} from '@/lib/coding-plans/inventory-credential-encryption';
import {
  collectPlanNodes,
  readCapturedQuery,
  type CapturedQuery,
  type PlanNode,
} from '@/tests/helpers/pg-explain.helper';

/** The data key the fake BYOK KMS service issues and returns. */
export const TEST_INVENTORY_DATA_KEY: ByokDataKey = {
  data_key: TEST_BYOK_DATA_KEY,
  wrapped_dek: 'wrapped',
  kms_key_id: 'alias/test',
  kms_key_version: '1',
};

/** The credential columns a writer stores for `plaintext`: the KMS envelope. */
export function sealedInventoryColumns(plaintext: string): CodingPlanInventoryCredentialColumns {
  return sealCodingPlanInventoryCredential(plaintext, TEST_INVENTORY_DATA_KEY);
}

/** Gates the first KMS request until the second starts, so sequential awaits fail. */
export function gateConcurrentKms() {
  const kmsFetch = global.fetch;
  const started: string[] = [];
  let releaseOverlap!: () => void;
  const overlap = new Promise<void>(resolve => {
    releaseOverlap = resolve;
  });
  // Start the deadline when the first KMS request arrives, not when the gate is installed:
  // the caller's preview/preflight queries run first and can exceed the overlap margin.
  let deadline: Promise<never> | undefined;
  global.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (isFakeByokKmsRequest(input)) {
      const currentDeadline = (deadline ??= new Promise<never>((_, reject) => {
        const timer = setTimeout(() => reject(new Error('KMS requests did not overlap')), 1_000);
        void overlap.then(() => clearTimeout(timer));
      }));
      started.push(new URL(String(input)).pathname);
      if (started.length === 2) releaseOverlap();
      await Promise.race([overlap, currentDeadline]);
    }
    return kmsFetch(input, init);
  }) as typeof fetch;
  return {
    started,
    restore: () => {
      global.fetch = kmsFetch;
    },
  };
}

/**
 * Holds `/decrypt` in flight and refuses `/data-key` once it starts, so a caller's
 * data-key failure path can be checked against a decrypt that has not settled.
 */
export function gateDecryptForDataKeyRefusal() {
  const kmsFetch = global.fetch;
  const decryptStarted = Promise.withResolvers<void>();
  const dataKeyRefused = Promise.withResolvers<void>();
  const releaseDecrypt = Promise.withResolvers<Response>();
  global.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (isFakeByokKmsRequest(input)) {
      if (new URL(String(input)).pathname === '/decrypt') {
        decryptStarted.resolve();
        return await releaseDecrypt.promise;
      }
      await decryptStarted.promise;
      dataKeyRefused.resolve();
      return new Response('{}', { status: 403 });
    }
    return kmsFetch(input, init);
  }) as typeof fetch;
  return {
    /** Resolves once `/data-key` has been refused, after a decrypt is already in flight. */
    dataKeyRefused: dataKeyRefused.promise,
    release: () => releaseDecrypt.resolve(new Response('{}', { status: 403 })),
    restore: () => {
      global.fetch = kmsFetch;
    },
  };
}

/** Records every SQL statement sent to a PostgreSQL client, including transaction queries. */
export function captureQueries() {
  const queries: CapturedQuery[] = [];
  const original = Client.prototype.query as unknown as (
    this: InstanceType<typeof Client>,
    ...args: unknown[]
  ) => unknown;
  const recordingQuery = function (this: InstanceType<typeof Client>, ...args: unknown[]): unknown {
    queries.push(readCapturedQuery(args));
    return original.apply(this, args);
  };
  const spy = jest
    .spyOn(Client.prototype, 'query')
    .mockImplementation(recordingQuery as unknown as typeof Client.prototype.query);
  return { queries, restore: () => spy.mockRestore() };
}

export async function explainQueryNodes(
  query: CapturedQuery,
  options: { analyze?: boolean } = {}
): Promise<PlanNode[]> {
  const explainQuery = `EXPLAIN (${options.analyze ? 'ANALYZE, ' : ''}FORMAT JSON) ${query.text}`;
  let result: { rows: unknown[] };
  if (options.analyze) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL enable_seqscan = off');
      await client.query('SET LOCAL enable_bitmapscan = off');
      result = await client.query({
        text: explainQuery,
        values: query.params,
      });
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  } else {
    result = await pool.query({
      text: explainQuery,
      values: query.params,
    });
  }
  const raw = (result.rows[0] as Record<string, unknown> | undefined)?.['QUERY PLAN'];
  const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
  return collectPlanNodes(parsed);
}

export async function insertInventoryRow(
  overrides: Partial<typeof coding_plan_key_inventory.$inferInsert> = {}
) {
  const [row] = await db
    .insert(coding_plan_key_inventory)
    .values({
      plan_id: 'byteplus-coding-plan-team-lite',
      provider_id: 'byteplus-coding',
      upstream_plan_id: `upstream-plan-${crypto.randomUUID()}`,
      upstream_usage_id: `seat-${crypto.randomUUID()}`,
      credential_fingerprint: codingPlanCredentialFingerprint(
        process.env.BYOK_ENCRYPTION_KEY ?? '',
        crypto.randomUUID()
      ),
      status: 'available',
      ...overrides,
    })
    .returning();
  return row;
}
