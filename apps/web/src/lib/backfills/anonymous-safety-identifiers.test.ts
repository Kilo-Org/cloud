import { eq } from 'drizzle-orm';
import { anonymous_safety_identifiers as identifiers, http_ip } from '@kilocode/db';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { backfillAnonymousSafetyIdentifiers } from './anonymous-safety-identifiers';

jest.mock('./batch', () => ({ BACKFILL_BATCH_SIZE: 2, BACKFILL_BATCHES_PER_REQUEST: 2 }));

let cursor: number | null;
jest.mock('@kilocode/web-shared/lib/redis', () => ({
  getDeferredRedisClient: async () => ({
    get: async () => cursor?.toString() ?? null,
    set: async (_key: string, value: number) => {
      cursor = value;
    },
    del: async () => {
      cursor = null;
    },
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
  await insertIps(1, 3, 4, 6, 7);
  expect(await run()).toEqual({ processed: 4, sweepComplete: false });
  expect(cursor).toBe(3);
  await insertIps(5, 9);
  expect(await run()).toEqual({ processed: 2, sweepComplete: true });
  expect(await db.select().from(identifiers).where(eq(identifiers.http_ip_id, 9))).toHaveLength(1);
  expect(await run()).toEqual({ processed: 1, sweepComplete: false });
  expect(await db.select().from(identifiers)).toHaveLength(7);
  expect(await run()).toEqual({ processed: 0, sweepComplete: false });
  await db.delete(http_ip).where(eq(http_ip.http_ip_id, 5));
  expect(await db.select().from(identifiers)).toHaveLength(6);
});

it('does not advance or store partial hashes when configuration is missing', async () => {
  await insertIps(1, 2);
  delete process.env.OPENROUTER_ORG_ID;
  jest.spyOn(console, 'error').mockImplementation(() => {});
  await expect(run()).rejects.toThrow('OPENROUTER_ORG_ID');
  expect(await db.select().from(identifiers)).toEqual([]);
  expect(cursor).toBeNull();
});
