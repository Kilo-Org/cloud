import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { Hono } from 'hono';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { getSessionSyncDOStub } from '../../src/dos/SessionSyncDO';
import type { Env } from '../../src/env';
import {
  botReviewCreatorUserID,
  createInternalRoutes,
  type BotReviewBindingCheck,
  type BotReviewCreatorCheck,
  type OrganizationAccessCheck,
} from '../../src/internal';
import type { Principal } from '../../src/protocol';
import { batch, member, newSessionID, personal, testEnv } from '../helpers';
import {
  eraseStsConfig,
  serviceAuthorization,
  stubEraseKeySet,
  testSigner,
  type TestSigner,
} from './sts-token-fixture';

let signer: TestSigner;

beforeAll(async () => {
  signer = await testSigner();
});
beforeEach(() => stubEraseKeySet(signer));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const ALLOCATION = 'alloc-identity';

function appFor(
  organizationAccess: OrganizationAccessCheck,
  botCheck: BotReviewCreatorCheck = async () => true,
  bindingCheck: BotReviewBindingCheck = async () => 'ok'
) {
  const app = new Hono<{ Bindings: Env }>();
  app.route('/internal', createInternalRoutes(organizationAccess, botCheck, bindingCheck));
  return app;
}

async function call(
  app: Hono<{ Bindings: Env }>,
  path: string,
  body: unknown,
  headers: Record<string, string>
) {
  const ctx = createExecutionContext();
  const response = await app.request(
    `${eraseStsConfig.STS_RESOURCE_ORIGIN}${path}`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    },
    { ...testEnv, ...eraseStsConfig },
    ctx
  );
  await waitOnExecutionContext(ctx);
  return response;
}

async function summariesHeaders() {
  return serviceAuthorization(signer, 'web', 'session-sync:summaries.read');
}

async function hosted(
  principal: Principal,
  options: { cloudAgentSessionId?: string; title?: string } = {}
): Promise<string> {
  const sessionID = newSessionID();
  const created = await getSessionSyncDOStub(testEnv, {
    tenant: principal.tenant,
    sessionID,
  }).precreateHostedSession({
    sessionID,
    request: {
      version: 1,
      principal,
      allocationID: ALLOCATION,
      ...(options.title === undefined ? {} : { title: options.title }),
      ...(options.cloudAgentSessionId === undefined
        ? {}
        : { cloudAgentSessionId: options.cloudAgentSessionId }),
    },
  });
  if (!created.ok) throw new Error(created.error.code);
  return sessionID;
}

async function descendant(
  principal: Principal,
  parentID: string
): Promise<{ sessionID: string; parentID: string }> {
  const sessionID = newSessionID();
  const sourceID = crypto.randomUUID();
  const stub = getSessionSyncDOStub(testEnv, { tenant: principal.tenant, sessionID });
  const registered = await stub.register({
    principal,
    sessionID,
    request: { version: 1, sourceID },
  });
  if (!registered.ok) throw new Error(registered.error.code);
  const applied = await stub.applyBatch({
    principal,
    sessionID,
    body: JSON.stringify(
      batch(sourceID, 0, 1, [
        {
          op: 'put',
          kind: 'session',
          id: sessionID,
          value: {
            id: sessionID,
            parentID,
            location: { directory: '/work' },
            time: { created: 1, updated: 1 },
          },
        },
      ])
    ),
  });
  if (!applied.ok) throw new Error(applied.error.code);
  return { sessionID, parentID };
}

describe('creator-scoped identity lookup', () => {
  it('answers personal live, deleted, absent and hosted lineage', async () => {
    const principal = personal(`identity-personal-${crypto.randomUUID()}`);
    const sessionID = await hosted(principal, {
      cloudAgentSessionId: `workspace_${crypto.randomUUID()}`,
      title: 'Personal chat',
    });
    const app = appFor(async () => true);
    const base = `/internal/users/${encodeURIComponent(principal.userID)}/sessions/identity`;

    const live = await call(app, base, { version: 1, sessionID }, await summariesHeaders());
    expect(live.status).toBe(200);
    await expect(live.json()).resolves.toMatchObject({
      outcome: 'live',
      summary: { sessionID, tenant: principal.tenant, title: 'Personal chat' },
      lineage: { kind: 'hosted' },
    });

    const absent = await call(
      app,
      base,
      { version: 1, sessionID: newSessionID() },
      await summariesHeaders()
    );
    await expect(absent.json()).resolves.toEqual({ outcome: 'absent' });

    await getSessionSyncDOStub(testEnv, {
      tenant: principal.tenant,
      sessionID,
    }).deleteHostedSession({
      sessionID,
      request: { version: 1, principal },
    });
    const deleted = await call(app, base, { version: 1, sessionID }, await summariesHeaders());
    await expect(deleted.json()).resolves.toMatchObject({
      outcome: 'deleted',
      sessionID,
      tenant: principal.tenant,
    });
  });

  it('does not resolve another creator session from this creator index', async () => {
    const owner = personal(`identity-owner-${crypto.randomUUID()}`);
    const other = personal(`identity-other-${crypto.randomUUID()}`);
    const sessionID = await hosted(owner, {
      cloudAgentSessionId: `workspace_${crypto.randomUUID()}`,
    });
    const app = appFor(async () => true);
    const response = await call(
      app,
      `/internal/users/${encodeURIComponent(other.userID)}/sessions/identity`,
      { version: 1, sessionID },
      await summariesHeaders()
    );
    await expect(response.json()).resolves.toEqual({ outcome: 'absent' });
  });

  it('resolves a deleted tombstone only for the existing creator index', async () => {
    const principal = personal(`identity-absent-${crypto.randomUUID()}`);
    const app = appFor(async () => true);
    const response = await call(
      app,
      `/internal/users/${encodeURIComponent(principal.userID)}/sessions/identity`,
      { version: 1, cloudAgentSessionId: `workspace_${crypto.randomUUID()}` },
      await summariesHeaders()
    );
    await expect(response.json()).resolves.toEqual({ outcome: 'absent' });
  });
});

describe('organization and descendant resolution', () => {
  it('resolves an organization session with its exact tenant', async () => {
    const organizationID = crypto.randomUUID();
    const principal = member(`identity-org-${crypto.randomUUID()}`, organizationID);
    const sessionID = await hosted(principal, {
      cloudAgentSessionId: `workspace_${crypto.randomUUID()}`,
    });
    const app = appFor(async () => true);
    const response = await call(
      app,
      `/internal/users/${encodeURIComponent(principal.userID)}/sessions/identity`,
      { version: 1, sessionID, tenant: { type: 'organization', id: organizationID } },
      await summariesHeaders()
    );
    await expect(response.json()).resolves.toMatchObject({
      outcome: 'live',
      summary: { sessionID, tenant: { type: 'organization', id: organizationID } },
      lineage: { kind: 'hosted' },
    });
  });

  it('reports a tenant mismatch without returning the summary', async () => {
    const organizationID = crypto.randomUUID();
    const principal = member(`identity-mismatch-${crypto.randomUUID()}`, organizationID);
    const sessionID = await hosted(principal, {
      cloudAgentSessionId: `workspace_${crypto.randomUUID()}`,
    });
    const app = appFor(async () => true);
    const response = await call(
      app,
      `/internal/users/${encodeURIComponent(principal.userID)}/sessions/identity`,
      {
        version: 1,
        sessionID,
        tenant: { type: 'organization', id: crypto.randomUUID() },
      },
      await summariesHeaders()
    );
    await expect(response.json()).resolves.toEqual({ outcome: 'tenant_mismatch' });
  });

  it('reports revoked after the organization membership ended', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const organizationID = crypto.randomUUID();
    const principal = member(`identity-revoked-${crypto.randomUUID()}`, organizationID);
    const sessionID = await hosted(principal, {
      cloudAgentSessionId: `workspace_${crypto.randomUUID()}`,
    });
    const app = appFor(async () => false);
    const response = await call(
      app,
      `/internal/users/${encodeURIComponent(principal.userID)}/sessions/identity`,
      { version: 1, sessionID },
      await summariesHeaders()
    );
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ outcome: 'revoked' });
  });

  it('resolves a descendant subagent session through its native parent lineage and root scope', async () => {
    const principal = personal(`identity-child-${crypto.randomUUID()}`);
    const rootCloudAgentSessionId = `workspace_${crypto.randomUUID()}`;
    const rootSessionID = await hosted(principal, {
      cloudAgentSessionId: rootCloudAgentSessionId,
    });
    const { sessionID } = await descendant(principal, rootSessionID);
    const app = appFor(async () => true);
    const response = await call(
      app,
      `/internal/users/${encodeURIComponent(principal.userID)}/sessions/identity`,
      { version: 1, sessionID },
      await summariesHeaders()
    );
    await expect(response.json()).resolves.toMatchObject({
      outcome: 'live',
      summary: { sessionID, cloudAgentSessionId: null },
      lineage: {
        kind: 'descendant',
        parentSessionId: rootSessionID,
        rootCloudAgentSessionId,
      },
    });
  });

  it('resolves the root scope of a descendant from a different root correctly', async () => {
    const principal = personal(`identity-child-other-${crypto.randomUUID()}`);
    const rootCloudAgentSessionId = `workspace_${crypto.randomUUID()}`;
    const otherRootCloudAgentSessionId = `workspace_${crypto.randomUUID()}`;
    const rootSessionID = await hosted(principal, {
      cloudAgentSessionId: rootCloudAgentSessionId,
    });
    await hosted(principal, { cloudAgentSessionId: otherRootCloudAgentSessionId });
    const { sessionID } = await descendant(principal, rootSessionID);
    const response = await call(
      appFor(async () => true),
      `/internal/users/${encodeURIComponent(principal.userID)}/sessions/identity`,
      { version: 1, sessionID },
      await summariesHeaders()
    );
    await expect(response.json()).resolves.toMatchObject({
      outcome: 'live',
      lineage: {
        kind: 'descendant',
        parentSessionId: rootSessionID,
        rootCloudAgentSessionId,
      },
    });
  });

  it('reports a conflicting identifier pair', async () => {
    const principal = personal(`identity-conflict-${crypto.randomUUID()}`);
    const sessionID = await hosted(principal, {
      cloudAgentSessionId: `workspace_${crypto.randomUUID()}`,
    });
    const app = appFor(async () => true);
    const response = await call(
      app,
      `/internal/users/${encodeURIComponent(principal.userID)}/sessions/identity`,
      {
        version: 1,
        sessionID,
        cloudAgentSessionId: `workspace_${crypto.randomUUID()}`,
      },
      await summariesHeaders()
    );
    await expect(response.json()).resolves.toEqual({ outcome: 'conflict' });
  });
});

describe('trusted bot-review creator binding', () => {
  it('resolves an organization bot-created session for the verified review binding', async () => {
    const organizationID = crypto.randomUUID();
    const botUserID = botReviewCreatorUserID(organizationID);
    const bot = member(botUserID, organizationID);
    const sessionID = await hosted(bot, {
      cloudAgentSessionId: `workspace_${crypto.randomUUID()}`,
      title: 'Org review',
    });
    const reviewID = crypto.randomUUID();
    const app = appFor(
      async () => true,
      async () => true,
      async (_env, input) =>
        input.reviewID === reviewID && input.sessionID === sessionID ? 'ok' : 'conflict'
    );
    const response = await call(
      app,
      '/internal/bot-reviews/sessions/lookup',
      {
        version: 1,
        creatorUserID: botUserID,
        organizationID,
        reviewID,
        sessionID,
      },
      await summariesHeaders()
    );
    await expect(response.json()).resolves.toMatchObject({
      outcome: 'live',
      summary: { sessionID, tenant: { type: 'organization', id: organizationID } },
      lineage: { kind: 'hosted' },
    });
  });

  it('rejects an unrelated session owned by the same bot and organization', async () => {
    const organizationID = crypto.randomUUID();
    const botUserID = botReviewCreatorUserID(organizationID);
    const bot = member(botUserID, organizationID);
    const approvedSession = await hosted(bot, {
      cloudAgentSessionId: `workspace_${crypto.randomUUID()}`,
    });
    const unrelatedSession = await hosted(bot, {
      cloudAgentSessionId: `workspace_${crypto.randomUUID()}`,
    });
    const reviewID = crypto.randomUUID();
    const app = appFor(
      async () => true,
      async () => true,
      async (_env, input) =>
        input.reviewID === reviewID && input.sessionID === approvedSession ? 'ok' : 'conflict'
    );
    const response = await call(
      app,
      '/internal/bot-reviews/sessions/lookup',
      {
        version: 1,
        creatorUserID: botUserID,
        organizationID,
        reviewID,
        sessionID: unrelatedSession,
      },
      await summariesHeaders()
    );
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ outcome: 'conflict' });
  });

  it('refuses a creator that is not the trusted organization code-review bot', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const organizationID = crypto.randomUUID();
    const headers = await summariesHeaders();
    const wrongCreator = await call(
      appFor(
        async () => true,
        async () => true
      ),
      '/internal/bot-reviews/sessions/lookup',
      {
        version: 1,
        creatorUserID: `not-a-bot-${crypto.randomUUID()}`,
        organizationID,
        reviewID: crypto.randomUUID(),
        sessionID: newSessionID(),
      },
      headers
    );
    expect(wrongCreator.status).toBe(403);
    await expect(wrongCreator.json()).resolves.toMatchObject({
      error: { code: 'trusted_bot_creator_required' },
    });

    const untrustedBot = await call(
      appFor(
        async () => true,
        async () => false
      ),
      '/internal/bot-reviews/sessions/lookup',
      {
        version: 1,
        creatorUserID: botReviewCreatorUserID(organizationID),
        organizationID,
        reviewID: crypto.randomUUID(),
        sessionID: newSessionID(),
      },
      headers
    );
    expect(untrustedBot.status).toBe(403);
    await expect(untrustedBot.json()).resolves.toMatchObject({
      error: { code: 'trusted_bot_creator_required' },
    });
  });

  it('reports tenant mismatch, revoked and absent for bot reviews', async () => {
    const organizationID = crypto.randomUUID();
    const botUserID = botReviewCreatorUserID(organizationID);
    const bot = member(botUserID, organizationID);
    const personalSession = await hosted(personal(botUserID), {
      cloudAgentSessionId: `workspace_${crypto.randomUUID()}`,
    });
    const sessionID = await hosted(bot, {
      cloudAgentSessionId: `workspace_${crypto.randomUUID()}`,
    });
    const reviewID = crypto.randomUUID();
    const path = '/internal/bot-reviews/sessions/lookup';
    const headers = await summariesHeaders();

    const mismatch = await call(
      appFor(
        async () => true,
        async () => true
      ),
      path,
      {
        version: 1,
        creatorUserID: botUserID,
        organizationID,
        reviewID,
        sessionID: personalSession,
      },
      headers
    );
    await expect(mismatch.json()).resolves.toEqual({ outcome: 'tenant_mismatch' });

    const revoked = await call(
      appFor(
        async () => false,
        async () => true
      ),
      path,
      { version: 1, creatorUserID: botUserID, organizationID, reviewID, sessionID },
      headers
    );
    await expect(revoked.json()).resolves.toEqual({ outcome: 'revoked' });

    const absent = await call(
      appFor(
        async () => true,
        async () => true
      ),
      path,
      { version: 1, creatorUserID: botUserID, organizationID, reviewID, sessionID: newSessionID() },
      headers
    );
    await expect(absent.json()).resolves.toEqual({ outcome: 'absent' });
  });

  it('passes the trusted attempt binding to the binding check', async () => {
    const organizationID = crypto.randomUUID();
    const botUserID = botReviewCreatorUserID(organizationID);
    const bot = member(botUserID, organizationID);
    const cloudAgentSessionId = `workspace_${crypto.randomUUID()}`;
    const sessionID = await hosted(bot, { cloudAgentSessionId });
    const attemptID = crypto.randomUUID();
    const seen: unknown[] = [];
    const app = appFor(
      async () => true,
      async () => true,
      async (_env, input) => {
        seen.push(input);
        return input.attemptID === attemptID && input.cloudAgentSessionId === cloudAgentSessionId
          ? 'ok'
          : 'conflict';
      }
    );
    const response = await call(
      app,
      '/internal/bot-reviews/sessions/lookup',
      {
        version: 1,
        creatorUserID: botUserID,
        organizationID,
        attemptID,
        cloudAgentSessionId,
      },
      await summariesHeaders()
    );
    await expect(response.json()).resolves.toMatchObject({
      outcome: 'live',
      summary: { sessionID },
    });
    expect(seen).toEqual([
      {
        organizationID,
        attemptID,
        cloudAgentSessionId,
      },
    ]);
  });

  it('admits only the web workload on the bot-review route', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const app = appFor(
      async () => true,
      async () => true
    );
    const headers = await serviceAuthorization(
      signer,
      'session-ingest',
      'session-sync:summaries.read'
    );
    const organizationID = crypto.randomUUID();
    const response = await call(
      app,
      '/internal/bot-reviews/sessions/lookup',
      {
        version: 1,
        creatorUserID: botReviewCreatorUserID(organizationID),
        organizationID,
        reviewID: crypto.randomUUID(),
        sessionID: newSessionID(),
      },
      headers
    );
    expect(response.status).toBe(403);
  });
});

describe('notification scope resolution', () => {
  it('returns only identity and tenant scope per session without summary metadata', async () => {
    const organizationID = crypto.randomUUID();
    const org = member(`scopes-org-${crypto.randomUUID()}`, organizationID);
    const orgCloudId = `workspace_${crypto.randomUUID()}`;
    const orgSession = await hosted(org, { cloudAgentSessionId: orgCloudId });
    const personalPrincipal = personal(`scopes-personal-${crypto.randomUUID()}`);
    const personalCloudId = `workspace_${crypto.randomUUID()}`;
    const personalSession = await hosted(personalPrincipal, {
      cloudAgentSessionId: personalCloudId,
    });
    const deletedCloudId = `workspace_${crypto.randomUUID()}`;
    const deletedSession = await hosted(personalPrincipal, {
      cloudAgentSessionId: deletedCloudId,
    });
    await getSessionSyncDOStub(testEnv, {
      tenant: personalPrincipal.tenant,
      sessionID: deletedSession,
    }).deleteHostedSession({
      sessionID: deletedSession,
      request: { version: 1, principal: personalPrincipal },
    });
    const unknown = newSessionID();
    const app = appFor(async () => true);
    const headers = await summariesHeaders();

    const orgResponse = await call(
      app,
      `/internal/users/${encodeURIComponent(org.userID)}/sessions/scopes`,
      { version: 1, sessionIds: [orgSession, unknown] },
      headers
    );
    const orgBody = (await orgResponse.json()) as {
      sessions: Array<Record<string, unknown>>;
    };
    expect(orgBody.sessions).toEqual([
      {
        outcome: 'live',
        sessionID: orgSession,
        tenant: { type: 'organization', id: organizationID },
        cloudAgentSessionId: orgCloudId,
        createdOnPlatform: null,
      },
      { outcome: 'absent', sessionID: unknown },
    ]);
    expect(Object.keys(orgBody.sessions[0] ?? {}).sort()).toEqual([
      'cloudAgentSessionId',
      'createdOnPlatform',
      'outcome',
      'sessionID',
      'tenant',
    ]);
    expect(JSON.stringify(orgBody)).not.toContain('summary');

    const personalResponse = await call(
      app,
      `/internal/users/${encodeURIComponent(personalPrincipal.userID)}/sessions/scopes`,
      { version: 1, sessionIds: [personalSession, deletedSession, unknown] },
      headers
    );
    const personalBody = (await personalResponse.json()) as {
      sessions: Array<Record<string, unknown>>;
    };
    expect(personalBody.sessions).toEqual([
      {
        outcome: 'live',
        sessionID: personalSession,
        tenant: personalPrincipal.tenant,
        cloudAgentSessionId: personalCloudId,
        createdOnPlatform: null,
      },
      {
        outcome: 'deleted',
        sessionID: deletedSession,
        tenant: personalPrincipal.tenant,
        deletedAt: expect.any(Number),
      },
      { outcome: 'absent', sessionID: unknown },
    ]);
    expect(JSON.stringify(personalBody)).not.toContain('summary');
  });

  it('marks an organization session revoked when the creator membership ended', async () => {
    const organizationID = crypto.randomUUID();
    const org = member(`scopes-revoked-${crypto.randomUUID()}`, organizationID);
    const sessionID = await hosted(org, {
      cloudAgentSessionId: `workspace_${crypto.randomUUID()}`,
    });
    const app = appFor(async () => false);
    const response = await call(
      app,
      `/internal/users/${encodeURIComponent(org.userID)}/sessions/scopes`,
      { version: 1, sessionIds: [sessionID] },
      await summariesHeaders()
    );
    await expect(response.json()).resolves.toEqual({
      sessions: [
        {
          outcome: 'revoked',
          sessionID,
          tenant: { type: 'organization', id: organizationID },
        },
      ],
    });
  });
});

describe('post-revocation stream cleanup', () => {
  it('lists bound organization sessions after membership removal without titles or personal rows', async () => {
    const organizationID = crypto.randomUUID();
    const otherOrganizationID = crypto.randomUUID();
    const memberPrincipal = member(`cleanup-${crypto.randomUUID()}`, organizationID);
    const first = await hosted(memberPrincipal, {
      cloudAgentSessionId: `workspace_${crypto.randomUUID()}`,
      title: 'Secret title one',
    });
    const second = await hosted(memberPrincipal, {
      cloudAgentSessionId: `workspace_${crypto.randomUUID()}`,
      title: 'Secret title two',
    });
    const otherOrg = await hosted(member(memberPrincipal.userID, otherOrganizationID), {
      cloudAgentSessionId: `workspace_${crypto.randomUUID()}`,
    });
    const personalSession = await hosted(personal(memberPrincipal.userID), {
      cloudAgentSessionId: `workspace_${crypto.randomUUID()}`,
    });
    const deleted = await hosted(memberPrincipal, {
      cloudAgentSessionId: `workspace_${crypto.randomUUID()}`,
    });
    await getSessionSyncDOStub(testEnv, {
      tenant: memberPrincipal.tenant,
      sessionID: deleted,
    }).deleteHostedSession({
      sessionID: deleted,
      request: { version: 1, principal: memberPrincipal },
    });

    // Membership is already gone: the cleanup contract does not consult it.
    const app = appFor(async () => false);
    const path = `/internal/organization-member-removal/users/${encodeURIComponent(memberPrincipal.userID)}/sessions`;
    const headers = await summariesHeaders();

    const firstPage = await call(app, path, { version: 1, organizationID, limit: 1 }, headers);
    expect(firstPage.status).toBe(200);
    const page1 = (await firstPage.json()) as {
      sessions: Array<{ sessionID: string; cloudAgentSessionId: string }>;
      nextCursor: string | null;
    };
    expect(page1.sessions).toHaveLength(1);
    expect(Object.keys(page1.sessions[0] ?? {}).sort()).toEqual([
      'cloudAgentSessionId',
      'sessionID',
    ]);
    expect(page1.nextCursor).not.toBeNull();

    const secondPage = await call(
      app,
      path,
      { version: 1, organizationID, limit: 1, cursor: page1.nextCursor! },
      headers
    );
    const page2 = (await secondPage.json()) as typeof page1;
    const listed = [...page1.sessions, ...page2.sessions];
    expect(new Set(listed.map(entry => entry.sessionID))).toEqual(new Set([first, second]));
    expect(listed.map(entry => entry.sessionID)).not.toContain(otherOrg);
    expect(listed.map(entry => entry.sessionID)).not.toContain(personalSession);
    expect(listed.map(entry => entry.sessionID)).not.toContain(deleted);
    expect(page2.nextCursor).toBeNull();
  });
});
