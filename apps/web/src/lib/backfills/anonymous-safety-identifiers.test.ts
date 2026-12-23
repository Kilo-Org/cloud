import { eq } from 'drizzle-orm';
import { anonymous_safety_identifiers as identifiers, http_ip } from '@kilocode/db';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { backfillAnonymousSafetyIdentifiers, LOOKBACK_IDS } from './anonymous-safety-identifiers';

jest.mock('./batch', () => ({ BACKFILL_BATCH_SIZE: 2 }));

beforeEach(async () => {
  await cleanupDbForTest();
  jest.replaceProperty(process, 'env', { ...process.env, OPENROUTER_ORG_ID: 'synthetic-org' });
});

afterEach(() => jest.restoreAllMocks());

async function insertIps(...ids: number[]) {
  await db.insert(http_ip).values(ids.map(id => ({ http_ip_id: id, http_ip: `192.0.2.${id}` })));
}

const run = (fullScan = false) => backfillAnonymousSafetyIdentifiers(Infinity, fullScan);
const ids = (start: number, count: number) => Array.from({ length: count }, (_, i) => start + i);

const indexedIds = async () =>
  (
    await db
      .select({ id: identifiers.http_ip_id })
      .from(identifiers)
      .orderBy(identifiers.http_ip_id)
  ).map(row => row.id);

it('works through a backlog larger than one run from oldest to newest', async () => {
  await insertIps(...ids(1, 31));
  expect(await run()).toEqual({ processed: 30, remaining: true });
  expect(await indexedIds()).toEqual(ids(1, 30));
  await insertIps(32);
  expect(await run()).toEqual({ processed: 2, remaining: false });
  expect(await run()).toEqual({ processed: 0, remaining: false });
  expect(await indexedIds()).toEqual(ids(1, 32));
});

it('fills gaps behind the newest identifier, and older ones on a full scan', async () => {
  const newest = LOOKBACK_IDS + 10;
  await db.insert(http_ip).values({ http_ip_id: newest, http_ip: '198.51.100.1' });
  expect(await run()).toEqual({ processed: 1, remaining: false });
  await insertIps(10, 11);
  expect(await run()).toEqual({ processed: 1, remaining: false });
  expect(await indexedIds()).toEqual([11, newest]);
  expect(await run(true)).toEqual({ processed: 1, remaining: false });
  expect(await indexedIds()).toEqual([10, 11, newest]);
});

it('stops at the deadline', async () => {
  await insertIps(1);
  expect(await backfillAnonymousSafetyIdentifiers(0, false)).toEqual({
    processed: 0,
    remaining: true,
  });
  expect(await indexedIds()).toEqual([]);
});

it('deletes identifiers together with their IP', async () => {
  await insertIps(1, 2);
  await run();
  await db.delete(http_ip).where(eq(http_ip.http_ip_id, 1));
  expect(await indexedIds()).toEqual([2]);
});

it('does not store partial hashes when configuration is missing', async () => {
  await insertIps(1, 2);
  delete process.env.OPENROUTER_ORG_ID;
  jest.spyOn(console, 'error').mockImplementation(() => {});
  await expect(run()).rejects.toThrow('OPENROUTER_ORG_ID');
  expect(await db.select().from(identifiers)).toEqual([]);
});
