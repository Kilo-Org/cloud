import { randomUUID } from 'node:crypto';
import { UTS_GRANT_TYPES } from '@kilocode/uts-contracts';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { IdentityStore } from '../../src/db/client';
import { type ThirdPartyStore, identityStoreThirdParty } from '../../src/third-party/store';
import { TestDatabase } from './harness';

/**
 * CIMD cache revalidation (design 5.9): a `304 Not Modified` extends a client's cache time only
 * while its row is still active and still carries the revalidated ETag. A client blocked or a
 * document replaced while the 304 was in flight answers the row the other writer committed, never
 * the stale reading the fetch started from.
 */

let db: TestDatabase;
let owner: pg.Client;
let thirdParty: ThirdPartyStore;

beforeAll(async () => {
  db = await TestDatabase.create();
  owner = await db.connectAsOwner();
  thirdParty = identityStoreThirdParty(
    new IdentityStore(await db.connect('uts_app_a')),
    null,
    null
  );
});
afterAll(() => db.drop());

const REDIRECT = 'https://client.example.com/callback';

async function stored(name = 'Example MCP client'): Promise<string> {
  const clientId = `https://client.example.com/${randomUUID()}/client.json`;
  await thirdParty.saveClient({
    clientId,
    metadata: {
      client_id: clientId,
      client_name: name,
      redirect_uris: [REDIRECT],
      grant_types: [UTS_GRANT_TYPES.authorizationCode],
    },
    etag: '"v1"',
    cacheSeconds: 600,
  });
  await owner.query(
    `UPDATE uts.third_party_clients SET cache_expires_at = fetched_at WHERE client_id = $1`,
    [clientId]
  );
  return clientId;
}

describe('client metadata revalidation', () => {
  it('extends the cache time only for the revalidated ETag', async () => {
    const clientId = await stored();
    expect(await thirdParty.extendClient(clientId, 900, '"v1"')).toMatchObject({
      status: 'active',
      etag: '"v1"',
      fresh: true,
    });
    expect(await thirdParty.readClient(clientId)).toMatchObject({ fresh: true });

    // A 304 for another ETag leaves the row alone: `extendClient` answers what it read.
    expect(await thirdParty.extendClient(clientId, 1800, '"other"')).toMatchObject({
      status: 'active',
      etag: '"v1"',
      fresh: true,
    });
  });

  it('refuses a client blocked while the 304 was in flight instead of serving the stale copy', async () => {
    const clientId = await stored();
    await owner.query(
      `UPDATE uts.third_party_clients SET status = 'blocked' WHERE client_id = $1`,
      [clientId]
    );
    expect(await thirdParty.extendClient(clientId, 600, '"v1"')).toEqual({ status: 'blocked' });
  });

  it('answers a document replaced while the 304 was in flight with its current name and redirects', async () => {
    const clientId = await stored();
    const replaced = ['https://client.example.com/new-callback'];
    await owner.query(
      `UPDATE uts.third_party_clients
       SET client_name = 'Renamed client', redirect_uris = $2, etag = '"v2"'
       WHERE client_id = $1`,
      [clientId, replaced]
    );
    expect(await thirdParty.extendClient(clientId, 600, '"v1"')).toMatchObject({
      status: 'active',
      etag: '"v2"',
      record: { name: 'Renamed client', redirectUris: replaced },
    });
  });

  it('answers null when the row is gone', async () => {
    const missing = `https://client.example.com/${randomUUID()}/c.json`;
    expect(await thirdParty.extendClient(missing, 600, null)).toBeNull();
  });
});
