import { runInDurableObject } from 'cloudflare:test';
import { expect, it } from 'vitest';
import migrations from '../../drizzle.signer/migrations';
import type { SignerDO } from '../../src/dos/SignerDO';
import { getSignerStub } from '../../src/dos/stubs';
import { config, env } from './test-env';

const SCHEMA_VERSION = migrations.journal.entries.length;
const SCHEMA_VERSION_KEY = 'schema-version';

type SignerStub = DurableObjectStub<SignerDO>;

/** A stub made now: a call on one whose object was aborted fails, so a restart takes a new one. */
function signer(): SignerStub {
  return getSignerStub(env, config);
}

async function schemaVersion(stub: SignerStub): Promise<unknown> {
  return await runInDurableObject(stub, (_instance, state) =>
    state.storage.get(SCHEMA_VERSION_KEY)
  );
}

async function restart(): Promise<void> {
  await runInDurableObject(signer(), (_instance, state) => state.abort('test restart')).catch(
    () => undefined
  );
}

/**
 * The signer object keeps no SQL table, so its migrator only matters for objects created by an
 * older revision. A table the migrator cannot read makes any cold start that calls it fail, which
 * shows whether a start with the stored schema version current still migrates.
 */
async function breakMigrationLedger(): Promise<void> {
  await runInDurableObject(signer(), (_instance, state) => {
    state.storage.sql.exec('DROP TABLE IF EXISTS __drizzle_migrations');
    state.storage.sql.exec('CREATE TABLE __drizzle_migrations (broken TEXT)');
  });
}

async function resetMigrationLedger(): Promise<void> {
  await runInDurableObject(signer(), (_instance, state) => {
    state.storage.sql.exec('DROP TABLE IF EXISTS __drizzle_migrations');
    state.storage.sql.exec(
      'CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, hash text NOT NULL, created_at numeric)'
    );
  });
}

it('migrates once, then skips the migrator while the schema version is current', async () => {
  expect((await signer().getJwks()).keys).toHaveLength(1);
  expect(await schemaVersion(signer())).toBe(SCHEMA_VERSION);

  // A cold start that already holds the bundled version never calls the migrator: it would throw
  // on this ledger, and the object still signs.
  await breakMigrationLedger();
  await restart();
  expect((await signer().getJwks()).keys).toHaveLength(1);

  // A build with a new migration leaves the marker behind: the next cold start migrates and
  // records the bundled version.
  await resetMigrationLedger();
  await runInDurableObject(signer(), (_instance, state) =>
    state.storage.put(SCHEMA_VERSION_KEY, SCHEMA_VERSION - 1)
  );
  await restart();
  expect((await signer().getJwks()).keys).toHaveLength(1);
  expect(await schemaVersion(signer())).toBe(SCHEMA_VERSION);
});
