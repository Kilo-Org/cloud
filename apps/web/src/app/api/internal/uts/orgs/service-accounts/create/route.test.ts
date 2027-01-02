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
  UTS_IDEMPOTENCY_KEY_HEADER,
  UtsOrgServiceAccountCreateResponseSchema,
  serviceAccountUserId,
} from '@kilocode/uts-contracts';
import { verifyInternalServiceCall } from '@/lib/internal-api-auth';
import * as serviceAccountService from '@/lib/service-accounts/service-account-service';
import type * as ServiceAccountServiceModule from '@/lib/service-accounts/service-account-service';
import { POST } from './route';

const mockCaptureException = jest.fn();
jest.mock('@sentry/nextjs', () => ({
  captureException: (...args: unknown[]) => mockCaptureException(...args),
  captureMessage: jest.fn(),
  setTag: jest.fn(),
  trpcMiddleware: jest.fn(),
}));
jest.mock('@/lib/service-accounts/service-account-service', () => {
  const actual = jest.requireActual<typeof ServiceAccountServiceModule>(
    '@/lib/service-accounts/service-account-service'
  );
  return {
    ...actual,
    createOrganizationServiceAccount: jest.fn(actual.createOrganizationServiceAccount),
  };
});
jest.mock('@/lib/internal-api-auth', () => ({
  verifyInternalServiceCall: jest.fn(),
}));

const admission = jest.mocked(verifyInternalServiceCall);
const createServiceAccount = jest.mocked(serviceAccountService.createOrganizationServiceAccount);
const actualCreateServiceAccount = jest.requireActual<typeof ServiceAccountServiceModule>(
  '@/lib/service-accounts/service-account-service'
).createOrganizationServiceAccount;
const development = {
  environment: 'development',
  issuer: 'https://example.test',
  origin: 'https://example.test',
} as const;
const createdOrganizationIds: string[] = [];
const createdUserIds: string[] = [];

function call(body: object, headers?: Record<string, string>) {
  return POST(
    new Request('https://example.test/api/internal/uts/orgs/service-accounts/create', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    })
  );
}

async function callJson(body: object, headers?: Record<string, string>) {
  const response = await call(body, headers);
  const parsed = await response.json();
  return {
    status: response.status,
    cache: response.headers.get('cache-control'),
    body: UtsOrgServiceAccountCreateResponseSchema.parse(parsed),
  };
}

async function seedOrganizationWithOwner() {
  const ownerId = `user-${randomUUID()}`;
  createdUserIds.push(ownerId);
  await db.insert(kilocode_users).values(
    defineTestUserInsert({
      id: ownerId,
      google_user_email: `${ownerId}@example.test`,
    })
  );
  const organizationId = randomUUID();
  createdOrganizationIds.push(organizationId);
  await db.insert(organizations).values({
    id: organizationId,
    name: `Service account idempotency ${organizationId}`,
    require_seats: false,
  });
  await db.insert(organization_memberships).values({
    organization_id: organizationId,
    kilo_user_id: ownerId,
    role: 'owner',
  });
  return { ownerId, organizationId };
}

beforeEach(() => {
  admission.mockReset().mockResolvedValue({ ok: true, deployment: development });
  mockCaptureException.mockReset();
  createServiceAccount.mockReset().mockImplementation(actualCreateServiceAccount);
});

afterEach(async () => {
  if (createdOrganizationIds.length > 0) {
    const accounts = await db
      .select({ kiloUserId: organization_service_accounts.kilo_user_id })
      .from(organization_service_accounts)
      .where(inArray(organization_service_accounts.organization_id, createdOrganizationIds));
    await db
      .delete(organization_service_accounts)
      .where(inArray(organization_service_accounts.organization_id, createdOrganizationIds));
    await db
      .delete(organization_memberships)
      .where(inArray(organization_memberships.organization_id, createdOrganizationIds));
    await db.delete(organizations).where(inArray(organizations.id, createdOrganizationIds));
    createdOrganizationIds.length = 0;
    for (const account of accounts) createdUserIds.push(account.kiloUserId);
  }
  if (createdUserIds.length > 0) {
    await db.delete(kilocode_users).where(inArray(kilocode_users.id, createdUserIds));
    createdUserIds.length = 0;
  }
});

describe('creating a service account for UTS consent', () => {
  it('replays one account for the same Idempotency-Key header and creates another for a different key', async () => {
    const { ownerId, organizationId } = await seedOrganizationWithOwner();
    const body = { appUserId: ownerId, organizationId, name: 'CI Bot' };
    const headers = { [UTS_IDEMPOTENCY_KEY_HEADER]: `sa-create.v1.${randomUUID()}` };

    const first = await callJson(body, headers);
    expect(first.status).toBe(200);
    expect(first.cache).toBe('no-store');
    expect(first.body).toMatchObject({
      outcome: 'created',
      serviceAccount: { name: 'CI Bot' },
    });

    const replayed = await callJson(body, headers);
    expect(replayed).toEqual(first);

    const rows = await db
      .select()
      .from(organization_service_accounts)
      .where(eq(organization_service_accounts.organization_id, organizationId));
    expect(rows).toHaveLength(1);
    if (first.body.outcome !== 'created') throw new Error('expected a created account');
    expect(first.body.serviceAccount.kiloUserId).toBe(serviceAccountUserId(rows[0]!.id));
    expect(rows[0]!.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    );

    const distinct = await callJson(body, {
      [UTS_IDEMPOTENCY_KEY_HEADER]: `sa-create.v1.${randomUUID()}`,
    });
    expect(distinct.status).toBe(200);
    if (distinct.body.outcome !== 'created') throw new Error('expected a created account');
    expect(distinct.body.serviceAccount.kiloUserId).not.toBe(first.body.serviceAccount.kiloUserId);
    expect(
      await db
        .select()
        .from(organization_service_accounts)
        .where(eq(organization_service_accounts.organization_id, organizationId))
    ).toHaveLength(2);
  });

  it('keeps legacy behavior without a header and fails closed for a present invalid idempotency key', async () => {
    const { ownerId, organizationId } = await seedOrganizationWithOwner();
    const body = { appUserId: ownerId, organizationId, name: 'Legacy Bot' };

    const legacyFirst = await callJson(body);
    const legacySecond = await callJson(body);
    expect(legacyFirst.status).toBe(200);
    if (legacyFirst.body.outcome !== 'created') throw new Error('expected a created account');
    if (legacySecond.body.outcome !== 'created') throw new Error('expected a created account');
    expect(legacySecond.body.serviceAccount.kiloUserId).not.toBe(
      legacyFirst.body.serviceAccount.kiloUserId
    );

    for (const invalidKey of ['', 'has space', 'value1, value2', 'x'.repeat(201)]) {
      const rejected = await callJson(body, { [UTS_IDEMPOTENCY_KEY_HEADER]: invalidKey });
      expect(rejected.status).toBe(503);
      expect(rejected.cache).toBe('no-store');
      expect(rejected.body).toEqual({ outcome: 'retry' });
    }
    expect(
      await db
        .select()
        .from(organization_service_accounts)
        .where(eq(organization_service_accounts.organization_id, organizationId))
    ).toHaveLength(2);
  });

  it('refuses to resurrect a soft-deleted account when its key is replayed', async () => {
    const { ownerId, organizationId } = await seedOrganizationWithOwner();
    const body = { appUserId: ownerId, organizationId, name: 'Deleted Bot' };
    const headers = { [UTS_IDEMPOTENCY_KEY_HEADER]: `sa-create.v1.${randomUUID()}` };

    const created = await callJson(body, headers);
    expect(created.body.outcome).toBe('created');
    const [row] = await db
      .select()
      .from(organization_service_accounts)
      .where(eq(organization_service_accounts.organization_id, organizationId));
    if (!row) throw new Error('expected a created service account');

    await db
      .update(organization_service_accounts)
      .set({ deleted_at: new Date().toISOString(), status: 'suspended' })
      .where(eq(organization_service_accounts.id, row.id));

    const replayed = await callJson(body, headers);
    expect(replayed.status).toBe(200);
    expect(replayed.body).toEqual({ outcome: 'forbidden' });
    const rows = await db
      .select()
      .from(organization_service_accounts)
      .where(eq(organization_service_accounts.organization_id, organizationId));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.deleted_at).not.toBeNull();
  });

  it('refuses to replay a suspended account as created', async () => {
    const { ownerId, organizationId } = await seedOrganizationWithOwner();
    const body = { appUserId: ownerId, organizationId, name: 'Suspended Bot' };
    const headers = { [UTS_IDEMPOTENCY_KEY_HEADER]: `sa-create.v1.${randomUUID()}` };

    const created = await callJson(body, headers);
    expect(created.body.outcome).toBe('created');
    const [row] = await db
      .select()
      .from(organization_service_accounts)
      .where(eq(organization_service_accounts.organization_id, organizationId));
    if (!row) throw new Error('expected a created service account');

    await db
      .update(organization_service_accounts)
      .set({ status: 'suspended' })
      .where(eq(organization_service_accounts.id, row.id));

    const replayed = await callJson(body, headers);
    expect(replayed.status).toBe(200);
    expect(replayed.body).toEqual({ outcome: 'forbidden' });
    const rows = await db
      .select()
      .from(organization_service_accounts)
      .where(eq(organization_service_accounts.organization_id, organizationId));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe('suspended');
  });

  it('returns 413 when the POST body exceeds the byte bound', async () => {
    const response = await call({ appUserId: 'x'.repeat(17 * 1024) });
    expect(response.status).toBe(413);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ error: 'payload_too_large' });
  });

  it('logs and captures bounded telemetry for an unexpected write failure', async () => {
    const { ownerId, organizationId } = await seedOrganizationWithOwner();
    const secret = 'secret-database-token';
    const idempotencyKey = `sa-create.v1.${randomUUID()}`;
    const error = Object.assign(new Error(`write failed for ${ownerId}: ${secret}`), {
      name: 'DatabaseError',
      status: 503,
      cause: { code: 'ECONNRESET' },
    });
    createServiceAccount.mockRejectedValueOnce(error);
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const result = await callJson(
        { appUserId: ownerId, organizationId, name: 'Secret Service Account Name' },
        { [UTS_IDEMPOTENCY_KEY_HEADER]: idempotencyKey }
      );
      expect(result.status).toBe(503);
      expect(result.cache).toBe('no-store');
      expect(result.body).toEqual({ outcome: 'retry' });

      expect(consoleError).toHaveBeenCalledTimes(1);
      const logged = JSON.parse(String(consoleError.mock.calls[0]![0]));
      expect(logged).toEqual({
        event: 'uts.org_service_account_create.error',
        error: { name: 'DatabaseError', status: 503, code: 'ECONNRESET' },
      });

      expect(mockCaptureException).toHaveBeenCalledTimes(1);
      const [capturedError, options] = mockCaptureException.mock.calls[0] as [
        Error,
        { tags: Record<string, string>; extra: { error: unknown } },
      ];
      expect(capturedError).toBeInstanceOf(Error);
      expect(capturedError.message).toBe('UTS org service account create failed');
      expect(options).toEqual({
        tags: { operation: 'uts_org_service_account_create' },
        extra: { error: { name: 'DatabaseError', status: 503, code: 'ECONNRESET' } },
      });

      const serialized = JSON.stringify({
        logged,
        capture: { message: capturedError.message, options },
      });
      for (const forbidden of [
        ownerId,
        organizationId,
        'Secret Service Account Name',
        idempotencyKey,
        secret,
        'write failed',
      ]) {
        expect(serialized).not.toContain(forbidden);
      }
    } finally {
      consoleError.mockRestore();
    }
  });

  it('drops unsafe error metadata and falls back to a bounded shape', async () => {
    const { ownerId, organizationId } = await seedOrganizationWithOwner();
    const error = Object.assign(new Error('unsafe failure'), {
      name: 'Unsafe Name!',
      status: 500.5,
      code: 'unsafe code!',
      cause: { code: 'unsafe cause code!' },
    });
    createServiceAccount.mockRejectedValueOnce(error);
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const result = await callJson({ appUserId: ownerId, organizationId, name: 'Fallback Bot' });
      expect(result.status).toBe(503);
      expect(result.cache).toBe('no-store');
      expect(result.body).toEqual({ outcome: 'retry' });

      expect(consoleError).toHaveBeenCalledTimes(1);
      const logged = JSON.parse(String(consoleError.mock.calls[0]![0]));
      expect(logged).toEqual({
        event: 'uts.org_service_account_create.error',
        error: { name: 'Error' },
      });

      expect(mockCaptureException).toHaveBeenCalledTimes(1);
      const [capturedError, options] = mockCaptureException.mock.calls[0] as [
        Error,
        { tags: Record<string, string>; extra: { error: unknown } },
      ];
      expect(capturedError.message).toBe('UTS org service account create failed');
      expect(options).toEqual({
        tags: { operation: 'uts_org_service_account_create' },
        extra: { error: { name: 'Error' } },
      });

      const serialized = JSON.stringify({
        logged,
        capture: { message: capturedError.message, options },
      });
      for (const forbidden of [
        'Unsafe Name!',
        '500.5',
        'unsafe code!',
        'unsafe cause code!',
        'unsafe failure',
      ]) {
        expect(serialized).not.toContain(forbidden);
      }
    } finally {
      consoleError.mockRestore();
    }
  });

  it('does not log or capture expected domain errors', async () => {
    const { ownerId, organizationId } = await seedOrganizationWithOwner();
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    try {
      createServiceAccount.mockRejectedValueOnce(
        new serviceAccountService.ServiceAccountLimitReachedError(5)
      );
      const limitReached = await callJson({
        appUserId: ownerId,
        organizationId,
        name: 'Limit Bot',
      });
      expect(limitReached.status).toBe(200);
      expect(limitReached.cache).toBe('no-store');
      expect(limitReached.body).toEqual({ outcome: 'limit_reached' });

      createServiceAccount.mockRejectedValueOnce(
        new serviceAccountService.ServiceAccountNotFoundError()
      );
      const forbidden = await callJson({
        appUserId: ownerId,
        organizationId,
        name: 'Missing Bot',
      });
      expect(forbidden.status).toBe(200);
      expect(forbidden.cache).toBe('no-store');
      expect(forbidden.body).toEqual({ outcome: 'forbidden' });

      expect(consoleError).not.toHaveBeenCalled();
      expect(mockCaptureException).not.toHaveBeenCalled();
    } finally {
      consoleError.mockRestore();
    }
  });

  it.each([
    ['empty', ''],
    ['whitespace only', '   '],
    ['control character', 'Bot\u0007Name'],
    ['zero-width character', '\u200b\u200b'],
    ['blank filler', '\u3164'],
    ['combining mark', '\u0301\u0301'],
    ['unpaired surrogate', '\ud800'],
    ['over length', 'x'.repeat(101)],
  ])('rejects an invalid name (%s)', async (_label, name) => {
    const { ownerId, organizationId } = await seedOrganizationWithOwner();

    const result = await callJson({ appUserId: ownerId, organizationId, name });

    expect(result.status).toBe(200);
    expect(result.cache).toBe('no-store');
    expect(result.body).toEqual({ outcome: 'invalid_name' });
    expect(createServiceAccount).not.toHaveBeenCalled();
  });
});
