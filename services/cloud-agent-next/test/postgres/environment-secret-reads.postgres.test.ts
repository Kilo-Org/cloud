import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { createDrizzleClient } from '@kilocode/db/client';
import { cloud_agent_environment_secret_reads } from '@kilocode/db/schema';
import {
  hasRecentEnvironmentSecretRead,
  recordEnvironmentSecretRead,
} from '../../src/environment-secret-reads.js';

const connectionString = process.env.POSTGRES_URL;
if (
  !connectionString ||
  !['localhost', '127.0.0.1', '[::1]'].includes(new URL(connectionString).hostname)
) {
  throw new Error('Secret-read marker tests require a migrated local test database');
}
const client = createDrizzleClient({ connectionString, ssl: false });
const environmentId = randomUUID();
const userOwner = { type: 'user' as const, id: `oauth/test-${randomUUID()}` };
const otherUserOwner = { type: 'user' as const, id: `oauth/test-${randomUUID()}` };
const organizationId = randomUUID();

beforeEach(async () => {
  await client.db
    .delete(cloud_agent_environment_secret_reads)
    .where(eq(cloud_agent_environment_secret_reads.environment_id, environmentId));
});

afterAll(async () => {
  await client.db
    .delete(cloud_agent_environment_secret_reads)
    .where(eq(cloud_agent_environment_secret_reads.environment_id, environmentId));
  await client.pool.end();
});

it('shows a marker only to the owner that recorded it', async () => {
  await recordEnvironmentSecretRead(client.db, userOwner, environmentId);
  await expect(hasRecentEnvironmentSecretRead(client.db, userOwner, environmentId)).resolves.toBe(
    true
  );
  await expect(
    hasRecentEnvironmentSecretRead(client.db, otherUserOwner, environmentId)
  ).resolves.toBe(false);
});

it('normalizes organization and environment ids', async () => {
  await recordEnvironmentSecretRead(
    client.db,
    { type: 'organization', id: organizationId.toUpperCase() },
    environmentId.toUpperCase()
  );
  await expect(
    hasRecentEnvironmentSecretRead(
      client.db,
      { type: 'organization', id: organizationId },
      environmentId
    )
  ).resolves.toBe(true);
  await expect(
    hasRecentEnvironmentSecretRead(
      client.db,
      { type: 'organization', id: organizationId },
      environmentId.toUpperCase()
    )
  ).resolves.toBe(true);
});

it('ignores an expired marker', async () => {
  await recordEnvironmentSecretRead(client.db, userOwner, environmentId, Date.now() - 10 * 60_000);
  await expect(hasRecentEnvironmentSecretRead(client.db, userOwner, environmentId)).resolves.toBe(
    false
  );
});
