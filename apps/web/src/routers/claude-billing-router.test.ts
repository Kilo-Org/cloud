import type * as claudeBillingStoreModule from '@kilocode/web-shared/lib/ai-gateway/claude-billing/store';
import type * as organizationsUtilsModule from '@kilocode/web-shared/routers/organizations/utils';

jest.mock('@kilocode/web-shared/lib/ai-gateway/claude-billing/operator', () => ({
  getClaudeOperatorToken: jest.fn(async () => 'router-operator-token'),
  isClaudeOperatorConfigured: jest.fn(() => false),
  unlinkClaudeUserProfile: jest.fn(async () => ({ kind: 'unlinked', revokedConnectionIds: [] })),
}));

const mockGetGrantedClaudeBillingConnection = jest.fn<
  ReturnType<typeof claudeBillingStoreModule.getGrantedClaudeBillingConnection>,
  Parameters<typeof claudeBillingStoreModule.getGrantedClaudeBillingConnection>
>();
const mockLoadClaudeBillingSharingScopes = jest.fn<
  ReturnType<typeof claudeBillingStoreModule.loadClaudeBillingSharingScopes>,
  Parameters<typeof claudeBillingStoreModule.loadClaudeBillingSharingScopes>
>();
const mockEnsureOrganizationAccess = jest.fn<
  ReturnType<typeof organizationsUtilsModule.ensureOrganizationAccess>,
  Parameters<typeof organizationsUtilsModule.ensureOrganizationAccess>
>();

jest.mock('@kilocode/web-shared/lib/auth/claude/config', () => ({
  ...jest.requireActual<typeof claudeConfigModule>('@kilocode/web-shared/lib/auth/claude/config'),
  isClaudeBillingLinkingConfigured: jest.fn(async () => true),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/claude-billing/store', () => {
  const actual = jest.requireActual<typeof claudeBillingStoreModule>(
    '@kilocode/web-shared/lib/ai-gateway/claude-billing/store'
  );
  return {
    ...actual,
    getGrantedClaudeBillingConnection: (
      ...args: Parameters<typeof actual.getGrantedClaudeBillingConnection>
    ) => mockGetGrantedClaudeBillingConnection(...args),
    loadClaudeBillingSharingScopes: (
      ...args: Parameters<typeof actual.loadClaudeBillingSharingScopes>
    ) => mockLoadClaudeBillingSharingScopes(...args),
  };
});

jest.mock('@/lib/after-response', () => ({
  runAfterResponse: jest.fn(
    async (work: () => Promise<void>, onFailure?: (error: unknown) => void) => {
      if (onFailure) await work().catch(onFailure);
      else await work();
    }
  ),
}));

jest.mock('@kilocode/web-shared/routers/organizations/utils', () => {
  const actual = jest.requireActual<typeof organizationsUtilsModule>(
    '@kilocode/web-shared/routers/organizations/utils'
  );
  return {
    ...actual,
    ensureOrganizationAccess: (...args: Parameters<typeof actual.ensureOrganizationAccess>) =>
      mockEnsureOrganizationAccess(...args),
  };
});

import type * as claudeConfigModule from '@kilocode/web-shared/lib/auth/claude/config';
import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { TRPCError } from '@trpc/server';
import { eq } from 'drizzle-orm';
import {
  claude_billing_connection_grants,
  claude_billing_connections,
  kilocode_users,
  organization_memberships,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { createCallerFactory } from '@kilocode/web-shared/lib/trpc/init';
import { runAfterResponse } from '@/lib/after-response';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import {
  isClaudeOperatorConfigured,
  unlinkClaudeUserProfile,
} from '@kilocode/web-shared/lib/ai-gateway/claude-billing/operator';
import { isClaudeBillingLinkingConfigured } from '@kilocode/web-shared/lib/auth/claude/config';
import { getClaudeBillingConnection } from '@kilocode/web-shared/lib/ai-gateway/claude-billing/store';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { claudeBillingRouter } from './claude-billing-router';

const createCaller = createCallerFactory(claudeBillingRouter);

async function waitForMockCalls(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (predicate()) return;
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  throw new Error('Timed out waiting for mocked calls');
}

async function callerFor(userId: string) {
  const user = await findUserById(userId);
  if (!user) throw new Error('Missing user fixture');
  return createCaller({
    user,
    credential: 'session',
    authViaToken: false,
    webSessionId: 'router-test-session',
    webSessionPepper: user.web_session_pepper,
    headersList: new Headers(),
  });
}

async function seedConnectedPersonal(userId: string) {
  const [payer] = await db
    .insert(claude_billing_connections)
    .values({
      kilo_user_id: userId,
      user_profile_id: `uprof_${crypto.randomUUID()}`,
      connection_id: `ocon_${crypto.randomUUID()}`,
      status: 'connected',
      connected_at: new Date().toISOString(),
      created_by: userId,
    })
    .returning();
  if (!payer) throw new Error('Missing payer fixture');
  return payer;
}

async function seedConnectedOrganization(organizationId: string, createdBy: string) {
  const [payer] = await db
    .insert(claude_billing_connections)
    .values({
      kilo_user_id: null,
      organization_id: organizationId,
      user_profile_id: `uprof_${crypto.randomUUID()}`,
      connection_id: `ocon_${crypto.randomUUID()}`,
      status: 'connected',
      connected_at: new Date().toISOString(),
      created_by: createdBy,
    })
    .returning();
  if (!payer) throw new Error('Missing organization payer fixture');
  return payer;
}

beforeEach(() => {
  jest.mocked(isClaudeOperatorConfigured).mockReset().mockReturnValue(false);
  jest.mocked(isClaudeBillingLinkingConfigured).mockReset().mockResolvedValue(true);
  jest
    .mocked(runAfterResponse)
    .mockReset()
    .mockImplementation(async (work, onFailure) => {
      if (onFailure) await work().catch(onFailure);
      else await work();
    });
  jest
    .mocked(unlinkClaudeUserProfile)
    .mockReset()
    .mockResolvedValue({ kind: 'unlinked', revokedConnectionIds: [] });
  const actualStore = jest.requireActual<typeof claudeBillingStoreModule>(
    '@kilocode/web-shared/lib/ai-gateway/claude-billing/store'
  );
  mockGetGrantedClaudeBillingConnection
    .mockReset()
    .mockImplementation(actualStore.getGrantedClaudeBillingConnection);
  mockLoadClaudeBillingSharingScopes
    .mockReset()
    .mockImplementation(actualStore.loadClaudeBillingSharingScopes);
  const actualUtils = jest.requireActual<typeof organizationsUtilsModule>(
    '@kilocode/web-shared/routers/organizations/utils'
  );
  mockEnsureOrganizationAccess.mockReset().mockImplementation(actualUtils.ensureOrganizationAccess);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('claudeBillingRouter.sharePersonal', () => {
  it('shares a connected personal payer with an organization', async () => {
    const user = await insertTestUser();
    const org = await createTestOrganization('Claude router share', user.id, 0);
    const payer = await seedConnectedPersonal(user.id);
    const caller = await callerFor(user.id);

    const status = await caller.sharePersonal({ organizationId: org.id });

    expect(status).toMatchObject({ state: 'connected', canSharePersonal: false });
    const grants = await db
      .select()
      .from(claude_billing_connection_grants)
      .where(eq(claude_billing_connection_grants.payer_connection_id, payer.id));
    expect(grants).toHaveLength(2);
  });

  it('forbids sharing to an organization when the caller is not an owner or admin', async () => {
    const owner = await insertTestUser();
    const member = await insertTestUser();
    const org = await createTestOrganization('Claude router role', owner.id, 0);
    await db.insert(organization_memberships).values({
      organization_id: org.id,
      kilo_user_id: member.id,
      role: 'member',
    });
    await seedConnectedPersonal(member.id);
    const caller = await callerFor(member.id);

    await expect(caller.sharePersonal({ organizationId: org.id })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  });

  it('returns CONFLICT when the target scope already uses another payer', async () => {
    const user = await insertTestUser();
    const org = await createTestOrganization('Claude router conflict', user.id, 0);
    await seedConnectedPersonal(user.id);
    await seedConnectedOrganization(org.id, user.id);
    const caller = await callerFor(user.id);

    await expect(caller.sharePersonal({ organizationId: org.id })).rejects.toMatchObject({
      code: 'CONFLICT',
    });
  });

  it('shares from a UTS browser session', async () => {
    const user = await insertTestUser();
    const org = await createTestOrganization('Claude router uts', user.id, 0);
    await seedConnectedPersonal(user.id);
    const utsCaller = createCaller({
      user,
      credential: 'uts_session',
      authViaToken: false,
      webSessionId: 'router-test-uts-session',
      webSessionPepper: user.web_session_pepper,
      browserSessionFamily: 'uts',
      headersList: new Headers(),
    });

    await expect(utsCaller.sharePersonal({ organizationId: org.id })).resolves.toMatchObject({
      state: 'connected',
      canSharePersonal: false,
    });
  });

  it('forbids sharing over a bearer token outside a browser session', async () => {
    const user = await insertTestUser();
    const org = await createTestOrganization('Claude router bearer', user.id, 0);
    await seedConnectedPersonal(user.id);
    const bearerCaller = createCaller({
      user,
      credential: 'human_bearer',
      authViaToken: true,
      headersList: new Headers(),
    });

    await expect(bearerCaller.sharePersonal({ organizationId: org.id })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  });
});

describe('claudeBillingRouter.share and multi-account flows', () => {
  it('shares an organization-linked payer to personal and another organization in any order', async () => {
    const user = await insertTestUser();
    const orgA = await createTestOrganization('Alpha Org', user.id, 0);
    const orgB = await createTestOrganization('Beta Org', user.id, 0);
    const orgPayer = await seedConnectedOrganization(orgA.id, user.id);
    const caller = await callerFor(user.id);

    const personalBefore = await caller.status({});
    expect(personalBefore).toMatchObject({
      state: 'not_connected',
      canSharePersonal: false,
      shareableLinks: [
        {
          payerId: orgPayer.id,
          source: { organizationId: orgA.id },
          label: 'Alpha Org',
        },
      ],
    });

    const personalAfter = await caller.share({
      source: { organizationId: orgA.id },
      target: {},
    });
    expect(personalAfter).toMatchObject({
      state: 'connected',
      sharedWith: ['Alpha Org'],
      shareableLinks: [],
    });

    const orgBAfter = await caller.share({
      source: {},
      target: { organizationId: orgB.id },
    });
    expect(orgBAfter).toMatchObject({
      state: 'connected',
      sharedWith: ['Personal account', 'Alpha Org'],
    });
  });

  it('lists distinct Claude accounts on an unlinked organization and retires only unshared profiles on remove', async () => {
    jest.mocked(isClaudeOperatorConfigured).mockReturnValue(true);
    const fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation(
        async () => new Response(JSON.stringify({ type: 'user_profile_deleted' }), { status: 200 })
      );

    const user = await insertTestUser();
    const linkedOrg = await createTestOrganization('Multi Claude Org', user.id, 0);
    const targetOrg = await createTestOrganization('Unlinked Claude Org', user.id, 0);
    const personalPayer = await seedConnectedPersonal(user.id);
    const organizationPayer = await seedConnectedOrganization(linkedOrg.id, user.id);
    const caller = await callerFor(user.id);

    const unlinked = await caller.status({ organizationId: targetOrg.id });
    expect(unlinked.shareableLinks.map(link => link.label)).toEqual([
      'Personal account',
      'Multi Claude Org',
    ]);

    await caller.share({ source: {}, target: { organizationId: targetOrg.id } });
    await caller.remove({ organizationId: targetOrg.id });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(unlinkClaudeUserProfile).not.toHaveBeenCalled();
    expect(runAfterResponse).not.toHaveBeenCalled();

    await caller.remove({});
    expect(jest.mocked(unlinkClaudeUserProfile).mock.calls).toEqual([
      [personalPayer.user_profile_id, 15_000],
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain(personalPayer.user_profile_id);

    await caller.remove({ organizationId: linkedOrg.id });
    expect(jest.mocked(unlinkClaudeUserProfile).mock.calls.map(call => call[0])).toEqual([
      personalPayer.user_profile_id,
      organizationPayer.user_profile_id,
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[1]?.[0])).toContain(organizationPayer.user_profile_id);
  });

  it('forbids a former connector with a personal grant from sharing a payer reconnected by another admin', async () => {
    const alice = await insertTestUser();
    const bob = await insertTestUser();
    const org = await createTestOrganization('Reconnected Guard Org', alice.id, 0);
    const targetOne = await createTestOrganization('Reconnected Target One', alice.id, 0);
    const targetTwo = await createTestOrganization('Reconnected Target Two', alice.id, 0);
    await db.insert(organization_memberships).values({
      organization_id: org.id,
      kilo_user_id: bob.id,
      role: 'admin',
    });
    const payer = await seedConnectedOrganization(org.id, alice.id);
    await db.insert(claude_billing_connection_grants).values([
      {
        payer_connection_id: payer.id,
        kilo_user_id: null,
        organization_id: org.id,
        created_by: alice.id,
      },
      {
        payer_connection_id: payer.id,
        kilo_user_id: alice.id,
        organization_id: null,
        created_by: alice.id,
      },
    ]);
    // Another organization admin reconnects the shared payer; Alice keeps her
    // personal grant but is no longer the connector.
    await db
      .update(claude_billing_connections)
      .set({ created_by: bob.id })
      .where(eq(claude_billing_connections.id, payer.id));

    const aliceCaller = await callerFor(alice.id);
    const aliceStatus = await aliceCaller.status({});
    expect(aliceStatus).toMatchObject({ canSharePersonal: false, shareableLinks: [] });
    const aliceOrganizationStatus = await aliceCaller.status({ organizationId: org.id });
    expect(aliceOrganizationStatus.shareableLinks).toEqual([]);

    await expect(aliceCaller.sharePersonal({ organizationId: targetOne.id })).rejects.toMatchObject(
      { code: 'FORBIDDEN' }
    );
    await expect(
      aliceCaller.share({
        source: { organizationId: org.id },
        target: { organizationId: targetTwo.id },
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect((await aliceCaller.status({ organizationId: targetOne.id })).state).toBe(
      'not_connected'
    );
    expect((await aliceCaller.status({ organizationId: targetTwo.id })).state).toBe(
      'not_connected'
    );
    const targetGrants = await db
      .select()
      .from(claude_billing_connection_grants)
      .where(eq(claude_billing_connection_grants.payer_connection_id, payer.id));
    expect(targetGrants.map(grant => grant.organization_id)).not.toContain(targetOne.id);
    expect(targetGrants.map(grant => grant.organization_id)).not.toContain(targetTwo.id);

    const bobCaller = await callerFor(bob.id);
    const bobAfterShare = await bobCaller.share({
      source: { organizationId: org.id },
      target: {},
    });
    expect(bobAfterShare).toMatchObject({ state: 'connected' });
  });

  it('forbids another admin from sharing an organization payer they did not connect', async () => {
    const alice = await insertTestUser();
    const bob = await insertTestUser();
    const org = await createTestOrganization('Shared Guard Org', alice.id, 0);
    await db.insert(organization_memberships).values({
      organization_id: org.id,
      kilo_user_id: bob.id,
      role: 'admin',
    });
    await seedConnectedOrganization(org.id, alice.id);
    const bobCaller = await callerFor(bob.id);

    await expect(
      bobCaller.share({ source: { organizationId: org.id }, target: {} })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});

describe('claudeBillingRouter.remove', () => {
  async function connectedPersonalCaller() {
    jest.mocked(isClaudeOperatorConfigured).mockReturnValue(true);
    const user = await insertTestUser();
    const payer = await seedConnectedPersonal(user.id);
    return { user, payer, caller: await callerFor(user.id) };
  }

  it.each<[string[]]>([[['ocon_ended']], [[]]])(
    'removes the row after Anthropic ends the link (%j)',
    async revoked => {
      const { user, payer, caller } = await connectedPersonalCaller();
      jest
        .mocked(unlinkClaudeUserProfile)
        .mockResolvedValue({ kind: 'unlinked', revokedConnectionIds: revoked });
      const fetchMock = jest
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(
          new Response(JSON.stringify({ type: 'user_profile_deleted' }), { status: 200 })
        );

      const status = await caller.remove({});

      expect(status).toMatchObject({ state: 'not_connected' });
      expect(unlinkClaudeUserProfile).toHaveBeenCalledWith(payer.user_profile_id, 15_000);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(
        await getClaudeBillingConnection({ kind: 'personal', kiloUserId: user.id })
      ).toBeNull();
    }
  );

  it('removes the row when Anthropic has no profile left to unlink', async () => {
    const { user, payer, caller } = await connectedPersonalCaller();
    jest.mocked(unlinkClaudeUserProfile).mockResolvedValue({ kind: 'missing' });
    const fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        new Response(JSON.stringify({ type: 'user_profile_deleted' }), { status: 200 })
      );

    const status = await caller.remove({});

    expect(status).toMatchObject({ state: 'not_connected' });
    expect(unlinkClaudeUserProfile).toHaveBeenCalledWith(payer.user_profile_id, 15_000);
    expect(await getClaudeBillingConnection({ kind: 'personal', kiloUserId: user.id })).toBeNull();
    expect(fetchMock).toHaveBeenCalled();
  });

  it('keeps the row and asks for a retry when Anthropic does not answer', async () => {
    const { user, payer, caller } = await connectedPersonalCaller();
    jest.mocked(unlinkClaudeUserProfile).mockResolvedValue({ kind: 'retry' });
    const fetchMock = jest.spyOn(globalThis, 'fetch');

    await expect(caller.remove({})).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(runAfterResponse).not.toHaveBeenCalled();
    expect(
      await getClaudeBillingConnection({ kind: 'personal', kiloUserId: user.id })
    ).toMatchObject({ status: 'connected', user_profile_id: payer.user_profile_id });
  });

  it('keeps the row and points at Claude Console when Anthropic refuses the unlink', async () => {
    const { user, payer, caller } = await connectedPersonalCaller();
    jest.mocked(unlinkClaudeUserProfile).mockResolvedValue({ kind: 'needs_console' });
    const fetchMock = jest.spyOn(globalThis, 'fetch');

    await expect(caller.remove({})).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(runAfterResponse).not.toHaveBeenCalled();
    expect(
      await getClaudeBillingConnection({ kind: 'personal', kiloUserId: user.id })
    ).toMatchObject({ status: 'connected', user_profile_id: payer.user_profile_id });
  });

  it('schedules remote profile retirement after the response and returns not_connected first', async () => {
    const { payer, caller } = await connectedPersonalCaller();
    const fetchMock = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        new Response(JSON.stringify({ type: 'user_profile_deleted' }), { status: 200 })
      );
    const scheduled: Array<() => Promise<void>> = [];
    jest.mocked(runAfterResponse).mockImplementation(async work => {
      scheduled.push(work);
    });

    const status = await caller.remove({});

    expect(status).toMatchObject({ state: 'not_connected' });
    expect(unlinkClaudeUserProfile).toHaveBeenCalledWith(payer.user_profile_id, 15_000);
    expect(runAfterResponse).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(scheduled).toHaveLength(1);

    await scheduled[0]();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain(payer.user_profile_id);
  });

  it('schedules remote profile retirement before reading the returned status', async () => {
    const { caller } = await connectedPersonalCaller();
    const scheduled: Array<() => Promise<void>> = [];
    jest.mocked(runAfterResponse).mockImplementation(async work => {
      scheduled.push(work);
    });
    mockGetGrantedClaudeBillingConnection.mockRejectedValue(new Error('status read failed'));

    await expect(caller.remove({})).rejects.toThrow('status read failed');

    expect(runAfterResponse).toHaveBeenCalledTimes(1);
    expect(scheduled).toHaveLength(1);
  });

  it('logs only the error name when scheduled retirement fails and does not reject remove', async () => {
    const { caller } = await connectedPersonalCaller();
    jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('remote detail'));
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);

    await expect(caller.remove({})).resolves.toMatchObject({ state: 'not_connected' });

    expect(consoleError).toHaveBeenCalledWith(
      '[claude-billing] remote profile retirement deferred',
      { error: 'Error' }
    );
  });

  it('logs a non-Error scheduling failure without rejecting remove', async () => {
    const { caller } = await connectedPersonalCaller();
    let onFailure: ((error: unknown) => void) | undefined;
    jest.mocked(runAfterResponse).mockImplementation(async (_work, failure) => {
      onFailure = failure;
    });
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);

    await expect(caller.remove({})).resolves.toMatchObject({ state: 'not_connected' });

    expect(onFailure).toEqual(expect.any(Function));
    onFailure?.('scheduling failed');

    expect(consoleError).toHaveBeenCalledWith(
      '[claude-billing] remote profile retirement deferred',
      { error: 'unknown' }
    );
  });
});

describe('claudeBillingRouter organization connector state', () => {
  async function seedOrganizationConnection(connectorId: string) {
    const org = await createTestOrganization('Shared Connector Org', connectorId, 0);
    const row = await seedConnectedOrganization(org.id, connectorId);
    await db.insert(claude_billing_connection_grants).values({
      payer_connection_id: row.id,
      kilo_user_id: null,
      organization_id: org.id,
      created_by: connectorId,
    });
    return { org, row };
  }

  /** A second manager of the organization, still live, who reads the row. */
  async function addManager(organizationId: string) {
    const manager = await insertTestUser();
    await db.insert(organization_memberships).values({
      organization_id: organizationId,
      kilo_user_id: manager.id,
      role: 'owner',
    });
    return manager;
  }

  /** The account lifecycle keeps the user row and anonymizes it in place. */
  async function eraseAccount(userId: string) {
    await db
      .update(kilocode_users)
      .set({
        google_user_email: `deleted+${userId}@deleted.invalid`,
        blocked_reason: `soft-deleted at ${new Date().toISOString()}`,
      })
      .where(eq(kilocode_users.id, userId));
  }

  it('reports reconnect_required for a connected organization row whose connector is gone', async () => {
    const connector = await insertTestUser();
    const { org } = await seedOrganizationConnection(connector.id);
    const manager = await addManager(org.id);
    await eraseAccount(connector.id);

    const status = await (await callerFor(manager.id)).status({ organizationId: org.id });

    expect(status).toMatchObject({ state: 'reconnect_required', canManage: true });
    expect(status.connectedAt).not.toBeNull();
  });

  it('reports reconnect_required for an organization row whose payer connector is gone while the grant writer is live', async () => {
    const payerConnector = await insertTestUser();
    const grantWriter = await insertTestUser();
    const organization = await createTestOrganization('Diverged Connector Org', grantWriter.id, 0);
    const row = await seedConnectedOrganization(organization.id, payerConnector.id);
    await db.insert(claude_billing_connection_grants).values({
      payer_connection_id: row.id,
      kilo_user_id: null,
      organization_id: organization.id,
      created_by: grantWriter.id,
    });
    const manager = await addManager(organization.id);
    await eraseAccount(payerConnector.id);

    const status = await (await callerFor(manager.id)).status({ organizationId: organization.id });

    expect(status).toMatchObject({ state: 'reconnect_required', canManage: true });
  });

  it('keeps connected when an organization row grant writer is erased but the payer connector is live', async () => {
    const payerConnector = await insertTestUser();
    const grantWriter = await insertTestUser();
    const organization = await createTestOrganization('Live Connector Org', grantWriter.id, 0);
    const row = await seedConnectedOrganization(organization.id, payerConnector.id);
    await db.insert(claude_billing_connection_grants).values({
      payer_connection_id: row.id,
      kilo_user_id: null,
      organization_id: organization.id,
      created_by: grantWriter.id,
    });
    const manager = await addManager(organization.id);
    await eraseAccount(grantWriter.id);

    const status = await (await callerFor(manager.id)).status({ organizationId: organization.id });

    expect(status).toMatchObject({ state: 'connected', canManage: true });
  });

  it('keeps connected for a live connector and for a personal row', async () => {
    const connector = await insertTestUser();
    const { org } = await seedOrganizationConnection(connector.id);
    const organization = await (
      await callerFor(connector.id)
    ).status({
      organizationId: org.id,
    });

    const person = await insertTestUser();
    await seedConnectedPersonal(person.id);
    const personal = await (await callerFor(person.id)).status({});

    expect(organization).toMatchObject({ state: 'connected' });
    expect(personal).toMatchObject({ state: 'connected' });
  });

  it('reports a member without manage rights the same row state', async () => {
    const connector = await insertTestUser();
    const { org } = await seedOrganizationConnection(connector.id);
    const member = await insertTestUser();
    await db.insert(organization_memberships).values({
      organization_id: org.id,
      kilo_user_id: member.id,
      role: 'member',
    });
    await eraseAccount(connector.id);

    const status = await (await callerFor(member.id)).status({ organizationId: org.id });

    expect(status).toMatchObject({ state: 'reconnect_required', canManage: false });
  });

  it('keeps billing_unavailable ahead of the connector state', async () => {
    const connector = await insertTestUser();
    const { org, row } = await seedOrganizationConnection(connector.id);
    const manager = await addManager(org.id);
    await db
      .update(claude_billing_connections)
      .set({ status: 'billing_unavailable' })
      .where(eq(claude_billing_connections.id, row.id));
    await eraseAccount(connector.id);

    const status = await (await callerFor(manager.id)).status({ organizationId: org.id });

    expect(status).toMatchObject({ state: 'billing_unavailable' });
  });
});

describe('claudeBillingRouter.status linking availability', () => {
  it('reports linking available when the OAuth app and operator are configured', async () => {
    jest.mocked(isClaudeOperatorConfigured).mockReturnValue(true);
    const user = await insertTestUser();

    const status = await (await callerFor(user.id)).status({});

    expect(status).toMatchObject({ state: 'not_connected', linkingAvailable: true });
  });

  it('starts the linking configuration check before connection and sharing reads finish', async () => {
    jest.mocked(isClaudeOperatorConfigured).mockReturnValue(true);
    const granted = Promise.withResolvers<unknown>();
    const scopes = Promise.withResolvers<unknown>();
    mockGetGrantedClaudeBillingConnection.mockImplementation(
      () => granted.promise as ReturnType<typeof mockGetGrantedClaudeBillingConnection>
    );
    mockLoadClaudeBillingSharingScopes.mockImplementation(
      () => scopes.promise as ReturnType<typeof mockLoadClaudeBillingSharingScopes>
    );
    let configStarted = false;
    jest.mocked(isClaudeBillingLinkingConfigured).mockImplementation(async () => {
      configStarted = true;
      return true;
    });
    const user = await insertTestUser();
    const caller = await callerFor(user.id);

    const pending = caller.status({});
    try {
      await waitForMockCalls(
        () =>
          configStarted &&
          mockGetGrantedClaudeBillingConnection.mock.calls.length > 0 &&
          mockLoadClaudeBillingSharingScopes.mock.calls.length > 0
      );
      expect(configStarted).toBe(true);
      expect(mockGetGrantedClaudeBillingConnection).toHaveBeenCalledTimes(1);
      expect(mockLoadClaudeBillingSharingScopes).toHaveBeenCalledTimes(1);
    } finally {
      granted.resolve(null);
      scopes.resolve({ visibleOrgIds: [], managedOrgIds: [], orgNames: new Map() });
    }

    await expect(pending).resolves.toMatchObject({ linkingAvailable: true });
  });

  it.each<[string, boolean, boolean]>([
    ['the billing OAuth app', false, true],
    ['the operator credentials', true, false],
  ])('reports linking unavailable without %s', async (_missing, linking, operator) => {
    jest.mocked(isClaudeBillingLinkingConfigured).mockResolvedValue(linking);
    jest.mocked(isClaudeOperatorConfigured).mockReturnValue(operator);
    const user = await insertTestUser();

    const status = await (await callerFor(user.id)).status({});

    expect(status.linkingAvailable).toBe(false);
  });
});

describe('claudeBillingRouter organization status reads', () => {
  it('overlaps organization access with connection and sharing reads and keeps access errors first', async () => {
    const access = Promise.withResolvers<unknown>();
    const granted = Promise.withResolvers<unknown>();
    const scopes = Promise.withResolvers<unknown>();
    mockEnsureOrganizationAccess.mockImplementation(
      () => access.promise as ReturnType<typeof mockEnsureOrganizationAccess>
    );
    mockGetGrantedClaudeBillingConnection.mockImplementation(
      () => granted.promise as ReturnType<typeof mockGetGrantedClaudeBillingConnection>
    );
    mockLoadClaudeBillingSharingScopes.mockImplementation(
      () => scopes.promise as ReturnType<typeof mockLoadClaudeBillingSharingScopes>
    );
    const user = await insertTestUser();
    const org = await createTestOrganization('Concurrent Claude checks Org', user.id, 0);
    const caller = await callerFor(user.id);

    const pending = caller.status({ organizationId: org.id });
    await waitForMockCalls(
      () =>
        mockEnsureOrganizationAccess.mock.calls.length > 0 &&
        mockGetGrantedClaudeBillingConnection.mock.calls.length > 0 &&
        mockLoadClaudeBillingSharingScopes.mock.calls.length > 0
    );

    expect(mockEnsureOrganizationAccess).toHaveBeenCalledTimes(1);
    expect(mockGetGrantedClaudeBillingConnection).toHaveBeenCalledTimes(1);
    expect(mockLoadClaudeBillingSharingScopes).toHaveBeenCalledTimes(1);

    const accessError = new TRPCError({
      code: 'UNAUTHORIZED',
      message: 'No organization access',
    });
    access.reject(accessError);
    granted.reject(new Error('connection read failed'));
    scopes.reject(new Error('sharing read failed'));

    await expect(pending).rejects.toBe(accessError);
  });

  it('skips sharing scope reads for tenant-scoped credentials', async () => {
    const user = await findUserById((await insertTestUser()).id);
    if (!user) throw new Error('Missing user fixture');
    const caller = createCaller({
      user,
      credential: 'human_bearer',
      authViaToken: true,
      headersList: new Headers(),
      utsPersonalScopeOnly: true,
    });
    const scopesBefore = mockLoadClaudeBillingSharingScopes.mock.calls.length;

    await caller.status({});

    expect(mockLoadClaudeBillingSharingScopes).toHaveBeenCalledTimes(scopesBefore);
  });
});

describe('claudeBillingRouter organization scope enforcement', () => {
  async function scopedCallerFor(
    userId: string,
    scope:
      | { signedOrganizationId: string }
      | { utsSignedOrganizationId: string }
      | { utsPersonalScopeOnly: true }
  ) {
    const user = await findUserById(userId);
    if (!user) throw new Error('Missing user fixture');
    return createCaller({
      user,
      credential: 'human_bearer',
      authViaToken: true,
      headersList: new Headers(),
      ...scope,
    });
  }

  it.each(['signedOrganizationId', 'utsSignedOrganizationId'] as const)(
    'rejects personal status, sharePersonal, and remove for an organization-bound credential (%s)',
    async scopeField => {
      const user = await insertTestUser();
      const org = await createTestOrganization('Claude scope org', user.id, 0);
      await seedConnectedPersonal(user.id);
      await seedConnectedOrganization(org.id, user.id);

      const orgCaller = await scopedCallerFor(
        user.id,
        scopeField === 'signedOrganizationId'
          ? { signedOrganizationId: org.id }
          : { utsSignedOrganizationId: org.id }
      );

      await expect(orgCaller.status({})).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'Organization does not match the credential',
      });
      await expect(orgCaller.remove({})).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'Organization does not match the credential',
      });
      await expect(orgCaller.sharePersonal({ organizationId: org.id })).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'Organization does not match the credential',
      });
      expect(unlinkClaudeUserProfile).not.toHaveBeenCalled();

      const personalRow = await getClaudeBillingConnection({
        kind: 'personal',
        kiloUserId: user.id,
      });
      expect(personalRow?.status).toBe('connected');

      await expect(orgCaller.status({ organizationId: org.id })).resolves.toMatchObject({
        state: 'connected',
        canSharePersonal: false,
        shareableLinks: [],
        sharedWith: [],
      });
      await expect(
        orgCaller.share({ source: {}, target: { organizationId: org.id } })
      ).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'Organization does not match the credential',
      });
    }
  );

  it('rejects status and remove targeting a different organization than the signed scope', async () => {
    const user = await insertTestUser();
    const signedOrg = await createTestOrganization('Claude signed org', user.id, 0);
    const otherOrg = await createTestOrganization('Claude other org', user.id, 0);
    await seedConnectedOrganization(otherOrg.id, user.id);

    const orgCaller = await scopedCallerFor(user.id, { signedOrganizationId: signedOrg.id });

    await expect(orgCaller.status({ organizationId: otherOrg.id })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Organization does not match the credential',
    });
    await expect(orgCaller.remove({ organizationId: otherOrg.id })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Organization does not match the credential',
    });
    expect(unlinkClaudeUserProfile).not.toHaveBeenCalled();
  });

  it('rejects organization scope for a personal-only credential while keeping personal access', async () => {
    const user = await insertTestUser();
    const org = await createTestOrganization('Claude personal-only org', user.id, 0);
    await seedConnectedPersonal(user.id);
    await seedConnectedOrganization(org.id, user.id);

    const personalOnlyCaller = await scopedCallerFor(user.id, { utsPersonalScopeOnly: true });

    await expect(personalOnlyCaller.status({ organizationId: org.id })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Organization does not match the credential',
    });
    await expect(personalOnlyCaller.status({})).resolves.toMatchObject({
      state: 'connected',
      canSharePersonal: false,
      shareableLinks: [],
      sharedWith: [],
    });
    await expect(
      personalOnlyCaller.share({ source: { organizationId: org.id }, target: {} })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Organization does not match the credential',
    });
  });
});
