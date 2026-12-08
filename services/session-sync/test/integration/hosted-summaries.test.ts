import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { app } from '../../src/app';
import { getSessionSyncDOStub } from '../../src/dos/SessionSyncDO';
import { getTenantStub } from '../../src/dos/SessionSyncTenantDO';
import type { Principal } from '../../src/protocol';
import { newSessionID, personal, testEnv } from '../helpers';
import {
  eraseStsConfig,
  serviceAuthorization,
  stubEraseKeySet,
  testSigner,
  type TestSigner,
} from './sts-token-fixture';

const ALLOCATION = 'alloc-summary';
let signer: TestSigner;

beforeAll(async () => {
  signer = await testSigner();
});
beforeEach(() => stubEraseKeySet(signer));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

type Fixture = { sessionID: string; cloudAgentSessionId?: string; title: string };

async function hosted(
  principal: Principal,
  title: string,
  options: { cloudAgentSessionId?: string; createdOnPlatform?: string; status?: string } = {}
): Promise<Fixture> {
  const sessionID = newSessionID();
  const stub = getSessionSyncDOStub(testEnv, { tenant: principal.tenant, sessionID });
  const created = await stub.precreateHostedSession({
    sessionID,
    request: {
      version: 1,
      principal,
      allocationID: ALLOCATION,
      title,
      ...(options.cloudAgentSessionId === undefined
        ? {}
        : { cloudAgentSessionId: options.cloudAgentSessionId }),
      ...(options.createdOnPlatform === undefined
        ? {}
        : { createdOnPlatform: options.createdOnPlatform }),
    },
  });
  if (!created.ok) throw new Error(created.error.code);
  if (options.status !== undefined) {
    const updated = await stub.updateHostedMetadata({
      sessionID,
      request: { version: 1, principal, status: options.status },
    });
    if (!updated.ok) throw new Error(updated.error.code);
  }
  return {
    sessionID,
    title,
    ...(options.cloudAgentSessionId === undefined
      ? {}
      : { cloudAgentSessionId: options.cloudAgentSessionId }),
  };
}

async function local(principal: Principal): Promise<Fixture> {
  const sessionID = newSessionID();
  const stub = getSessionSyncDOStub(testEnv, { tenant: principal.tenant, sessionID });
  const registered = await stub.register({
    principal,
    sessionID,
    request: { version: 1, sourceID: crypto.randomUUID() },
  });
  if (!registered.ok) throw new Error(registered.error.code);
  return { sessionID, title: '' };
}

describe('SessionSyncTenantDO summary index', () => {
  it('returns batched summaries in input order and never crosses the tenant boundary', async () => {
    const principal = personal(`summary-batch-${crypto.randomUUID()}`);
    const alpha = await hosted(principal, 'Alpha task', { createdOnPlatform: 'web' });
    const beta = await hosted(principal, 'Beta task', {
      cloudAgentSessionId: 'cloud-beta',
      createdOnPlatform: 'cli',
    });
    const tenant = { type: 'user' as const, id: principal.userID };
    const stub = getTenantStub(testEnv, { type: 'user', id: principal.userID });

    const result = await stub.getSessionSummaries({
      tenant,
      sessionIds: [beta.sessionID, alpha.sessionID, newSessionID()],
    });
    if (!result.ok) throw new Error(result.error.code);
    expect(result.value.summaries.map(summary => summary.sessionID)).toEqual([
      beta.sessionID,
      alpha.sessionID,
    ]);
    expect(result.value.summaries[0]).toMatchObject({
      tenant,
      title: 'Beta task',
      cloudAgentSessionId: 'cloud-beta',
      createdOnPlatform: 'cli',
    });
    expect(result.value.summaries[1]).toMatchObject({
      title: 'Alpha task',
      cloudAgentSessionId: null,
      status: null,
    });

    // Another tenant sees nothing even when it names the same session IDs.
    const organization = { type: 'organization' as const, id: crypto.randomUUID() };
    const other = await stub.getSessionSummaries({
      tenant: organization,
      sessionIds: [alpha.sessionID],
    });
    expect(other).toMatchObject({ ok: true, value: { summaries: [] } });
  });

  it('lists, searches, filters and paginates by activity', async () => {
    const principal = personal(`summary-list-${crypto.randomUUID()}`);
    const alpha = await hosted(principal, 'Alpha TASK', { createdOnPlatform: 'web' });
    const beta = await hosted(principal, 'beta task', { createdOnPlatform: 'cli' });
    const gamma = await hosted(principal, 'Gamma report', {
      cloudAgentSessionId: 'cloud-gamma',
      createdOnPlatform: 'web',
      status: 'busy',
    });
    const plain = await local(principal);
    const tenant = { type: 'user' as const, id: principal.userID };
    const stub = getTenantStub(testEnv, { type: 'user', id: principal.userID });

    const all = await stub.listSessionSummaries({ tenant });
    if (!all.ok) throw new Error(all.error.code);
    expect(new Set(all.value.summaries.map(summary => summary.sessionID))).toEqual(
      new Set([alpha.sessionID, beta.sessionID, gamma.sessionID, plain.sessionID])
    );
    expect(all.value.nextCursor).toBeNull();
    expect(
      all.value.summaries.find(summary => summary.sessionID === gamma.sessionID)
    ).toMatchObject({ status: 'busy', statusUpdatedAt: expect.any(Number) });

    const paged = [];
    let cursor: string | undefined;
    do {
      const page = await stub.listSessionSummaries({
        tenant,
        limit: 2,
        ...(cursor === undefined ? {} : { cursor }),
      });
      if (!page.ok) throw new Error(page.error.code);
      paged.push(...page.value.summaries.map(summary => summary.sessionID));
      cursor = page.value.nextCursor ?? undefined;
    } while (cursor !== undefined);
    expect(paged).toEqual(all.value.summaries.map(summary => summary.sessionID));

    const search = await stub.listSessionSummaries({ tenant, search: 'TASK' });
    expect(search).toMatchObject({ ok: true });
    if (!search.ok) throw new Error(search.error.code);
    expect(new Set(search.value.summaries.map(summary => summary.sessionID))).toEqual(
      new Set([alpha.sessionID, beta.sessionID])
    );

    const web = await stub.listSessionSummaries({ tenant, createdOnPlatform: 'web' });
    expect(web).toMatchObject({ ok: true });
    if (!web.ok) throw new Error(web.error.code);
    expect(new Set(web.value.summaries.map(summary => summary.sessionID))).toEqual(
      new Set([alpha.sessionID, gamma.sessionID])
    );

    const hostedOnly = await stub.listSessionSummaries({ tenant, cloudAgentOnly: true });
    expect(hostedOnly).toMatchObject({ ok: true });
    if (!hostedOnly.ok) throw new Error(hostedOnly.error.code);
    expect(hostedOnly.value.summaries.map(summary => summary.sessionID)).toEqual([gamma.sessionID]);

    const invalid = await stub.listSessionSummaries({ tenant, cursor: 'not-a-cursor' });
    expect(invalid).toMatchObject({ ok: false, error: { code: 'invalid_request' } });
  });

  it('looks up by session ID or Cloud Agent session ID and forgets a deleted session', async () => {
    const principal = personal(`summary-lookup-${crypto.randomUUID()}`);
    const fixture = await hosted(principal, 'Lookup task', {
      cloudAgentSessionId: 'cloud-lookup',
      status: 'question',
    });
    const stub = getTenantStub(testEnv, { type: 'user', id: principal.userID });

    expect(await stub.lookupSession({ sessionID: fixture.sessionID })).toMatchObject({
      ok: true,
      value: {
        sessionID: fixture.sessionID,
        cloudAgentSessionId: 'cloud-lookup',
        title: 'Lookup task',
        status: 'question',
        statusUpdatedAt: expect.any(Number),
        lastActivityAt: expect.any(Number),
      },
    });
    expect(await stub.lookupSession({ cloudAgentSessionId: 'cloud-lookup' })).toMatchObject({
      ok: true,
      value: { sessionID: fixture.sessionID },
    });
    expect(await stub.lookupSession({ sessionID: newSessionID() })).toEqual({
      ok: true,
      value: null,
    });
    expect(await stub.lookupSession({})).toMatchObject({
      ok: false,
      error: { code: 'invalid_request' },
    });

    const definite = getSessionSyncDOStub(testEnv, {
      tenant: principal.tenant,
      sessionID: fixture.sessionID,
    });
    await definite.deleteHostedSession({
      sessionID: fixture.sessionID,
      request: { version: 1, principal },
    });
    expect(await stub.lookupSession({ sessionID: fixture.sessionID })).toEqual({
      ok: true,
      value: null,
    });
  });
});

describe('STS admission of summary routes', () => {
  async function call(path: string, body: unknown, headers: Record<string, string>) {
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

  it('serves summaries to the web and Cloud Agent workloads only', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const principal = personal(`summary-sts-${crypto.randomUUID()}`);
    const fixture = await hosted(principal, 'STS task');
    const tenant = { type: 'user', id: principal.userID };
    const path = `/internal/users/${encodeURIComponent(principal.userID)}/sessions/summaries`;
    const body = { version: 1, tenant, sessionIds: [fixture.sessionID] };

    expect((await call(path, body, {})).status).toBe(401);
    expect(
      (
        await call(
          path,
          body,
          await serviceAuthorization(
            signer,
            'cloud-agent-next',
            'session-sync:hosted-lifecycle.write'
          )
        )
      ).status
    ).toBe(403);
    expect(
      (
        await call(
          path,
          body,
          await serviceAuthorization(signer, 'session-ingest', 'session-sync:summaries.read')
        )
      ).status
    ).toBe(403);

    for (const workload of ['web', 'cloud-agent-next']) {
      const response = await call(
        path,
        body,
        await serviceAuthorization(signer, workload, 'session-sync:summaries.read')
      );
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        summaries: [{ sessionID: fixture.sessionID, title: 'STS task' }],
      });
    }

    const list = await call(
      `/internal/users/${encodeURIComponent(principal.userID)}/sessions/list`,
      { version: 1, tenant },
      await serviceAuthorization(signer, 'web', 'session-sync:summaries.read')
    );
    expect(list.status).toBe(200);
    await expect(list.json()).resolves.toMatchObject({
      summaries: [expect.objectContaining({ sessionID: fixture.sessionID })],
      nextCursor: null,
    });

    const lookup = await call(
      `/internal/users/${encodeURIComponent(principal.userID)}/sessions/lookup`,
      { version: 1, sessionID: fixture.sessionID },
      await serviceAuthorization(signer, 'web', 'session-sync:summaries.read')
    );
    expect(lookup.status).toBe(200);
    await expect(lookup.json()).resolves.toMatchObject({ sessionID: fixture.sessionID });
  });
});
