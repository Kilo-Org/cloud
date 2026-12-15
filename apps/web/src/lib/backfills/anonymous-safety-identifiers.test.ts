import { eq } from 'drizzle-orm';
import { anonymous_safety_identifiers as identifiers, http_ip } from '@kilocode/db';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { backfillAnonymousSafetyIdentifiers } from './anonymous-safety-identifiers';

jest.mock('./batch', () => ({ BACKFILL_BATCH_SIZE: 2, BACKFILL_BATCHES_PER_REQUEST: 3 }));

let cursor: string | null;
const checkpoint = jest.fn(async (_key: string, value: string) => {
  cursor = value;
});
jest.mock('@kilocode/web-shared/lib/redis', () => ({
  getDeferredRedisClient: async () => ({
    get: async () => cursor,
    set: checkpoint,
  }),
}));

beforeEach(async () => {
  await cleanupDbForTest();
  cursor = null;
  jest.replaceProperty(process, 'env', { ...process.env, OPENROUTER_ORG_ID: 'synthetic-org' });
});

afterEach(() => jest.restoreAllMocks());

async function insertIps(...ids: number[]) {
  await db.insert(http_ip).values(ids.map(id => ({ http_ip_id: id, http_ip: `192.0.2.${id}` })));
}

const run = () => backfillAnonymousSafetyIdentifiers(Infinity);

it('prioritizes new IPs, resumes across sparse IDs, and revisits late commits', async () => {
  await insertIps(1, 3, 4, 6, 7, 8, 9);
  expect(await run()).toEqual({ processed: 6, sweepComplete: false });
  expect(cursor).toBe('backfill:3:9');
  await insertIps(5, 10);
  expect(await run()).toEqual({ processed: 2, sweepComplete: true });
  expect(await db.select().from(identifiers).where(eq(identifiers.http_ip_id, 10))).toHaveLength(1);
  expect(await run()).toEqual({ processed: 0, sweepComplete: false });
  expect(await run()).toEqual({ processed: 0, sweepComplete: false });
  expect(await run()).toEqual({ processed: 1, sweepComplete: false });
  expect(await db.select().from(identifiers)).toHaveLength(9);
  await db.delete(http_ip).where(eq(http_ip.http_ip_id, 5));
  expect(await db.select().from(identifiers)).toHaveLength(8);
});

it('finishes a burst larger than the run budget before completing the older sweep', async () => {
  await insertIps(1, 2, 3, 4, 5, 6, 7);
  expect(await run()).toEqual({ processed: 6, sweepComplete: false });
  await insertIps(8, 9, 10, 11, 12, 13, 14);
  expect(await run()).toEqual({ processed: 6, sweepComplete: false });
  await insertIps(15);
  expect(await run()).toEqual({ processed: 3, sweepComplete: true });
  expect(await db.select().from(identifiers)).toHaveLength(15);
});

it('replays indexed pages at full speed after interruption or cursor loss', async () => {
  await insertIps(1, 2, 3, 4, 5, 6, 7);
  checkpoint
    .mockImplementationOnce(async (_key, value) => {
      cursor = value;
    })
    .mockRejectedValueOnce(new Error('checkpoint failed'));
  await expect(run()).rejects.toThrow('checkpoint failed');
  expect(cursor).toBe('backfill:6:7');
  expect(await db.select().from(identifiers)).toHaveLength(4);
  cursor = null;
  expect(await run()).toEqual({ processed: 2, sweepComplete: false });
  expect(await run()).toEqual({ processed: 1, sweepComplete: true });
  expect(await db.select().from(identifiers)).toHaveLength(7);
});

it('does not advance or store partial hashes when configuration is missing', async () => {
  await insertIps(1, 2);
  delete process.env.OPENROUTER_ORG_ID;
  jest.spyOn(console, 'error').mockImplementation(() => {});
  await expect(run()).rejects.toThrow('OPENROUTER_ORG_ID');
  expect(await db.select().from(identifiers)).toEqual([]);
  expect(cursor).toBeNull();
});
