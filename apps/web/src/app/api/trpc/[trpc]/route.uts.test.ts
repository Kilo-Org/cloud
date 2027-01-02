import {
  JSONL,
  METADATA_URL,
  installRouteUtsLifecycle,
  mockFailingAccountReads,
  mockGenerateApiToken,
  mockHeaders,
  mockOrgPendingRead,
  mockPage,
  mockSessionIngestCredential,
  mockVerifierState,
  postSingle,
  setFeed,
  setMockReplicaSelect,
  trpcBatch,
  trpcMutation,
  trpcPostBatch,
  useRegisteredPolicy,
} from './route.uts.helpers';
import type { BatchItem } from './route.uts.helpers';
import { fixture, feed, getSingle, policyFixture, procedureKinds } from './route.uts.helpers';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from '@jest/globals';
import { NextRequest } from 'next/server';
import { GET as trpcGet, POST as trpcPost } from './route';
import { GET as resourceMetadata } from '@/app/.well-known/oauth-protected-resource/route';
import { GET as organizationGet } from '@/app/api/organizations/[id]/route';
import { GET as notificationsGet } from '@/app/api/users/notifications/route';
import { getAgentConfig } from '@/lib/agent-config/db/agent-configs';
import { getSandboxAllocationRequest } from '@kilocode/worker-utils/sandbox-allocation';
import {
  KILO_API_MCP_CALL_SCOPE,
  KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  KILO_API_MCP_READ_SCOPE,
  KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE,
  UTS_TOKEN_EXCHANGE_ACTOR,
} from '@kilocode/uts-contracts';
import { ORGANIZATION_ID_HEADER } from '@kilocode/web-shared/lib/constants';
import {
  KILO_API_UTS_SCOPES,
  type KiloApiUtsScope,
} from '@kilocode/web-shared/lib/user/kilo-api-bearer';
import {
  UTS_FIXTURE_ISSUER,
  UTS_FIXTURE_RESOURCE,
  emptyRevocationList,
} from '@kilocode/web-shared/tests/helpers/uts-fixture.helper';
import {
  KILO_CLI_CLIENT_ID,
  KILO_EXTENSION_CLIENT_ID,
  KILO_MOBILE_CLIENT_ID,
  utsScopeEntry,
} from '@kilocode/uts-contracts';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  auto_top_up_configs,
  cli_sessions_v2,
  cliSessions,
  cloud_agent_code_reviews,
  credit_transactions,
  organization_memberships,
} from '@kilocode/db/schema';
import {
  directOrganizationMembershipCondition,
  hasEffectiveOrganizationAccess,
} from '@kilocode/worker-utils/organization-membership';
import { eq } from 'drizzle-orm';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { platform_integrations, type User } from '@kilocode/db/schema';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { generateApiToken, TOKEN_EXPIRY } from '@/lib/auth/kilo-token-signing';
import jwt from 'jsonwebtoken';
import { UTS_SCOPE_SAMPLES } from '@/lib/trpc/first-party-uts-procedures.fixture';
import { SessionIngestCredentialUnavailableError } from '@kilocode/web-shared/lib/trpc/session-ingest-credential-unavailable';
import { getStripeClient } from '@kilocode/web-shared/lib/stripe-client';
import { invalidatePaymentMethodInfoCache } from '@/lib/stripePaymentMethodInfo';
import type Stripe from 'stripe';
import { Client } from 'pg';

installRouteUtsLifecycle();

test.each(UTS_SCOPE_SAMPLES)(
  '%s admits its procedure and rejects another scope',
  async (scope, path) => {
    useRegisteredPolicy();
    const subject = crypto.randomUUID();
    // Stop at the post-verification account lookup. Some procedures have real side effects.
    mockFailingAccountReads.add(subject);
    const claims = { sub: subject, client_id: KILO_MOBILE_CLIENT_ID, sid: crypto.randomUUID() };
    const call = (token: string) =>
      procedureKinds.get(path) === 'mutation'
        ? trpcPostBatch([path], [null], token)
        : trpcBatch([path], token);
    const allowed = await call(await policyFixture.token({ ...claims, scope }));
    expect(allowed.status).toBe(503);
    expect(allowed.headers.get('retry-after')).not.toBeNull();
    const wrong =
      scope === KILO_API_UTS_SCOPES.profileRead
        ? KILO_API_UTS_SCOPES.modelsRead
        : KILO_API_UTS_SCOPES.profileRead;
    const refused = await call(await policyFixture.token({ ...claims, scope: wrong }));
    expect(refused.status).toBe(403);
    const [item] = (await refused.json()) as BatchItem[];
    expect(item?.error?.data?.bearerRefusal).toEqual({ error: 'insufficient_scope', scope });
  }
);

test.each([
  'autoRouting.customRouterDecide',
  'autoRouting.customRouterEvalPlan',
  'autoRouting.customRouterEvalCase',
  'autoRouting.customRouterEvalResult',
])(
  '%s refuses a mobile auto-routing write token at the gate and mints no Worker credential',
  async path => {
    useRegisteredPolicy();
    const subject = crypto.randomUUID();
    // An admitted token stops at the post-verification account lookup (503); the gate
    // refusal (403) therefore precedes the handler that mints the Worker credential.
    mockFailingAccountReads.add(subject);
    mockGenerateApiToken.mockClear();
    const scope = KILO_API_UTS_SCOPES.autoRoutingWrite;
    const tokenFor = (clientId: string) =>
      policyFixture.token({ sub: subject, client_id: clientId, sid: crypto.randomUUID(), scope });
    const refused = await trpcPostBatch([path], [null], await tokenFor(KILO_MOBILE_CLIENT_ID));
    expect(refused.status).toBe(403);
    const [item] = (await refused.json()) as BatchItem[];
    expect(item?.error?.data?.bearerRefusal).toEqual({ error: 'insufficient_scope', scope });
    expect(mockGenerateApiToken).not.toHaveBeenCalled();
    for (const clientId of [KILO_CLI_CLIENT_ID, 'kilo-web']) {
      const admitted = await trpcPostBatch([path], [null], await tokenFor(clientId));
      expect(admitted.status).toBe(503);
    }
    // A settings write in the same batch does not widen the proxy back to mobile.
    const mixed = await trpcPostBatch(
      ['autoRouting.createCustomRouter', path],
      [null, null],
      await tokenFor(KILO_MOBILE_CLIENT_ID)
    );
    expect(mixed.status).toBe(403);
    expect(mockGenerateApiToken).not.toHaveBeenCalled();
  }
);

test('an undeclared procedure refuses a signed UTS bearer without running it', async () => {
  const user = await insertTestUser();
  const token = await fixture.token({ sub: user.id, scope: KILO_API_UTS_SCOPES.profileRead });
  const response = await trpcBatch(['user.getPaidCreditPolicy'], token);
  expect(response.status).toBe(401);
  expect(mockVerifierState).not.toHaveBeenCalled();
});

test('retired legacy KWF internal bot tRPC bearers are refused before account lookup', async () => {
  useRegisteredPolicy();
  const subject = 'bot-internal-kwf-factory-control';
  const payer = '9d278969-5453-4ae3-a51f-a8d2274a7b56';
  // If a retired KWF grant still admitted these routes, verification would pass and reach
  // `findUserById`, returning 503 instead of refusing at the UTS bearer gate.
  mockFailingAccountReads.add(subject);

  const usageToken = await policyFixture.token({
    sub: subject,
    org: payer,
    scope: KILO_API_UTS_SCOPES.usageAnalyticsSelfRead,
    bot_user: true,
    client_id: 'kwf-dashboard',
    req: 'kwf-dashboard',
  });
  mockVerifierState.mockClear();
  const usageUrl = new URL('http://localhost:3000/api/trpc/usageAnalytics.getTable');
  usageUrl.searchParams.set('input', JSON.stringify({ organizationId: payer, viewAs: 'self' }));
  const usageResponse = await trpcGet(
    new Request(usageUrl, { headers: { authorization: `Bearer ${usageToken}` } })
  );
  expect(usageResponse.status).toBe(403);
  const usageBody = (await usageResponse.json()) as BatchItem;
  expect(usageBody?.error?.data?.bearerRefusal).toEqual({
    error: 'insufficient_scope',
    scope: KILO_API_UTS_SCOPES.billingRead,
  });

  const dispatchToken = await policyFixture.token({
    sub: subject,
    org: payer,
    scope: KILO_API_UTS_SCOPES.codeReviewsDispatch,
    bot_user: true,
    client_id: 'kwf-drain-webhook',
    req: 'kwf-drain-webhook',
  });
  const dispatchResponse = await trpcPost(
    new Request('http://localhost:3000/api/trpc/codeReviews.retrigger', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${dispatchToken}`,
      },
      body: JSON.stringify({ reviewId: crypto.randomUUID() }),
    })
  );
  expect(dispatchResponse.status).toBe(403);
  const dispatchBody = (await dispatchResponse.json()) as BatchItem;
  expect(dispatchBody?.error?.data?.bearerRefusal).toEqual({
    error: 'insufficient_scope',
    scope: KILO_API_UTS_SCOPES.codeReviewsWrite,
  });
});

test('organization members list admits organizations.read and refuses another scope', async () => {
  useRegisteredPolicy();
  const member = await insertTestUser();
  const organization = await createTestOrganization(`uts-${crypto.randomUUID()}`, member.id, 0);
  const claims = { sub: member.id, client_id: KILO_MOBILE_CLIENT_ID, sid: crypto.randomUUID() };
  const input = { organizationId: organization.id };

  const allowed = await trpcBatch(
    ['organizations.members.listPublic'],
    await policyFixture.token({ ...claims, scope: KILO_API_UTS_SCOPES.organizationsRead }),
    {},
    { 0: input }
  );
  expect(allowed.status).toBe(200);
  const [item] = (await allowed.json()) as BatchItem[];
  expect(item?.error).toBeUndefined();
  expect(JSON.stringify(item?.result?.data)).toContain(member.id);

  const refused = await trpcBatch(
    ['organizations.members.listPublic'],
    await policyFixture.token({ ...claims, scope: KILO_API_UTS_SCOPES.profileRead }),
    {},
    { 0: input }
  );
  expect(refused.status).toBe(403);
  const [refusedItem] = (await refused.json()) as BatchItem[];
  expect(refusedItem?.error?.data?.bearerRefusal).toEqual({
    error: 'insufficient_scope',
    scope: KILO_API_UTS_SCOPES.organizationsRead,
  });
});

test('hosted organization inventory distinguishes a nonmember from an invalid sign-in', async () => {
  useRegisteredPolicy();
  const member = await insertTestUser();
  const nonmember = await insertTestUser();
  const organization = await createTestOrganization(`uts-${crypto.randomUUID()}`, member.id, 0);
  const token = await policyFixture.token({
    sub: nonmember.id,
    client_id: KILO_CLI_CLIENT_ID,
    sid: crypto.randomUUID(),
    scope: KILO_API_UTS_SCOPES.hostedRepositoriesRead,
  });
  const url = new URL(
    'http://localhost:3000/api/trpc/organizations.cloudAgentNext.listGitHubRepositories'
  );
  url.searchParams.set('input', JSON.stringify({ organizationId: organization.id }));

  const request = (bearer: string) =>
    trpcGet(new Request(url, { headers: { authorization: `Bearer ${bearer}` } }));
  const denied = await request(token);
  expect(denied.status).toBe(403);
  await expect(denied.json()).resolves.toMatchObject({
    error: { data: { code: 'FORBIDDEN' } },
  });
  expect((await request(`${token}x`)).status).toBe(401);
});

describe('organization pending interactions with a scoped bearer', () => {
  const path = 'organizations.cloudAgentNext.getPendingInteractions';
  const responseData = { questions: [{ id: 'question' }], permissions: [] };
  const mobile = {
    scope: KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE,
    client_id: 'kilo-mobile',
  };
  const mcp = {
    scope: KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
    client_id: 'https://mcp-client.example.com/client.json',
    act: { sub: UTS_TOKEN_EXCHANGE_ACTOR },
    req: UTS_TOKEN_EXCHANGE_ACTOR,
  };

  test.each([
    ['mobile user', mobile, 'true', 200],
    ['MCP delegate', mcp, 'true', 200],
    ['unrelated delegate', { ...mcp, act: { sub: 'other-workload' } }, 'true', 403],
    ['disabled organization read', mobile, undefined, 200],
    ['mobile read without an organization', { ...mobile, org: undefined }, 'true', 401],
    ['disabled read without an organization', { ...mobile, org: undefined }, undefined, 401],
  ] as const)(
    'admits only the exact organization pending read for %s',
    async (_label, claims, enabled, status) => {
      const env = jest.replaceProperty(process, 'env', {
        ...process.env,
      });
      mockOrgPendingRead.mockReset().mockResolvedValue(responseData);
      try {
        const user = await insertTestUser();
        const organization = await createTestOrganization(
          `pending-${crypto.randomUUID()}`,
          user.id,
          0
        );
        const input = {
          organizationId: organization.id,
          cloudAgentSessionId: `workspace_${crypto.randomUUID()}`,
        };
        const now = Math.floor(Date.now() / 1000);
        const bearer = await fixture.token({
          sub: user.id,
          org: organization.id,
          ...claims,
          sid: crypto.randomUUID(),
          iat: now,
          exp: now + 240,
        });
        const params = new URLSearchParams({ input: JSON.stringify(input) });
        const response = await trpcGet(
          new Request(`http://localhost:3000/api/trpc/${path}?${params.toString()}`, {
            headers: { authorization: `Bearer ${bearer}` },
          })
        );
        expect(response.status).toBe(status);
        if (status === 200) {
          await expect(response.json()).resolves.toEqual({ result: { data: responseData } });
        } else {
          expect(mockOrgPendingRead).not.toHaveBeenCalled();
        }
      } finally {
        env.restore();
      }
    }
  );
});

const storedTool = {
  kind: 'found',
  source: { version: 'v1' },
  revision: 1,
  part: { output: 'complete stored output' },
};
const toolLookup = { messageId: 'msg_1', partId: 'prt_1', callId: 'call_1' };

describe('/api/trpc managed personal sessions', () => {
  const origin = 'https://cloud-agent-next.kilosessions.ai';
  const cloud = 'workspace_00000000-0000-4000-8000-000000000002';
  const kilo = 'ses_uts_route_forward_01';
  const runtimePath = 'cloudAgentNext.getSession';
  const hydratePath = 'cloudAgentNext.getSessionMessagesPage';
  const readScope = KILO_API_UTS_SCOPES.cloudAgentSessionsRead;
  const hydrateScope = KILO_API_UTS_SCOPES.cloudAgentSessionHistoryHydrate;
  let owner: User;
  let upstream: jest.SpiedFunction<typeof fetch>;

  beforeAll(async () => {
    owner = await insertTestUser();
    await db.insert(cli_sessions_v2).values({
      session_id: kilo,
      kilo_user_id: owner.id,
      title: 'UTS route forwarding',
      created_on_platform: 'cli',
      cloud_agent_session_id: cloud,
    });
  });

  afterAll(async () => {
    await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.session_id, kilo));
  });

  beforeEach(() => {
    useRegisteredPolicy();
    jest.replaceProperty(process, 'env', {
      ...process.env,
      CLOUD_AGENT_NEXT_API_URL: origin,
    });
    upstream = jest.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const { pathname } = new URL(String(input));
      switch (pathname) {
        case '/trpc/getSession':
          return Response.json({
            result: {
              data: {
                sessionId: cloud,
                userId: owner.id,
                execution: null,
                timestamp: 1,
                version: 1,
                latestEventId: 11,
              },
            },
          });
        case '/trpc/getPreparationAttempts':
          return Response.json({ result: { data: [] } });
        case '/trpc/getSessionMessagesPage':
          return Response.json({ result: { data: null } });
        case '/trpc/getSessionToolPartDetail':
          return Response.json({ result: { data: storedTool } });
        default:
          throw new Error('Unexpected forwarding request');
      }
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function historyToken(user: User, scope: KiloApiUtsScope, clientId = KILO_MOBILE_CLIENT_ID) {
    return policyFixture.token({
      sub: user.id,
      scope,
      client_id: clientId,
      sid: crypto.randomUUID(),
    });
  }

  function forwardedPaths(token: string): string[] {
    return upstream.mock.calls.map(([input, init]) => {
      const request = new Request(input, init);
      expect(request.headers.get('authorization') === `Bearer ${token}`).toBe(true);
      const url = new URL(request.url);
      return `${url.origin}${url.pathname}`;
    });
  }

  test('forwards the mobile write bearer and sole-session guard on a personal worktree delete', async () => {
    const token = await policyFixture.token({
      sub: owner.id,
      scope: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
      client_id: KILO_MOBILE_CLIENT_ID,
      sid: crypto.randomUUID(),
    });
    const guarded = {
      worktreeId: `worktree_${crypto.randomUUID()}`,
      onlyIfSoleSessionId: 'ses_12345678901234567890123456',
    };
    const result = {
      success: true,
      deletedSessionIds: [guarded.onlyIfSoleSessionId],
      cleanup: 'pending',
    };
    upstream.mockResolvedValueOnce(Response.json({ result: { data: result } }));

    const response = await trpcPostBatch(
      ['cliSessionsV2.deleteWorktree'],
      [{ ...guarded, organizationId: null }],
      token
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual([{ result: { data: result } }]);
    expect(upstream).toHaveBeenCalledTimes(1);
    const request = new Request(...upstream.mock.calls[0]);
    expect(request.url).toBe(`${origin}/trpc/deleteWorktree`);
    expect(request.headers.get('authorization') === `Bearer ${token}`).toBe(true);
    expect(request.headers.has('x-internal-api-key')).toBe(false);
    expect(request.method).toBe('POST');
    expect(request.redirect).toBe('error');
    await expect(request.json()).resolves.toEqual(guarded);
  });

  test('forwards the signed mobile bearer for personal runtime and first page', async () => {
    const token = await historyToken(owner, readScope);
    mockPage.mockReset();
    mockPage.mockResolvedValue({
      kiloSessionId: kilo,
      history: { messages: [], nextCursor: null, omittedItemCount: 0 },
      sessionMetadata: null,
    });
    const response = await trpcBatch(
      ['cliSessionsV2.getWithRuntimeState', 'cliSessionsV2.getSessionMessagesPage', runtimePath],
      token,
      {},
      { 0: { session_id: kilo }, 1: { session_id: kilo }, 2: { cloudAgentSessionId: cloud } }
    );
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain(cloud);
    expect(body).toContain('"watermarkEventId":11');
    expect(forwardedPaths(token).sort()).toEqual([
      `${origin}/trpc/getPreparationAttempts`,
      `${origin}/trpc/getSession`,
      `${origin}/trpc/getSession`,
      `${origin}/trpc/getSession`,
    ]);
  });

  test.each([
    ['a mobile personal token', KILO_MOBILE_CLIENT_ID, false],
    ['an org-bound extension token', KILO_EXTENSION_CLIENT_ID, true],
  ] as const)(
    'forwards %s for an organization session runtime state',
    async (_label, clientId, bound) => {
      const organization = await createTestOrganization(
        `runtime-${crypto.randomUUID()}`,
        owner.id,
        0
      );
      const sessionId = `ses_uts_org_runtime_${crypto.randomUUID()}`;
      await db.insert(cli_sessions_v2).values({
        session_id: sessionId,
        kilo_user_id: owner.id,
        organization_id: organization.id,
        title: 'UTS organization runtime forwarding',
        created_on_platform: 'cloud-agent',
        cloud_agent_session_id: `workspace_${crypto.randomUUID()}`,
      });
      try {
        const token = await policyFixture.token({
          sub: owner.id,
          scope: readScope,
          client_id: clientId,
          sid: crypto.randomUUID(),
          ...(bound && { org: organization.id }),
        });
        const response = await trpcBatch(
          ['cliSessionsV2.getWithRuntimeState'],
          token,
          {},
          { 0: { session_id: sessionId } }
        );
        expect(response.status).toBe(200);
        const [item] = (await response.json()) as BatchItem[];
        expect(item?.result?.data).toMatchObject({
          organization_id: organization.id,
          runtimeState: { sessionId: cloud },
        });
        expect(forwardedPaths(token)).toEqual([`${origin}/trpc/getSession`]);
        for (const [input, init] of upstream.mock.calls) {
          const request = new Request(input, init);
          expect(request.headers.has('x-internal-api-key')).toBe(false);
          expect(request.headers.get('x-kilocode-organizationid')).toBe(organization.id);
        }
      } finally {
        await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.session_id, sessionId));
      }
    }
  );

  test('reads a personal tool part with the owning mobile hydration grant', async () => {
    const path = 'cloudAgentNext.getSessionToolPartDetail';
    const input = { sessionId: cloud, ...toolLookup };
    const bearer = await historyToken(owner, hydrateScope);
    const response = await trpcBatch([path], bearer, {}, { 0: input });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([{ result: { data: storedTool } }]);
    expect(forwardedPaths(bearer)).toEqual([`${origin}/trpc/getSessionToolPartDetail`]);
    upstream.mockClear();
    const other = await historyToken(await insertTestUser(), hydrateScope);
    expect((await trpcBatch([path], other, {}, { 0: input })).status).toBe(403);
    expect(
      (await trpcBatch([path], await historyToken(owner, readScope), {}, { 0: input })).status
    ).toBe(403);
    expect((await trpcBatch([path], null, {}, { 0: input })).status).toBe(401);
    expect(upstream).not.toHaveBeenCalled();
  });

  test('forwards the separately scoped mobile bearer for personal history hydration', async () => {
    const token = await historyToken(owner, hydrateScope);
    const response = await trpcBatch([hydratePath], token, {}, { 0: { sessionId: cloud } });
    expect(response.status).toBe(200);
    expect(forwardedPaths(token)).toEqual([`${origin}/trpc/getSessionMessagesPage`]);
  });

  test.each([
    [runtimePath, readScope, { cloudAgentSessionId: cloud }],
    [hydratePath, hydrateScope, { sessionId: cloud }],
  ] as const)('refuses an unlisted client on %s', async (path, scope, input) => {
    const token = await historyToken(owner, scope, 'kilo-web');
    const response = await trpcBatch([path], token, {}, { 0: input });
    expect(response.status).toBe(403);
    const [item] = (await response.json()) as BatchItem[];
    expect(item?.error?.data?.bearerRefusal).toEqual({ error: 'insufficient_scope', scope });
    expect(upstream).not.toHaveBeenCalled();
  });

  test.each([['uts', 403, 'FORBIDDEN']] as const)(
    'refuses non-owner runtime reads with the %s selector before forwarding',
    async (_mode, status, code) => {
      const otherUser = await insertTestUser();
      const token = await historyToken(otherUser, readScope);
      const response = await trpcBatch(
        [runtimePath],
        token,
        {},
        { 0: { cloudAgentSessionId: cloud } }
      );
      expect(response.status).toBe(status);
      const [item] = (await response.json()) as BatchItem[];
      expect(item?.error?.data?.code).toBe(code);
      expect(upstream).not.toHaveBeenCalled();
    }
  );
});

describe('/api/trpc managed organization history', () => {
  const origin = 'https://cloud-agent-next.kilosessions.ai';
  const cloud = 'workspace_00000000-0000-4000-8000-000000000003';
  const kilo = 'ses_uts_route_org_history_01';
  const path = 'organizations.cloudAgentNext.getSessionMessagesPage';
  const readScope = KILO_API_UTS_SCOPES.cloudAgentSessionsRead;
  const orgHydrateScope = KILO_API_UTS_SCOPES.cloudAgentOrgSessionHistoryHydrate;
  const offersPath = 'organizations.cloudAgentNext.getSandboxSelectionOptions';
  const detailPath = 'organizations.cloudAgentNext.getSessionToolPartDetail';
  const capabilities = {
    enabled: true,
    options: [{ allocation: getSandboxAllocationRequest('aws-ec2-4g') }],
  };
  let owner: User;
  let organization: { id: string };
  let upstream: jest.SpiedFunction<typeof fetch>;

  beforeAll(async () => {
    owner = await insertTestUser();
    organization = await createTestOrganization(`org-history-${crypto.randomUUID()}`, owner.id, 0);
    await db.insert(cli_sessions_v2).values({
      session_id: kilo,
      kilo_user_id: owner.id,
      organization_id: organization.id,
      title: 'UTS organization history forwarding',
      created_on_platform: 'cloud-agent',
      cloud_agent_session_id: cloud,
    });
  });

  afterAll(async () => {
    await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.kilo_user_id, owner.id));
  });

  beforeEach(() => {
    useRegisteredPolicy();
    jest.replaceProperty(process, 'env', {
      ...process.env,
      CLOUD_AGENT_NEXT_API_URL: origin,
    });
    upstream = jest.spyOn(globalThis, 'fetch').mockImplementation(async input => {
      const { pathname } = new URL(String(input));
      if (pathname === '/trpc/getSessionMessagesPage') {
        return Response.json({ result: { data: null } });
      }
      if (pathname === '/trpc/getSessionToolPartDetail') {
        return Response.json({ result: { data: storedTool } });
      }
      if (pathname === '/trpc/getSandboxSelectionOptions') {
        return Response.json({ result: { data: capabilities } });
      }
      throw new Error('Unexpected forwarding request');
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function token(scope: KiloApiUtsScope, bound: boolean) {
    return policyFixture.token({
      sub: owner.id,
      scope,
      client_id: KILO_EXTENSION_CLIENT_ID,
      sid: crypto.randomUUID(),
      ...(bound && { org: organization.id }),
    });
  }

  function mobileToken(scope: KiloApiUtsScope, org?: string, sub = owner.id) {
    return policyFixture.token({
      sub,
      scope,
      client_id: KILO_MOBILE_CLIENT_ID,
      sid: crypto.randomUUID(),
      ...(org && { org }),
    });
  }

  function expectForwarded(bearer: string, procedure: string, input: object) {
    expect(upstream).toHaveBeenCalledTimes(1);
    const [url, init] = upstream.mock.calls[0]!;
    const request = new Request(url, init);
    expect(request.headers.get('authorization') === `Bearer ${bearer}`).toBe(true);
    expect(request.headers.has('x-internal-api-key')).toBe(false);
    expect(request.redirect).toBe('error');
    const target = new URL(request.url);
    expect(target.origin + target.pathname).toBe(`${origin}/trpc/${procedure}`);
    expect(JSON.parse(target.searchParams.get('input') ?? '{}')).toEqual(input);
  }

  test.each([
    [detailPath, orgHydrateScope, { sessionId: cloud, ...toolLookup }, storedTool],
    [offersPath, readScope, { capability: 'review', repositoryType: 'github' }, capabilities],
    [
      offersPath,
      readScope,
      { repositoryType: 'github', repositoryFullName: 'org/repo' },
      capabilities,
    ],
  ] as const)(
    'forwards only a tenant-bound mobile grant on %s',
    async (procedure, scope, fields, data) => {
      const organizationId = organization.id;
      const input = { organizationId, ...fields };
      for (const org of [undefined, crypto.randomUUID()]) {
        const denied = await trpcBatch(
          [procedure],
          await mobileToken(scope, org),
          {},
          { 0: input }
        );
        expect(denied.status).toBe(403);
      }
      expect(upstream).not.toHaveBeenCalled();
      const bearer = await mobileToken(scope, organizationId);
      const response = await trpcBatch([procedure], bearer, {}, { 0: input });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual([{ result: { data } }]);
      if (procedure === detailPath) {
        expectForwarded(bearer, 'getSessionToolPartDetail', input);
      } else {
        expectForwarded(bearer, 'getSandboxSelectionOptions', {
          kilocodeOrganizationId: organizationId,
          ...fields,
        });
      }
    }
  );

  test('a personal mobile grant cannot read its own organization tool part', async () => {
    const bearer = await mobileToken(KILO_API_UTS_SCOPES.cloudAgentSessionHistoryHydrate);
    const response = await trpcBatch(
      ['cloudAgentNext.getSessionToolPartDetail'],
      bearer,
      {},
      { 0: { sessionId: cloud, ...toolLookup } }
    );
    expect(response.status).toBe(403);
    expect(upstream).not.toHaveBeenCalled();
  });

  test.each(['patchReviewConfig', 'saveReviewConfig'])(
    'checks live review offers before a mobile %s',
    async method => {
      const { id: organizationId } = await createTestOrganization(
        `review-${crypto.randomUUID()}`,
        owner.id,
        0,
        {},
        false
      );
      const member = await insertTestUser();
      await db.insert(organization_memberships).values({
        organization_id: organizationId,
        kilo_user_id: member.id,
        role: 'member',
      });
      const procedure = `organizations.reviewAgent.${method}`;
      const input = {
        organizationId,
        platform: 'github',
        ...(method === 'saveReviewConfig' && {
          reviewStyle: 'balanced',
          focusAreas: [],
          modelSlug: 'anthropic/claude-sonnet-5',
        }),
        sandboxAllocation: 'aws-ec2-4g',
      };
      const scope = KILO_API_UTS_SCOPES.codeReviewsWrite;
      const bearer = await mobileToken(scope, organizationId);
      for (const org of [undefined, organization.id]) {
        const denied = await trpcPostBatch([procedure], [input], await mobileToken(scope, org));
        expect(denied.status).toBe(403);
      }
      const memberToken = await mobileToken(scope, organizationId, member.id);
      expect((await trpcPostBatch([procedure], [input], memberToken)).status).toBe(401);
      expect(await getAgentConfig(organizationId, 'code_review', 'github')).toBeNull();
      expect(upstream).not.toHaveBeenCalled();
      const result = await trpcPostBatch([procedure], [input], bearer);
      expect(result.status).toBe(200);
      expectForwarded(bearer, 'getSandboxSelectionOptions', {
        kilocodeOrganizationId: organizationId,
        repositoryType: 'github',
        capability: 'review',
      });
      const refused = await trpcPostBatch(
        [procedure],
        [{ ...input, sandboxAllocation: 'aws-ec2-8g' }],
        bearer
      );
      expect(refused.status).toBe(400);
      const stored = async () =>
        (await getAgentConfig(organizationId, 'code_review', 'github'))?.config;
      const before = await stored();
      expect(before).toMatchObject({ sandbox_allocation: 'aws-ec2-4g' });

      upstream.mockClear();
      const personal = await mobileToken(scope);
      const clear = { ...input, sandboxAllocation: null };
      expect((await trpcPostBatch([procedure], [clear], personal)).status).toBe(403);
      expect(await stored()).toEqual(before);

      const omitted = {
        organizationId,
        platform: 'github',
        reviewStyle: 'strict',
        focusAreas: [],
        modelSlug: 'anthropic/claude-sonnet-5',
      };
      const response = await trpcPostBatch([procedure], [omitted], personal);
      if (method === 'patchReviewConfig') {
        expect(response.status).toBe(200);
        expect(await stored()).toMatchObject({
          review_style: 'strict',
          sandbox_allocation: 'aws-ec2-4g',
        });
      } else {
        expect(response.status).toBe(403);
        expect(await stored()).toEqual(before);
      }

      expect((await trpcPostBatch([procedure], [clear], bearer)).status).toBe(200);
      expect(await stored()).toMatchObject({ sandbox_allocation: null });
      expect(upstream).not.toHaveBeenCalled();
    }
  );

  test('forwards an organization-bound extension grant under its organization hydration scope', async () => {
    const bearer = await token(orgHydrateScope, true);
    const response = await trpcBatch(
      [path],
      bearer,
      {},
      { 0: { organizationId: organization.id, sessionId: cloud } }
    );
    expect(response.status).toBe(200);
    expect(upstream).toHaveBeenCalledTimes(1);
    const [input, init] = upstream.mock.calls[0]!;
    const request = new Request(input, init);
    expect(request.headers.get('authorization')).toBe(`Bearer ${bearer}`);
    expect(request.headers.has('x-internal-api-key')).toBe(false);
    expect(request.redirect).toBe('error');
    const url = new URL(request.url);
    expect(url.origin + url.pathname).toBe(`${origin}/trpc/getSessionMessagesPage`);
    const forwarded = JSON.parse(url.searchParams.get('input') ?? '{}') as Record<string, unknown>;
    expect(forwarded).toMatchObject({
      sessionId: cloud,
      organizationId: organization.id,
    });
  });

  test('refuses the passive read scope on the organization hydration procedure', async () => {
    const bearer = await token(readScope, true);
    const response = await trpcBatch(
      [path],
      bearer,
      {},
      { 0: { organizationId: organization.id, sessionId: cloud } }
    );
    expect(response.status).toBe(403);
    const [item] = (await response.json()) as BatchItem[];
    expect(item?.error?.data?.bearerRefusal).toEqual({
      error: 'insufficient_scope',
      scope: orgHydrateScope,
    });
    expect(upstream).not.toHaveBeenCalled();
  });

  test('refuses an organization grant whose signed organization differs from the request', async () => {
    const bearer = await policyFixture.token({
      sub: owner.id,
      scope: orgHydrateScope,
      client_id: KILO_EXTENSION_CLIENT_ID,
      sid: crypto.randomUUID(),
      org: '77777777-7777-4777-8777-777777777777',
    });
    const response = await trpcBatch(
      [path],
      bearer,
      {},
      { 0: { organizationId: organization.id, sessionId: cloud } }
    );
    expect(response.status).toBe(403);
    expect(upstream).not.toHaveBeenCalled();
  });
});

describe('/api/trpc with a UTS token', () => {
  test('an approved procedure answers for the token subject', async () => {
    const user = await insertTestUser();

    const response = await trpcBatch(['user.getMe'], await fixture.token({ sub: user.id }));

    expect(response.status).toBe(200);
    const [item] = (await response.json()) as BatchItem[];
    expect(JSON.stringify(item?.result?.data)).toContain(user.id);
  });

  test('a batch under two scopes is refused with 403 and the scope challenge', async () => {
    const user = await insertTestUser();
    const token = await fixture.token({ sub: user.id });

    const response = await trpcBatch(['user.getMe', 'organizations.list'], token);

    expect(response.status).toBe(403);
    expect(response.headers.get('www-authenticate')).toBe(
      `Bearer error="insufficient_scope", resource_metadata="${UTS_FIXTURE_RESOURCE}/.well-known/oauth-protected-resource"`
    );
    expect(response.headers.get('cache-control')).toBe('no-store');
    const items = (await response.json()) as BatchItem[];
    expect(items.map(item => item.error?.data?.bearerRefusal)).toEqual([
      { error: 'insufficient_scope' },
      { error: 'insufficient_scope' },
    ]);
  });

  test('returns the personal billing batch without unrelated ledger or configuration columns', async () => {
    const user = await insertTestUser({
      total_microdollars_acquired: 8_000_000,
      microdollars_used: 4_000_000,
      auto_top_up_enabled: false,
    });
    const otherUser = await insertTestUser();
    const organization = await createTestOrganization(
      `billing-batch-${crypto.randomUUID()}`,
      user.id,
      0
    );
    const principalId = crypto.randomUUID();
    const refundId = crypto.randomUUID();
    const paymentMethodId = `pm_billing_batch_${crypto.randomUUID()}`;
    await db.insert(credit_transactions).values([
      {
        id: principalId,
        kilo_user_id: user.id,
        amount_microdollars: 10_000_000,
        expiration_baseline_microdollars_used: 3_000_000,
        consumed_microdollars: 3_000_000,
        retired_microdollars: 2_000_000,
        paid_credit_policy: 'one_year',
        credit_source: 'stripe',
        source_transaction_id: crypto.randomUUID(),
        is_free: false,
        description: 'Restored credits',
        expiry_date: '2027-01-01T00:00:00.000Z',
        created_at: '2026-01-01T10:00:00.000Z',
      },
      {
        id: refundId,
        kilo_user_id: user.id,
        amount_microdollars: -2_000_000,
        expiration_baseline_microdollars_used: 3_000_000,
        is_free: false,
        description: 'Refund adjustment',
        expiry_date: '2027-01-01T00:00:00.000Z',
        created_at: '2026-01-02T10:00:00.000Z',
      },
      {
        id: crypto.randomUUID(),
        kilo_user_id: user.id,
        organization_id: organization.id,
        amount_microdollars: 99_000_000,
        is_free: false,
        description: 'Organization credits',
        created_at: '2026-01-03T10:00:00.000Z',
      },
      {
        id: crypto.randomUUID(),
        kilo_user_id: otherUser.id,
        amount_microdollars: 88_000_000,
        is_free: false,
        description: 'Other user credits',
        created_at: '2026-01-04T10:00:00.000Z',
      },
    ]);
    await db.insert(auto_top_up_configs).values({
      owned_by_user_id: user.id,
      stripe_payment_method_id: paymentMethodId,
      amount_cents: 2000,
    });

    const client = await getStripeClient();
    const retrievedPaymentMethod = {
      id: paymentMethodId,
      type: 'card',
      card: { last4: '4242', brand: 'visa' },
      link: null,
    } as unknown as Stripe.Response<Stripe.PaymentMethod>;
    const retrieveSpy = jest
      .spyOn(client.paymentMethods, 'retrieve')
      .mockResolvedValue(retrievedPaymentMethod);
    const queries: string[] = [];
    const originalQuery = Client.prototype.query as unknown as (
      this: InstanceType<typeof Client>,
      ...args: unknown[]
    ) => unknown;
    const querySpy = jest.spyOn(Client.prototype, 'query').mockImplementation(function (
      this: InstanceType<typeof Client>,
      ...args: unknown[]
    ) {
      const [config] = args;
      if (typeof config === 'string') queries.push(config);
      else if (config && typeof config === 'object' && 'text' in config) {
        if (typeof config.text === 'string') queries.push(config.text);
      }
      return originalQuery.apply(this, args);
    } as unknown as typeof Client.prototype.query);

    try {
      const legacy = await generateApiToken(user, undefined, {
        expiresIn: TOKEN_EXPIRY.thirtyDays,
      });
      const response = await trpcBatch(
        ['user.getCreditBlocks', 'user.getAutoTopUpPaymentMethod'],
        legacy,
        {},
        { 0: {}, 1: null }
      );
      expect(response.status).toBe(200);
      const items = (await response.json()) as BatchItem[];
      expect(items.map(item => item.result?.data)).toEqual([
        {
          creditBlocks: [
            {
              id: principalId,
              effective_date: '2026-01-01 10:00:00+00',
              expiry_date: '2027-01-01 00:00:00+00',
              amount_mUsd: 10_000_000,
              balance_mUsd: 4_000_000,
              is_free: false,
            },
          ],
          deductions: [
            {
              id: refundId,
              date: '2026-01-02 10:00:00+00',
              description: 'Refund adjustment',
              amount_mUsd: -2_000_000,
              kind: 'deduction',
              expiry: null,
              reason: 'usage',
              planName: null,
              purchase: null,
            },
          ],
          totalBalance_mUsd: 4_000_000,
          isFirstPurchase: true,
          autoTopUpEnabled: false,
        },
        {
          enabled: false,
          amountCents: 2000,
          paymentMethod: {
            type: 'card',
            last4: '4242',
            brand: 'visa',
            linkEmail: null,
            stripePaymentMethodId: paymentMethodId,
          },
        },
      ]);

      const ledgerQueries = queries.filter(text => /credit_transactions/.test(text));
      expect(ledgerQueries.length).toBeGreaterThan(0);
      for (const text of ledgerQueries) {
        expect(text).not.toContain('stripe_payment_id');
        expect(text).not.toContain('coinbase_credit_block_id');
        expect(text).not.toContain('refund_principal_microdollars');
        expect(text).not.toContain('original_baseline_microdollars_used');
        expect(text).not.toContain('check_category_uniqueness');
      }
      const configQueries = queries.filter(text => /auto_top_up_configs/.test(text));
      expect(configQueries.length).toBeGreaterThan(0);
      for (const text of configQueries) {
        expect(text).not.toContain('threshold_cents');
        expect(text).not.toContain('disabled_reason');
        expect(text).not.toContain('last_auto_top_up_at');
        expect(text).not.toContain('owned_by_organization_id');
      }

      const utsToken = await fixture.token({
        sub: user.id,
        scope: KILO_API_UTS_SCOPES.billingRead,
      });
      const refused = await trpcBatch(
        ['user.getCreditBlocks', 'user.getAutoTopUpPaymentMethod'],
        utsToken,
        {},
        { 0: {}, 1: null }
      );
      expect(refused.status).not.toBe(200);
      const refusedItems = (await refused.json()) as BatchItem[];
      expect(refusedItems.every(item => item.result === undefined)).toBe(true);
    } finally {
      querySpy.mockRestore();
      retrieveSpy.mockRestore();
      invalidatePaymentMethodInfoCache(paymentMethodId);
    }
  });

  test('an organization-bound token on a personal procedure names org_mismatch', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization(`uts-${crypto.randomUUID()}`, user.id, 0);

    const response = await trpcBatch(
      ['user.getMe'],
      await fixture.token({ sub: user.id, org: organization.id })
    );

    expect(response.status).toBe(403);
    const [item] = (await response.json()) as BatchItem[];
    expect(item?.error?.message).toBe('Bearer credential refused');
    expect(item?.error?.data?.code).toBe('FORBIDDEN');
    expect(item?.error?.data?.bearerRefusal).toEqual({ error: 'org_mismatch' });
    expect(item?.error?.data?.authRequired).toBeUndefined();
  });

  test('a token for another scope names the scope the procedure requires', async () => {
    const user = await insertTestUser();
    const token = await fixture.token({
      sub: user.id,
      scope: KILO_API_UTS_SCOPES.notificationsRead,
    });

    const response = await trpcBatch(['user.getMe'], token);

    expect(response.status).toBe(403);
    const [item] = (await response.json()) as BatchItem[];
    expect(item?.error?.data?.bearerRefusal).toEqual({
      error: 'insufficient_scope',
      scope: KILO_API_UTS_SCOPES.profileRead,
    });
  });

  test('a token without the Cloud Agent read scope is refused with that scope', async () => {
    const user = await insertTestUser();
    const token = await fixture.token({ sub: user.id, scope: KILO_API_UTS_SCOPES.profileRead });

    const response = await trpcBatch(['cloudAgentNext.getSession'], token);

    expect(response.status).toBe(403);
    const [item] = (await response.json()) as BatchItem[];
    expect(item?.error?.data?.bearerRefusal).toEqual({
      error: 'insufficient_scope',
      scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
    });
  });

  test('a signed-organization read token reaches an organization procedure', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization(`uts-${crypto.randomUUID()}`, user.id, 0);
    const token = await fixture.token({
      sub: user.id,
      org: organization.id,
      scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
      sid: crypto.randomUUID(),
    });

    const response = await trpcBatch(['organizations.cloudAgentNext.getSession'], token);

    const [item] = (await response.json()) as BatchItem[];
    expect(item?.error?.data?.bearerRefusal).not.toEqual({ error: 'org_mismatch' });
  });

  test('an org-bound extension token searches only its own organization sessions', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization(`bound-${crypto.randomUUID()}`, user.id, 0);
    const other = await createTestOrganization(`bound-${crypto.randomUUID()}`, user.id, 0);
    const title = `Bound search ${crypto.randomUUID()}`;
    const organizationSession = `ses_uts_bound_org_${crypto.randomUUID()}`;
    const personalSession = `ses_uts_bound_personal_${crypto.randomUUID()}`;
    await db.insert(cli_sessions_v2).values([
      {
        session_id: organizationSession,
        kilo_user_id: user.id,
        organization_id: organization.id,
        title,
        created_on_platform: 'cli',
      },
      { session_id: personalSession, kilo_user_id: user.id, title, created_on_platform: 'cli' },
    ]);
    try {
      const token = await fixture.token({
        sub: user.id,
        org: organization.id,
        client_id: KILO_EXTENSION_CLIENT_ID,
        scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
        sid: crypto.randomUUID(),
      });

      const own = await trpcBatch(
        ['cliSessionsV2.search'],
        token,
        {},
        { 0: { search_string: title } }
      );
      expect(own.status).toBe(200);
      const body = await own.text();
      expect(body).toContain(organizationSession);
      expect(body).not.toContain(personalSession);

      for (const organizationId of [other.id, null]) {
        const refused = await trpcBatch(
          ['cliSessionsV2.search'],
          token,
          {},
          { 0: { search_string: title, organizationId } }
        );
        expect(refused.status).toBe(403);
        expect(await refused.text()).not.toContain(personalSession);
      }
    } finally {
      await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.kilo_user_id, user.id));
    }
  });

  test('the extension picker returns only the repositories of its authorized owner', async () => {
    const user = await insertTestUser();
    const otherUser = await insertTestUser();
    const organization = await createTestOrganization(`picker-${crypto.randomUUID()}`, user.id, 0);
    const otherOrganization = await createTestOrganization(
      `picker-${crypto.randomUUID()}`,
      user.id,
      0
    );
    const fresh = new Date().toISOString();
    await db.insert(platform_integrations).values(
      [
        { owned_by_user_id: user.id, name: 'personal' },
        { owned_by_user_id: otherUser.id, name: 'other-personal' },
        { owned_by_organization_id: organization.id, name: 'organization' },
        { owned_by_organization_id: otherOrganization.id, name: 'other-organization' },
      ].map(({ name, ...owner }, index) => ({
        ...owner,
        platform: 'github',
        integration_type: 'app',
        integration_status: 'active',
        github_connection_role: 'workflow' as const,
        platform_installation_id: `picker-${name}`,
        repositories_synced_at: fresh,
        repositories: [{ id: index + 1, name, full_name: `fixture/${name}`, private: true }],
      }))
    );

    const claims = {
      sub: user.id,
      client_id: KILO_EXTENSION_CLIENT_ID,
      scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
      sid: crypto.randomUUID(),
    };
    const personal = await fixture.token(claims);
    const organizationToken = await fixture.token({ ...claims, org: organization.id });
    const personalPath = ['cloudAgentNext.listGitHubRepositories'];
    const orgPath = ['organizations.cloudAgentNext.listGitHubRepositories'];

    const personalResponse = await trpcBatch(personalPath, personal, {}, { 0: {} });
    expect(personalResponse.status).toBe(200);
    expect(await personalResponse.json()).toMatchObject([
      { result: { data: { repositories: [{ fullName: 'fixture/personal' }] } } },
    ]);

    const organizationResponse = await trpcBatch(
      orgPath,
      organizationToken,
      {},
      { 0: { organizationId: organization.id } }
    );
    expect(organizationResponse.status).toBe(200);
    expect(await organizationResponse.json()).toMatchObject([
      { result: { data: { repositories: [{ fullName: 'fixture/organization' }] } } },
    ]);
    // The single unbatched GET shape is also the CLI's hosted picker; a session grant keeps its own
    // policy there instead of the CLI's account-wide repository grant.
    const unbatched = new URL(`http://localhost:3000/api/trpc/${orgPath[0]}`);
    unbatched.searchParams.set('input', JSON.stringify({ organizationId: organization.id }));
    const unbatchedResponse = await trpcGet(
      new Request(unbatched, { headers: { authorization: `Bearer ${organizationToken}` } })
    );
    expect(unbatchedResponse.status).toBe(200);

    expect(
      (await trpcBatch(orgPath, personal, {}, { 0: { organizationId: organization.id } })).status
    ).toBe(403);
    expect(
      (
        await trpcBatch(
          orgPath,
          organizationToken,
          {},
          {
            0: { organizationId: otherOrganization.id },
          }
        )
      ).status
    ).toBe(403);
  });

  test('a read token cannot reach a Cloud Agent write procedure', async () => {
    const user = await insertTestUser();
    const token = await fixture.token({
      sub: user.id,
      scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
    });

    const response = await trpcMutation('cloudAgentNext.sendMessage', token);

    expect(response.status).toBe(403);
    const [item] = (await response.json()) as BatchItem[];
    expect(item?.error?.data?.bearerRefusal).toEqual({
      error: 'insufficient_scope',
      scope: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
    });
  });

  test.each(['cloudAgentNext.prepareSession', 'organizations.cloudAgentNext.prepareSession'])(
    'requires a write token before validating %s input',
    async path => {
      const user = await insertTestUser();
      const readToken = await fixture.token({
        sub: user.id,
        scope: KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
      });
      const writeToken = await fixture.token({
        sub: user.id,
        scope: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
        client_id: KILO_EXTENSION_CLIENT_ID,
        sid: crypto.randomUUID(),
      });
      expect((await trpcMutation(path, readToken)).status).toBe(403);
      expect((await trpcMutation(path, writeToken)).status).toBe(400);
    }
  );

  test.each([
    KILO_API_UTS_SCOPES.cloudAgentSessionsRead,
    KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
  ])('refuses a %s bearer without a grant before minting any ticket', async scope => {
    const user = await insertTestUser();
    const token = await fixture.token({ sub: user.id, scope });
    const fetch = jest.spyOn(globalThis, 'fetch');
    try {
      const response = await trpcMutation('activeSessions.createWebTicket', token);
      expect(response.status).toBe(401);
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      fetch.mockRestore();
    }
  });

  test.each([
    [KILO_API_UTS_SCOPES.cloudAgentSessionsRead, 'web-subscription-ticket'],
    [KILO_API_UTS_SCOPES.cloudAgentSessionsWrite, 'web-ticket'],
  ])(
    'carries the verified %s grant into the signed %s mint and checks its binding',
    async (scope, ticketPath) => {
      const user = await insertTestUser();
      const sid = crypto.randomUUID();
      // Every UTS token minted from a grant carries `auth_time`; the mint must carry
      // only the revocation fields into the relay claim.
      const token = await fixture.token({
        sub: user.id,
        scope,
        sid,
        auth_time: Math.floor(Date.now() / 1000),
        client_id: KILO_EXTENSION_CLIENT_ID,
      });
      const { iat, exp } = jwt.decode(token) as { iat: number; exp: number };
      const ticketExpiresAt = Math.floor(Date.now() / 1000) + 30;
      const fetch = jest
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(
          Response.json({ ticket: 'fixture', expiresAt: ticketExpiresAt, scope: 'account', sid })
        )
        .mockResolvedValueOnce(
          Response.json({
            ticket: 'fixture',
            expiresAt: ticketExpiresAt,
            scope: 'account',
            sid: crypto.randomUUID(),
          })
        );
      try {
        const response = await trpcMutation('activeSessions.createWebTicket', token);
        expect(response.status).toBe(200);
        const [url, init] = fetch.mock.calls[0] ?? [];
        expect(url).toBe(`http://127.0.0.1:8800/api/user/${ticketPath}`);
        const bearer =
          new Headers(init?.headers).get('authorization')?.slice('Bearer '.length) ?? '';
        expect(jwt.decode(bearer)).toMatchObject({
          aud: 'session-ingest',
          tokenPurpose: 'internal-service',
        });
        expect((jwt.decode(bearer) as { relayGrant?: unknown }).relayGrant).toEqual({
          sid,
          issuedAt: iat,
          expiresAt: exp,
        });
        // A ticket bound to another grant is never handed to the caller.
        expect((await trpcMutation('activeSessions.createWebTicket', token)).status).toBe(502);
      } finally {
        fetch.mockRestore();
      }
    }
  );

  test('an unreachable feed answers 503 with Retry-After and no sign-out', async () => {
    const user = await insertTestUser();
    feed.available = false;

    const response = await trpcBatch(['user.getMe'], await fixture.token({ sub: user.id }));

    expect(response.status).toBe(503);
    expect(Number(response.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const [item] = (await response.json()) as BatchItem[];
    expect(item?.error?.data?.authRequired).toBeUndefined();
    expect(item?.error?.data?.bearerRefusal).toEqual({ error: 'temporarily_unavailable' });
  });

  test('a JSONL batch keeps the refusal status, Retry-After and no-store', async () => {
    const user = await insertTestUser();
    feed.available = false;

    const response = await trpcBatch(['user.getMe'], await fixture.token({ sub: user.id }), JSONL);

    expect(response.status).toBe(503);
    expect(Number(response.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(response.headers.get('cache-control')).toBe('no-store');
    // A refusal never becomes an AuthContextError, so no client signs out on it. The body's
    // concrete serialization belongs to the adapter, not to this route's metadata.
    expect(await response.text()).not.toContain('"authRequired":true');
  });
});

describe('cliSessionsV2.delete with a rate-limited browser credential', () => {
  const sessionId = 'ses_credential_rate_limit_01';

  test('answers the retryable 503 with Retry-After and sends no delete', async () => {
    const user = await insertTestUser();
    await db.insert(cli_sessions_v2).values({
      session_id: sessionId,
      kilo_user_id: user.id,
      created_on_platform: 'cli',
    });
    // The credential helper is replaced at this seam to simulate its rate-limited
    // answer; the helper's own suite covers the mapping from the issuer's 429.
    mockSessionIngestCredential.mockRejectedValueOnce(
      new SessionIngestCredentialUnavailableError('mint', 'rate_limited', 34)
    );
    const fetchSpy = jest.spyOn(globalThis, 'fetch');
    try {
      const token = await fixture.token({
        sub: user.id,
        scope: KILO_API_UTS_SCOPES.cloudAgentSessionsWrite,
        client_id: KILO_EXTENSION_CLIENT_ID,
        sid: crypto.randomUUID(),
      });

      const response = await trpcPostBatch(
        ['cliSessionsV2.delete'],
        [{ session_id: sessionId }],
        token
      );

      expect(response.status).toBe(503);
      expect(response.headers.get('retry-after')).toBe('34');
      const [item] = (await response.json()) as BatchItem[];
      expect(item?.error?.data?.code).toBe('SERVICE_UNAVAILABLE');
      expect(item?.error?.message).toBe('Session Ingest authorization is unavailable');
      expect(fetchSpy.mock.calls.map(([input]) => String(input))).not.toContainEqual(
        expect.stringContaining(`/api/session/${sessionId}`)
      );
    } finally {
      fetchSpy.mockRestore();
      await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.session_id, sessionId));
    }
  });
});

describe('/api/trpc with an MCP read token', () => {
  const paths = ['models.preferred', 'models.providerNames'];

  function mcpToken(user: User, claims: Record<string, unknown> = {}) {
    const iat = Math.floor(Date.now() / 1000);
    return fixture.token({
      sub: user.id,
      client_id: 'https://mcp-client.example.com/client.json',
      scope: KILO_API_MCP_READ_SCOPE,
      act: { sub: UTS_TOKEN_EXCHANGE_ACTOR },
      req: UTS_TOKEN_EXCHANGE_ACTOR,
      sid: crypto.randomUUID(),
      iat,
      exp: iat + 300,
      ...claims,
    });
  }

  function query(path: string, token: string, organizationId?: string) {
    const headers = new Headers({ authorization: `Bearer ${token}` });
    if (organizationId !== undefined) headers.set(ORGANIZATION_ID_HEADER, organizationId);
    return trpcGet(new Request(`http://localhost:3000/api/trpc/${path}`, { headers }));
  }

  test.each(paths)('%s answers the MCP actor on a no-input GET', async path => {
    const response = await query(path, await mcpToken(await insertTestUser()));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ result: { data: expect.any(Array) } });
  });

  test('a batch of both reads answers', async () => {
    const response = await trpcBatch(paths, await mcpToken(await insertTestUser()));

    expect(response.status).toBe(200);
  });

  test.each(['models.list', 'user.getMe', 'debug.badInputError'])(
    '%s refuses the MCP token',
    async path => {
      const response = await query(path, await mcpToken(await insertTestUser()));

      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toHaveProperty('error');
    }
  );

  test('an expired token on an unlisted procedure keeps its 401', async () => {
    const iat = Math.floor(Date.now() / 1000) - 600;
    const token = await mcpToken(await insertTestUser(), { iat, exp: iat + 300 });

    expect((await query('models.selectorList', token)).status).toBe(401);
  });

  test('a first-party mutation refuses the MCP read token without running it', async () => {
    const response = await trpcPostBatch(
      ['agentProfiles.create'],
      [{ name: `mcp-${crypto.randomUUID()}` }],
      await mcpToken(await insertTestUser())
    );

    expect(response.status).toBe(403);
  });

  test('a mutation refuses the token without running it', async () => {
    const user = await insertTestUser();
    const response = await trpcPostBatch(
      ['modelPreferences.setLastSelected'],
      [{ model: 'anthropic/claude-sonnet-4' }],
      await mcpToken(user)
    );

    expect(response.status).toBe(403);
  });

  test.each([
    ['models.preferred', 'models.list'],
    ['models.providerNames', 'user.getMe'],
  ])('a batch of %s beside %s is refused whole', async (...batch) => {
    const response = await trpcBatch(batch, await mcpToken(await insertTestUser()));

    expect(response.status).toBe(403);
  });

  test.each([
    ['another actor', { act: { sub: 'another-workload' } }],
    [
      'a nested actor',
      { act: { sub: UTS_TOKEN_EXCHANGE_ACTOR, act: { sub: 'another-workload' } } },
    ],
    [
      'an unregistered actor client',
      { act: { sub: UTS_TOKEN_EXCHANGE_ACTOR, client_id: 'other' } },
    ],
    ['no actor', { act: undefined }],
    ['another requester', { req: 'another-workload' }],
    ['no requester', { req: undefined }],
    ['another audience', { aud: 'kilo-mcp' }],
  ])('refuses %s', async (_label, claims) => {
    const response = await query(
      'models.preferred',
      await mcpToken(await insertTestUser(), claims)
    );

    expect(response.status).toBe(403);
  });

  test('refuses a missing or revoked session and a subject revoked by the feed cutoff', async () => {
    const user = await insertTestUser();
    const sid = crypto.randomUUID();
    feed.list.revoked_sids.push(sid);
    const cutoffSubject = await insertTestUser();
    const cutoff = Math.floor(Date.now() / 1000);
    feed.list.revoked_before[cutoffSubject.id] = cutoff;

    for (const token of await Promise.all([
      mcpToken(user, { sid: undefined }),
      mcpToken(user, { sid }),
      mcpToken(cutoffSubject, { iat: cutoff }),
    ])) {
      expect((await query('models.preferred', token)).status).toBe(401);
    }
  });

  test('uses only the signed org and still requires membership', async () => {
    const user = await insertTestUser();
    const outsider = await insertTestUser();
    const org = await createTestOrganization(`mcp-${crypto.randomUUID()}`, user.id, 0);
    const bound = await mcpToken(user, { org: org.id });

    expect((await query('models.preferred', bound, org.id)).status).toBe(200);
    expect((await query('models.preferred', bound, crypto.randomUUID())).status).toBe(403);
    expect((await query('models.preferred', await mcpToken(user), org.id)).status).toBe(403);
    const denied = await query(
      'models.preferred',
      await mcpToken(outsider, { org: org.id }),
      org.id
    );
    expect(denied.status).toBe(403);
  });

  test('a committed membership removal refuses the next request despite replica lag', async () => {
    const user = await insertTestUser();
    const org = await createTestOrganization(`mcp-${crypto.randomUUID()}`, user.id, 0);
    const token = await mcpToken(user, { org: org.id });
    const membership = { organizationId: org.id, kiloUserId: user.id };

    expect((await query('models.preferred', token, org.id)).status).toBe(200);
    await db.transaction(
      async replica => {
        expect(await hasEffectiveOrganizationAccess(replica, membership)).toBe(true);
        await db
          .delete(organization_memberships)
          .where(directOrganizationMembershipCondition(membership));
        expect(await hasEffectiveOrganizationAccess(replica, membership)).toBe(true);
        setMockReplicaSelect(replica.select.bind(replica));
        try {
          const response = await query('models.preferred', token, org.id);
          expect(response.status).toBe(403);
          await expect(response.json()).resolves.toMatchObject({
            error: { data: { bearerRefusal: { error: 'access_denied' } } },
          });
        } finally {
          setMockReplicaSelect(undefined);
        }
      },
      { isolationLevel: 'repeatable read', accessMode: 'read only' }
    );
  });

  test('admits the exchange token and preserves legacy response bytes', async () => {
    const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
    const legacy = await generateApiToken(user, undefined, { expiresIn: TOKEN_EXPIRY.thirtyDays });
    expect((await query('models.preferred', await mcpToken(user))).status).toBe(200);
    const before = await Promise.all(paths.map(path => query(path, legacy)));
    const after = await Promise.all(paths.map(path => query(path, legacy)));

    expect(before.map(response => response.status)).toEqual([200, 200]);
    expect(after.map(response => response.status)).toEqual([200, 200]);
    expect(await Promise.all(after.map(response => response.text()))).toEqual(
      await Promise.all(before.map(response => response.text()))
    );
  });
});

describe('/api/trpc with an MCP invoke token', () => {
  function invokeToken(user: User, target: string, claims: Record<string, unknown> = {}) {
    const iat = Math.floor(Date.now() / 1000);
    return fixture.token({
      sub: user.id,
      client_id: 'https://mcp-client.example.com/client.json',
      scope: KILO_API_MCP_CALL_SCOPE,
      act: { sub: UTS_TOKEN_EXCHANGE_ACTOR },
      req: UTS_TOKEN_EXCHANGE_ACTOR,
      target,
      sid: crypto.randomUUID(),
      iat,
      exp: iat + 300,
      ...claims,
    });
  }

  test('one ordinary query answers its signed target', async () => {
    const user = await insertTestUser();
    const response = await getSingle('user.getMe', await invokeToken(user, 'user.getMe'));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ result: { data: { id: user.id } } });
  });

  test('one ordinary mutation answers its signed target', async () => {
    const user = await insertTestUser();
    const response = await postSingle(
      'agentProfiles.create',
      { name: `invoke-${crypto.randomUUID()}` },
      await invokeToken(user, 'agentProfiles.create')
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toHaveProperty('result');
  });

  test('a token for another target is refused before the procedure runs', async () => {
    const response = await getSingle(
      'models.list',
      await invokeToken(await insertTestUser(), 'models.providerNames')
    );

    expect(response.status).toBe(403);
  });

  test('a one-entry batch is refused even with a matching target', async () => {
    const response = await trpcBatch(
      ['models.list'],
      await invokeToken(await insertTestUser(), 'models.list')
    );

    expect(response.status).toBe(401);
  });

  test('a method override is refused even with a matching target', async () => {
    const response = await postSingle(
      'models.list',
      {},
      await invokeToken(await insertTestUser(), 'models.list'),
      { 'x-http-method-override': 'GET' }
    );

    expect(response.status).toBe(401);
  });

  test.each([
    'debug.badInputError',
    'kiloChat.getToken',
    'organizations.seatPurchases',
    'kiloclaw.getGoogleSetupCommand',
    'organizations.kiloclaw.getGoogleSetupCommand',
    'dolthub.getInstallationCredentials',
    'kiloPass.getChurnkeyAuthHash',
    'kiloclaw.readFile',
    'organizations.kiloclaw.readFile',
  ])('a matching target cannot authorize guarded %s', async path => {
    const response = await getSingle(path, await invokeToken(await insertTestUser(), path));
    expect(response.status).toBe(401);
  });

  test.each([
    'user.resetAPIKey',
    'gitlab.regenerateWebhookSecret',
    'organizations.reviewAgent.rotateGitLabWebhookSecret',
    'kiloPass.getCustomerPortalUrl',
    'kiloclaw.createBillingPortalSession',
    'kiloclaw.getCustomerPortalUrl',
    'organizations.subscription.getCustomerPortalUrl',
    'kiloclaw.writeFile',
    'kiloclaw.destroy',
    'kiloPass.cancelSubscription',
    'organizations.kiloclaw.writeFile',
  ])('a matching target cannot authorize guarded %s', async path => {
    const user = await insertTestUser();
    const response = await postSingle(path, {}, await invokeToken(user, path));
    expect(response.status).toBe(401);
  });

  test.each(['user.getNotificationHistory'])(
    '%s accepts its signed target and refuses a different one',
    async path => {
      const user = await insertTestUser();
      expect((await getSingle(path, await invokeToken(user, path), {})).status).toBe(200);
      expect((await getSingle(path, await invokeToken(user, 'user.getMe'), {})).status).toBe(403);
    }
  );

  test('a resource-keyed review reaches its resolver for either grant tenant', async () => {
    const user = await insertTestUser();
    const { id: org } = await createTestOrganization(`invoke-${crypto.randomUUID()}`, user.id, 0);
    const path = 'codeReviews.retrigger';
    const input = { reviewId: crypto.randomUUID() };
    for (const claims of [{}, { org }]) {
      const response = await postSingle(path, input, await invokeToken(user, path, claims));
      expect(response.status).toBe(404);
      await expect(response.json()).resolves.toMatchObject({
        error: { message: 'Code review not found' },
      });
    }
  });

  test('an organization grant reads only reviews owned by its organization', async () => {
    const user = await insertTestUser();
    const { id: org } = await createTestOrganization(`invoke-${crypto.randomUUID()}`, user.id, 0);
    const personalReview = crypto.randomUUID();
    const organizationReview = crypto.randomUUID();
    const common = {
      repo_full_name: 'example/repo',
      pr_number: 1,
      pr_url: 'https://github.com/example/repo/pull/1',
      pr_title: 'Review fixture',
      pr_author: 'fixture',
      base_ref: 'main',
      head_ref: 'feature',
      head_sha: 'test-sha',
    };
    await db.insert(cloud_agent_code_reviews).values([
      { ...common, id: personalReview, owned_by_user_id: user.id },
      { ...common, id: organizationReview, owned_by_organization_id: org },
    ]);
    const path = 'codeReviews.getSessionMessages';
    const token = await invokeToken(user, path, { org });

    const refused = await getSingle(path, token, { reviewId: personalReview });
    expect(refused.status).toBe(403);
    await expect(refused.json()).resolves.toMatchObject({
      error: { message: 'Organization does not match the credential' },
    });

    const allowed = await getSingle(path, token, { reviewId: organizationReview });
    expect(allowed.status).toBe(200);
    await expect(allowed.json()).resolves.toMatchObject({
      result: { data: { success: true, entries: [] } },
    });
  });

  test('an organization grant cannot move a personal CLI session', async () => {
    const user = await insertTestUser();
    const { id: org } = await createTestOrganization(`invoke-${crypto.randomUUID()}`, user.id, 0);
    const sessionId = crypto.randomUUID();
    await db.insert(cliSessions).values({
      session_id: sessionId,
      kilo_user_id: user.id,
      title: 'Personal session',
    });

    const path = 'cliSessions.update';
    const response = await postSingle(
      path,
      { session_id: sessionId, organization_id: org },
      await invokeToken(user, path, { org })
    );
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      error: { message: 'Organization does not match the credential' },
    });
    const [stored] = await db
      .select({ organization_id: cliSessions.organization_id })
      .from(cliSessions)
      .where(eq(cliSessions.session_id, sessionId));
    expect(stored).toEqual({ organization_id: null });
  });

  test.each(['cliSessions.create', 'cliSessions.createV2'])(
    '%s cannot link an organization session to a personal parent',
    async path => {
      const user = await insertTestUser();
      const { id: org } = await createTestOrganization(`invoke-${crypto.randomUUID()}`, user.id, 0);
      const sessionId = crypto.randomUUID();
      await db.insert(cliSessions).values({
        session_id: sessionId,
        kilo_user_id: user.id,
        title: 'Personal parent',
      });

      const response = await postSingle(
        path,
        { parent_session_id: sessionId, organization_id: org, created_on_platform: 'cli' },
        await invokeToken(user, path, { org })
      );
      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toMatchObject({
        error: { message: 'Organization does not match the credential' },
      });
    }
  );

  test.each(['user.updateProfile', 'user.markWelcomeFormCompleted', 'organizations.create'])(
    'an organization grant cannot dispatch personal %s',
    async path => {
      const user = await insertTestUser();
      const { id: org } = await createTestOrganization(`invoke-${crypto.randomUUID()}`, user.id, 0);
      const response = await postSingle(path, {}, await invokeToken(user, path, { org }));
      expect(response.status).toBe(403);
      await expect(response.json()).resolves.toMatchObject({
        error: { data: { bearerRefusal: { error: 'org_mismatch' } } },
      });
    }
  );

  test('a temporary account-check failure returns a typed refusal without dispatching the mutation', async () => {
    const user = await insertTestUser();
    mockFailingAccountReads.add(user.id);
    const response = await postSingle(
      'agentProfiles.create',
      { name: 'Not dispatched' },
      await invokeToken(user, 'agentProfiles.create')
    );
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('60');
    await expect(response.json()).resolves.toMatchObject({
      error: { data: { bearerRefusal: { error: 'temporarily_unavailable' } } },
    });
  });

  test('an org-bound token refuses a procedure input naming another organization', async () => {
    const user = await insertTestUser();
    const bound = await createTestOrganization(`invoke-${crypto.randomUUID()}`, user.id, 0);
    const other = await createTestOrganization(`invoke-${crypto.randomUUID()}`, user.id, 0);
    const response = await postSingle(
      'agentProfiles.create',
      { name: `invoke-${crypto.randomUUID()}`, organizationId: other.id },
      await invokeToken(user, 'agentProfiles.create', { org: bound.id }),
      { [ORGANIZATION_ID_HEADER]: bound.id }
    );

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      error: { data: { bearerRefusal: { error: 'org_mismatch' } } },
    });
  });

  test('an org-bound mutation cannot omit its tenant and a personal token cannot select one', async () => {
    const user = await insertTestUser();
    const { id: org } = await createTestOrganization(`invoke-${crypto.randomUUID()}`, user.id, 0);
    const path = 'agentProfiles.create';
    const name = `invoke-${crypto.randomUUID()}`;
    const orgToken = await invokeToken(user, path, { org });
    const personalToken = await invokeToken(user, path);
    expect((await postSingle(path, { name }, orgToken)).status).toBe(403);
    expect((await postSingle(path, { name, organizationId: org }, personalToken)).status).toBe(403);
    expect((await postSingle(path, { name, organizationId: org }, orgToken)).status).toBe(200);
    expect(
      (await getSingle('user.getMe', await invokeToken(user, 'user.getMe', { org }))).status
    ).toBe(403);
  });
});

describe('/api/trpc with a UTS token on the Chat model preferences', () => {
  const MODEL = 'anthropic/claude-sonnet-4';

  function callModelPreferences(path: string, input: unknown, token: string): Promise<Response> {
    // None of these procedures takes `null`: an omitted input is what a missing argument sends.
    return trpcPostBatch([path], [input ?? undefined], token);
  }

  test.each([
    ['modelPreferences.get', null, KILO_API_UTS_SCOPES.modelsRead],
    [
      'modelPreferences.setLastSelected',
      { model: MODEL },
      KILO_API_UTS_SCOPES.modelPreferencesWrite,
    ],
    ['modelPreferences.clearLastSelected', null, KILO_API_UTS_SCOPES.modelPreferencesWrite],
    ['modelPreferences.addFavorite', { model: MODEL }, KILO_API_UTS_SCOPES.modelPreferencesWrite],
    [
      'modelPreferences.removeFavorite',
      { model: MODEL },
      KILO_API_UTS_SCOPES.modelPreferencesWrite,
    ],
    [
      'modelPreferences.setFavorites',
      { models: [MODEL] },
      KILO_API_UTS_SCOPES.modelPreferencesWrite,
    ],
  ] as const)('%s accepts a token carrying its scope', async (path, input, scope) => {
    const user = await insertTestUser();

    const response = await callModelPreferences(
      path,
      input,
      await fixture.token({
        sub: user.id,
        scope,
        client_id:
          scope === KILO_API_UTS_SCOPES.modelsRead
            ? KILO_MOBILE_CLIENT_ID
            : KILO_EXTENSION_CLIENT_ID,
        sid: crypto.randomUUID(),
      })
    );

    expect(response.status).toBe(200);
    const [item] = (await response.json()) as BatchItem[];
    expect(item?.result).toBeDefined();
    expect(item?.error).toBeUndefined();
  });

  test('refuses a token for another scope on the read and on a write', async () => {
    const user = await insertTestUser();

    const readResponse = await trpcBatch(
      ['modelPreferences.get'],
      await fixture.token({ sub: user.id, scope: KILO_API_UTS_SCOPES.modelPreferencesWrite })
    );
    expect(readResponse.status).toBe(403);
    const [readItem] = (await readResponse.json()) as BatchItem[];
    expect(readItem?.error?.data?.bearerRefusal).toEqual({
      error: 'insufficient_scope',
      scope: KILO_API_UTS_SCOPES.modelsRead,
    });

    const writeResponse = await trpcPostBatch(
      ['modelPreferences.addFavorite'],
      [{ model: MODEL }],
      await fixture.token({ sub: user.id, scope: KILO_API_UTS_SCOPES.modelsRead })
    );
    expect(writeResponse.status).toBe(403);
    const [writeItem] = (await writeResponse.json()) as BatchItem[];
    expect(writeItem?.error?.data?.bearerRefusal).toEqual({
      error: 'insufficient_scope',
      scope: KILO_API_UTS_SCOPES.modelPreferencesWrite,
    });
  });

  test('refuses a batch that mixes the model preference read with another scope', async () => {
    const user = await insertTestUser();

    // A read and a write cannot share one HTTP batch, so the read/write pairing is covered by
    // `kiloApiUtsProcedurePolicy`; this proves the route refuses two real scopes in one batch.
    const response = await trpcBatch(
      ['modelPreferences.get', 'user.getMe'],
      await fixture.token({ sub: user.id, scope: KILO_API_UTS_SCOPES.modelsRead }),
      {},
      { 0: {} }
    );

    expect(response.status).toBe(403);
    const items = (await response.json()) as BatchItem[];
    expect(items.map(item => item.error?.data?.bearerRefusal)).toEqual([
      { error: 'insufficient_scope' },
      { error: 'insufficient_scope' },
    ]);
  });

  test('admits a legacy bearer on a model preference procedure', async () => {
    const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });

    const response = await trpcBatch(
      ['modelPreferences.get'],
      await generateApiToken(user, undefined, { expiresIn: TOKEN_EXPIRY.thirtyDays }),
      {},
      { 0: {} }
    );

    expect(response.status).toBe(200);
    expect(mockVerifierState).not.toHaveBeenCalled();
  });

  test('verifies a UTS bearer on a model preference procedure', async () => {
    const user = await insertTestUser();

    const response = await trpcBatch(
      ['modelPreferences.get'],
      await fixture.token({
        sub: user.id,
        scope: KILO_API_UTS_SCOPES.modelPreferencesRead,
        client_id: KILO_EXTENSION_CLIENT_ID,
        sid: 'synthetic-live-sid',
      }),
      {},
      { 0: {} }
    );

    expect(response.status).toBe(200);
    expect(mockVerifierState).toHaveBeenCalled();
  });

  describe('under the registered scope policy', () => {
    const LIVE_SID = 'synthetic-live-sid';

    async function mobileReadToken(
      sub: string,
      overrides: Record<string, unknown> = {}
    ): Promise<string> {
      return await policyFixture.token({
        sub,
        scope: KILO_API_UTS_SCOPES.modelsRead,
        client_id: KILO_MOBILE_CLIENT_ID,
        sid: LIVE_SID,
        ...overrides,
      });
    }

    test('accepts the mobile client with its read scope and a live session', async () => {
      useRegisteredPolicy();
      const user = await insertTestUser();

      const response = await trpcBatch(
        ['modelPreferences.get'],
        await mobileReadToken(user.id),
        {},
        { 0: {} }
      );

      expect(response.status).toBe(200);
    });

    test('refuses a client the registry does not list', async () => {
      useRegisteredPolicy();
      const user = await insertTestUser();

      const response = await trpcBatch(
        ['modelPreferences.get'],
        await mobileReadToken(user.id, { client_id: 'kilo-cli' }),
        {},
        { 0: {} }
      );

      expect(response.status).toBe(403);
      const [item] = (await response.json()) as BatchItem[];
      expect(item?.error?.data?.bearerRefusal).toEqual({
        error: 'insufficient_scope',
        scope: KILO_API_UTS_SCOPES.modelsRead,
      });
    });

    test('refuses a token with no session where the registry requires one', async () => {
      useRegisteredPolicy();
      const user = await insertTestUser();

      const response = await trpcBatch(
        ['modelPreferences.get'],
        await mobileReadToken(user.id, { sid: undefined }),
        {},
        { 0: {} }
      );

      expect(response.status).toBe(401);
      const [item] = (await response.json()) as BatchItem[];
      expect(item?.error?.data?.bearerRefusal).toEqual({ error: 'invalid_token' });
    });

    test('refuses a revoked session', async () => {
      const user = await insertTestUser();
      setFeed({ list: { ...emptyRevocationList(), revoked_sids: [LIVE_SID] }, available: true });
      useRegisteredPolicy();

      const response = await trpcBatch(
        ['modelPreferences.get'],
        await mobileReadToken(user.id),
        {},
        { 0: {} }
      );

      expect(response.status).toBe(401);
    });

    test('refuses a token for another audience', async () => {
      useRegisteredPolicy();
      const user = await insertTestUser();

      const response = await trpcBatch(
        ['modelPreferences.get'],
        await mobileReadToken(user.id, { aud: 'kilo-gateway' }),
        {},
        { 0: {} }
      );

      expect(response.status).toBe(403);
      const [item] = (await response.json()) as BatchItem[];
      expect(item?.error?.data?.bearerRefusal).toEqual({
        error: 'insufficient_scope',
        scope: KILO_API_UTS_SCOPES.modelsRead,
      });
    });

    test('refuses a token for another scope', async () => {
      useRegisteredPolicy();
      const user = await insertTestUser();

      const response = await trpcBatch(
        ['modelPreferences.get'],
        await mobileReadToken(user.id, {
          scope: KILO_API_UTS_SCOPES.notificationsRead,
        }),
        {},
        { 0: {} }
      );

      expect(response.status).toBe(403);
      const [item] = (await response.json()) as BatchItem[];
      expect(item?.error?.data?.bearerRefusal).toEqual({
        error: 'insufficient_scope',
        scope: KILO_API_UTS_SCOPES.modelsRead,
      });
    });
  });
});

describe('/api/trpc without any credential', () => {
  test('an opted-in procedure adds the discovery challenge to its 401', async () => {
    const response = await trpcBatch(['user.getMe'], null);

    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toBe(
      `Bearer resource_metadata="${METADATA_URL}"`
    );
    expect(response.headers.get('cache-control')).toBe('no-store');
    const [item] = (await response.json()) as BatchItem[];
    expect(item?.error?.data?.authRequired).toBe(true);
    expect(item?.error?.data?.bearerRefusal).toBeUndefined();
  });

  test('a JSONL batch adds the same challenge', async () => {
    const response = await trpcBatch(['user.getMe'], null, JSONL);

    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toBe(
      `Bearer resource_metadata="${METADATA_URL}"`
    );
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  test('a procedure that did not opt in keeps the 401 without a challenge', async () => {
    const response = await trpcBatch(['user.getPaidCreditPolicy'], null);

    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toBeNull();
    expect(mockVerifierState).not.toHaveBeenCalled();
  });
});

describe('/api/trpc with a legacy token', () => {
  async function legacyToken(user: Parameters<typeof generateApiToken>[0]): Promise<string> {
    return await generateApiToken(user, undefined, { expiresIn: TOKEN_EXPIRY.thirtyDays });
  }

  test('a batch under two scopes runs on the legacy bearer', async () => {
    const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });

    const response = await trpcBatch(['user.getMe', 'organizations.list'], await legacyToken(user));

    expect(response.status).toBe(200);
    expect(mockVerifierState).not.toHaveBeenCalled();
  });

  test('a JSONL batch runs as before without bearer refusal headers', async () => {
    const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });

    const response = await trpcBatch(['user.getMe'], await legacyToken(user), JSONL);

    expect(response.status).toBe(200);
    expect(response.headers.get('www-authenticate')).toBeNull();
    expect(response.headers.get('retry-after')).toBeNull();
    expect(await response.text()).toContain(user.id);
    expect(mockVerifierState).not.toHaveBeenCalled();
  });

  test('a batch under two scopes keeps the legacy bearer, with no bearer refusal', async () => {
    const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });

    const response = await trpcBatch(['user.getMe', 'organizations.list'], await legacyToken(user));

    expect(response.status).toBe(200);
    expect(response.headers.get('www-authenticate')).toBeNull();
    const items = (await response.json()) as BatchItem[];
    expect(items.map(item => item.error)).toEqual([undefined, undefined]);
    expect(mockVerifierState).not.toHaveBeenCalled();
  });

  test('leaves a batch of unlisted procedures on the legacy bearer', async () => {
    const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });

    const response = await trpcBatch(['user.getPaidCreditPolicy'], await legacyToken(user));

    expect(response.status).toBe(200);
  });
});

describe('GET /api/users/notifications with a UTS token', () => {
  test('a verified token without an account gets the typed 401, not a re-sign-in notice', async () => {
    const token = await fixture.token({
      sub: crypto.randomUUID(),
      scope: KILO_API_UTS_SCOPES.notificationsRead,
    });

    const request = new NextRequest('http://localhost:3000/api/users/notifications', {
      headers: { authorization: `Bearer ${token}` },
    });
    mockHeaders.mockResolvedValueOnce(request.headers);

    const response = await notificationsGet(request);

    expect(response.status).toBe(401);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('www-authenticate')).toBe(
      `Bearer error="invalid_token", resource_metadata="${UTS_FIXTURE_RESOURCE}/.well-known/oauth-protected-resource"`
    );
  });
});

describe('GET /api/users/notifications without any credential', () => {
  function anonymousRequest() {
    const request = new NextRequest('http://localhost:3000/api/users/notifications');
    mockHeaders.mockResolvedValue(request.headers);
    return request;
  }

  test('an opted-in request forwards the discovery challenge, not a re-sign-in notice', async () => {
    const response = await notificationsGet(anonymousRequest());

    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toBe(
      `Bearer resource_metadata="${METADATA_URL}"`
    );
    expect(response.headers.get('cache-control')).toBe('no-store');
    const body: unknown = await response.json();
    expect(body).not.toHaveProperty('notifications');
  });
});

describe('GET /api/organizations/[id] through handleTRPCRequest', () => {
  function organizationRequest(id: string, token: string | null) {
    return organizationGet(
      new NextRequest(`http://localhost:3000/api/organizations/${id}`, {
        headers: token === null ? {} : { authorization: `Bearer ${token}` },
      }),
      { params: Promise.resolve({ id }) }
    );
  }

  test('a request without any credential gets the discovery challenge', async () => {
    const response = await organizationRequest(crypto.randomUUID(), null);

    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toBe(
      `Bearer resource_metadata="${METADATA_URL}"`
    );
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  test('a member token bound to the organization reads it with organizations.read', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization(`uts-${crypto.randomUUID()}`, user.id, 0);
    const token = await fixture.token({
      sub: user.id,
      scope: KILO_API_UTS_SCOPES.organizationsRead,
      org: organization.id,
    });

    const response = await organizationRequest(organization.id, token);

    expect(response.status).toBe(200);
  });

  test('a personal token is refused on the org-scoped route even for a member', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization(`uts-${crypto.randomUUID()}`, user.id, 0);
    const token = await fixture.token({
      sub: user.id,
      scope: KILO_API_UTS_SCOPES.organizationsRead,
    });

    const response = await organizationRequest(organization.id, token);

    expect(response.status).toBe(403);
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  test('a legacy token keeps its membership check on the org-scoped route', async () => {
    const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
    const organization = await createTestOrganization(`uts-${crypto.randomUUID()}`, user.id, 0);
    const token = await generateApiToken(user, undefined, { expiresIn: TOKEN_EXPIRY.thirtyDays });

    const response = await organizationRequest(organization.id, token);

    expect(response.status).toBe(200);
    expect(mockVerifierState).not.toHaveBeenCalled();
  });

  test('an unreachable feed answers 503 with Retry-After unchanged', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization(`uts-${crypto.randomUUID()}`, user.id, 0);
    feed.available = false;
    const token = await fixture.token({
      sub: user.id,
      scope: KILO_API_UTS_SCOPES.organizationsRead,
      org: organization.id,
    });

    const response = await organizationRequest(organization.id, token);

    expect(response.status).toBe(503);
    expect(Number(response.headers.get('retry-after'))).toBeGreaterThan(0);
  });

  test('a token bound to another organization gets 403', async () => {
    const user = await insertTestUser();
    const organization = await createTestOrganization(`uts-${crypto.randomUUID()}`, user.id, 0);
    const token = await fixture.token({
      sub: user.id,
      scope: KILO_API_UTS_SCOPES.organizationsRead,
      org: crypto.randomUUID(),
    });

    const response = await organizationRequest(organization.id, token);

    expect(response.status).toBe(403);
  });
});

describe('Kilo API protected-resource metadata', () => {
  test('advertises only this verifier issuer, canonical resource and eligible scopes', async () => {
    const response = await resourceMetadata();

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      resource: UTS_FIXTURE_RESOURCE,
      authorization_servers: [UTS_FIXTURE_ISSUER],
      scopes_supported: Object.values(KILO_API_UTS_SCOPES).filter(
        scope => utsScopeEntry(scope)?.issuance === 'grant'
      ),
      bearer_methods_supported: ['header'],
      resource_name: 'Kilo API',
    });
  });

  test('does not publish metadata for an unavailable verifier configuration', async () => {
    mockVerifierState.mockReturnValue({ status: 'unconfigured', reason: 'fixture configuration' });

    expect((await resourceMetadata()).status).toBe(404);
  });
});

/** The plain batch and the stock streaming link's request. */
