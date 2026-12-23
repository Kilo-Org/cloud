import { randomUUID } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import {
  kilocode_users,
  organization_memberships,
  organization_service_accounts,
  organizations,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { defineTestUserInsert } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  UTS_SERVICE_ACCOUNT_IDEMPOTENCY_HEADER,
  UtsOrgServiceAccountCreateResponseSchema,
} from '@kilocode/uts-contracts';
import { verifyInternalServiceCall } from '@/lib/internal-api-auth';
import { POST } from './route';

jest.mock('@/lib/internal-api-auth', () => ({
  verifyInternalServiceCall: jest.fn(),
}));

const admission = jest.mocked(verifyInternalServiceCall);
const development = {
  environment: 'development',
  issuer: 'https://example.test',
  origin: 'https://example.test',
} as const;
const CREATE_PATH = '/api/internal/uts/orgs/service-accounts/create';
const userIds: string[] = [];
const organizationIds: string[] = [];

function createRequest(body: object, headerKey?: string): Request {
  return new Request(`https://example.test${CREATE_PATH}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(headerKey === undefined ? {} : { [UTS_SERVICE_ACCOUNT_IDEMPOTENCY_HEADER]: headerKey }),
    },
    body: JSON.stringify(body),
  });
}

async function seedOwner() {
  const id = `owner-${randomUUID()}`;
  userIds.push(id);
  await db.insert(kilocode_users).values(
    defineTestUserInsert({
      id,
      google_user_email: `${id}@example.test`,
    })
  );
  return id;
}

async function seedOrganization(name: string) {
  const id = randomUUID();
  organizationIds.push(id);
  await db.insert(organizations).values({
    id,
    name,
    require_seats: false,
  });
  return id;
}

async function seedMembership(
  organizationId: string,
  userId: string,
  role: 'owner' | 'admin' | 'member'
) {
  await db
    .insert(organization_memberships)
    .values({ organization_id: organizationId, kilo_user_id: userId, role });
}

async function seedServiceAccounts(organizationId: string, count: number) {
  const accounts = Array.from({ length: count }, () => {
    const id = randomUUID();
    return { id, kiloUserId: `bot-sa-${id}` };
  });
  userIds.push(...accounts.map(account => account.kiloUserId));
  await db.insert(kilocode_users).values(
    accounts.map(account =>
      defineTestUserInsert({
        id: account.kiloUserId,
        google_user_email: `${account.kiloUserId}@example.test`,
        is_bot: true,
      })
    )
  );
  await db.insert(organization_service_accounts).values(
    accounts.map(account => ({
      id: account.id,
      organization_id: organizationId,
      kilo_user_id: account.kiloUserId,
      name: `Seeded Bot ${account.id.slice(0, 8)}`,
      status: 'active' as const,
    }))
  );
}

beforeEach(() => {
  admission.mockReset().mockResolvedValue({ ok: true, deployment: development });
});

afterEach(async () => {
  if (organizationIds.length > 0) {
    const accounts = await db
      .select({ kiloUserId: organization_service_accounts.kilo_user_id })
      .from(organization_service_accounts)
      .where(inArray(organization_service_accounts.organization_id, organizationIds));
    userIds.push(...accounts.map(account => account.kiloUserId));
    await db
      .delete(organization_service_accounts)
      .where(inArray(organization_service_accounts.organization_id, organizationIds));
    await db
      .delete(organization_memberships)
      .where(inArray(organization_memberships.organization_id, organizationIds));
    await db.delete(organizations).where(inArray(organizations.id, organizationIds));
    organizationIds.length = 0;
  }
  if (userIds.length > 0) {
    await db.delete(kilocode_users).where(inArray(kilocode_users.id, userIds));
    userIds.length = 0;
  }
});

describe('POST /api/internal/uts/orgs/service-accounts/create', () => {
  it('creates a Service Account and reconciles retries across header/body canonical keys', async () => {
    const ownerId = await seedOwner();
    const organizationId = await seedOrganization('Idempotent Service Accounts');
    await seedMembership(organizationId, ownerId, 'owner');
    const key = randomUUID();
    const body = {
      appUserId: ownerId,
      organizationId,
      name: 'Agency Bot',
      idempotencyKey: key,
    };

    const first = await POST(createRequest(body, key.toUpperCase()));
    expect(first.status).toBe(200);
    const firstBody = UtsOrgServiceAccountCreateResponseSchema.parse(await first.json());
    expect(firstBody).toEqual({
      outcome: 'created',
      serviceAccount: { kiloUserId: `bot-sa-${key}`, name: 'Agency Bot' },
    });

    // A retry carrying only the header (the legacy-body wire shape) reconciles the same row.
    const retry = await POST(createRequest({ ...body, idempotencyKey: undefined }, key));
    expect(retry.status).toBe(200);
    expect(UtsOrgServiceAccountCreateResponseSchema.parse(await retry.json())).toEqual(firstBody);

    const rows = await db
      .select({
        id: organization_service_accounts.id,
        kiloUserId: organization_service_accounts.kilo_user_id,
        name: organization_service_accounts.name,
      })
      .from(organization_service_accounts)
      .where(eq(organization_service_accounts.organization_id, organizationId));
    expect(rows).toEqual([{ id: key, kiloUserId: `bot-sa-${key}`, name: 'Agency Bot' }]);
  });

  it('returns retry when the body idempotencyKey is malformed', async () => {
    const response = await POST(
      createRequest({
        appUserId: 'owner-1',
        organizationId: randomUUID(),
        name: 'Agency Bot',
        idempotencyKey: 'not-a-uuid',
      })
    );

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ outcome: 'retry' });
  });

  it('returns retry when the header and body idempotency keys differ', async () => {
    const bodyKey = randomUUID();
    const response = await POST(
      createRequest(
        {
          appUserId: 'owner-1',
          organizationId: randomUUID(),
          name: 'Agency Bot',
          idempotencyKey: bodyKey,
        },
        randomUUID()
      )
    );

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ outcome: 'retry' });
  });

  it('returns retry when the idempotency key conflicts with an existing Service Account', async () => {
    const ownerId = await seedOwner();
    const organizationId = await seedOrganization('Conflicting Service Accounts');
    await seedMembership(organizationId, ownerId, 'owner');
    const key = randomUUID();
    const created = await POST(
      createRequest({
        appUserId: ownerId,
        organizationId,
        name: 'First Bot',
        idempotencyKey: key,
      })
    );
    expect(created.status).toBe(200);

    const conflict = await POST(
      createRequest({
        appUserId: ownerId,
        organizationId,
        name: 'Second Bot',
        idempotencyKey: key,
      })
    );
    expect(conflict.status).toBe(503);
    expect(await conflict.json()).toEqual({ outcome: 'retry' });

    const rows = await db
      .select({ name: organization_service_accounts.name })
      .from(organization_service_accounts)
      .where(eq(organization_service_accounts.organization_id, organizationId));
    expect(rows).toEqual([{ name: 'First Bot' }]);
  });

  it('reconciles a retry at the quota boundary and reports limit_reached for a new key', async () => {
    const ownerId = await seedOwner();
    const organizationId = await seedOrganization('Full Service Accounts');
    await seedMembership(organizationId, ownerId, 'owner');
    const key = randomUUID();
    const body = {
      appUserId: ownerId,
      organizationId,
      name: 'Boundary Bot',
      idempotencyKey: key,
    };
    const created = await POST(createRequest(body, key));
    expect(created.status).toBe(200);
    const createdBody = UtsOrgServiceAccountCreateResponseSchema.parse(await created.json());
    expect(createdBody.outcome).toBe('created');

    await seedServiceAccounts(organizationId, 99);

    const retried = await POST(createRequest(body, key));
    expect(retried.status).toBe(200);
    expect(UtsOrgServiceAccountCreateResponseSchema.parse(await retried.json())).toEqual(
      createdBody
    );

    const limited = await POST(createRequest({ ...body, idempotencyKey: randomUUID() }));
    expect(limited.status).toBe(200);
    expect(await limited.json()).toEqual({ outcome: 'limit_reached' });
  });
});
