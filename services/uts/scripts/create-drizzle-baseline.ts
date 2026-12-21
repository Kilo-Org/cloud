import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { z } from 'zod';
import {
  DRIZZLE_DIR,
  baselineArtifactChecksum,
  legacyPrefixChecksum,
  loadLegacyMigrations,
  readAppliedPrefixLength,
} from './migrator.ts';

const tag = '0000_baseline';
const journal = z.object({ entries: z.array(z.object({ tag: z.string() })).nonempty() });
const { entries } = journal.parse(
  JSON.parse(await readFile(path.join(DRIZZLE_DIR, 'meta', '_journal.json'), 'utf8'))
);
if (entries[0].tag !== tag) throw new Error('The Drizzle journal must start with the baseline');
const legacy = (await loadLegacyMigrations()).filter(
  ({ name }) => !name.endsWith('_drizzle_baseline.sql')
);
const artifact = await baselineArtifactChecksum(DRIZZLE_DIR, tag);
const catalogPath = fileURLToPath(new URL('./baseline-catalog.sql', import.meta.url).href);
const catalog = (await readFile(catalogPath, 'utf8')).trim();
const client = new pg.Client({
  host: '127.0.0.1',
  port: z.coerce.number().int().min(1).max(65535).default(55432).parse(process.env.UTS_PG_PORT),
  database: 'uts',
  user: 'uts_admin',
  password: 'uts-local-admin',
  ssl: false,
  options: '-c search_path=pg_catalog -c default_transaction_read_only=on',
  connectionTimeoutMillis: 10_000,
});
try {
  await client.connect();
  if ((await readAppliedPrefixLength(client, legacy)) !== legacy.length) {
    throw new Error('Apply the exact legacy prefix on the disposable local database first');
  }
  const { rows } = await client.query(catalog);
  const { fingerprint } = z
    .object({ fingerprint: z.string().regex(/^[a-f0-9]{64}$/) })
    .parse(rows[0]);
  process.stdout.write(`-- Drizzle baseline: ${tag} ${artifact}
-- Legacy prefix: ${legacyPrefixChecksum(legacy)}
-- This marker asserts the legacy catalog; the Drizzle reference DDL is never executed.
SET LOCAL search_path = pg_catalog;
DO $baseline$
DECLARE
  actual text;
BEGIN
  SELECT fingerprint INTO actual FROM (
${catalog}
  ) AS catalog;
  IF actual IS DISTINCT FROM '${fingerprint}' THEN
    RAISE EXCEPTION 'UTS legacy catalog differs from the Drizzle baseline';
  END IF;
END
$baseline$;
`);
} finally {
  await client.end();
}
