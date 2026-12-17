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
    expectedFetchedAt: null,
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

  it('keeps the document generation across a 304, so a fetch from it still replaces the row', async () => {
    const clientId = await stored();
    const previous = await thirdParty.readClient(clientId);
    if (previous?.status !== 'active') throw new Error('expected an active row');
    // The 304 moves only the cache window; `fetched_at` stays the generation the fetch that
    // carries V2 started from.
    expect(await thirdParty.extendClient(clientId, 900, '"v1"')).toMatchObject({
      status: 'active',
      etag: '"v1"',
      fresh: true,
    });
    const replaced = ['https://client.example.com/v2-callback'];
    const saved = await thirdParty.saveClient({
      clientId,
      metadata: {
        client_id: clientId,
        client_name: 'Example MCP client',
        redirect_uris: replaced,
        grant_types: [UTS_GRANT_TYPES.authorizationCode],
      },
      etag: '"v2"',
      cacheSeconds: 600,
      expectedFetchedAt: previous.fetchedAt,
    });
    expect(saved).toMatchObject({
      status: 'active',
      etag: '"v2"',
      record: { redirectUris: replaced },
    });
    expect(await thirdParty.readClient(clientId)).toMatchObject({
      status: 'active',
      etag: '"v2"',
      record: { redirectUris: replaced },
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

  it('keeps the newer document when two fetches of one row commit in reverse order', async () => {
    const clientId = await stored();
    const previous = await thirdParty.readClient(clientId);
    if (previous?.status !== 'active') throw new Error('expected an active row');
    const metadata = (redirectUris: string[]) => ({
      client_id: clientId,
      client_name: 'Example MCP client',
      redirect_uris: redirectUris,
      grant_types: [UTS_GRANT_TYPES.authorizationCode],
    });
    const older = ['https://client.example.com/older'];
    const newer = ['https://client.example.com/newer'];
    // Both fetches read the same row; the newer document commits first and the older answer
    // commits second. Only the newer redirect list may stand.
    const first = await thirdParty.saveClient({
      clientId,
      metadata: metadata(newer),
      etag: '"v2"',
      cacheSeconds: 600,
      expectedFetchedAt: previous.fetchedAt,
    });
    expect(first).toMatchObject({
      status: 'active',
      etag: '"v2"',
      record: { redirectUris: newer },
    });
    const late = await thirdParty.saveClient({
      clientId,
      metadata: metadata(older),
      etag: '"v3"',
      cacheSeconds: 600,
      expectedFetchedAt: previous.fetchedAt,
    });
    expect(late).toMatchObject({ status: 'active', etag: '"v2"', record: { redirectUris: newer } });
    expect(await thirdParty.readClient(clientId)).toMatchObject({
      status: 'active',
      etag: '"v2"',
      record: { redirectUris: newer },
    });
  });

  it('keeps the first document when two first fetches of one new id commit in reverse order', async () => {
    const clientId = `https://client.example.com/${randomUUID()}/client.json`;
    const metadata = (redirectUris: string[]) => ({
      client_id: clientId,
      client_name: 'Example MCP client',
      redirect_uris: redirectUris,
      grant_types: [UTS_GRANT_TYPES.authorizationCode],
    });
    const first = ['https://client.example.com/first'];
    const second = ['https://client.example.com/second'];
    const saved = await thirdParty.saveClient({
      clientId,
      metadata: metadata(first),
      etag: '"v1"',
      cacheSeconds: 600,
      expectedFetchedAt: null,
    });
    expect(saved).toMatchObject({ status: 'active', record: { redirectUris: first } });
    // The second fetch read no row, but the first one committed: it answers that row unchanged.
    const late = await thirdParty.saveClient({
      clientId,
      metadata: metadata(second),
      etag: '"v2"',
      cacheSeconds: 600,
      expectedFetchedAt: null,
    });
    expect(late).toMatchObject({ status: 'active', etag: '"v1"', record: { redirectUris: first } });
    expect(await thirdParty.readClient(clientId)).toMatchObject({
      status: 'active',
      etag: '"v1"',
      record: { redirectUris: first },
    });
  });

  it('refuses a client blocked while its fetch was in flight instead of writing over it', async () => {
    const clientId = await stored();
    const previous = await thirdParty.readClient(clientId);
    if (previous?.status !== 'active') throw new Error('expected an active row');
    await owner.query(
      `UPDATE uts.third_party_clients SET status = 'blocked' WHERE client_id = $1`,
      [clientId]
    );
    expect(
      await thirdParty.saveClient({
        clientId,
        metadata: {
          client_id: clientId,
          client_name: 'Renamed',
          redirect_uris: ['https://client.example.com/renamed'],
        },
        etag: '"v2"',
        cacheSeconds: 600,
        expectedFetchedAt: previous.fetchedAt,
      })
    ).toEqual({ status: 'blocked' });
    const row = await owner.query(
      'SELECT status, client_name FROM uts.third_party_clients WHERE client_id = $1',
      [clientId]
    );
    expect(row.rows).toEqual([{ status: 'blocked', client_name: 'Example MCP client' }]);
  });
});
