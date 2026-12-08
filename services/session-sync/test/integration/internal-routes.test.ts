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
  headers: Record<string, string>
) {
  const ctx = createExecutionContext();
  const response = await app.request(
    `${eraseStsConfig.STS_RESOURCE_ORIGIN}${path}`,
    {
      method,
      headers: { 'content-type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    },
    { ...testEnv, ...eraseStsConfig },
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
