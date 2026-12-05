import { runInDurableObject } from 'cloudflare:test';
import { expect, it } from 'vitest';
import migrations from '../../drizzle.signer/migrations';
import type { SignerDO } from '../../src/dos/SignerDO';
import { getSignerStub } from '../../src/dos/stubs';
import { config, env } from './test-env';

const SCHEMA_VERSION = migrations.journal.entries.length;
const SCHEMA_VERSION_KEY = 'schema-version';

type SignerStub = DurableObjectStub<SignerDO>;

async function schemaVersion(stub: SignerStub): Promise<unknown> {
  return await runInDurableObject(stub, (_instance, state) =>
    state.storage.get(SCHEMA_VERSION_KEY)
  );
}

async function restart(stub: SignerStub): Promise<void> {
  await runInDurableObject(stub, (_instance, state) => state.abort('test restart')).catch(
    () => undefined
  );
}

/**
 * The signer object keeps no SQL table, so its migrator only matters for objects created by an
 * older revision. A table the migrator cannot read makes any cold start that calls it fail, which
 * shows whether a start with the stored schema version current still migrates.
 */
async function breakMigrationLedger(stub: SignerStub): Promise<void> {
  await runInDurableObject(stub, (_instance, state) => {
    state.storage.sql.exec('DROP TABLE IF EXISTS __drizzle_migrations');
    state.storage.sql.exec('CREATE TABLE __drizzle_migrations (broken TEXT)');
  });
}

async function resetMigrationLedger(stub: SignerStub): Promise<void> {
  await runInDurableObject(stub, (_instance, state) => {
    state.storage.sql.exec('DROP TABLE IF EXISTS __drizzle_migrations');
    state.storage.sql.exec(
      'CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, hash text NOT NULL, created_at numeric)'
    );
  });
}

it('runs the bundled migrations once, then skips the migrator while the stored version is current', async () => {
  const stub = getSignerStub(env, config);
  expect((await stub.getJwks()).keys).toHaveLength(1);
  expect(await schemaVersion(stub)).toBe(SCHEMA_VERSION);

  // A cold start that already holds the bundled version never calls the migrator: it would throw
  // on this ledger, and the object still signs.
  await breakMigrationLedger(stub);
  await restart(stub);
  expect((await stub.getJwks()).keys).toHaveLength(1);

  // A build with a new migration leaves the marker behind: the next cold start migrates and
  // records the bundled version.
  await resetMigrationLedger(stub);
  await runInDurableObject(stub, (_instance, state) =>
    state.storage.put(SCHEMA_VERSION_KEY, SCHEMA_VERSION - 1)
  );
  await restart(stub);
  expect((await stub.getJwks()).keys).toHaveLength(1);
  expect(await schemaVersion(stub)).toBe(SCHEMA_VERSION);
});
