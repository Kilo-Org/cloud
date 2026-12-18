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

it('shares fifteen pages between new IPs and history on both initial and later sweeps', async () => {
  await insertIps(1, 3, 4, ...ids(6, 28));
  expect(await run()).toEqual({ processed: 30, sweepComplete: false });
  expect(cursor).toBe('3:33');
  await insertIps(5, 34);
  expect(await run()).toEqual({ processed: 2, sweepComplete: true });
  expect(await db.select().from(identifiers).where(eq(identifiers.http_ip_id, 34))).toHaveLength(1);
  // One page checks new IPs, then fourteen scan the 28 newest rows (34 through 7).
  expect(await run()).toEqual({ processed: 0, sweepComplete: false });
  expect(cursor).toBe('7:34');
  expect(checkpoint).toHaveBeenLastCalledWith(expect.any(String), '7:34', { ex: 604800 });
  expect(await run()).toEqual({ processed: 1, sweepComplete: true });
  expect(await db.select().from(identifiers)).toHaveLength(33);
  await db.delete(http_ip).where(eq(http_ip.http_ip_id, 5));
  expect(await db.select().from(identifiers)).toHaveLength(32);
});

it('finishes a burst larger than the run budget before completing the older sweep', async () => {
  await insertIps(...ids(1, 31));
  expect(await run()).toEqual({ processed: 30, sweepComplete: false });
  await insertIps(...ids(32, 31));
  expect(await run()).toEqual({ processed: 30, sweepComplete: false });
  await insertIps(63);
  expect(await run()).toEqual({ processed: 3, sweepComplete: true });
  expect(await db.select().from(identifiers)).toHaveLength(63);
});

it('keeps filling gaps after a failed checkpoint write and a lost cursor', async () => {
  await insertIps(...ids(1, 31));
  checkpoint
    .mockImplementationOnce(async (_key, value) => {
      cursor = value;
    })
    .mockRejectedValueOnce(new Error('checkpoint failed'));
  expect(await run()).toEqual({ processed: 30, sweepComplete: false });
  expect(cursor).toBe('30:31');
  cursor = null;
  expect(await run()).toEqual({ processed: 1, sweepComplete: true });
  expect(await db.select().from(identifiers)).toHaveLength(31);
});

it.each(['connect', 'read', 'write'] as const)(
  'converges across runs when Redis %s stays unavailable',
  async failure => {
    await insertIps(...ids(1, 61));
    // A readable but unwritable cache can keep returning the same stale high-water mark.
    cursor = '2:61';
    for (let i = 0; i < 4; i++) {
      const error = new Error('Redis unavailable');
      if (failure === 'connect') connect.mockRejectedValueOnce(error);
      if (failure === 'read') readCursor.mockRejectedValueOnce(error);
      if (failure === 'write') checkpoint.mockRejectedValueOnce(error);
      const result = await run();
      expect(result.processed).toBeLessThanOrEqual(30);
      if (result.sweepComplete) break;
    }
    expect(await db.select().from(identifiers)).toHaveLength(61);
    await insertIps(62);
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
