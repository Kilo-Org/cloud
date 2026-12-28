import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import { eq } from 'drizzle-orm';
import { TRPCError } from '@trpc/server';
import { admin_action_audit_logs, organizations } from '@kilocode/db/schema';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { defineTestUser, insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  addUserToOrganization,
  createOrganization,
} from '@kilocode/web-shared/lib/organizations/organizations';
import {
  addAdminAuditMetadata,
  adminActionContextFromHeaders,
  auditedAdminRoute,
  inputFieldTarget,
  isAuditedAdminRoute,
  organizationActionTarget,
  recordAdminAction,
  recordAdminActions,
  redactEmailAddressesInAuditText,
  runAdminAuditScope,
  runElevatedOrganizationWrite,
  runOrganizationMutationAudit,
  setAdminActionSinkForTest,
  setAdminAuditActor,
  setAdminAuditOutcome,
  userActionTarget,
  type AdminActionContext,
  type AdminActionEvent,
  type AdminAuditOutcome,
  type OrganizationMutationResult,
} from '@kilocode/web-shared/lib/admin/admin-action-audit';
import {
  setAdminActionsFeedSinkForTest,
  type AdminActionsFeedPayload,
} from '@kilocode/web-shared/lib/admin/admin-actions-feed';
import { StepUpRequiredError } from '@kilocode/web-shared/lib/admin/privileged-access';

function ctxFor(overrides: Partial<AdminActionContext> = {}): AdminActionContext {
  return {
    user: defineTestUser({ is_admin: true, is_super_admin: false }),
    authViaToken: false,
    tokenSource: null,
    ip: '203.0.113.7',
    trpcPath: 'admin.users.resetAPIKey',
    trpcType: 'mutation',
    ...overrides,
  };
}

// Every test in this file records actions through the shared writer, which also
// posts the admin-actions feed. Keep the suite off the network; a test that needs
// the feed installs its own capture sink in an inner `beforeEach`.
beforeEach(() => {
  setAdminActionsFeedSinkForTest(() => {});
});

afterEach(() => {
  setAdminActionsFeedSinkForTest(null);
});

describe('recordAdminAction', () => {
  let events: AdminActionEvent[];

  beforeEach(() => {
    events = [];
    setAdminActionSinkForTest(event => events.push(event));
  });

  afterEach(async () => {
    setAdminActionSinkForTest(null);
    await cleanupDbForTest();
  });

  test('inserts a row and emits a matching log event', async () => {
    const ctx = ctxFor();

    await recordAdminAction(ctx, {
      action: 'user.api_key.reset',
      target: userActionTarget('target-user'),
      message: 'Reset API key',
      metadata: { reason: 'support ticket' },
    });

    const rows = await db
      .select()
      .from(admin_action_audit_logs)
      .where(eq(admin_action_audit_logs.actor_id, ctx.user.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      action: 'user.api_key.reset',
      actor_email: ctx.user.google_user_email,
      actor_name: ctx.user.google_user_name,
      target_type: 'user',
      target_id: 'target-user',
      message: 'Reset API key',
      metadata: { reason: 'support ticket' },
    });

    expect(events).toEqual([
      {
        event: 'admin_action',
        action: 'user.api_key.reset',
        outcome: 'success',
        auditLogId: rows[0]?.id,
        persisted: true,
        kiloUserId: ctx.user.id,
        email: ctx.user.google_user_email,
        adminTier: 'platform_admin',
        authVia: 'session',
        tokenSource: null,
        route: 'admin.users.resetAPIKey',
        ip: '203.0.113.7',
        targetType: 'user',
        targetId: 'target-user',
        message: 'Reset API key',
        metadata: { reason: 'support ticket' },
      },
    ]);
  });

  test('records actions without a target', async () => {
    await recordAdminAction(ctxFor(), {
      action: 'email_test.send',
      target: null,
      message: 'Sent test email',
    });

    const [row] = await db.select().from(admin_action_audit_logs);
    expect(row?.target_type).toBeNull();
    expect(row?.target_id).toBeNull();
    expect(events[0]).toMatchObject({ targetType: null, targetId: null, persisted: true });
  });

  test('returns whether the row was stored', async () => {
    await expect(
      recordAdminAction(ctxFor(), {
        action: 'email_test.send',
        target: null,
        message: 'Sent test email',
      })
    ).resolves.toBe(true);
  });

  test('stores a reason carrying a NUL character instead of losing the row', async () => {
    const ctx = ctxFor();

    await expect(
      recordAdminAction(ctx, {
        action: 'user.api_key.reset',
        target: userActionTarget('target-user'),
        message: 'Reset API key\u0000',
        metadata: { reason: 'a\u0000b', nested: { note: '\u0000c' } },
      })
    ).resolves.toBe(true);

    const rows = await db
      .select()
      .from(admin_action_audit_logs)
      .where(eq(admin_action_audit_logs.actor_id, ctx.user.id));
    expect(rows).toEqual([
      expect.objectContaining({
        message: 'Reset API key',
        metadata: { reason: 'ab', nested: { note: 'c' } },
      }),
    ]);
  });

  test('stores a Date as its ISO string and records cyclic metadata instead of failing', async () => {
    const ctx = ctxFor();
    const at = new Date('2026-01-02T03:04:05.000Z');
    const cyclic: Record<string, unknown> = { note: 'x\u0000y' };
    cyclic.self = cyclic;

    await expect(
      recordAdminAction(ctx, {
        action: 'user.api_key.reset',
        target: userActionTarget('target-user'),
        message: 'Reset API key',
        metadata: { at, cyclic },
      })
    ).resolves.toBe(true);

    const rows = await db
      .select()
      .from(admin_action_audit_logs)
      .where(eq(admin_action_audit_logs.actor_id, ctx.user.id));
    expect(rows).toEqual([
      expect.objectContaining({
        metadata: { at: at.toISOString(), cyclic: { note: 'xy', self: '[circular]' } },
      }),
    ]);
    expect(events[0]?.metadata).toEqual({
      at: at.toISOString(),
      cyclic: { note: 'xy', self: '[circular]' },
    });
  });

  test('records a bulk action whose metadata holds a bigint and a throwing toJSON', async () => {
    class Opaque {
      toJSON(): never {
        throw new Error('not serializable');
      }
    }
    const ctx = ctxFor();

    await expect(
      recordAdminActions(ctx, [
        {
          action: 'user.api_key.reset',
          target: userActionTarget('target-user-1'),
          message: 'Reset API key',
          metadata: { credits: BigInt('12345678901234567890'), opaque: new Opaque() },
        },
        {
          action: 'user.api_key.reset',
          target: userActionTarget('target-user-2'),
          message: 'Reset API key',
          metadata: { credits: BigInt(1) },
        },
      ])
    ).resolves.toBe(true);

    const rows = await db
      .select({ metadata: admin_action_audit_logs.metadata })
      .from(admin_action_audit_logs)
      .where(eq(admin_action_audit_logs.actor_id, ctx.user.id));
    expect(rows.map(row => row.metadata)).toEqual(
      expect.arrayContaining([
        { credits: '12345678901234567890', opaque: '[unserializable]' },
        { credits: '1' },
      ])
    );
    expect(events).not.toHaveLength(0);
  });

  test('still emits the log event, flagged unpersisted, when the insert fails', async () => {
    const insert = jest.spyOn(db, 'insert').mockImplementationOnce(() => {
      throw new Error('database unavailable');
    });

    try {
      await expect(
        recordAdminAction(ctxFor({ authViaToken: true, tokenSource: 'cloud-agent' }), {
          action: 'organization.delete',
          target: organizationActionTarget('org-1'),
          message: 'Deleted organization',
        })
      ).resolves.toBe(false);
    } finally {
      insert.mockRestore();
    }

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      action: 'organization.delete',
      persisted: false,
      auditLogId: null,
      authVia: 'token',
      tokenSource: 'cloud-agent',
    });
  });

  test('records one row per entry and one log line per insert chunk', async () => {
    const userIds = Array.from({ length: 1_001 }, (_, index) => `bulk-user-${index}`);

    await recordAdminActions(
      ctxFor(),
      userIds.map(userId => ({
        action: 'user.unblock' as const,
        target: userActionTarget(userId),
        message: 'Unblocked user via bulk unblock',
        metadata: { bulk: true, userId },
      }))
    );

    const rows = await db
      .select({ id: admin_action_audit_logs.id, target_id: admin_action_audit_logs.target_id })
      .from(admin_action_audit_logs);
    expect(rows.map(row => row.target_id).sort()).toEqual([...userIds].sort());

    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      event: 'admin_action',
      action: 'user.unblock',
      outcome: 'success',
      entryCount: 1_000,
      persisted: true,
      route: 'admin.users.resetAPIKey',
      targetType: 'user',
      targetIds: userIds.slice(0, 1_000),
      message: 'Unblocked user via bulk unblock',
      // Each entry carries its own metadata, so the line names none.
      metadata: null,
    });
    expect(events[1]).toMatchObject({ entryCount: 1, targetIds: [userIds[1_000]] });
    // The rows hold each entry's id, message and metadata; the lines stay small.
    for (const event of events) {
      expect(event).toMatchObject({ errorCodes: null, messages: null, metadatas: null });
      expect(event).not.toHaveProperty('auditLogIds');
    }
    expect(Math.max(...events.map(event => JSON.stringify(event).length))).toBeLessThan(64_000);
  });

  test('splits a bulk log line by action and outcome', async () => {
    await recordAdminActions(ctxFor(), [
      { action: 'user.unblock', target: userActionTarget('user-1'), message: 'Unblocked' },
      {
        action: 'user.unblock',
        outcome: 'failure',
        errorCode: 'Error',
        target: userActionTarget('user-2'),
        message: 'Unblock failed',
      },
      { action: 'user.unblock', target: organizationActionTarget('org-3'), message: 'Unblocked' },
      {
        action: 'user.unblock',
        outcome: 'failure',
        errorCode: 'NOT_FOUND',
        target: userActionTarget('user-4'),
        message: 'Unblock failed',
      },
    ]);

    expect(events).toEqual([
      expect.objectContaining({
        outcome: 'success',
        entryCount: 2,
        targetType: null,
        targetIds: ['user-1', 'org-3'],
        errorCodes: null,
        message: 'Unblocked',
      }),
      expect.objectContaining({
        outcome: 'failure',
        entryCount: 2,
        targetType: 'user',
        targetIds: ['user-2', 'user-4'],
        errorCodes: ['Error', 'NOT_FOUND'],
        // The entries' codes differ, so no metadata is shared.
        metadata: null,
      }),
    ]);
  });

  test('logs a chunk that was not stored in lines of at most 100 entries', async () => {
    const userIds = Array.from({ length: 2_000 }, (_, index) => `bulk-user-${index}`);
    const insertRows = db.insert.bind(db);
    let inserts = 0;
    const insert = jest.spyOn(db, 'insert').mockImplementation(((table: never) => {
      inserts += 1;
      if (inserts === 2) throw new Error('database unavailable');
      return insertRows(table);
    }) as never);

    try {
      await recordAdminActions(
        ctxFor(),
        userIds.map(userId => ({
          action: 'user.unblock' as const,
          outcome: 'failure' as const,
          errorCode: 'Error',
          target: userActionTarget(userId),
          message: `Unblock of ${userId} failed`,
          metadata: { userId },
        }))
      );
    } finally {
      insert.mockRestore();
    }

    expect(await db.select().from(admin_action_audit_logs)).toHaveLength(1_000);
    // One line for the stored chunk, ten for the 1,000 entries that were not.
    expect(events).toHaveLength(11);
    expect(events[0]).toMatchObject({
      entryCount: 1_000,
      persisted: true,
      targetIds: userIds.slice(0, 1_000),
      errorCodes: Array.from({ length: 1_000 }, () => 'Error'),
      messages: null,
      metadatas: null,
    });

    const unstored = events.slice(1).map(event => {
      if (!('targetIds' in event)) throw new Error('expected a bulk line');
      expect(event).toMatchObject({ action: 'user.unblock', outcome: 'failure', persisted: false });
      expect(event.entryCount).toBeLessThanOrEqual(100);
      expect(event).not.toHaveProperty('auditLogIds');
      return event;
    });
    const logged = unstored.flatMap(event =>
      event.targetIds.map((targetId, index) => ({
        targetId,
        errorCode: event.errorCodes?.[index],
        message: event.messages?.[index] ?? event.message,
        metadata: event.metadatas?.[index] ?? event.metadata,
      }))
    );
    expect(logged).toEqual(
      userIds.slice(1_000).map(userId => ({
        targetId: userId,
        errorCode: 'Error',
        message: `Unblock of ${userId} failed`,
        metadata: { userId, errorCode: 'Error' },
      }))
    );
  });

  test('normalizes bulk entry metadata once per entry', async () => {
    let toJSONCalls = 0;
    class CountedMetadata {
      toJSON() {
        toJSONCalls += 1;
        return { normalized: true };
      }
    }

    await recordAdminActions(
      ctxFor(),
      Array.from({ length: 3 }, (_, index) => ({
        action: 'user.unblock' as const,
        target: userActionTarget(`bulk-user-${index}`),
        message: 'Unblocked user via bulk unblock',
        metadata: { counted: new CountedMetadata() },
      }))
    );

    expect(toJSONCalls).toBe(3);
  });

  test('does nothing for an empty batch', async () => {
    await recordAdminActions(ctxFor(), []);

    expect(await db.select().from(admin_action_audit_logs)).toHaveLength(0);
    expect(events).toHaveLength(0);
  });
});

describe('adminActionContextFromHeaders', () => {
  let events: AdminActionEvent[];

  beforeEach(() => {
    events = [];
    setAdminActionSinkForTest(event => events.push(event));
  });

  afterEach(async () => {
    setAdminActionSinkForTest(null);
    await cleanupDbForTest();
  });

  test('attributes the REST route from the request headers', async () => {
    const ctx = adminActionContextFromHeaders(
      defineTestUser({ is_admin: true }),
      new Headers({
        'x-pathname': '/api/organizations/org_1/user-tokens',
      })
    );

    await recordAdminAction(ctx, {
      action: 'organization.token.mint',
      target: organizationActionTarget('org_1'),
      message: 'Minted token from REST route',
    });

    expect(events).toHaveLength(1);
    expect(events[0].route).toBe('/api/organizations/org_1/user-tokens');
  });

  test('keeps a caller-supplied path over the request headers', async () => {
    const ctx = {
      ...adminActionContextFromHeaders(
        defineTestUser({ is_admin: true }),
        new Headers({ 'x-pathname': '/api/organizations/org_1/user-tokens' })
      ),
      trpcPath: '/admin/api/api-request-log/download',
    };

    await recordAdminAction(ctx, {
      action: 'organization.token.mint',
      target: organizationActionTarget('org_1'),
      message: 'Downloaded request log',
    });

    expect(events).toHaveLength(1);
    expect(events[0].route).toBe('/admin/api/api-request-log/download');
  });
});

describe('redactEmailAddressesInAuditText', () => {
  test('replaces ASCII and non-ASCII addresses and leaves other text alone', () => {
    expect(
      redactEmailAddressesInAuditText(
        'chargeback, contacted by victim@example.com and josé.muñoz@example.co.uk'
      )
    ).toBe('chargeback, contacted by [redacted-email] and [redacted-email]');

    expect(redactEmailAddressesInAuditText('politique: jean-zoe\u0301@example.com')).toBe(
      'politique: [redacted-email]'
    );

    expect(redactEmailAddressesInAuditText("blocked after o'brien@example.com wrote in")).toBe(
      'blocked after [redacted-email] wrote in'
    );

    expect(redactEmailAddressesInAuditText('policy violation, tier_19, 2nd offence')).toBe(
      'policy violation, tier_19, 2nd offence'
    );
  });

  test('keeps the bracket or quote around a pasted address', () => {
    expect(redactEmailAddressesInAuditText('see (victim@example.com) in the thread')).toBe(
      'see ([redacted-email]) in the thread'
    );

    expect(redactEmailAddressesInAuditText('quoted "victim@example.com" here')).toBe(
      'quoted "[redacted-email]" here'
    );

    expect(redactEmailAddressesInAuditText('list: <victim@example.com>, ok')).toBe(
      'list: <[redacted-email]>, ok'
    );
  });

  test('keeps prose punctuation that runs into a pasted address', () => {
    expect(redactEmailAddressesInAuditText('refund for ...victim@example.com')).toBe(
      'refund for ...[redacted-email]'
    );

    expect(redactEmailAddressesInAuditText('blocked -victim@example.com for fraud')).toBe(
      'blocked -[redacted-email] for fraud'
    );

    expect(redactEmailAddressesInAuditText('watch victim@example.com! and ?two/more')).toBe(
      'watch [redacted-email]! and ?two/more'
    );

    expect(redactEmailAddressesInAuditText('forward /victim@example.com to abuse')).toBe(
      'forward /[redacted-email] to abuse'
    );
  });

  test('redacts an address straddling the 4096-char bound instead of storing its fragment', () => {
    // The stored slice would end at `victim@example.c`: one TLD letter, too
    // few for the pattern, so slicing before redacting leaked the fragment.
    const text = `${'x'.repeat(4079)} victim@example.com`;
    const result = redactEmailAddressesInAuditText(text);
    expect(result).not.toContain('victim');
    expect(result).not.toContain('@');
    expect(result.length).toBeLessThanOrEqual(4096);
  });

  test('leaves host forms without a dotted domain alone', () => {
    expect(redactEmailAddressesInAuditText('intranet user@localhost and user@[192.0.2.1]')).toBe(
      'intranet user@localhost and user@[192.0.2.1]'
    );
  });
});

describe('runElevatedOrganizationWrite', () => {
  beforeEach(() => setAdminActionSinkForTest(() => {}));
  afterEach(async () => {
    setAdminActionSinkForTest(null);
    await cleanupDbForTest();
  });

  async function adminWithInheritedOwnerRole() {
    const admin = await insertTestUser({ is_admin: true });
    const parent = await createOrganization('Parent Org', admin.id);
    const child = await createOrganization('Child Org', null);
    await db
      .update(organizations)
      .set({ parent_organization_id: parent.id })
      .where(eq(organizations.id, child.id));
    return { admin, parentId: parent.id, childId: child.id };
  }

  function write<TResult>(
    user: Awaited<ReturnType<typeof insertTestUser>>,
    organizationId: string,
    run: () => Promise<TResult>,
    scope?: 'direct'
  ) {
    return runElevatedOrganizationWrite(
      { ...ctxFor(), user },
      {
        organizationId,
        requiredRoles: ['owner'],
        membershipScope: scope,
        action: 'organization.gitlab_webhook_secret.rotate',
        message: 'GitLab webhook secret: rotate',
      },
      run
    );
  }

  const succeed = async () => 'done';

  test('an inherited owner role satisfies inherited-scope guards but not direct-only guards', async () => {
    const { admin, childId } = await adminWithInheritedOwnerRole();

    await write(admin, childId, succeed);
    expect(await db.select().from(admin_action_audit_logs)).toHaveLength(0);

    await expect(write(admin, childId, succeed, 'direct')).resolves.toBe('done');
    const rows = await db.select().from(admin_action_audit_logs);
    expect(rows).toEqual([
      expect.objectContaining({ outcome: 'success', metadata: { heldRoles: [] } }),
    ]);
  });

  test('a role held only in a soft-deleted parent counts as no role, as it does for the guard', async () => {
    const { admin, parentId, childId } = await adminWithInheritedOwnerRole();
    await db
      .update(organizations)
      .set({ deleted_at: new Date().toISOString() })
      .where(eq(organizations.id, parentId));

    await expect(write(admin, childId, succeed)).resolves.toBe('done');

    expect(await db.select().from(admin_action_audit_logs)).toEqual([
      expect.objectContaining({
        outcome: 'success',
        target_type: 'organization',
        target_id: childId,
        metadata: { heldRoles: [] },
      }),
    ]);
  });

  test('records nothing for non-admins or admins holding a sufficient role, even when the write fails', async () => {
    const owner = await insertTestUser({ is_admin: false });
    const organization = await createOrganization('Owned Org', owner.id);
    const adminOwner = await insertTestUser({ is_admin: true });
    await addUserToOrganization(organization.id, adminOwner.id, 'owner');
    const fail = async () => {
      throw new TRPCError({ code: 'NOT_FOUND' });
    };

    await write(owner, organization.id, succeed);
    await write(adminOwner, organization.id, succeed, 'direct');
    await expect(write(owner, organization.id, fail)).rejects.toThrow(TRPCError);
    await expect(write(adminOwner, organization.id, fail)).rejects.toThrow(TRPCError);

    expect(await db.select().from(admin_action_audit_logs)).toHaveLength(0);
  });

  test('a failed write records a failure row with its code and the metadata it added, then rethrows', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const organizationId = crypto.randomUUID();
    const error = new TRPCError({ code: 'PRECONDITION_FAILED', message: 'secret text' });

    await expect(
      write(admin, organizationId, async () => {
        addAdminAuditMetadata({ integrationId: 'integration-1' });
        throw error;
      })
    ).rejects.toBe(error);

    const rows = await db.select().from(admin_action_audit_logs);
    expect(rows).toEqual([
      expect.objectContaining({
        action: 'organization.gitlab_webhook_secret.rotate',
        outcome: 'failure',
        target_type: 'organization',
        target_id: organizationId,
        metadata: {
          integrationId: 'integration-1',
          heldRoles: [],
          errorCode: 'PRECONDITION_FAILED',
        },
      }),
    ]);
    expect(JSON.stringify(rows)).not.toContain('secret text');
  });

  test('judges a response by its status when the write names no outcome', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const response = Response.json({ error: 'nope' }, { status: 403 });

    await expect(write(admin, crypto.randomUUID(), async () => response)).resolves.toBe(response);

    const [row] = await db.select().from(admin_action_audit_logs);
    expect(row?.outcome).toBe('failure');
    expect(row?.metadata).toEqual({ heldRoles: [], errorCode: '403' });
  });

  test.each<[string, string, AdminAuditOutcome, Record<string, unknown>]>([
    [
      'a failure whose code the return path fragment hides',
      'http://localhost/integrations#repositories?error=installation_failed',
      { outcome: 'failure', errorCode: 'installation_failed' },
      { heldRoles: [], errorCode: 'installation_failed' },
    ],
    [
      'a success whose return path keeps an earlier error parameter',
      'http://localhost/integrations?error=access_denied&success=installed',
      { outcome: 'success' },
      { heldRoles: [] },
    ],
  ])('records the outcome a redirect names: %s', async (_label, location, named, metadata) => {
    const admin = await insertTestUser({ is_admin: true });
    const response = Response.redirect(location, 302);

    await expect(
      write(admin, crypto.randomUUID(), async () => {
        setAdminAuditOutcome(named);
        return response;
      })
    ).resolves.toBe(response);

    const [row] = await db.select().from(admin_action_audit_logs);
    expect(row?.outcome).toBe(named.outcome);
    expect(row?.metadata).toEqual(metadata);
  });

  test('reports a redirecting write that names no outcome as an audit gap and records a failure', async () => {
    const admin = await insertTestUser({ is_admin: true });

    await expect(
      write(admin, crypto.randomUUID(), async () =>
        Response.redirect('http://localhost/integrations?success=installed', 302)
      )
    ).rejects.toThrow('Admin audit gap');

    const [row] = await db.select().from(admin_action_audit_logs);
    expect(row?.outcome).toBe('failure');
  });

  test('records with unknown held roles instead of throwing when the membership lookup fails', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const select = jest.spyOn(db, 'select').mockImplementationOnce(() => {
      throw new Error('database unavailable');
    });
    try {
      await expect(write(admin, crypto.randomUUID(), succeed)).resolves.toBe('done');
    } finally {
      select.mockRestore();
    }

    const rows = await db.select().from(admin_action_audit_logs);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.metadata).toEqual({ heldRoles: null });
  });
});

describe('auditedAdminRoute', () => {
  const admin = defineTestUser({ is_admin: true, is_super_admin: false });
  const path = '/admin/api/users/user-1/kill-balance-cache';
  const routeContext = { params: Promise.resolve({ id: 'user-1' }) };
  type RouteContext = typeof routeContext;
  let events: AdminActionEvent[];

  beforeEach(() => {
    events = [];
    setAdminActionSinkForTest(event => events.push(event));
  });

  afterEach(async () => {
    setAdminActionSinkForTest(null);
    await cleanupDbForTest();
  });

  function request() {
    return new Request(`http://localhost:3000${path}`, {
      method: 'POST',
      headers: { 'x-forwarded-for': '198.51.100.4' },
    });
  }

  const unblockUser = {
    kind: 'declarative',
    action: 'user.unblock',
    target: inputFieldTarget('user', 'id'),
  } as const;

  test('records one success row with the target from the route params', async () => {
    const POST = auditedAdminRoute(unblockUser, async (_request: Request, _ctx: RouteContext) => {
      setAdminAuditActor(admin);
      return Response.json({ ok: true });
    });

    expect((await POST(request(), routeContext)).status).toBe(200);

    const rows = await db.select().from(admin_action_audit_logs);
    expect(rows).toEqual([
      expect.objectContaining({
        action: 'user.unblock',
        outcome: 'success',
        actor_id: admin.id,
        target_type: 'user',
        target_id: 'user-1',
        message: path,
        metadata: null,
      }),
    ]);
    expect(events).toEqual([
      expect.objectContaining({ outcome: 'success', route: path, ip: '198.51.100.4' }),
    ]);
  });

  test('records a status of 400 or above as a failure and returns the response unchanged', async () => {
    const refusal = Response.json({ error: 'Credit management access required' }, { status: 403 });
    const POST = auditedAdminRoute(unblockUser, async (_request: Request, _ctx: RouteContext) => {
      setAdminAuditActor(admin);
      return refusal;
    });

    await expect(POST(request(), routeContext)).resolves.toBe(refusal);

    const rows = await db.select().from(admin_action_audit_logs);
    expect(rows).toEqual([
      expect.objectContaining({
        action: 'user.unblock',
        outcome: 'failure',
        target_id: 'user-1',
        metadata: { errorCode: '403' },
      }),
    ]);
    expect(events[0]).toMatchObject({ outcome: 'failure', metadata: { errorCode: '403' } });
  });

  test('records a throw as a failure without its message and rethrows the same error', async () => {
    const failure = new Error('balance cache for someone@customer.test is unreachable');
    const POST = auditedAdminRoute(unblockUser, async (_request: Request, _ctx: RouteContext) => {
      setAdminAuditActor(admin);
      addAdminAuditMetadata({ attempt: 2 });
      throw failure;
    });

    await expect(POST(request(), routeContext)).rejects.toBe(failure);

    const rows = await db.select().from(admin_action_audit_logs);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      outcome: 'failure',
      metadata: { attempt: 2, errorCode: 'Error' },
    });
    expect(JSON.stringify(rows)).not.toContain('customer.test');
    expect(JSON.stringify(events)).not.toContain('customer.test');
  });

  test('records nothing for a failure before the handler named its admin', async () => {
    const POST = auditedAdminRoute(unblockUser, async (_request: Request, _ctx: RouteContext) =>
      Response.json({ error: 'Unauthorized' }, { status: 401 })
    );

    expect((await POST(request(), routeContext)).status).toBe(401);
    expect(await db.select().from(admin_action_audit_logs)).toHaveLength(0);
  });

  test('reports a success that never named its admin', async () => {
    const POST = auditedAdminRoute(unblockUser, async (_request: Request, _ctx: RouteContext) =>
      Response.json({ ok: true })
    );

    await expect(POST(request(), routeContext)).rejects.toThrow('Admin audit gap');
  });

  test('brands the wrapped handler without an enumerable key', () => {
    const POST = auditedAdminRoute(unblockUser, async (_request: Request) => new Response());

    expect(isAuditedAdminRoute(POST)).toBe(true);
    expect(Object.keys(POST)).toEqual([]);
    expect(isAuditedAdminRoute(async (_request: Request) => new Response())).toBe(false);
  });
});

describe('runOrganizationMutationAudit', () => {
  beforeEach(() => setAdminActionSinkForTest(() => {}));
  afterEach(async () => {
    setAdminActionSinkForTest(null);
    await cleanupDbForTest();
  });

  const organizationId = crypto.randomUUID();
  const access = { kind: 'legacy_admin', role: 'owner' } as const;

  function run<TResult extends OrganizationMutationResult>(
    user: Awaited<ReturnType<typeof insertTestUser>>,
    mutation: () => Promise<TResult>
  ) {
    return runOrganizationMutationAudit(
      { ...ctxFor(), user },
      { organizationId, path: 'organizations.settings.update', access },
      mutation
    );
  }

  test('records one success row for a staff-elevated mutation', async () => {
    const admin = await insertTestUser({ is_admin: true });

    await expect(run(admin, async () => ({ ok: true as const }))).resolves.toEqual({ ok: true });

    const rows = await db.select().from(admin_action_audit_logs);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      action: 'organization.elevated_write',
      outcome: 'success',
      target_type: 'organization',
      target_id: organizationId,
      message: 'organizations.settings.update (staff-elevated organization write)',
      metadata: { path: 'organizations.settings.update', accessKind: 'legacy_admin' },
    });
  });

  test('records a failure row with the code tRPC named', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const result = { ok: false as const, error: { code: 'FORBIDDEN' } };

    await expect(run(admin, async () => result)).resolves.toBe(result);

    const rows = await db.select().from(admin_action_audit_logs);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      outcome: 'failure',
      metadata: {
        path: 'organizations.settings.update',
        accessKind: 'legacy_admin',
        errorCode: 'FORBIDDEN',
      },
    });
  });

  test('records a thrown error as a failure and rethrows it', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const error = new TRPCError({ code: 'NOT_FOUND' });

    await expect(
      run(admin, async () => {
        throw error;
      })
    ).rejects.toBe(error);

    const rows = await db.select().from(admin_action_audit_logs);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      outcome: 'failure',
      metadata: {
        path: 'organizations.settings.update',
        accessKind: 'legacy_admin',
        errorCode: 'NOT_FOUND',
      },
    });
  });

  test('keeps the outer row when the nested write emits no row', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const organization = await createOrganization('Audit Outer', null);
    await addUserToOrganization(organization.id, admin.id, 'billing_manager');

    await runOrganizationMutationAudit(
      { ...ctxFor(), user: admin },
      { organizationId: organization.id, path: 'organizations.settings.update', access },
      async () => {
        await runElevatedOrganizationWrite(
          { ...ctxFor(), user: admin },
          {
            organizationId: organization.id,
            requiredRoles: ['billing_manager'],
            action: 'organization.gitlab_webhook_secret.rotate',
            message: 'Rotated a webhook secret',
          },
          async () => 'done'
        );
        return { ok: true as const };
      }
    );

    const rows = await db.select().from(admin_action_audit_logs);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      action: 'organization.elevated_write',
      outcome: 'success',
      target_type: 'organization',
      target_id: organization.id,
      metadata: { path: 'organizations.settings.update', accessKind: 'legacy_admin' },
    });
  });

  test('an inner elevated write is the only row recorded', async () => {
    const admin = await insertTestUser({ is_admin: true });

    await expect(
      run(admin, async () => {
        await runElevatedOrganizationWrite(
          { ...ctxFor(), user: admin },
          {
            organizationId,
            requiredRoles: ['owner'],
            action: 'organization.gitlab_webhook_secret.rotate',
            message: 'Rotated a webhook secret',
          },
          async () => 'done'
        );
        return { ok: true as const };
      })
    ).resolves.toEqual({ ok: true });

    const rows = await db.select().from(admin_action_audit_logs);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.action).toBe('organization.gitlab_webhook_secret.rotate');
  });
});

describe('admin actions feed', () => {
  let feed: AdminActionsFeedPayload[];

  beforeEach(() => {
    feed = [];
    setAdminActionsFeedSinkForTest(payload => {
      feed.push(payload);
    });
  });

  const targetId = '11111111-1111-4111-8111-111111111111';
  const organizationId = '22222222-2222-4222-8222-222222222222';

  test('posts one operational payload for a recorded mutation', async () => {
    const ctx = ctxFor({
      networkDecision: 'allowed',
      adminStepUpState: {
        status: 'fresh',
        method: 'webauthn_uv',
        verifiedAt: '2026-12-08T00:00:00.000Z',
        expiresAt: '2026-12-08T00:30:00.000Z',
      },
      adminStepUpDecision: {
        actionClass: 'sensitive_write',
        target: { kind: 'user', id: targetId },
      },
    });

    await recordAdminAction(
      ctx,
      {
        action: 'user.api_key.reset',
        target: userActionTarget(targetId),
        message: 'Reset the API key after a support ticket from customer@example.com',
        metadata: { internal: 'not for the channel' },
      },
      true
    );

    expect(feed).toHaveLength(1);
    expect(feed[0]).toMatchObject({
      event: 'admin_action_feed',
      actor: {
        id: ctx.user.id,
        email: ctx.user.google_user_email,
        tier: 'platform_admin',
        authVia: 'session',
        tokenSource: null,
      },
      action: 'user.api_key.reset',
      outcome: 'allowed',
      networkDecision: 'allowed',
      route: 'admin.users.resetAPIKey',
      target: { type: 'user', id: targetId, count: 1 },
      stepUp: { status: 'fresh', actionClass: 'sensitive_write' },
      persisted: true,
    });
    const posted = JSON.stringify(feed[0]);
    expect(posted).not.toContain('customer@example.com');
    expect(posted).not.toContain('not for the channel');
  });

  test('redacts the actor email in the feed for UTS canary routes', async () => {
    const ctx = ctxFor({ trpcPath: 'admin.utsAccount.importAccount' });

    await recordAdminAction(
      ctx,
      {
        action: 'user.uts_account.import',
        target: userActionTarget(targetId),
        message: 'Imported UTS canary account',
      },
      true
    );

    expect(feed).toHaveLength(1);
    expect(feed[0]?.actor).toMatchObject({ id: ctx.user.id, email: '[redacted]' });
    expect(JSON.stringify(feed[0])).not.toContain(ctx.user.google_user_email);
  });

  test('posts a denied payload for a failed mutation', async () => {
    await recordAdminAction(
      ctxFor(),
      {
        action: 'organization.delete',
        outcome: 'failure',
        errorCode: 'FORBIDDEN',
        target: organizationActionTarget(organizationId),
        message: 'Deleted organization',
      },
      true
    );

    expect(feed[0]).toMatchObject({
      outcome: 'denied',
      errorCode: 'FORBIDDEN',
      target: { type: 'organization', id: organizationId },
    });
  });

  test('reports a refused step-up as a measured refusal, never "not applicable"', async () => {
    const cause = new StepUpRequiredError({
      code: 'MFA_REQUIRED',
      actionClass: 'sensitive_write',
      purpose: 'operation',
      maxAgeSeconds: 300,
    });
    const refusal = new TRPCError({
      code: 'FORBIDDEN',
      message: 'MFA is required for this action',
      cause,
    });

    await expect(
      runAdminAuditScope({
        spec: {
          kind: 'declarative',
          action: 'user.api_key.reset',
          target: () => userActionTarget(targetId),
        },
        route: 'admin.users.resetAPIKey',
        context: () => ctxFor(),
        input: async () => ({ id: targetId }),
        reportsInputParsing: false,
        run: async () => {
          throw refusal;
        },
        outcomeOf: () => ({ outcome: 'success' }),
      })
    ).rejects.toBe(refusal);

    expect(feed[0]).toMatchObject({
      outcome: 'denied',
      errorCode: 'FORBIDDEN',
      stepUp: { status: 'required', verifiedAt: null, actionClass: 'sensitive_write' },
    });
  });

  test('preserves a revoked step-up state and its verification time in the feed', async () => {
    const verifiedAt = '2026-12-08T00:00:00.000Z';
    const cause = new StepUpRequiredError({
      code: 'MFA_EXPIRED',
      actionClass: 'support_write',
      purpose: 'operation',
      maxAgeSeconds: 300,
      state: { status: 'revoked', verifiedAt },
    });
    const refusal = new TRPCError({
      code: 'FORBIDDEN',
      message: 'MFA is required for this action',
      cause,
    });

    await expect(
      runAdminAuditScope({
        spec: {
          kind: 'declarative',
          action: 'user.api_key.reset',
          target: () => userActionTarget(targetId),
        },
        route: 'admin.users.resetAPIKey',
        context: () => ctxFor(),
        input: async () => ({ id: targetId }),
        reportsInputParsing: false,
        run: async () => {
          throw refusal;
        },
        outcomeOf: () => ({ outcome: 'success' }),
      })
    ).rejects.toBe(refusal);

    expect(feed[0]).toMatchObject({
      outcome: 'denied',
      errorCode: 'FORBIDDEN',
      stepUp: { status: 'revoked', verifiedAt, actionClass: 'support_write' },
    });
  });

  test('aggregates bulk feed payloads across insert chunks', async () => {
    const userIds = Array.from({ length: 1_001 }, (_, index) => `bulk-user-${index}`);

    await recordAdminActions(
      ctxFor(),
      userIds.map(userId => ({
        action: 'user.unblock' as const,
        target: userActionTarget(userId),
        message: 'Unblocked user via bulk unblock',
      })),
      true
    );

    expect(feed).toHaveLength(1);
    expect(feed[0]).toMatchObject({
      action: 'user.unblock',
      outcome: 'allowed',
      persisted: true,
      target: {
        type: 'user',
        id: null,
        ids: userIds.slice(0, 10),
        count: 1_001,
      },
    });
  });

  test('reports a bulk feed group unpersisted when any contributing chunk fails', async () => {
    const userIds = Array.from({ length: 1_001 }, (_, index) => `bulk-user-${index}`);
    const insertRows = db.insert.bind(db);
    let inserts = 0;
    const insert = jest.spyOn(db, 'insert').mockImplementation(((table: never) => {
      inserts += 1;
      if (inserts === 2) throw new Error('database unavailable');
      return insertRows(table);
    }) as never);

    try {
      await recordAdminActions(
        ctxFor(),
        userIds.map(userId => ({
          action: 'user.unblock' as const,
          target: userActionTarget(userId),
          message: 'Unblocked user via bulk unblock',
        })),
        true
      );
    } finally {
      insert.mockRestore();
    }

    expect(feed).toHaveLength(1);
    expect(feed[0]).toMatchObject({
      action: 'user.unblock',
      outcome: 'allowed',
      persisted: false,
      target: { count: 1_001 },
    });
  });

  test('posts nothing for an exempt read-only scope', async () => {
    await runAdminAuditScope({
      spec: { kind: 'exempt', reason: 'mutation-typed read' },
      route: 'admin.report.read',
      context: () => ctxFor(),
      input: async () => null,
      reportsInputParsing: false,
      run: async () => 'read',
      outcomeOf: () => ({ outcome: 'success' }),
    });

    expect(feed).toHaveLength(0);
  });

  test('keeps the mutation successful when the feed fails', async () => {
    setAdminActionsFeedSinkForTest(async () => {
      throw new Error('Slack is down');
    });

    await expect(
      recordAdminAction(ctxFor(), {
        action: 'email_test.send',
        target: null,
        message: 'Sent test email',
      })
    ).resolves.toBe(true);
    const { promise, resolve } = Promise.withResolvers<void>();
    setImmediate(resolve);
    await promise;
  });
});
