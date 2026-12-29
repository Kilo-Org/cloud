import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { Hono } from 'hono';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { getSessionSyncDOStub } from '../../src/dos/SessionSyncDO';
import type { Env } from '../../src/env';
import { createInternalRoutes, type OrganizationAccessCheck } from '../../src/internal';
import { requestRoute } from '../../src/metrics';
import { member, newSessionID, personal, testEnv } from '../helpers';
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

function appFor(check: OrganizationAccessCheck) {
  const app = new Hono<{ Bindings: Env }>();
  app.route('/internal', createInternalRoutes(check));
  return app;
}

async function call(
  app: Hono<{ Bindings: Env }>,
  method: string,
  path: string,
  body: unknown,
  headers: Record<string, string>,
  env: Env = { ...testEnv, ...eraseStsConfig }
) {
  const ctx = createExecutionContext();
  const response = await app.request(
    `${eraseStsConfig.STS_RESOURCE_ORIGIN}${path}`,
    {
      method,
      headers: { 'content-type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    },
    env,
    ctx
  );
  await waitOnExecutionContext(ctx);
  return response;
}

async function lifecycleHeaders() {
  return serviceAuthorization(signer, 'cloud-agent-next', 'session-sync:hosted-lifecycle.write');
}

async function summariesHeaders() {
  return serviceAuthorization(signer, 'web', 'session-sync:summaries.read');
}

describe('internal organization membership', () => {
  it('refuses an organization lifecycle and summaries request without live membership', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const organizationID = crypto.randomUUID();
    const memberPrincipal = member(`member-${crypto.randomUUID()}`, organizationID);
    const check = vi.fn(async () => false);
    const app = appFor(check);
    const sessionID = newSessionID();

    expect(
      (
        await call(
          app,
          'POST',
          `/internal/sessions/${sessionID}/precreate`,
          { version: 1, principal: memberPrincipal, allocationID: 'alloc-a' },
          await lifecycleHeaders()
        )
      ).status
    ).toBe(403);
    expect(
      (
        await call(
          app,
          'POST',
          `/internal/users/${encodeURIComponent(memberPrincipal.userID)}/sessions/summaries`,
          { version: 1, tenant: memberPrincipal.tenant, sessionIds: [sessionID] },
          await summariesHeaders()
        )
      ).status
    ).toBe(403);
    expect(
      (
        await call(
          app,
          'POST',
          `/internal/users/${encodeURIComponent(memberPrincipal.userID)}/sessions/list`,
          { version: 1, tenant: memberPrincipal.tenant },
          await summariesHeaders()
        )
      ).status
    ).toBe(403);
    expect(check).toHaveBeenCalledWith(expect.anything(), {
      userID: memberPrincipal.userID,
      organizationID,
    });
  });

  it('admits a personal tenant without a membership query', async () => {
    const principal = personal(`personal-route-${crypto.randomUUID()}`);
    const check = vi.fn(async () => false);
    const app = appFor(check);
    const sessionID = newSessionID();
    const response = await call(
      app,
      'POST',
      `/internal/sessions/${sessionID}/precreate`,
      { version: 1, principal },
      await lifecycleHeaders()
    );
    expect(response.status).toBe(200);
    expect(check).not.toHaveBeenCalled();
  });

  it('reports an organization session as absent when membership ended', async () => {
    const organizationID = crypto.randomUUID();
    const memberPrincipal = member(`lookup-member-${crypto.randomUUID()}`, organizationID);
    const sessionID = newSessionID();
    await getSessionSyncDOStub(testEnv, {
      tenant: memberPrincipal.tenant,
      sessionID,
    }).precreateHostedSession({
      sessionID,
      request: { version: 1, principal: memberPrincipal, title: 'Org task' },
    });

    const app = appFor(async () => false);
    const lookup = await call(
      app,
      'POST',
      `/internal/users/${encodeURIComponent(memberPrincipal.userID)}/sessions/lookup`,
      { version: 1, sessionID },
      await summariesHeaders()
    );
    expect(lookup.status).toBe(200);
    await expect(lookup.json()).resolves.toBeNull();
  });

  it('skips the live membership check only for an authorized journal delete', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const organizationID = crypto.randomUUID();
    const owner = member(`journal-route-${crypto.randomUUID()}`, organizationID);
    const sessionID = newSessionID();
    await getSessionSyncDOStub(testEnv, {
      tenant: owner.tenant,
      sessionID,
    }).precreateHostedSession({
      sessionID,
      request: { version: 1, principal: owner, cloudAgentSessionId: 'cloud-journal' },
    });
    const check = vi.fn(async () => false);
    const app = appFor(check);

    // The default authority still refuses a membership that ended.
    expect(
      (
        await call(
          app,
          'DELETE',
          `/internal/sessions/${sessionID}`,
          { version: 1, principal: owner },
          await lifecycleHeaders()
        )
      ).status
    ).toBe(403);
    expect(check).toHaveBeenCalledTimes(1);

    // The authorized journal entry proves the binding instead of a live membership.
    const deleted = await call(
      app,
      'DELETE',
      `/internal/sessions/${sessionID}`,
      {
        version: 1,
        principal: owner,
        cleanup: { mode: 'authorized_journal', cloudAgentSessionId: 'cloud-journal' },
      },
      await lifecycleHeaders()
    );
    expect(deleted.status).toBe(200);
    await expect(deleted.json()).resolves.toMatchObject({ session: { deleted: true } });
    expect(check).toHaveBeenCalledTimes(1);
    expect(
      info.mock.calls
        .map(args => String(args[0]))
        .some(line => line.includes('session_sync_hosted_delete_authorized'))
    ).toBe(true);

    // A mismatched binding still fails closed.
    const otherID = newSessionID();
    await getSessionSyncDOStub(testEnv, {
      tenant: owner.tenant,
      sessionID: otherID,
    }).precreateHostedSession({
      sessionID: otherID,
      request: { version: 1, principal: owner, cloudAgentSessionId: 'cloud-journal' },
    });
    expect(
      (
        await call(
          app,
          'DELETE',
          `/internal/sessions/${otherID}`,
          {
            version: 1,
            principal: owner,
            cleanup: { mode: 'authorized_journal', cloudAgentSessionId: 'cloud-other' },
          },
          await lifecycleHeaders()
        )
      ).status
    ).toBe(409);
  });

  it('fails closed with a retryable error when the membership query is unavailable', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const organizationID = crypto.randomUUID();
    const memberPrincipal = member(`member-${crypto.randomUUID()}`, organizationID);
    const app = appFor(async () => {
      throw new Error('database unavailable');
    });
    const response = await call(
      app,
      'POST',
      `/internal/sessions/${newSessionID()}/precreate`,
      { version: 1, principal: memberPrincipal },
      await lifecycleHeaders()
    );
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('60');
  });

  it('reports an unavailable membership query on lookup as retryable, not absent', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const organizationID = crypto.randomUUID();
    const memberPrincipal = member(`lookup-outage-${crypto.randomUUID()}`, organizationID);
    const sessionID = newSessionID();
    await getSessionSyncDOStub(testEnv, {
      tenant: memberPrincipal.tenant,
      sessionID,
    }).precreateHostedSession({
      sessionID,
      request: { version: 1, principal: memberPrincipal, title: 'Org task' },
    });

    const app = appFor(async () => {
      throw new Error('database unavailable');
    });
    const lookup = await call(
      app,
      'POST',
      `/internal/users/${encodeURIComponent(memberPrincipal.userID)}/sessions/lookup`,
      { version: 1, sessionID },
      await summariesHeaders()
    );
    expect(lookup.status).toBe(503);
    expect(lookup.headers.get('retry-after')).toBe('60');
  });

  it('answers a non-owner with the ownership refusal on the hosted delete route', async () => {
    const organizationID = crypto.randomUUID();
    const owner = member(`route-owner-${crypto.randomUUID()}`, organizationID);
    const other = member(`route-other-${crypto.randomUUID()}`, organizationID);
    const sessionID = newSessionID();
    const stub = getSessionSyncDOStub(testEnv, { tenant: owner.tenant, sessionID });
    await stub.register({
      principal: owner,
      sessionID,
      request: { version: 1, sourceID: crypto.randomUUID() },
    });

    // A local session on the broker route must answer the ownership refusal, not the session type.
    const app = appFor(async () => true);
    const response = await call(
      app,
      'DELETE',
      `/internal/sessions/${sessionID}`,
      { version: 1, principal: other },
      await lifecycleHeaders()
    );
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: 'creator_mismatch' },
    });
    expect(await stub.getState({ principal: owner, sessionID })).toMatchObject({
      ok: true,
      value: { deleted: false },
    });
  });
});

describe('internal RPC trace propagation', () => {
  it('forwards validated metadata to internal hosted and tenant RPCs', async () => {
    const principal = personal(`internal-trace-${crypto.randomUUID()}`);
    const sessionID = newSessionID();
    const validTraceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    const validTracestate = 'rojo=00f067aa0ba902b7,congo=t61rcWkgMzE';
    const hostedCalls: unknown[][] = [];
    const tenantCalls: unknown[][] = [];
    const sessionNamespace = testEnv.SESSION_SYNC_DO;
    const tenantNamespace = testEnv.SESSION_SYNC_TENANT_DO;
    const env = {
      ...testEnv,
      ...eraseStsConfig,
      SESSION_SYNC_DO: {
        idFromName: sessionNamespace.idFromName.bind(sessionNamespace),
        get: () => ({
          precreateHostedSession: async (...args: unknown[]) => {
            hostedCalls.push(args);
            return { ok: true, value: {} };
          },
        }),
      } as unknown as Env['SESSION_SYNC_DO'],
      SESSION_SYNC_TENANT_DO: {
        idFromName: tenantNamespace.idFromName.bind(tenantNamespace),
        get: () => ({
          getSessionSummaries: async (...args: unknown[]) => {
            tenantCalls.push(args);
            return { ok: true, value: { summaries: [] } };
          },
        }),
      } as unknown as Env['SESSION_SYNC_TENANT_DO'],
    };
    const app = appFor(async () => true);
    const lifecycle = await lifecycleHeaders();
    const traced = await call(
      app,
      'POST',
      `/internal/sessions/${sessionID}/precreate`,
      { version: 1, principal },
      { ...lifecycle, traceparent: validTraceparent, tracestate: validTracestate },
      env
    );
    expect(traced.status).toBe(200);
    expect(hostedCalls.at(-1)?.[1]).toEqual({
      traceparent: validTraceparent,
      tracestate: validTracestate,
    });

    const malformed = await call(
      app,
      'POST',
      `/internal/sessions/${sessionID}/precreate`,
      { version: 1, principal },
      {
        ...lifecycle,
        traceparent: `ff-${validTraceparent.slice(3)}`,
        tracestate: validTracestate,
      },
      env
    );
    expect(malformed.status).toBe(200);
    expect(hostedCalls.at(-1)?.[1]).toBeUndefined();

    const summaries = await call(
      app,
      'POST',
      `/internal/users/${encodeURIComponent(principal.userID)}/sessions/summaries`,
      { version: 1, tenant: principal.tenant, sessionIds: [sessionID] },
      {
        ...(await summariesHeaders()),
        traceparent: validTraceparent,
        tracestate: validTracestate,
      },
      env
    );
    expect(summaries.status).toBe(200);
    expect(tenantCalls.at(-1)?.[1]).toEqual({
      traceparent: validTraceparent,
      tracestate: validTracestate,
    });
  });
});

describe('internal refusal observability', () => {
  it('records the route template and stable code without the payload', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const app = appFor(async () => true);
    const sessionID = newSessionID();
    const response = await call(
      app,
      'POST',
      `/internal/sessions/${sessionID}/precreate`,
      { unexpected: sessionID },
      await lifecycleHeaders()
    );
    expect(response.status).toBe(400);
    const line = warn.mock.calls
      .map(args => String(args[0]))
      .find(value => value.includes('session_sync_internal_refused'));
    expect(line).toBeDefined();
    const event = JSON.parse(line ?? '{}') as Record<string, unknown>;
    expect(event).toEqual({
      event: 'session_sync_internal_refused',
      route: 'precreate',
      code: 'invalid_request',
    });
    expect(line).not.toContain(sessionID);
  });

  it('normalizes every new internal route template', () => {
    const routes: Array<[string, string, string]> = [
      ['POST', '/internal/sessions/ses_synthetic/precreate', '/internal/sessions/:id/precreate'],
      [
        'POST',
        '/internal/sessions/ses_synthetic/advance-lease',
        '/internal/sessions/:id/advance-lease',
      ],
      ['PATCH', '/internal/sessions/ses_synthetic/metadata', '/internal/sessions/:id/metadata'],
      ['DELETE', '/internal/sessions/ses_synthetic', '/internal/sessions/:id'],
      [
        'POST',
        '/internal/users/github%2Fuser/sessions/summaries',
        '/internal/users/:id/sessions/summaries',
      ],
      ['POST', '/internal/users/github%2Fuser/sessions/list', '/internal/users/:id/sessions/list'],
      [
        'POST',
        '/internal/users/github%2Fuser/sessions/lookup',
        '/internal/users/:id/sessions/lookup',
      ],
    ];
    for (const [method, path, template] of routes) {
      expect(requestRoute(new Request(`https://session-sync.test${path}`, { method }))).toBe(
        `${method} ${template}`
      );
    }
  });
});

describe('internal workload admission', () => {
  it('admits session-ingest on the single-session lookup only', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const app = appFor(async () => true);
    const userID = `session-ingest-${crypto.randomUUID()}`;
    const headers = await serviceAuthorization(
      signer,
      'session-ingest',
      'session-sync:summaries.read'
    );
    const base = `/internal/users/${encodeURIComponent(userID)}/sessions`;

    expect(
      (
        await call(
          app,
          'POST',
          `${base}/lookup`,
          { version: 1, sessionID: newSessionID() },
          headers
        )
      ).status
    ).toBe(200);
    expect(
      (
        await call(
          app,
          'POST',
          `${base}/summaries`,
          { version: 1, tenant: { type: 'user', id: userID }, sessionIds: [newSessionID()] },
          headers
        )
      ).status
    ).toBe(403);
    expect(
      (
        await call(
          app,
          'POST',
          `${base}/list`,
          { version: 1, tenant: { type: 'user', id: userID } },
          headers
        )
      ).status
    ).toBe(403);
  });
});
