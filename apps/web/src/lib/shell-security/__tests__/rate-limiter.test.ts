import { afterEach, describe, expect, it } from '@jest/globals';
import { eq } from 'drizzle-orm';
import { security_advisor_scans } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { admitShellSecurityScan } from '../rate-limiter';
import { RATE_LIMIT_PER_DAY, ShellSecurityRequestSchema } from '../schemas';

const payload = ShellSecurityRequestSchema.parse({
  apiVersion: '2026-04-01',
  source: { platform: 'openclaw', method: 'plugin', pluginVersion: '1.0.0' },
  audit: { ts: 1000, summary: { critical: 1, warn: 2, info: 3 }, findings: [] },
});

let userIds: string[] = [];

async function createUser(): Promise<string> {
  const user = await insertTestUser();
  userIds.push(user.id);
  return user.id;
}

async function seedScans(userId: string, count: number, createdAt = new Date()): Promise<void> {
  await db.insert(security_advisor_scans).values(
    Array.from({ length: count }, () => ({
      kilo_user_id: userId,
      source_platform: 'openclaw',
      source_method: 'plugin',
      findings_critical: 0,
      findings_warn: 0,
      findings_info: 0,
      created_at: createdAt.toISOString(),
    }))
  );
}

const scansOf = (userId: string) =>
  db.select().from(security_advisor_scans).where(eq(security_advisor_scans.kilo_user_id, userId));

describe('admitShellSecurityScan', () => {
  afterEach(async () => {
    for (const userId of userIds) {
      await db
        .delete(security_advisor_scans)
        .where(eq(security_advisor_scans.kilo_user_id, userId));
    }
    userIds = [];
  });

  it('records an admitted scan and reports what remains', async () => {
    const userId = await createUser();

    await expect(admitShellSecurityScan(userId, undefined, payload)).resolves.toEqual({
      allowed: true,
      remaining: RATE_LIMIT_PER_DAY - 1,
    });

    expect(await scansOf(userId)).toEqual([
      expect.objectContaining({
        source_platform: 'openclaw',
        plugin_version: '1.0.0',
        findings_critical: 1,
        findings_warn: 2,
        findings_info: 3,
      }),
    ]);
  });

  it('refuses at the limit without recording, and forgets scans older than a day', async () => {
    const limited = await createUser();
    await seedScans(limited, RATE_LIMIT_PER_DAY);
    await expect(admitShellSecurityScan(limited, undefined, payload)).resolves.toEqual({
      allowed: false,
      remaining: 0,
    });
    expect(await scansOf(limited)).toHaveLength(RATE_LIMIT_PER_DAY);

    const rested = await createUser();
    await seedScans(rested, RATE_LIMIT_PER_DAY, new Date(Date.now() - 25 * 60 * 60 * 1000));
    await expect(admitShellSecurityScan(rested, undefined, payload)).resolves.toMatchObject({
      allowed: true,
    });
  });

  it('never admits more than the remaining quota to a concurrent burst', async () => {
    const userId = await createUser();
    await seedScans(userId, RATE_LIMIT_PER_DAY - 2);

    const results = await Promise.all(
      Array.from({ length: 10 }, () => admitShellSecurityScan(userId, undefined, payload))
    );

    expect(results.filter(result => result.allowed)).toHaveLength(2);
    expect(await scansOf(userId)).toHaveLength(RATE_LIMIT_PER_DAY);
  });
});
