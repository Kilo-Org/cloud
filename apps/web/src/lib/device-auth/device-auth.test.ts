import { randomUUID } from 'node:crypto';
import { device_auth_requests } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { inArray } from 'drizzle-orm';
import { cleanupExpiredDeviceAuthRequests } from './device-auth';

test('deletes only expired device requests', async () => {
  const expired = randomUUID();
  const live = randomUUID();
  const fixture = inArray(device_auth_requests.id, [expired, live]);
  await db.insert(device_auth_requests).values([
    { id: expired, code: randomUUID(), expires_at: new Date(Date.now() - 1000).toISOString() },
    { id: live, code: randomUUID(), expires_at: new Date(Date.now() + 600_000).toISOString() },
  ]);
  try {
    await cleanupExpiredDeviceAuthRequests();
    const remaining = await db
      .select({ id: device_auth_requests.id })
      .from(device_auth_requests)
      .where(fixture);
    expect(remaining).toEqual([{ id: live }]);
  } finally {
    await db.delete(device_auth_requests).where(fixture);
  }
});
