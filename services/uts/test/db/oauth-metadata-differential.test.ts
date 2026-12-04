import { expect, it } from 'vitest';
import { z } from 'zod';
import { IdentityStore } from '../../src/db/client';
import { identityStoreThirdParty } from '../../src/third-party/store';
import { TestDatabase, sqlStateOf } from './harness';

const clientId = 'https://client.example.com/metadata.json';
const redirectUris = ['https://client.example.com/callback'];
const rowSchema = z.object({ status: z.enum(['active', 'blocked']), client_name: z.string() });

async function capture(arm: 'legacy' | 'drizzle') {
  const db = await TestDatabase.create();
  try {
    const owner = await db.connectAsOwner();
    const app = await db.connect('uts_app_a');
    const store = identityStoreThirdParty(new IdentityStore(app));
    const snapshot = async () =>
      (
        await owner.query(
          `SELECT status, client_id, client_name, redirect_uris, document, etag,
              extract(epoch FROM cache_expires_at - fetched_at)::integer AS cache_seconds,
              cache_expires_at > now() AS fresh
         FROM uts.third_party_clients ORDER BY client_id`
        )
      ).rows;
    const save = async (name: string, cacheSeconds: number) => {
      const metadata = { client_id: clientId, client_name: name, redirect_uris: redirectUris };
      if (arm === 'drizzle') {
        const result = await store.saveClient({ clientId, metadata, etag: null, cacheSeconds });
        return result.status === 'blocked'
          ? result
          : { status: result.status, name: result.record.name };
      }
      const { rows } = await app.query(
        'SELECT * FROM uts.save_third_party_client($1,$2,$3,$4,NULL,$5)',
        [clientId, name, redirectUris, metadata, cacheSeconds]
      );
      const row = rowSchema.parse(rows[0]);
      return row.status === 'blocked'
        ? { status: row.status }
        : { status: row.status, name: row.client_name };
    };
    const extend = async (cacheSeconds: number) => {
      if (arm === 'drizzle') await store.extendClient(clientId, cacheSeconds);
      else await app.query('SELECT uts.extend_third_party_client($1,$2)', [clientId, cacheSeconds]);
    };
    const initial = await snapshot();
    const invalid =
      arm === 'drizzle'
        ? await save('Rejected', 86401).then(
            () => null,
            (error: unknown) => z.object({ sqlState: z.string() }).parse(error).sqlState
          )
        : await sqlStateOf(() => save('Rejected', 86401));
    const afterInvalid = await snapshot();
    const inserted = await save('Initial', 300);
    const afterInsert = await snapshot();
    const updated = await save('Updated', 86400);
    const afterUpdate = await snapshot();
    await extend(600);
    const afterExtend = await snapshot();
    await owner.query(
      "UPDATE uts.third_party_clients SET status = 'blocked' WHERE client_id = $1",
      [clientId]
    );
    const blocked = await save('Must not replace', 300);
    await extend(300);
    const afterBlocked = await snapshot();
    return {
      initial,
      invalid,
      afterInvalid,
      inserted,
      afterInsert,
      updated,
      afterUpdate,
      afterExtend,
      blocked,
      afterBlocked,
    };
  } finally {
    await db.drop();
  }
}

it('matches legacy registration and revalidation on identical database clones', async () => {
  const legacy = await capture('legacy');
  expect(await capture('legacy')).toEqual(legacy);
  expect(await capture('drizzle')).toEqual(legacy);
  expect(legacy.initial).toEqual([]);
  expect(legacy.invalid).toBe('22023');
  expect(legacy.afterInvalid).toEqual([]);
  expect(legacy.afterInsert).toMatchObject([
    { client_name: 'Initial', cache_seconds: 300, fresh: true },
  ]);
  expect(legacy.afterUpdate).toMatchObject([{ client_name: 'Updated', cache_seconds: 86400 }]);
  expect(legacy.afterExtend).toMatchObject([{ client_name: 'Updated', cache_seconds: 600 }]);
  expect(legacy.blocked).toEqual({ status: 'blocked' });
  expect(legacy.afterBlocked).toMatchObject([
    { client_name: 'Updated', cache_seconds: 600, status: 'blocked' },
  ]);
});
