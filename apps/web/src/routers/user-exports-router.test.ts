import { TRPCError } from '@trpc/server';
import { isCloudDataExportUIEnabled } from '@/lib/user-data-export-ui';

jest.mock('@/lib/user-data-export-ui', () => ({
  isCloudDataExportUIEnabled: jest.fn(async () => false),
}));
jest.mock('@vercel/functions', () => {
  const actual: Record<string, unknown> = jest.requireActual('@vercel/functions');
  return { ...actual, waitUntil: jest.fn() };
});
import { eq, sql } from 'drizzle-orm';
import { waitUntil } from '@vercel/functions';
import {
  DOWNLOAD_CODE_LENGTH,
  USER_EXPORTS_STATUS_BATCH_LIMIT,
} from '@/app/(app)/data-exports/data-export-contract';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  magic_link_tokens,
  organization_memberships,
  organization_sso_domains,
  organizations,
  user_data_exports,
  type User,
} from '@kilocode/db/schema';
import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { createCallerForRouter } from '@/routers/router-test-caller';
import { __test__, userExportsRouter } from '@/routers/user-exports-router';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';

// Partial mocks: `@kilocode/web-shared/lib/email` also exports the template registry that sibling
// routers read at import time, so the real module must stay intact.
jest.mock('@kilocode/web-shared/lib/email', () => {
  const actual: Record<string, unknown> = jest.requireActual('@kilocode/web-shared/lib/email');
  return { ...actual, sendDataExportDownloadCodeEmail: jest.fn() };
});
// The firewall check needs a request scope, which the tRPC caller does not have.
jest.mock('@/lib/auth/data-export-download-code-rate-limit', () => ({
  isDataExportDownloadCodeRateLimited: jest.fn(),
}));
jest.mock('@/lib/user-data-export-worker-client', () => {
  const actual: Record<string, unknown> = jest.requireActual(
    '@/lib/user-data-export-worker-client'
  );
  return {
    ...actual,
    dispatchUserDataExport: jest.fn(),
    requestUserDataExportDownload: jest.fn(),
  };
});
jest.mock('@kilocode/web-shared/lib/organizations/organization-sso-policy', () => {
  const actual = jest.requireActual<typeof organizationSsoPolicy>(
    '@kilocode/web-shared/lib/organizations/organization-sso-policy'
  );
  return {
    ...actual,
    resolveEffectiveOrganizationSsoPolicies: jest.fn((ids: readonly string[]) =>
      actual.resolveEffectiveOrganizationSsoPolicies(ids)
    ),
  };
});

import { isDataExportDownloadCodeRateLimited } from '@/lib/auth/data-export-download-code-rate-limit';
import { sendDataExportDownloadCodeEmail } from '@kilocode/web-shared/lib/email';
import type * as organizationSsoPolicy from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { resolveEffectiveOrganizationSsoPolicies } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import {
  dispatchUserDataExport,
  requestUserDataExportDownload,
} from '@/lib/user-data-export-worker-client';

const testRouter = createTRPCRouter({ userExports: userExportsRouter });

const mockRateLimited = jest.mocked(isDataExportDownloadCodeRateLimited);
const mockSendCode = jest.mocked(sendDataExportDownloadCodeEmail);
const mockWorkerDownload = jest.mocked(requestUserDataExportDownload);
const mockWorkerDispatch = jest.mocked(dispatchUserDataExport);
type WorkerDispatchResult = Awaited<ReturnType<typeof dispatchUserDataExport>>;
const mockWaitUntil = jest.mocked(waitUntil);
const mockResolveSsoPolicies = jest.mocked(resolveEffectiveOrganizationSsoPolicies);

const OWNER_EMAIL = 'data-export-owner@admin.example.com';
const EMAIL_CANARY = 'canary-pii-marker@example.com';

let owner: User;
let stranger: User;
let canaryUser: User;

beforeAll(async () => {
  owner = await insertTestUser({
    google_user_email: OWNER_EMAIL,
    is_admin: true,
  });
  stranger = await insertTestUser({ google_user_email: 'data-export-stranger@example.com' });
  canaryUser = await insertTestUser({ google_user_email: EMAIL_CANARY });
});

beforeEach(() => {
  jest.clearAllMocks();
  mockRateLimited.mockResolvedValue(false);
  mockSendCode.mockResolvedValue({ sent: true });
  mockWorkerDispatch.mockResolvedValue({ kind: 'accepted' });
  mockWorkerDownload.mockResolvedValue({
    kind: 'available',
    downloadUrl: 'https://r2.example.com/signed-export',
    expiresAt: new Date(Date.now() + 300_000).toISOString(),
  });
});

afterEach(async () => {
  await db.delete(user_data_exports).where(eq(user_data_exports.kilo_user_id, owner.id));
  await db.delete(user_data_exports).where(eq(user_data_exports.kilo_user_id, stranger.id));
  await db.execute(sql`DELETE FROM magic_link_tokens WHERE email = ${OWNER_EMAIL}`);
});

async function insertReadyExport(kiloUserId: string, createdAt?: string): Promise<string> {
  const [row] = await db
    .insert(user_data_exports)
    .values({
      kilo_user_id: kiloUserId,
      ...(createdAt !== undefined && { created_at: createdAt }),
      snapshot_at: new Date().toISOString(),
      status: 'ready',
      r2_object_key: `exports/${crypto.randomUUID()}/export.jsonl.gz`,
      size_bytes: 1,
      completed_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 60_000).toISOString(),
    })
    .returning({ id: user_data_exports.id });
  return row.id;
}

async function insertReadyOrganizationExport(
  requesterId: string,
  organizationId: string,
  createdAt?: string
): Promise<string> {
  const [row] = await db
    .insert(user_data_exports)
    .values({
      kilo_user_id: requesterId,
      subject_type: 'organization',
      organization_id: organizationId,
      ...(createdAt !== undefined && { created_at: createdAt }),
      snapshot_at: new Date().toISOString(),
      status: 'ready',
      r2_object_key: `exports/${crypto.randomUUID()}/export.jsonl.gz`,
      size_bytes: 1,
      completed_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 60_000).toISOString(),
    })
    .returning({ id: user_data_exports.id });
  return row.id;
}

/** Reads the emailed code out of the mocked sender. */
function lastEmailedCode(): string {
  const call = mockSendCode.mock.calls.at(-1);
  if (!call) throw new Error('no download code email was sent');
  return call[1].code;
}

async function requestCode(kiloUserId: string, exportId: string) {
  const caller = await createCallerForRouter(testRouter, kiloUserId);
  const { challengeId } = await caller.userExports.requestDownloadCode({ exportId });
  return { caller, challengeId, code: lastEmailedCode() };
}

describe('user export UI access', () => {
  it('rejects token authentication before evaluating UI eligibility', async () => {
    const caller = userExportsRouter.createCaller({ user: stranger, authViaToken: true });

    await expect(caller.uiAccess()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(isCloudDataExportUIEnabled).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    'evaluates %s for the authenticated opaque user ID, not the email',
    async enabled => {
      jest.mocked(isCloudDataExportUIEnabled).mockResolvedValueOnce(enabled);
      const caller = await createCallerForRouter(testRouter, stranger.id);

      await expect(caller.userExports.uiAccess()).resolves.toEqual({
        enabled,
        email: stranger.google_user_email,
      });
      expect(isCloudDataExportUIEnabled).toHaveBeenCalledWith(stranger.id);
      expect(isCloudDataExportUIEnabled).not.toHaveBeenCalledWith(stranger.google_user_email);
    }
  );

  it('never forwards an email-shaped canary to the flag evaluation', async () => {
    const caller = await createCallerForRouter(testRouter, canaryUser.id);

    await expect(caller.userExports.uiAccess()).resolves.toMatchObject({ email: EMAIL_CANARY });
    expect(isCloudDataExportUIEnabled).toHaveBeenCalledWith(canaryUser.id);
    expect(isCloudDataExportUIEnabled).not.toHaveBeenCalledWith(EMAIL_CANARY);
  });

  it('keeps existing export APIs available when the UI flag is off', async () => {
    const caller = await createCallerForRouter(testRouter, stranger.id);
    await expect(caller.userExports.uiAccess()).resolves.toMatchObject({ enabled: false });
    await expect(caller.userExports.request()).resolves.toMatchObject({
      subjectType: 'user',
      status: 'queued',
    });
  });
});

describe('user exports router guards and serialization', () => {
  it('rejects a bearer token that is not a device session', () => {
    expect(() => __test__.requireSignedInSession({ authViaToken: true })).toThrow(TRPCError);
    expect(() => __test__.requireSignedInSession({ authViaToken: false })).not.toThrow();
  });

  it('accepts the mobile app device session, which is a first-party sign-in', () => {
    expect(() =>
      __test__.requireSignedInSession({ authViaToken: true, deviceSessionId: 'device-session' })
    ).not.toThrow();
  });

  it('allows non-admin users to access their personal exports', async () => {
    const caller = await createCallerForRouter(testRouter, stranger.id);
    await expect(caller.userExports.list()).resolves.toEqual({ exports: [], nextCursor: null });
    await expect(caller.userExports.request()).resolves.toMatchObject({
      subjectType: 'user',
      status: 'queued',
    });
  });

  it('normalizes database timestamp text into strict UTC ISO strings', () => {
    expect(
      __test__.serialize({
        id: 'f477a317-7f63-4ab0-b5cc-0066b8b7478d',
        subject_type: 'user',
        organization_id: null,
        organization_name: null,
        status: 'ready',
        requested_at: '2026-08-08 12:00:00+00',
        started_at: null,
        completed_at: '2026-08-08 12:01:00+00',
        expires_at: '2026-08-15 12:01:00+00',
        size_bytes: '2048',
        row_count: 42,
        failure_message: null,
        dispatch_generation: 0,
      })
    ).toMatchObject({
      requestedAt: '2026-08-08T12:00:00.000Z',
      sizeBytes: 2048,
      rowCount: 42,
    });
  });

  it('lists only exports owned by the authenticated user', async () => {
    await db.insert(user_data_exports).values([
      { kilo_user_id: owner.id, snapshot_at: new Date().toISOString() },
      { kilo_user_id: stranger.id, snapshot_at: new Date().toISOString() },
    ]);

    const caller = await createCallerForRouter(testRouter, owner.id);
    const result = await caller.userExports.list();

    expect(result.exports).toHaveLength(1);
    const [row] = await db
      .select({ id: user_data_exports.id })
      .from(user_data_exports)
      .where(eq(user_data_exports.kilo_user_id, owner.id));
    expect(result.exports[0]?.id).toBe(row.id);
  });

  it('returns redacted failure details for failed exports', async () => {
    await db.insert(user_data_exports).values({
      kilo_user_id: owner.id,
      snapshot_at: new Date().toISOString(),
      status: 'failed',
      last_error_redacted: 'The export could not be completed after multiple attempts.',
    });

    const result = await (await createCallerForRouter(testRouter, owner.id)).userExports.list();

    expect(result.exports[0]?.failureMessage).toBe(
      'The export could not be completed after multiple attempts.'
    );
  });

  it('uses the fixed August 2 08:40 UTC data cutoff for new exports', async () => {
    const caller = await createCallerForRouter(testRouter, owner.id);

    const requested = await caller.userExports.request();
    const [row] = await db
      .select({ snapshotAt: user_data_exports.snapshot_at })
      .from(user_data_exports)
      .where(eq(user_data_exports.id, requested.id));

    expect(new Date(row.snapshotAt).toISOString()).toBe('2026-08-02T08:40:00.000Z');
  });

  it('allows an immediate fresh request after a failed export', async () => {
    const [failed] = await db
      .insert(user_data_exports)
      .values({
        kilo_user_id: owner.id,
        snapshot_at: new Date().toISOString(),
        status: 'failed',
        failure_code: 'queue_delivery_exhausted',
        last_error_redacted: 'The export could not be completed after multiple attempts.',
      })
      .returning({ id: user_data_exports.id });

    const requested = await (
      await createCallerForRouter(testRouter, owner.id)
    ).userExports.request();

    expect(requested.id).not.toBe(failed.id);
    expect(requested.status).toBe('queued');
    const rows = await db
      .select({ id: user_data_exports.id, status: user_data_exports.status })
      .from(user_data_exports)
      .where(eq(user_data_exports.kilo_user_id, owner.id));
    expect(rows).toEqual(
      expect.arrayContaining([
        { id: failed.id, status: 'failed' },
        { id: requested.id, status: 'queued' },
      ])
    );
  });

  it('allows a fresh request when a ready export exists but is past the throttle window', async () => {
    const pastThrottle = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();
    const [ready] = await db
      .insert(user_data_exports)
      .values({
        kilo_user_id: owner.id,
        snapshot_at: pastThrottle,
        status: 'ready',
        r2_object_key: `exports/${crypto.randomUUID()}/export.jsonl.gz`,
        size_bytes: 1,
        requested_at: pastThrottle,
        completed_at: pastThrottle,
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      })
      .returning({ id: user_data_exports.id });

    const requested = await (
      await createCallerForRouter(testRouter, owner.id)
    ).userExports.request();

    // A still-downloadable ready export must not short-circuit a new request.
    expect(requested.id).not.toBe(ready.id);
    expect(requested.status).toBe('queued');
  });

  it('throttles a recent non-failed personal export', async () => {
    const now = new Date().toISOString();
    await db.insert(user_data_exports).values({
      kilo_user_id: owner.id,
      snapshot_at: now,
      status: 'ready',
      r2_object_key: `exports/${crypto.randomUUID()}/export.jsonl.gz`,
      size_bytes: 1,
      requested_at: now,
      completed_at: now,
      expires_at: new Date(Date.now() + 60_000).toISOString(),
    });

    const caller = await createCallerForRouter(testRouter, owner.id);

    await expect(caller.userExports.request()).rejects.toMatchObject({
      code: 'TOO_MANY_REQUESTS',
      message: 'You can request one data export every 24 hours',
    });
  });

  it('throttles a recent non-failed organization export', async () => {
    const organization = await createTestOrganization('Export Recent Org Throttle', owner.id, 0);
    const now = new Date().toISOString();
    await db.insert(user_data_exports).values({
      kilo_user_id: owner.id,
      subject_type: 'organization',
      organization_id: organization.id,
      snapshot_at: now,
      status: 'ready',
      r2_object_key: `exports/${crypto.randomUUID()}/export.jsonl.gz`,
      size_bytes: 1,
      requested_at: now,
      completed_at: now,
      expires_at: new Date(Date.now() + 60_000).toISOString(),
    });
    const caller = await createCallerForRouter(testRouter, owner.id);

    await expect(
      caller.userExports.requestOrganization({ organizationId: organization.id })
    ).rejects.toMatchObject({
      code: 'TOO_MANY_REQUESTS',
      message: 'This organization can have one data export every 24 hours',
    });
  });

  it('prefers an active export over a newer recent non-active export', async () => {
    const now = new Date().toISOString();
    const old = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
    await db.insert(user_data_exports).values({
      kilo_user_id: owner.id,
      snapshot_at: now,
      status: 'ready',
      r2_object_key: `exports/${crypto.randomUUID()}/export.jsonl.gz`,
      size_bytes: 1,
      requested_at: now,
      completed_at: now,
      expires_at: new Date(Date.now() + 60_000).toISOString(),
    });
    const [active] = await db
      .insert(user_data_exports)
      .values({
        kilo_user_id: owner.id,
        snapshot_at: old,
        status: 'queued',
        requested_at: old,
        created_at: old,
      })
      .returning({ id: user_data_exports.id });

    const caller = await createCallerForRouter(testRouter, owner.id);
    const requested = await caller.userExports.request();

    expect(requested.id).toBe(active.id);
    expect(requested.status).toBe('queued');
  });

  it('records the organization as the subject, leaving the requester as who asked', async () => {
    const organization = await createTestOrganization('Export Org Subject', owner.id, 0);
    const caller = await createCallerForRouter(testRouter, owner.id);

    const requested = await caller.userExports.requestOrganization({
      organizationId: organization.id,
    });

    expect(requested.subjectType).toBe('organization');
    expect(requested.organizationId).toBe(organization.id);
    const [row] = await db
      .select({
        subjectType: user_data_exports.subject_type,
        organizationId: user_data_exports.organization_id,
        kiloUserId: user_data_exports.kilo_user_id,
      })
      .from(user_data_exports)
      .where(eq(user_data_exports.id, requested.id));
    // The requester is recorded, but the subject is the organization. Confusing the two
    // is what would make an organization export return the admin's own rows.
    expect(row).toEqual({
      subjectType: 'organization',
      organizationId: organization.id,
      kiloUserId: owner.id,
    });
  });

  // The two subjects are tracked separately, so a personal export generating must not
  // consume the organization's slot or vice versa.
  it('allows a personal and an organization export to be active at once', async () => {
    const organization = await createTestOrganization('Export Org Parallel', owner.id, 0);
    const caller = await createCallerForRouter(testRouter, owner.id);

    const personal = await caller.userExports.request();
    const organizationExport = await caller.userExports.requestOrganization({
      organizationId: organization.id,
    });

    expect(personal.id).not.toBe(organizationExport.id);
    expect(personal.status).toBe('queued');
    expect(organizationExport.status).toBe('queued');
  });

  // Keyed on the organization rather than the requester, so a second admin pressing the
  // button joins the export already running instead of generating a duplicate copy.
  it('returns the in-flight organization export rather than starting a second', async () => {
    const organization = await createTestOrganization('Export Org Single', owner.id, 0);
    const caller = await createCallerForRouter(testRouter, owner.id);

    const first = await caller.userExports.requestOrganization({
      organizationId: organization.id,
    });
    const second = await caller.userExports.requestOrganization({
      organizationId: organization.id,
    });

    expect(second.id).toBe(first.id);
    const rows = await db
      .select({ id: user_data_exports.id })
      .from(user_data_exports)
      .where(eq(user_data_exports.organization_id, organization.id));
    expect(rows).toHaveLength(1);
  });

  it('lists an organization export alongside personal ones and labels each', async () => {
    const organization = await createTestOrganization('Export Org Listing', owner.id, 0);
    const caller = await createCallerForRouter(testRouter, owner.id);
    await caller.userExports.request();
    await caller.userExports.requestOrganization({ organizationId: organization.id });

    const result = await caller.userExports.list();

    expect(
      result.exports.map(record => [record.subjectType, record.organizationName]).sort()
    ).toEqual([
      ['organization', 'Export Org Listing'],
      ['user', null],
    ]);
  });

  it('offers only organizations the caller may export', async () => {
    const organization = await createTestOrganization('Export Org Offered', owner.id, 0);

    const result = await (
      await createCallerForRouter(testRouter, owner.id)
    ).userExports.exportableOrganizations();

    expect(result.organizations).toEqual(
      expect.arrayContaining([{ id: organization.id, name: 'Export Org Offered' }])
    );
  });

  // An owner of a parent organization inherits access to its children, so the request
  // path accepts a child the caller has no direct membership in. Offering only direct
  // memberships would let that request succeed and then leave the export invisible.
  // Discovery uses the caller's memberships to select candidates and the shared
  // organizationExportAccess predicate to authorize them, so the list and request paths
  // reach the same verdict. This walks the whole role and inheritance matrix and asserts
  // they agree.
  it.each([
    ['owner', true],
    ['admin', true],
    ['member', false],
    ['billing_manager', false],
  ] as const)('offers and admits a direct %s consistently', async (role, allowed) => {
    const organization = await createTestOrganization(`Export Org Role ${role}`, stranger.id, 0);
    const actor = await insertTestUser({
      google_user_email: `data-export-role-${role}@admin.example.com`,
      is_admin: true,
    });
    await db.insert(organization_memberships).values({
      organization_id: organization.id,
      kilo_user_id: actor.id,
      role,
    });
    const caller = await createCallerForRouter(testRouter, actor.id);

    const offered = await caller.userExports.exportableOrganizations();
    expect(offered.organizations.map(item => item.id).includes(organization.id)).toBe(allowed);

    const request = caller.userExports.requestOrganization({ organizationId: organization.id });
    if (allowed) await expect(request).resolves.toMatchObject({ subjectType: 'organization' });
    else await expect(request).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it.each([
    ['owner', true],
    ['admin', true],
    ['member', false],
  ] as const)('offers and admits a parent-organization %s consistently', async (role, allowed) => {
    const parent = await createTestOrganization(`Export Parent ${role}`, stranger.id, 0);
    const child = await createTestOrganization(`Export Child ${role}`, stranger.id, 0);
    await db
      .update(organizations)
      .set({ parent_organization_id: parent.id })
      .where(eq(organizations.id, child.id));
    const actor = await insertTestUser({
      google_user_email: `data-export-parent-${role}@admin.example.com`,
      is_admin: true,
    });
    await db.insert(organization_memberships).values({
      organization_id: parent.id,
      kilo_user_id: actor.id,
      role,
    });
    const caller = await createCallerForRouter(testRouter, actor.id);

    const offered = await caller.userExports.exportableOrganizations();
    expect(offered.organizations.map(item => item.id).includes(child.id)).toBe(allowed);

    const request = caller.userExports.requestOrganization({ organizationId: child.id });
    if (allowed) await expect(request).resolves.toMatchObject({ subjectType: 'organization' });
    else await expect(request).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it.each(['owner', 'admin'] as const)(
    'resolves child export access across organization lifecycle states for %s',
    async role => {
      const parent = await createTestOrganization('Export Lifecycle Parent', stranger.id, 0);
      const child = await createTestOrganization('Export Lifecycle Child', stranger.id, 0);
      await db
        .update(organizations)
        .set({ parent_organization_id: parent.id })
        .where(eq(organizations.id, child.id));
      await db.insert(organization_memberships).values({
        organization_id: parent.id,
        kilo_user_id: owner.id,
        role,
      });
      const caller = await createCallerForRouter(testRouter, owner.id);
      expect(
        (await caller.userExports.exportableOrganizations()).organizations.map(org => org.id)
      ).toContain(child.id);

      await expect(
        caller.userExports.requestOrganization({ organizationId: child.id })
      ).resolves.toMatchObject({ subjectType: 'organization' });
      const exportId = await insertReadyOrganizationExport(owner.id, child.id);

      await db
        .update(organizations)
        .set({ deleted_at: new Date().toISOString() })
        .where(eq(organizations.id, parent.id));
      expect(
        (await caller.userExports.exportableOrganizations()).organizations.map(org => org.id)
      ).not.toContain(child.id);

      await expect(
        caller.userExports.requestOrganization({ organizationId: child.id })
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
      await expect(caller.userExports.requestDownloadCode({ exportId })).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });

      await db.insert(organization_memberships).values({
        organization_id: child.id,
        kilo_user_id: owner.id,
        role,
      });
      expect(
        (await caller.userExports.exportableOrganizations()).organizations.map(org => org.id)
      ).toContain(child.id);
      await expect(
        caller.userExports.requestOrganization({ organizationId: child.id })
      ).resolves.toMatchObject({ subjectType: 'organization' });
      await expect(caller.userExports.requestDownloadCode({ exportId })).resolves.toHaveProperty(
        'challengeId'
      );
    }
  );

  // A regular member of the organization exports their own data and nothing else. They
  // are not an owner or admin, so the organization's export is not theirs to request,
  // and an admin colleague's export is not theirs to see.
  it('gives a regular organization member no reach beyond their own data', async () => {
    const organization = await createTestOrganization('Export Org Member', owner.id, 0);
    const member = await insertTestUser({
      google_user_email: 'data-export-member@admin.example.com',
      is_admin: true,
    });
    await db.insert(organization_memberships).values({
      organization_id: organization.id,
      kilo_user_id: member.id,
      role: 'member',
    });
    const caller = await createCallerForRouter(testRouter, member.id);

    // No organization offered, so no button to press.
    const offered = await caller.userExports.exportableOrganizations();
    expect(offered.organizations.map(item => item.id)).not.toContain(organization.id);

    // And naming it directly does not work either.
    await expect(
      caller.userExports.requestOrganization({ organizationId: organization.id })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

    // The organization's export and an admin's personal export are both invisible, and
    // neither is downloadable.
    const organizationExportId = await insertReadyOrganizationExport(owner.id, organization.id);
    const adminPersonalExportId = await insertReadyExport(owner.id);
    const listed = await caller.userExports.list();
    expect(listed.exports.map(record => record.id)).not.toContain(organizationExportId);
    expect(listed.exports.map(record => record.id)).not.toContain(adminPersonalExportId);

    for (const exportId of [organizationExportId, adminPersonalExportId]) {
      await expect(caller.userExports.requestDownloadCode({ exportId })).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
    }

    // Their own export still works.
    const own = await caller.userExports.request();
    expect(own.subjectType).toBe('user');
  });

  // A Kilo employee with /admin access is not a member of the customer's organization
  // and may not export it. `ensureOrganizationAccess`, which the other organization
  // routers use, would grant them owner here purely on is_admin — so this router checks
  // membership itself, and this is the test that says why.
  it('refuses a Kilo admin who is not a member of the organization', async () => {
    const organization = await createTestOrganization('Export Org Staff', stranger.id, 0);
    const kiloStaff = await insertTestUser({
      google_user_email: 'data-export-staff@admin.example.com',
      is_admin: true,
    });
    const caller = await createCallerForRouter(testRouter, kiloStaff.id);

    await expect(
      caller.userExports.requestOrganization({ organizationId: organization.id })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

    // Nor by way of an export that already exists: the download path must refuse it too.
    const exportId = await insertReadyOrganizationExport(stranger.id, organization.id);
    await expect(caller.userExports.requestDownloadCode({ exportId })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });

    // And it is not offered to them in the first place.
    const offered = await caller.userExports.exportableOrganizations();
    expect(offered.organizations.map(item => item.id)).not.toContain(organization.id);
  });

  // Membership rows outlive a soft-deleted organization, so a former admin can still
  // name its id directly even though it never appears in the offered list.
  it('refuses to export a soft-deleted organization', async () => {
    const organization = await createTestOrganization('Export Org Deleted', owner.id, 0);
    await db
      .update(organizations)
      .set({ deleted_at: new Date().toISOString() })
      .where(eq(organizations.id, organization.id));

    const caller = await createCallerForRouter(testRouter, owner.id);

    // UNAUTHORIZED rather than NOT_FOUND: existence and permission are settled in one
    // query, and answering them separately would tell a non-member whether an
    // organization id is real.
    await expect(
      caller.userExports.requestOrganization({ organizationId: organization.id })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    const offered = await caller.userExports.exportableOrganizations();
    expect(offered.organizations.map(item => item.id)).not.toContain(organization.id);
  });

  // The download path answers on an export id the caller supplied, so an authorization
  // failure must be indistinguishable from a missing export. UNAUTHORIZED would confirm
  // the id exists.
  it('reports an inaccessible organization export as not found, not unauthorized', async () => {
    const organization = await createTestOrganization('Export Org Hidden', stranger.id, 0);
    const exportId = await insertReadyOrganizationExport(stranger.id, organization.id);
    await db
      .update(organizations)
      .set({ deleted_at: new Date().toISOString() })
      .where(eq(organizations.id, organization.id));

    const caller = await createCallerForRouter(testRouter, owner.id);

    await expect(caller.userExports.requestDownloadCode({ exportId })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });

  it('offers a child organization reached through a parent organization role', async () => {
    const parent = await createTestOrganization('Export Org Parent', owner.id, 0);
    const child = await createTestOrganization('Export Org Child', stranger.id, 0);
    await db
      .update(organizations)
      .set({ parent_organization_id: parent.id })
      .where(eq(organizations.id, child.id));

    const caller = await createCallerForRouter(testRouter, owner.id);
    const offered = await caller.userExports.exportableOrganizations();

    expect(offered.organizations.map(organization => organization.id)).toEqual(
      expect.arrayContaining([parent.id, child.id])
    );

    // The export requested on that inherited access is listed back to the requester.
    const requested = await caller.userExports.requestOrganization({ organizationId: child.id });
    const listed = await caller.userExports.list();
    expect(listed.exports.map(record => record.id)).toContain(requested.id);
  });

  // The database refuses a subject it could not scope a query on, independently of the
  // router. A job reaching the generator as 'organization' with no id would otherwise
  // have to be caught at read time, after the export had already been admitted.
  it('rejects an export whose subject and organization disagree', async () => {
    await expect(
      db.insert(user_data_exports).values({
        kilo_user_id: owner.id,
        snapshot_at: new Date().toISOString(),
        subject_type: 'organization',
        organization_id: null,
      })
    ).rejects.toThrow();

    const organization = await createTestOrganization('Export Org Shape', owner.id, 0);
    await expect(
      db.insert(user_data_exports).values({
        kilo_user_id: owner.id,
        snapshot_at: new Date().toISOString(),
        subject_type: 'user',
        organization_id: organization.id,
      })
    ).rejects.toThrow();
  });

  // The cursor names a row by id, so it has to be resolved under the caller's own
  // visibility. An unscoped lookup would page the caller's rows relative to a row they
  // cannot see, turning the cursor into an ordering oracle over other people's exports.
  it('ignores a cursor naming an export the caller cannot see', async () => {
    const [hidden] = await db
      .insert(user_data_exports)
      .values({ kilo_user_id: stranger.id, snapshot_at: new Date().toISOString() })
      .returning({ id: user_data_exports.id });
    await db.insert(user_data_exports).values({
      kilo_user_id: owner.id,
      snapshot_at: new Date().toISOString(),
    });

    const caller = await createCallerForRouter(testRouter, owner.id);
    const unpaged = await caller.userExports.list();
    const paged = await caller.userExports.list({ cursor: hidden.id });

    expect(unpaged.exports).toHaveLength(1);
    // Fails closed: an unresolvable cursor yields NULL and matches nothing, rather than
    // silently restarting at the first page.
    expect(paged.exports).toHaveLength(0);
  });

  // The download gate scopes personal exports on kilo_user_id. An organization's
  // export belongs to the organization rather than to whoever pressed the button, so
  // it has to be reachable by an authorised colleague — scoping it the same way would
  // report it as missing to everyone but the requester.
  it('emails a download code for an organization export to an authorized colleague', async () => {
    const organization = await createTestOrganization('Export Org Download', owner.id, 0);
    const colleague = await insertTestUser({
      google_user_email: 'data-export-colleague@admin.example.com',
      is_admin: true,
    });
    // A real membership, not staff status. Kilo admin alone must not reach this export,
    // which is what the test below asserts.
    await db.insert(organization_memberships).values({
      organization_id: organization.id,
      kilo_user_id: colleague.id,
      role: 'admin',
    });
    const exportId = await insertReadyOrganizationExport(owner.id, organization.id);

    const caller = await createCallerForRouter(testRouter, colleague.id);
    const result = await caller.userExports.requestDownloadCode({ exportId });

    expect(result.challengeId).toBeDefined();
    // Delivered to whoever is downloading, not to whoever requested the export.
    expect(mockSendCode).toHaveBeenCalledWith(
      'data-export-colleague@admin.example.com',
      expect.anything()
    );
  });

  it('emails a download code without ever returning it to the caller', async () => {
    const exportId = await insertReadyExport(owner.id);

    const caller = await createCallerForRouter(testRouter, owner.id);
    const result = await caller.userExports.requestDownloadCode({ exportId });

    expect(mockSendCode).toHaveBeenCalledWith(OWNER_EMAIL, {
      code: expect.stringMatching(new RegExp(`^\\d{${DOWNLOAD_CODE_LENGTH}}$`)),
      expiresInMinutes: 10,
    });
    expect(JSON.stringify(result)).not.toContain(lastEmailedCode());

    const [row] = await db
      .select({ expires_at: magic_link_tokens.expires_at })
      .from(magic_link_tokens)
      .where(eq(magic_link_tokens.challenge_id, result.challengeId));
    expect(result.expiresAt).toBe(new Date(row.expires_at).toISOString());
  });

  it('stops emailing codes to a rate-limited account', async () => {
    const exportId = await insertReadyExport(owner.id);
    mockRateLimited.mockResolvedValue(true);

    const caller = await createCallerForRouter(testRouter, owner.id);

    await expect(caller.userExports.requestDownloadCode({ exportId })).rejects.toMatchObject({
      code: 'TOO_MANY_REQUESTS',
    });
    expect(mockRateLimited).toHaveBeenCalledWith(owner.id);
    expect(mockSendCode).not.toHaveBeenCalled();
  });

  it('does not email a code for an export the caller does not own', async () => {
    const exportId = await insertReadyExport(stranger.id);

    const caller = await createCallerForRouter(testRouter, owner.id);

    await expect(caller.userExports.requestDownloadCode({ exportId })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    expect(mockSendCode).not.toHaveBeenCalled();
  });

  it('drops the code and reports failure when the email cannot be delivered', async () => {
    const exportId = await insertReadyExport(owner.id);
    mockSendCode.mockResolvedValue({ sent: false, reason: 'provider_not_configured' });

    const caller = await createCallerForRouter(testRouter, owner.id);

    await expect(caller.userExports.requestDownloadCode({ exportId })).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
    });
    const rows = await db
      .select({ token_hash: magic_link_tokens.token_hash })
      .from(magic_link_tokens)
      .where(eq(magic_link_tokens.email, OWNER_EMAIL));
    expect(rows).toHaveLength(0);
  });

  it('drops the code when the mail provider throws instead of reporting failure', async () => {
    const exportId = await insertReadyExport(owner.id);
    // Mailgun rejects on an API or network failure rather than returning `sent: false`.
    mockSendCode.mockRejectedValue(new Error('mailgun unavailable'));

    const caller = await createCallerForRouter(testRouter, owner.id);

    await expect(caller.userExports.requestDownloadCode({ exportId })).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
    });
    const rows = await db
      .select({ token_hash: magic_link_tokens.token_hash })
      .from(magic_link_tokens)
      .where(eq(magic_link_tokens.email, OWNER_EMAIL));
    expect(rows).toHaveLength(0);

    // No leftover row means the cooldown does not report a code that never arrived.
    mockSendCode.mockResolvedValue({ sent: true });
    await expect(caller.userExports.requestDownloadCode({ exportId })).resolves.toMatchObject({
      challengeId: expect.any(String),
    });
  });

  it('refuses to sign a download without the emailed code', async () => {
    const exportId = await insertReadyExport(owner.id);
    const { caller, challengeId, code } = await requestCode(owner.id, exportId);
    const wrongCode = String((Number(code) + 1) % 10 ** DOWNLOAD_CODE_LENGTH).padStart(
      DOWNLOAD_CODE_LENGTH,
      '0'
    );

    await expect(
      caller.userExports.createDownload({ exportId, challengeId, code: wrongCode })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    expect(mockWorkerDownload).not.toHaveBeenCalled();
  });

  it('signs a download once the emailed code is presented, then refuses to reuse it', async () => {
    const exportId = await insertReadyExport(owner.id);
    const { caller, challengeId, code } = await requestCode(owner.id, exportId);

    await expect(
      caller.userExports.createDownload({ exportId, challengeId, code })
    ).resolves.toMatchObject({ downloadUrl: 'https://r2.example.com/signed-export' });

    // The signed URL is a bearer capability, so the code must not mint a second one.
    await expect(
      caller.userExports.createDownload({ exportId, challengeId, code })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    expect(mockWorkerDownload).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['user', true],
    ['user', false],
    ['organization', true],
  ] as const)(
    'selects browser authority for a %s export with scoped session=%s only after the emailed code',
    async (subject, scoped) => {
      const exportId =
        subject === 'user'
          ? await insertReadyExport(owner.id)
          : await insertReadyOrganizationExport(
              owner.id,
              (await createTestOrganization('Export Browser Authority', owner.id, 0)).id
            );
      const { challengeId, code } = await requestCode(owner.id, exportId);
      const session = {
        browserSessionFamily: 'uts' as const,
        ...(scoped ? { scopedUtsBrowserSession: true as const } : {}),
        webSessionId: crypto.randomUUID(),
        headersList: new Headers({
          cookie: 'fixture=browser',
          'sec-fetch-site': 'same-origin',
        }),
        webSessionPepper: null,
      };
      const caller = userExportsRouter.createCaller({ user: owner, ...session });
      await expect(caller.createDownload({ exportId, challengeId, code })).resolves.toMatchObject({
        downloadUrl: 'https://r2.example.com/signed-export',
      });
      expect(mockWorkerDownload).toHaveBeenCalledWith({
        exportId,
        kiloUserId: owner.id,
        ...(subject === 'user' && scoped
          ? { browserSession: expect.objectContaining(session) }
          : {}),
      });
    }
  );

  it.each(['user', 'organization'] as const)(
    'returns a queued %s export before best-effort worker dispatch settles',
    async subject => {
      let resolveDispatch!: (result: WorkerDispatchResult) => void;
      mockWorkerDispatch.mockImplementationOnce(
        () =>
          new Promise<WorkerDispatchResult>(resolve => {
            resolveDispatch = resolve;
          })
      );
      const caller = await createCallerForRouter(testRouter, owner.id);
      const requested =
        subject === 'user'
          ? await caller.userExports.request()
          : await caller.userExports.requestOrganization({
              organizationId: (
                await createTestOrganization('Export Nonblocking Dispatch', owner.id, 0)
              ).id,
            });

      expect(requested.status).toBe('queued');
      expect(mockWorkerDispatch).toHaveBeenCalledWith({
        exportId: requested.id,
        generation: expect.any(Number),
        kiloUserId: owner.id,
      });
      expect(mockWaitUntil).toHaveBeenCalledTimes(1);
      const background = mockWaitUntil.mock.calls[0]?.[0];
      expect(background).toBeInstanceOf(Promise);
      resolveDispatch({ kind: 'accepted' });
      await expect(background).resolves.toEqual({ kind: 'accepted' });
    }
  );

  it('absorbs a background export dispatch rejection without failing the mutation', async () => {
    mockWorkerDispatch.mockRejectedValueOnce(new Error('worker unavailable'));
    const caller = await createCallerForRouter(testRouter, owner.id);

    const requested = await caller.userExports.request();

    expect(requested.status).toBe('queued');
    expect(mockWaitUntil).toHaveBeenCalledTimes(1);
    await expect(mockWaitUntil.mock.calls[0]?.[0]).resolves.toBeUndefined();
  });

  it('does not dispatch or call waitUntil for an existing non-queued active export', async () => {
    const [processing] = await db
      .insert(user_data_exports)
      .values({
        kilo_user_id: owner.id,
        snapshot_at: new Date().toISOString(),
        status: 'processing',
      })
      .returning({ id: user_data_exports.id });
    const caller = await createCallerForRouter(testRouter, owner.id);

    const requested = await caller.userExports.request();

    expect(requested.id).toBe(processing.id);
    expect(requested.status).toBe('processing');
    expect(mockWorkerDispatch).not.toHaveBeenCalled();
    expect(mockWaitUntil).not.toHaveBeenCalled();
  });

  it.each([
    'personal scoped session',
    'personal fixed-cookie session',
    'organization from a scoped session',
  ] as const)(
    'dispatches an export with the requesting browser session only for a personal scoped session: %s',
    async arm => {
      const session =
        arm === 'personal fixed-cookie session'
          ? {
              browserSessionFamily: 'uts' as const,
              webSessionId: crypto.randomUUID(),
              headersList: new Headers({
                cookie: 'fixture=browser',
                'sec-fetch-site': 'same-origin',
              }),
              webSessionPepper: null,
            }
          : {
              browserSessionFamily: 'uts' as const,
              scopedUtsBrowserSession: true as const,
              webSessionId: crypto.randomUUID(),
              headersList: new Headers({
                cookie: 'fixture=browser',
                'sec-fetch-site': 'same-origin',
              }),
              webSessionPepper: null,
            };
      const caller = userExportsRouter.createCaller({ user: owner, ...session });
      const requested =
        arm === 'organization from a scoped session'
          ? await caller.requestOrganization({
              organizationId: (
                await createTestOrganization('Export Dispatch Provenance', owner.id, 0)
              ).id,
            })
          : await caller.request();
      expect(mockWorkerDispatch).toHaveBeenCalledWith({
        exportId: requested.id,
        generation: expect.any(Number),
        kiloUserId: owner.id,
        ...(arm === 'personal scoped session'
          ? { browserSession: expect.objectContaining(session) }
          : {}),
      });
    }
  );

  it('does not accept a code minted for a different export', async () => {
    const targetExportId = await insertReadyExport(owner.id);
    const otherExportId = await insertReadyExport(owner.id);
    const { caller, challengeId, code } = await requestCode(owner.id, otherExportId);

    await expect(
      caller.userExports.createDownload({ exportId: targetExportId, challengeId, code })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    expect(mockWorkerDownload).not.toHaveBeenCalled();
  });

  it('keeps the code usable when signing is unavailable', async () => {
    const exportId = await insertReadyExport(owner.id);
    const { caller, challengeId, code } = await requestCode(owner.id, exportId);
    mockWorkerDownload.mockResolvedValueOnce({ kind: 'unavailable', reason: 'not_configured' });

    await expect(
      caller.userExports.createDownload({ exportId, challengeId, code })
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });

    // No capability was handed out, so a retry must not cost the user a new code.
    await expect(
      caller.userExports.createDownload({ exportId, challengeId, code })
    ).resolves.toMatchObject({ downloadUrl: 'https://r2.example.com/signed-export' });
  });

  it('throttles repeat code emails for the same account', async () => {
    const exportId = await insertReadyExport(owner.id);
    const caller = await createCallerForRouter(testRouter, owner.id);

    await caller.userExports.requestDownloadCode({ exportId });

    await expect(caller.userExports.requestDownloadCode({ exportId })).rejects.toMatchObject({
      code: 'TOO_MANY_REQUESTS',
    });
    expect(mockSendCode).toHaveBeenCalledTimes(1);
  });

  it('does not authorize another user or an expired export for download', async () => {
    const [ready] = await db
      .insert(user_data_exports)
      .values({
        kilo_user_id: stranger.id,
        snapshot_at: new Date().toISOString(),
        status: 'ready',
        r2_object_key: `exports/${crypto.randomUUID()}/export.jsonl.gz`,
        size_bytes: 1,
        completed_at: new Date().toISOString(),
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      })
      .returning();
    const [expired] = await db
      .insert(user_data_exports)
      .values({
        kilo_user_id: owner.id,
        snapshot_at: new Date().toISOString(),
        status: 'ready',
        r2_object_key: `exports/${crypto.randomUUID()}/export.jsonl.gz`,
        size_bytes: 1,
        completed_at: new Date().toISOString(),
        expires_at: new Date(Date.now() - 60_000).toISOString(),
      })
      .returning();
    const caller = await createCallerForRouter(testRouter, owner.id);
    // Ownership and freshness are checked before the code, so these never reach it.
    const unusedCode = { code: '0'.repeat(DOWNLOAD_CODE_LENGTH), challengeId: crypto.randomUUID() };

    await expect(
      caller.userExports.createDownload({ exportId: ready.id, ...unusedCode })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(
      caller.userExports.createDownload({ exportId: expired.id, ...unusedCode })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('user exports organization scope and SSO policy', () => {
  async function createSsoOrganization(
    name: string,
    ownerId: string,
    workosOrganizationId?: string
  ) {
    const organization = await createTestOrganization(name, ownerId, 0);
    await db.insert(organization_sso_domains).values({
      organization_id: organization.id,
      domain: `${crypto.randomUUID()}.sso.example`,
    });
    if (workosOrganizationId !== undefined) {
      await db
        .update(organizations)
        .set({ external_org_id: workosOrganizationId })
        .where(eq(organizations.id, organization.id));
    }
    return organization;
  }

  function utsCaller(
    interactiveSso: {
      amr: readonly string[] | undefined;
      ssoOrganizationId?: string;
    },
    signedOrganizationId?: string
  ) {
    return userExportsRouter.createCaller({
      user: owner,
      authViaToken: true,
      userBearerFamily: 'uts',
      utsGrant: {
        sid: 'export-test-session',
        issuedAt: Date.now(),
        expiresAt: Date.now() + 60_000,
      },
      utsInteractiveSso: interactiveSso,
      ...(signedOrganizationId !== undefined && { signedOrganizationId }),
    });
  }

  it('hides SSO-enforced organizations and their exports from non-SSO browser sessions', async () => {
    const organization = await createSsoOrganization('Export SSO Hidden', owner.id);
    const personalExportId = await insertReadyExport(owner.id);
    const organizationExportId = await insertReadyOrganizationExport(owner.id, organization.id);
    const caller = userExportsRouter.createCaller({
      user: owner,
      authViaToken: false,
      browserSso: {},
    });

    const offered = await caller.exportableOrganizations();
    expect(offered.organizations.map(item => item.id)).not.toContain(organization.id);

    const listed = await caller.list();
    expect(listed.exports.map(record => record.id)).not.toContain(organizationExportId);
    expect(listed.exports.map(record => record.id)).toContain(personalExportId);

    // A cursor naming the hidden organization export resolves under the same predicate.
    await expect(caller.list({ cursor: organizationExportId })).resolves.toEqual({
      exports: [],
      nextCursor: null,
    });
  });

  it('answers an outsider the same for an SSO organization and an unknown export', async () => {
    const outsider = await insertTestUser();
    const organization = await createSsoOrganization('Export SSO Oracle', owner.id);
    const exportId = await insertReadyOrganizationExport(owner.id, organization.id);
    const browser = (user: typeof owner) =>
      userExportsRouter.createCaller({ user, authViaToken: false, browserSso: {} });

    await expect(
      browser(outsider).requestOrganization({ organizationId: organization.id })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    await expect(
      browser(outsider).requestDownloadCode({ exportId: crypto.randomUUID() })
    ).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'Export not found' });
    // The owner's own sign-in is not admitted by the policy, which must not confirm the id either.
    for (const user of [outsider, owner]) {
      await expect(browser(user).requestDownloadCode({ exportId })).rejects.toMatchObject({
        code: 'NOT_FOUND',
        message: 'Export not found',
      });
    }
  });

  it('admits matching browser and UTS interactive SSO sessions and rejects non-matching ones', async () => {
    const organization = await createSsoOrganization('Export SSO Match', owner.id);
    const exportId = await insertReadyOrganizationExport(owner.id, organization.id);

    const nonSsoUts = utsCaller({ amr: ['pwd'] });
    expect(
      (await nonSsoUts.exportableOrganizations()).organizations.map(item => item.id)
    ).not.toContain(organization.id);
    expect((await nonSsoUts.list()).exports.map(record => record.id)).not.toContain(exportId);

    const wrongUts = utsCaller({
      amr: ['sso'],
      ssoOrganizationId: crypto.randomUUID(),
    });
    expect(
      (await wrongUts.exportableOrganizations()).organizations.map(item => item.id)
    ).not.toContain(organization.id);

    const matchingUts = utsCaller({ amr: ['sso'] });
    expect(
      (await matchingUts.exportableOrganizations()).organizations.map(item => item.id)
    ).toContain(organization.id);
    expect((await matchingUts.list()).exports.map(record => record.id)).toContain(exportId);

    const wrongBrowser = userExportsRouter.createCaller({
      user: owner,
      authViaToken: false,
      browserSso: { ssoOrganizationId: crypto.randomUUID() },
    });
    expect(
      (await wrongBrowser.exportableOrganizations()).organizations.map(item => item.id)
    ).not.toContain(organization.id);

    const matchingBrowser = userExportsRouter.createCaller({
      user: owner,
      authViaToken: false,
      browserSso: { ssoOrganizationId: organization.id },
    });
    expect(
      (await matchingBrowser.exportableOrganizations()).organizations.map(item => item.id)
    ).toContain(organization.id);
    expect((await matchingBrowser.list()).exports.map(record => record.id)).toContain(exportId);
  });

  it('admits browser SSO provenance bound through the WorkOS organization and rejects another', async () => {
    const workosOrganizationId = `org_${crypto.randomUUID()}`;
    const organization = await createSsoOrganization(
      'Export SSO WorkOS Browser',
      owner.id,
      workosOrganizationId
    );
    const exportId = await insertReadyOrganizationExport(owner.id, organization.id);

    const matching = userExportsRouter.createCaller({
      user: owner,
      authViaToken: false,
      browserSso: { workosOrganizationId },
    });
    expect((await matching.exportableOrganizations()).organizations.map(item => item.id)).toContain(
      organization.id
    );
    expect((await matching.list()).exports.map(record => record.id)).toContain(exportId);

    const wrong = userExportsRouter.createCaller({
      user: owner,
      authViaToken: false,
      browserSso: { workosOrganizationId: `org_${crypto.randomUUID()}` },
    });
    expect(
      (await wrong.exportableOrganizations()).organizations.map(item => item.id)
    ).not.toContain(organization.id);
    expect((await wrong.list()).exports.map(record => record.id)).not.toContain(exportId);
  });

  it('admits interactive UTS SSO bound through the WorkOS organization and rejects another', async () => {
    const workosOrganizationId = `org_${crypto.randomUUID()}`;
    const organization = await createSsoOrganization(
      'Export SSO WorkOS UTS',
      owner.id,
      workosOrganizationId
    );
    const exportId = await insertReadyOrganizationExport(owner.id, organization.id);

    const matching = utsCaller({ amr: ['sso'], ssoOrganizationId: workosOrganizationId });
    expect((await matching.exportableOrganizations()).organizations.map(item => item.id)).toContain(
      organization.id
    );
    expect((await matching.list()).exports.map(record => record.id)).toContain(exportId);

    const wrong = utsCaller({
      amr: ['sso'],
      ssoOrganizationId: `org_${crypto.randomUUID()}`,
    });
    expect(
      (await wrong.exportableOrganizations()).organizations.map(item => item.id)
    ).not.toContain(organization.id);
    expect((await wrong.list()).exports.map(record => record.id)).not.toContain(exportId);
  });

  it('hides an organization when the signed organization does not match the SSO policy source', async () => {
    const organization = await createSsoOrganization('Export SSO Token Binding', owner.id);
    const otherOrganizationId = crypto.randomUUID();
    mockResolveSsoPolicies.mockResolvedValueOnce(
      new Map([
        [
          organization.id.toLowerCase(),
          {
            status: 'required' as const,
            organizationId: otherOrganizationId,
            source: 'self' as const,
            sourceOrganizationId: otherOrganizationId,
            domains: [],
          },
        ],
      ])
    );
    const caller = utsCaller({ amr: ['sso'] }, organization.id);

    expect(
      (await caller.exportableOrganizations()).organizations.map(item => item.id)
    ).not.toContain(organization.id);
  });

  it('uses browser SSO provenance when interactive UTS provenance is also attached', async () => {
    const organization = await createSsoOrganization('Export SSO Browser Precedence', owner.id);
    const exportId = await insertReadyOrganizationExport(owner.id, organization.id);
    const caller = userExportsRouter.createCaller({
      user: owner,
      authViaToken: false,
      browserSso: { ssoOrganizationId: organization.id },
      utsInteractiveSso: { amr: ['pwd'] },
    });

    expect((await caller.exportableOrganizations()).organizations.map(item => item.id)).toContain(
      organization.id
    );
    expect((await caller.list()).exports.map(record => record.id)).toContain(exportId);
  });

  it('does not apply the interactive SSO branch to a UTS grant without interactive provenance', async () => {
    const organization = await createSsoOrganization('Export SSO Grant UTS', owner.id);
    const exportId = await insertReadyOrganizationExport(owner.id, organization.id);
    const caller = userExportsRouter.createCaller({
      user: owner,
      authViaToken: true,
      userBearerFamily: 'uts',
      utsGrant: {
        sid: 'export-test-grant-session',
        issuedAt: Date.now(),
        expiresAt: Date.now() + 60_000,
      },
    });

    expect((await caller.exportableOrganizations()).organizations.map(item => item.id)).toContain(
      organization.id
    );
    expect((await caller.list()).exports.map(record => record.id)).toContain(exportId);
  });

  it('applies inherited parent SSO policy to child organizations', async () => {
    const parent = await createSsoOrganization('Export SSO Parent', owner.id);
    const child = await createTestOrganization('Export SSO Child', stranger.id, 0);
    await db
      .update(organizations)
      .set({ parent_organization_id: parent.id })
      .where(eq(organizations.id, child.id));
    const childExportId = await insertReadyOrganizationExport(owner.id, child.id);

    const nonSso = userExportsRouter.createCaller({
      user: owner,
      authViaToken: false,
      browserSso: {},
    });
    expect(
      (await nonSso.exportableOrganizations()).organizations.map(item => item.id)
    ).not.toContain(child.id);
    expect((await nonSso.list()).exports.map(record => record.id)).not.toContain(childExportId);

    const matching = userExportsRouter.createCaller({
      user: owner,
      authViaToken: false,
      browserSso: { ssoOrganizationId: parent.id },
    });
    expect((await matching.exportableOrganizations()).organizations.map(item => item.id)).toContain(
      child.id
    );
    expect((await matching.list()).exports.map(record => record.id)).toContain(childExportId);
  });

  it('hides an organization when SSO policy resolution omits its policy', async () => {
    const organization = await createSsoOrganization('Export SSO Omitted Policy', owner.id);
    const exportId = await insertReadyOrganizationExport(owner.id, organization.id);
    mockResolveSsoPolicies.mockResolvedValueOnce(new Map());
    const caller = userExportsRouter.createCaller({
      user: owner,
      authViaToken: false,
      browserSso: {},
    });

    expect(
      (await caller.exportableOrganizations()).organizations.map(item => item.id)
    ).not.toContain(organization.id);
    expect((await caller.list()).exports.map(record => record.id)).not.toContain(exportId);
  });

  it('pages with a cursor across visible personal and organization exports', async () => {
    const organization = await createTestOrganization('Export Cursor Org', owner.id, 0);
    const oldestPersonal = await insertReadyExport(owner.id, '2026-01-01T00:00:00.000Z');
    const newerPersonal = await insertReadyExport(owner.id, '2026-01-02T00:00:00.000Z');
    const newestOrganization = await insertReadyOrganizationExport(
      owner.id,
      organization.id,
      '2026-01-03T00:00:00.000Z'
    );
    const caller = userExportsRouter.createCaller({ user: owner, authViaToken: false });

    const fromOrganization = await caller.list({ cursor: newestOrganization });
    expect(fromOrganization.exports.map(record => record.id)).toEqual([
      newerPersonal,
      oldestPersonal,
    ]);
    const fromPersonal = await caller.list({ cursor: newerPersonal });
    expect(fromPersonal.exports.map(record => record.id)).toEqual([oldestPersonal]);
  });

  it('excludes misconfigured SSO policies even with matching provenance', async () => {
    const parent = await createSsoOrganization('Export SSO Conflict Parent', owner.id);
    const child = await createTestOrganization('Export SSO Conflict Child', stranger.id, 0);
    await db
      .update(organizations)
      .set({ parent_organization_id: parent.id })
      .where(eq(organizations.id, child.id));
    await db.insert(organization_sso_domains).values({
      organization_id: child.id,
      domain: `${crypto.randomUUID()}.conflict.example`,
    });

    const matchingParent = userExportsRouter.createCaller({
      user: owner,
      authViaToken: false,
      browserSso: { ssoOrganizationId: parent.id },
    });
    expect(
      (await matchingParent.exportableOrganizations()).organizations.map(item => item.id)
    ).not.toContain(child.id);
  });

  it.each(['signedOrganizationId', 'utsSignedOrganizationId'] as const)(
    'limits %s credentials to the signed organization and excludes personal exports',
    async field => {
      const signedOrganization = await createTestOrganization('Export Signed Org', owner.id, 0);
      const foreignOrganization = await createTestOrganization('Export Foreign Org', owner.id, 0);
      const signedExportId = await insertReadyOrganizationExport(owner.id, signedOrganization.id);
      const foreignExportId = await insertReadyOrganizationExport(owner.id, foreignOrganization.id);
      const personalExportId = await insertReadyExport(owner.id);
      const caller = userExportsRouter.createCaller({
        user: owner,
        authViaToken: false,
        [field]:
          field === 'signedOrganizationId'
            ? signedOrganization.id.toUpperCase()
            : signedOrganization.id,
      });

      await expect(caller.exportableOrganizations()).resolves.toEqual({
        organizations: [{ id: signedOrganization.id, name: 'Export Signed Org' }],
      });
      const listed = await caller.list();
      expect(listed.exports.map(record => record.id)).toEqual([signedExportId]);
      expect(listed.exports.map(record => record.id)).not.toContain(foreignExportId);
      expect(listed.exports.map(record => record.id)).not.toContain(personalExportId);
      await expect(caller.list({ cursor: foreignExportId })).resolves.toEqual({
        exports: [],
        nextCursor: null,
      });
    }
  );

  it('prefers signedOrganizationId over utsSignedOrganizationId when both are present', async () => {
    const signedOrganization = await createTestOrganization('Export Signed Primary', owner.id, 0);
    const utsSignedOrganization = await createTestOrganization(
      'Export Signed Secondary',
      owner.id,
      0
    );
    const signedExportId = await insertReadyOrganizationExport(owner.id, signedOrganization.id);
    const utsSignedExportId = await insertReadyOrganizationExport(
      owner.id,
      utsSignedOrganization.id
    );
    const caller = userExportsRouter.createCaller({
      user: owner,
      authViaToken: false,
      signedOrganizationId: signedOrganization.id,
      utsSignedOrganizationId: utsSignedOrganization.id,
    });

    await expect(caller.exportableOrganizations()).resolves.toEqual({
      organizations: [{ id: signedOrganization.id, name: 'Export Signed Primary' }],
    });
    const listed = await caller.list();
    expect(listed.exports.map(record => record.id)).toEqual([signedExportId]);
    expect(listed.exports.map(record => record.id)).not.toContain(utsSignedExportId);
  });

  it('returns no exports for an organization-scoped credential with no admitted organization', async () => {
    const unownedOrganization = await createTestOrganization('Export Unowned Org', stranger.id, 0);
    await insertReadyExport(owner.id);
    const caller = userExportsRouter.createCaller({
      user: owner,
      authViaToken: false,
      signedOrganizationId: unownedOrganization.id,
      browserSso: {},
    });

    await expect(caller.exportableOrganizations()).resolves.toEqual({
      organizations: [],
    });
    await expect(caller.list()).resolves.toEqual({
      exports: [],
      nextCursor: null,
    });
    expect(mockResolveSsoPolicies).not.toHaveBeenCalled();
  });

  it('offers no organizations to a personal-scope-only credential', async () => {
    const organization = await createTestOrganization('Export Personal Scope Org', owner.id, 0);
    const offered = await __test__.exportableOrganizations({
      user: owner,
      utsPersonalScopeOnly: true,
    });
    expect(offered.map(item => item.id)).not.toContain(organization.id);
    expect(offered).toEqual([]);
  });

  it('fails closed when SSO policy resolution is unavailable', async () => {
    await createSsoOrganization('Export SSO Unavailable', owner.id);
    mockResolveSsoPolicies
      .mockRejectedValueOnce(new Error('sso policy unavailable'))
      .mockRejectedValueOnce(new Error('sso policy unavailable'));
    const caller = userExportsRouter.createCaller({
      user: owner,
      authViaToken: false,
      browserSso: {},
    });

    await expect(caller.exportableOrganizations()).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
    });
    await expect(caller.list()).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
    });
  });
});

describe('user exports statuses polling', () => {
  it('requires a signed-in session', async () => {
    const caller = userExportsRouter.createCaller({ user: stranger, authViaToken: true });

    await expect(caller.statuses({ ids: [crypto.randomUUID()] })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  });

  it('returns deduplicated live status for visible exports and omits other owners', async () => {
    const organization = await createTestOrganization('Export Status Org', owner.id, 0);
    const personalExportId = await insertReadyExport(owner.id);
    const organizationExportId = await insertReadyOrganizationExport(owner.id, organization.id);
    const strangerExportId = await insertReadyExport(stranger.id);
    const startedAt = new Date().toISOString();
    await db
      .update(user_data_exports)
      .set({ status: 'processing', started_at: startedAt })
      .where(eq(user_data_exports.id, personalExportId));

    const caller = userExportsRouter.createCaller({ user: owner, authViaToken: false });
    const result = await caller.statuses({
      ids: [personalExportId, organizationExportId, personalExportId, strangerExportId],
    });

    expect(result.exports.map(record => record.id)).toEqual([
      personalExportId,
      organizationExportId,
    ]);
    expect(result.exports[0]).toMatchObject({
      id: personalExportId,
      status: 'processing',
      startedAt: new Date(startedAt).toISOString(),
    });
    expect(result.exports.map(record => record.id)).not.toContain(strangerExportId);
    expect(mockResolveSsoPolicies).not.toHaveBeenCalled();
  });

  it('normalizes uppercase uuid inputs before lookup and deduplication', async () => {
    const personalExportId = await insertReadyExport(owner.id);
    const caller = userExportsRouter.createCaller({ user: owner, authViaToken: false });

    const result = await caller.statuses({
      ids: [personalExportId.toUpperCase(), personalExportId],
    });

    expect(result.exports.map(record => record.id)).toEqual([personalExportId]);
  });

  it('runs no SSO lookup for a personal-only poll even when an SSO organization exists', async () => {
    const organization = await createTestOrganization('Export Status SSO Personal', owner.id, 0);
    await db.insert(organization_sso_domains).values({
      organization_id: organization.id,
      domain: `${crypto.randomUUID()}.sso.example`,
    });
    const personalExportId = await insertReadyExport(owner.id);
    const caller = userExportsRouter.createCaller({
      user: owner,
      authViaToken: false,
      browserSso: {},
    });

    const result = await caller.statuses({ ids: [personalExportId] });

    expect(result.exports.map(record => record.id)).toEqual([personalExportId]);
    expect(mockResolveSsoPolicies).not.toHaveBeenCalled();
  });

  it('applies the SSO policy filter to the distinct organization ids returned', async () => {
    const organization = await createTestOrganization('Export Status SSO Hidden', owner.id, 0);
    await db.insert(organization_sso_domains).values({
      organization_id: organization.id,
      domain: `${crypto.randomUUID()}.sso.example`,
    });
    const personalExportId = await insertReadyExport(owner.id);
    const organizationExportId = await insertReadyOrganizationExport(owner.id, organization.id);
    const caller = userExportsRouter.createCaller({
      user: owner,
      authViaToken: false,
      browserSso: {},
    });

    const hidden = await caller.statuses({ ids: [personalExportId, organizationExportId] });
    expect(hidden.exports.map(record => record.id)).toEqual([personalExportId]);
    expect(mockResolveSsoPolicies).toHaveBeenCalledTimes(1);
    expect(mockResolveSsoPolicies).toHaveBeenCalledWith([organization.id.toLowerCase()]);

    mockResolveSsoPolicies.mockClear();
    const matching = userExportsRouter.createCaller({
      user: owner,
      authViaToken: false,
      browserSso: { ssoOrganizationId: organization.id },
    });
    const visible = await matching.statuses({ ids: [organizationExportId] });
    expect(visible.exports.map(record => record.id)).toEqual([organizationExportId]);
    expect(mockResolveSsoPolicies).toHaveBeenCalledTimes(1);
    expect(mockResolveSsoPolicies).toHaveBeenCalledWith([organization.id.toLowerCase()]);
  });

  it('omits organization exports after access is revoked or the organization is deleted', async () => {
    const revokedOrganization = await createTestOrganization('Export Status Revoked', owner.id, 0);
    const deletedOrganization = await createTestOrganization('Export Status Deleted', owner.id, 0);
    const revokedExportId = await insertReadyOrganizationExport(owner.id, revokedOrganization.id);
    const deletedExportId = await insertReadyOrganizationExport(owner.id, deletedOrganization.id);
    await db
      .update(organization_memberships)
      .set({ role: 'member' })
      .where(eq(organization_memberships.organization_id, revokedOrganization.id));
    await db
      .update(organizations)
      .set({ deleted_at: new Date().toISOString() })
      .where(eq(organizations.id, deletedOrganization.id));

    const caller = userExportsRouter.createCaller({ user: owner, authViaToken: false });
    const result = await caller.statuses({ ids: [revokedExportId, deletedExportId] });

    expect(result.exports).toEqual([]);
  });

  it('limits signed organization credentials to the signed organization and excludes personal exports', async () => {
    const signedOrganization = await createTestOrganization('Export Status Signed', owner.id, 0);
    const foreignOrganization = await createTestOrganization('Export Status Foreign', owner.id, 0);
    const signedExportId = await insertReadyOrganizationExport(owner.id, signedOrganization.id);
    const foreignExportId = await insertReadyOrganizationExport(owner.id, foreignOrganization.id);
    const personalExportId = await insertReadyExport(owner.id);
    const caller = userExportsRouter.createCaller({
      user: owner,
      authViaToken: false,
      signedOrganizationId: signedOrganization.id.toUpperCase(),
    });

    const result = await caller.statuses({
      ids: [signedExportId, foreignExportId, personalExportId],
    });

    expect(result.exports.map(record => record.id)).toEqual([signedExportId]);
  });

  it('rejects a status batch over the limit', async () => {
    const caller = userExportsRouter.createCaller({ user: owner, authViaToken: false });
    const ids = Array.from({ length: USER_EXPORTS_STATUS_BATCH_LIMIT + 1 }, () =>
      crypto.randomUUID()
    );

    await expect(caller.statuses({ ids })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });
});
