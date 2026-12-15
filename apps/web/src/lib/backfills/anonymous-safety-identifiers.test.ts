import { eq } from 'drizzle-orm';
import { anonymous_safety_identifiers as identifiers, http_ip } from '@kilocode/db';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { backfillAnonymousSafetyIdentifiers } from './anonymous-safety-identifiers';

jest.mock('./batch', () => ({ BACKFILL_BATCH_SIZE: 2 }));

let cursor: string | null;
const checkpoint = jest.fn(async (_key: string, value: string) => {
  cursor = value;
});
const readCursor = jest.fn(async () => cursor);
const connect = jest.fn(async () => ({ get: readCursor, set: checkpoint }));
jest.mock('@kilocode/web-shared/lib/redis', () => ({
  getDeferredRedisClient: () => connect(),
}));

beforeEach(async () => {
  await cleanupDbForTest();
  cursor = null;
  checkpoint.mockClear();
  jest.replaceProperty(process, 'env', { ...process.env, OPENROUTER_ORG_ID: 'synthetic-org' });
});

afterEach(() => jest.restoreAllMocks());

async function insertIps(...ids: number[]) {
  await db.insert(http_ip).values(ids.map(id => ({ http_ip_id: id, http_ip: `192.0.2.${id}` })));
}

const run = () => backfillAnonymousSafetyIdentifiers(Infinity);
const ids = (start: number, count: number) => Array.from({ length: count }, (_, i) => start + i);

it('shares ten pages between new IPs and history on both initial and later sweeps', async () => {
  await insertIps(1, 3, 4, ...ids(6, 18));
  expect(await run()).toEqual({ processed: 20, sweepComplete: false });
  expect(cursor).toBe('3:23');
  await insertIps(5, 24);
  expect(await run()).toEqual({ processed: 2, sweepComplete: true });
  expect(await db.select().from(identifiers).where(eq(identifiers.http_ip_id, 24))).toHaveLength(1);
  // One page checks new IPs, then nine scan the 18 newest rows (24 through 7).
  expect(await run()).toEqual({ processed: 0, sweepComplete: false });
  expect(cursor).toBe('7:24');
  expect(checkpoint).toHaveBeenLastCalledWith(expect.any(String), '7:24', { ex: 604800 });
  expect(await run()).toEqual({ processed: 1, sweepComplete: true });
  expect(await db.select().from(identifiers)).toHaveLength(23);
  await db.delete(http_ip).where(eq(http_ip.http_ip_id, 5));
  expect(await db.select().from(identifiers)).toHaveLength(22);
});

it('finishes a burst larger than the run budget before completing the older sweep', async () => {
  await insertIps(...ids(1, 21));
  expect(await run()).toEqual({ processed: 20, sweepComplete: false });
  await insertIps(...ids(22, 21));
  expect(await run()).toEqual({ processed: 20, sweepComplete: false });
  await insertIps(43);
  expect(await run()).toEqual({ processed: 3, sweepComplete: true });
  expect(await db.select().from(identifiers)).toHaveLength(43);
});

it('keeps filling gaps after a failed checkpoint write and a lost cursor', async () => {
  await insertIps(...ids(1, 21));
  checkpoint
    .mockImplementationOnce(async (_key, value) => {
      cursor = value;
    })
    .mockRejectedValueOnce(new Error('checkpoint failed'));
  expect(await run()).toEqual({ processed: 20, sweepComplete: false });
  expect(cursor).toBe('20:21');
  cursor = null;
  expect(await run()).toEqual({ processed: 1, sweepComplete: true });
  expect(await db.select().from(identifiers)).toHaveLength(21);
});

it.each(['connect', 'read', 'write'] as const)(
  'converges across runs when Redis %s stays unavailable',
  async failure => {
    await insertIps(...ids(1, 41));
    // A readable but unwritable cache can keep returning the same stale high-water mark.
    cursor = '2:41';
    for (let i = 0; i < 4; i++) {
      const error = new Error('Redis unavailable');
      if (failure === 'connect') connect.mockRejectedValueOnce(error);
      if (failure === 'read') readCursor.mockRejectedValueOnce(error);
      if (failure === 'write') checkpoint.mockRejectedValueOnce(error);
      const result = await run();
      expect(result.processed).toBeLessThanOrEqual(20);
      if (result.sweepComplete) break;
    }
    expect(await db.select().from(identifiers)).toHaveLength(41);
    await insertIps(42);
    expect(await run()).toEqual({ processed: 1, sweepComplete: true });
  }
);

it('does not advance or store partial hashes when configuration is missing', async () => {
  await insertIps(1, 2);
  delete process.env.OPENROUTER_ORG_ID;
  jest.spyOn(console, 'error').mockImplementation(() => {});
  await expect(run()).rejects.toThrow('OPENROUTER_ORG_ID');
  expect(await db.select().from(identifiers)).toEqual([]);
  expect(cursor).toBeNull();
});
