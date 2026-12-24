import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { sql } from 'drizzle-orm';
import { db, type DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';

const chunks = readFileSync(
  resolve(__dirname, '../../../../packages/db/src/migrations/0562_usage_v2_organization_index.sql'),
  'utf8'
)
  .split('--> statement-breakpoint')
  .map(chunk => chunk.replace(/^\s*--.*$/gm, '').trim())
  .filter(Boolean);
const statements = chunks.slice(2, -2);

const PARENT_INDEX = 'IDX_microdollar_usage_v2_org_numeric_created_at';
const LEAF = 'microdollar_usage_v2_2025_06';
const LEAF_INDEX = `${LEAF}_org_numeric_created_at_idx`;

type LeafIndex = {
  leaf: string;
  name: string;
  relfilenode: string;
  attached: boolean;
  valid: boolean;
};

async function runMigration(tx: DrizzleTransaction): Promise<void> {
  for (const statement of statements) await tx.execute(sql.raw(statement));
}

async function leafIndexes(tx: DrizzleTransaction): Promise<LeafIndex[]> {
  const { rows } = await tx.execute<LeafIndex>(sql`
    SELECT leaf.relname AS leaf, index.relname AS name, index.relfilenode::text AS relfilenode,
      EXISTS (
        SELECT FROM pg_inherits
        WHERE inhrelid = index.oid AND inhparent = to_regclass(${`public."${PARENT_INDEX}"`})
      ) AS attached,
      i.indisvalid AS valid
    FROM pg_inherits partition
    JOIN pg_class leaf ON leaf.oid = partition.inhrelid
    JOIN pg_index i ON i.indrelid = leaf.oid
    JOIN pg_class index ON index.oid = i.indexrelid
    WHERE partition.inhparent = 'public.microdollar_usage_v2'::regclass
      AND pg_get_indexdef(i.indexrelid) LIKE '% (organization_numeric_id, created_at) %'
    ORDER BY leaf.relname, index.relname
  `);
  return rows;
}

async function leafNames(tx: DrizzleTransaction): Promise<string[]> {
  const { rows } = await tx.execute<{ name: string }>(sql`
    SELECT relname AS name FROM pg_inherits JOIN pg_class ON pg_class.oid = inhrelid
    WHERE inhparent = 'public.microdollar_usage_v2'::regclass ORDER BY relname
  `);
  return rows.map(row => row.name);
}

async function parentIndex(tx: DrizzleTransaction) {
  const { rows } = await tx.execute<{ oid: string; valid: boolean }>(sql`
    SELECT indexrelid::text AS oid, indisvalid AS valid FROM pg_index
    WHERE indexrelid = to_regclass(${`public."${PARENT_INDEX}"`})
  `);
  return rows;
}

async function dropParentIndex(tx: DrizzleTransaction): Promise<void> {
  await tx.execute(sql`DROP INDEX ${sql.identifier(PARENT_INDEX)}`);
  expect(await leafIndexes(tx)).toEqual([]);
}

/** Restores the production state before the migration: a standalone index on every leaf. */
async function restoreStandaloneIndexes(tx: DrizzleTransaction): Promise<void> {
  await dropParentIndex(tx);
  for (const leaf of await leafNames(tx)) {
    await tx.execute(sql`
      CREATE INDEX ${sql.identifier(`${leaf}_org_numeric_created_at_idx`)}
      ON ${sql.identifier(leaf)} (organization_numeric_id, created_at)
      WHERE organization_numeric_id IS NOT NULL
    `);
  }
}

async function insertUsage(tx: DrizzleTransaction): Promise<void> {
  await tx.execute(sql`
    INSERT INTO microdollar_usage_v2 (
      id, created_at, cost, input_tokens, output_tokens, cache_write_tokens, cache_hit_tokens,
      organization_numeric_id
    ) VALUES (gen_random_uuid(), '2025-06-15 00:00:00+00', 1, 1, 1, 1, 1, 101)
  `);
}

async function invalidateLeafIndex(tx: DrizzleTransaction): Promise<void> {
  await tx.execute(sql`
    UPDATE pg_index SET indisvalid = false WHERE indexrelid = ${LEAF_INDEX}::regclass
  `);
}

async function expectRefusal(tx: DrizzleTransaction, message: string): Promise<void> {
  await expect(tx.transaction(savepoint => runMigration(savepoint))).rejects.toMatchObject({
    cause: { code: 'P0001', message },
  });
  expect(await parentIndex(tx)).toEqual([]);
}

async function inRollback(run: (tx: DrizzleTransaction) => Promise<void>): Promise<void> {
  const rollback = new Error('rollback organization index migration');
  await expect(
    db.transaction(async tx => {
      await run(tx);
      throw rollback;
    })
  ).rejects.toBe(rollback);
}

describe('0562 usage v2 organization index migration', () => {
  it('isolates the lock in one transaction with timeouts and bounded retries', () => {
    expect(chunks).toEqual([
      'COMMIT;',
      'BEGIN;',
      "SET LOCAL lock_timeout = '250ms';",
      "SET LOCAL statement_timeout = '6min';",
      expect.stringMatching(/^DO \$\$[\s\S]*END \$\$;$/),
      'COMMIT;',
      'BEGIN;',
    ]);
    const block = chunks[4];
    expect(block).toContain('FOR attempt IN 1..10 LOOP');
    expect(block).toContain('EXCEPTION WHEN lock_not_available THEN');
    expect(block).toContain(
      `CREATE INDEX "${PARENT_INDEX}" ON "microdollar_usage_v2" USING btree ("organization_numeric_id","created_at") WHERE "microdollar_usage_v2"."organization_numeric_id" is not null;`
    );
  });

  it('attaches existing leaf indexes without rebuilding them', async () => {
    await inRollback(async tx => {
      await restoreStandaloneIndexes(tx);
      await insertUsage(tx);
      const before = await leafIndexes(tx);
      expect(before.map(index => index.leaf)).toEqual(await leafNames(tx));
      expect(before.some(index => index.attached)).toBe(false);

      await runMigration(tx);

      expect(await leafIndexes(tx)).toEqual(before.map(index => ({ ...index, attached: true })));
      expect(await parentIndex(tx)).toEqual([expect.objectContaining({ valid: true })]);
    });
  });

  it('builds the index on the empty leaves of a fresh database', async () => {
    await inRollback(async tx => {
      await dropParentIndex(tx);

      await runMigration(tx);

      const after = await leafIndexes(tx);
      expect(after.map(index => index.leaf)).toEqual(await leafNames(tx));
      expect(after.every(index => index.attached && index.valid)).toBe(true);
      expect(await parentIndex(tx)).toEqual([expect.objectContaining({ valid: true })]);
    });
  });

  it.each(['missing', 'invalid', 'different'])(
    'refuses to build on a leaf with rows whose index is %s, then succeeds once it is fixed',
    async state => {
      await inRollback(async tx => {
        await restoreStandaloneIndexes(tx);
        await insertUsage(tx);
        if (state === 'invalid') {
          await invalidateLeafIndex(tx);
        } else {
          await tx.execute(sql`DROP INDEX ${sql.identifier(LEAF_INDEX)}`);
        }
        if (state === 'different') {
          await tx.execute(sql`
            CREATE INDEX ${sql.identifier(LEAF_INDEX)}
            ON ${sql.identifier(LEAF)} (organization_numeric_id, created_at)
          `);
        }
        const before = await leafIndexes(tx);

        await expectRefusal(tx, `Partition ${LEAF} has rows but no valid organization index`);
        expect(await leafIndexes(tx)).toEqual(before);

        await tx.execute(sql`DROP INDEX IF EXISTS ${sql.identifier(LEAF_INDEX)}`);
        await tx.execute(sql`
          CREATE INDEX ${sql.identifier(LEAF_INDEX)}
          ON ${sql.identifier(LEAF)} (organization_numeric_id, created_at)
          WHERE organization_numeric_id IS NOT NULL
        `);
        await runMigration(tx);
        expect(await parentIndex(tx)).toEqual([expect.objectContaining({ valid: true })]);
      });
    }
  );

  it('refuses to attach an invalid index on an empty leaf', async () => {
    await inRollback(async tx => {
      await restoreStandaloneIndexes(tx);
      await invalidateLeafIndex(tx);

      await expectRefusal(tx, 'A microdollar_usage_v2 partition has an invalid organization index');
    });
  });

  it('skips a retry without locking the ledger against writes', async () => {
    await inRollback(async tx => {
      const before = await parentIndex(tx);
      expect(before).toEqual([expect.objectContaining({ valid: true })]);

      await runMigration(tx);

      expect(await parentIndex(tx)).toEqual(before);
      const { rows } = await tx.execute(sql`
        SELECT relation::regclass::text, mode FROM pg_locks
        WHERE pid = pg_backend_pid() AND locktype = 'relation' AND mode <> 'AccessShareLock'
          AND (relation = 'public.microdollar_usage_v2'::regclass OR relation IN (
            SELECT inhrelid FROM pg_inherits
            WHERE inhparent = 'public.microdollar_usage_v2'::regclass
          ))
      `);
      expect(rows).toEqual([]);
    });
  });
});
