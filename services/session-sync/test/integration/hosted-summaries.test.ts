import {
  createExecutionContext,
  runInDurableObject,
  waitOnExecutionContext,
} from 'cloudflare:test';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/durable-sqlite';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { app } from '../../src/app';
import { session } from '../../src/db/sqlite-schema';
import { ACTIVE_SESSION_STATUSES, createdSessions, usage } from '../../src/db/tenant-sqlite-schema';
import {
  getSessionSyncDOStub,
  RETENTION_MS,
  SUMMARY_ACTIVITY_MS,
  SUMMARY_RETRY_MS,
  SessionSyncDO,
} from '../../src/dos/SessionSyncDO';
import { getTenantStub, type SessionSyncTenantDO } from '../../src/dos/SessionSyncTenantDO';
import * as eraseOps from '../../src/dos/session-sync/erase';
import * as sessionOps from '../../src/dos/session-sync/session';
import type { Meta } from '../../src/dos/session-sync/session';
import { initialSummaryFields } from '../../src/dos/session-sync/summary';
import type { Env } from '../../src/env';
import type { SessionNotification } from '../../src/notifications/protocol';
import type { Change, Principal, SessionStatus, Tenant } from '../../src/protocol';
import { batch, member, newSessionID, personal, sha256, testEnv } from '../helpers';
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

function summaryFields(title: string, updatedAt: number, deletedAt: number | null) {
  return { ...initialSummaryFields(updatedAt, { title }), deletedAt };
}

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

type TenantStubMethod =
  | 'reserve'
  | 'release'
  | 'trackCreatedSession'
  | 'forgetCreatedSession'
  | 'upsertSessionSummary';

type TenantStubOverride<K extends TenantStubMethod> = (
  input: unknown,
  forward: () => ReturnType<SessionSyncTenantDO[K]>
) => ReturnType<SessionSyncTenantDO[K]>;

type TenantStubOverrides = { [K in TenantStubMethod]?: TenantStubOverride<K> };

function installTenantStubOverrides(instance: unknown, overrides: TenantStubOverrides) {
  const exposed = instance as unknown as { env: Env };
  const namespace = exposed.env.SESSION_SYNC_TENANT_DO;
  exposed.env = {
    ...exposed.env,
    SESSION_SYNC_TENANT_DO: {
      idFromName: namespace.idFromName.bind(namespace),
      get: (id: DurableObjectId) => {
        const target = namespace.get(id);
        const wrap = <K extends TenantStubMethod>(method: K) => {
          const override = overrides[method];
          return (input: unknown): ReturnType<SessionSyncTenantDO[K]> => {
            const forward = () =>
              (target[method] as (input: unknown) => ReturnType<SessionSyncTenantDO[K]>)(input);
            return override ? override(input, forward) : forward();
          };
        };
        return {
          reserve: wrap('reserve'),
          release: wrap('release'),
          trackCreatedSession: wrap('trackCreatedSession'),
          forgetCreatedSession: wrap('forgetCreatedSession'),
          upsertSessionSummary: wrap('upsertSessionSummary'),
        };
      },
    } as unknown as Env['SESSION_SYNC_TENANT_DO'],
  };
}

/**
 * Makes the tenant release fail so the creator index row survives a deletion. The tombstoned
 * summary then proves the object wrote it before asking the tenant to release anything.
 */
async function failTenantRelease(stub: ReturnType<typeof getSessionSyncDOStub>) {
  await runInDurableObject(stub, instance => {
    installTenantStubOverrides(instance, {
      release: async () => ({
        ok: false,
        error: { code: 'tenant_unavailable', message: 'Synthetic release failure' },
      }),
    });
  });
}

describe('SessionSyncTenantDO summary index', () => {
  it('preserves hosted backfill activity in both the session row and creator index', async () => {
    const principal = personal('summary-backfill-' + crypto.randomUUID());
    const sessionID = newSessionID();
    const lastActivityAt = 1_700_000_000_000;
    const stub = getSessionSyncDOStub(testEnv, { tenant: principal.tenant, sessionID });
    const created = await stub.precreateHostedSession({
      sessionID,
      request: { version: 1, principal, title: 'Backfilled session', lastActivityAt },
    });
    expect(created).toMatchObject({ ok: true, value: { created: true } });

    const tenantStub = getTenantStub(testEnv, principal.tenant);
    const indexed = await tenantStub.getSessionSummaries({
      tenant: principal.tenant,
      sessionIds: [sessionID],
    });
    expect(indexed).toMatchObject({
      ok: true,
      value: { summaries: [{ sessionID, lastActivityAt }] },
    });
    await runInDurableObject(stub, (_instance, state) => {
      const row = drizzle(state.storage).select().from(session).get();
      expect(row).toMatchObject({ last_activity_at: lastActivityAt });
      expect(row?.created_at).toBeGreaterThan(lastActivityAt);
    });
  });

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

  it('reads 200 named sessions across chunks without exceeding the bind limit', async () => {
    const principal = personal(`summary-chunk-${crypto.randomUUID()}`);
    const fixtures = [
      await hosted(principal, 'Chunk zero'),
      await hosted(principal, 'Chunk middle'),
      await hosted(principal, 'Chunk last'),
    ];
    const tenant = { type: 'user' as const, id: principal.userID };
    const stub = getTenantStub(testEnv, { type: 'user', id: principal.userID });
    const ids = Array.from({ length: 200 }, () => newSessionID());
    ids[0] = fixtures[0].sessionID;
    ids[95] = fixtures[1].sessionID;
    ids[199] = fixtures[2].sessionID;

    const result = await stub.getSessionSummaries({ tenant, sessionIds: ids });
    expect(result).toMatchObject({ ok: true });
    if (!result.ok) throw new Error(result.error.code);
    expect(result.value.summaries.map(summary => summary.sessionID)).toEqual([
      fixtures[0].sessionID,
      fixtures[1].sessionID,
      fixtures[2].sessionID,
    ]);
  });

  it('keeps old waiting sessions in an active/recent list and drops an old idle one', async () => {
    const principal = personal(`summary-active-${crypto.randomUUID()}`);
    const expectedActiveStatuses = ['busy', 'question', 'permission', 'retry'] as const;
    const idleStatus = 'idle';
    const tenant = { type: 'user' as const, id: principal.userID };
    const stub = getTenantStub(testEnv, tenant);
    const old = Date.now() - 60 * 60 * 1000;
    const sessionIDs = new Map<string, string>();
    for (const status of [...expectedActiveStatuses, idleStatus]) {
      const sessionID = newSessionID();
      const result = await stub.upsertSessionSummary({
        principal,
        sessionID,
        summary: {
          ...summaryFields(`Waiting ${status}`, old, null),
          status,
          statusUpdatedAt: old,
        },
      });
      if (!result.ok) throw new Error(result.error.code);
      sessionIDs.set(status, sessionID);
    }

    const recent = await stub.listSessionSummaries({
      tenant,
      activeOrRecentSince: Date.now() - 60_000,
    });
    expect(recent).toMatchObject({ ok: true });
    if (!recent.ok) throw new Error(recent.error.code);
    const ids = recent.value.summaries.map(summary => summary.sessionID);
    for (const status of expectedActiveStatuses) expect(ids).toContain(sessionIDs.get(status));
    expect(ids).not.toContain(sessionIDs.get(idleStatus));
    expect(ACTIVE_SESSION_STATUSES).toEqual(expectedActiveStatuses);
  });

  it('never lets a later non-delete update resurrect a tombstoned summary', async () => {
    const principal = personal(`summary-tombstone-${crypto.randomUUID()}`);
    const sessionID = newSessionID();
    const stub = getTenantStub(testEnv, { type: 'user', id: principal.userID });

    expect(
      await stub.upsertSessionSummary({
        principal,
        sessionID,
        summary: summaryFields('Live', 1000, null),
      })
    ).toMatchObject({ ok: true });
    expect(
      await stub.upsertSessionSummary({
        principal,
        sessionID,
        summary: summaryFields('Live', 2000, 2000),
      })
    ).toMatchObject({ ok: true });
    expect(
      await stub.upsertSessionSummary({
        principal,
        sessionID,
        summary: summaryFields('Resurrected', 9999, null),
      })
    ).toMatchObject({ ok: true });

    await runInDurableObject(stub, (_instance, state) => {
      const row = drizzle(state.storage)
        .select()
        .from(createdSessions)
        .where(eq(createdSessions.session_id, sessionID))
        .get();
      expect(row).toMatchObject({ title: 'Live', deleted_at: 2000 });
    });
    expect(await stub.lookupSession({ sessionID })).toEqual({ ok: true, value: null });
  });

  it('hides a tombstoned created session from the creator list', async () => {
    const principal = personal(`summary-hidden-${crypto.randomUUID()}`);
    const fixture = await hosted(principal, 'Hidden task');
    const stub = getTenantStub(testEnv, { type: 'user', id: principal.userID });
    await runInDurableObject(stub, (_instance, state) => {
      drizzle(state.storage)
        .update(createdSessions)
        .set({ deleted_at: 5000 })
        .where(eq(createdSessions.session_id, fixture.sessionID))
        .run();
    });
    const listed = await stub.listCreatedSessions({ limit: 20 });
    expect(listed).toMatchObject({ ok: true });
    if (!listed.ok) throw new Error(listed.error.code);
    expect(listed.value.items.some(item => item.sessionID === fixture.sessionID)).toBe(false);
  });

  it('tombstones the summary before a CLI delete releases the creator index', async () => {
    const principal = personal(`summary-cli-delete-${crypto.randomUUID()}`);
    const fixture = await local(principal);
    const tenantStub = getTenantStub(testEnv, { type: 'user', id: principal.userID });
    const stub = getSessionSyncDOStub(testEnv, {
      tenant: principal.tenant,
      sessionID: fixture.sessionID,
    });
    await failTenantRelease(stub);
    expect(await stub.deleteSession({ principal, sessionID: fixture.sessionID })).toMatchObject({
      ok: false,
      error: { code: 'tenant_unavailable' },
    });
    await runInDurableObject(tenantStub, (_instance, state) => {
      const row = drizzle(state.storage)
        .select()
        .from(createdSessions)
        .where(eq(createdSessions.session_id, fixture.sessionID))
        .get();
      expect(row?.deleted_at).not.toBeNull();
    });
    expect(await tenantStub.lookupSession({ sessionID: fixture.sessionID })).toEqual({
      ok: true,
      value: null,
    });
  });

  it('tombstones the summary when the idle retention alarm expires a session', async () => {
    const principal = personal(`summary-retention-${crypto.randomUUID()}`);
    const fixture = await local(principal);
    const tenantStub = getTenantStub(testEnv, { type: 'user', id: principal.userID });
    const stub = getSessionSyncDOStub(testEnv, {
      tenant: principal.tenant,
      sessionID: fixture.sessionID,
    });
    await failTenantRelease(stub);
    await runInDurableObject(stub, async (instance, state) => {
      const row = drizzle(state.storage).select().from(session).get();
      if (!row) throw new Error('Missing session');
      const clock = vi.spyOn(Date, 'now').mockReturnValue(row.last_write_at + RETENTION_MS);
      try {
        await instance.alarm();
      } finally {
        clock.mockRestore();
      }
      expect(drizzle(state.storage).select().from(session).get()?.deleted_at).not.toBeNull();
    });
    expect(await tenantStub.lookupSession({ sessionID: fixture.sessionID })).toEqual({
      ok: true,
      value: null,
    });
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

  it('accepts 200 maximum-length multibyte session IDs', async () => {
    const principal = personal(`summary-multibyte-${crypto.randomUUID()}`);
    const tenant = { type: 'user', id: principal.userID };
    const ids = Array.from({ length: 200 }, () => `ses_${'漢'.repeat(250)}`);
    const path = `/internal/users/${encodeURIComponent(principal.userID)}/sessions/summaries`;
    const response = await call(
      path,
      { version: 1, tenant, sessionIds: ids },
      await serviceAuthorization(signer, 'web', 'session-sync:summaries.read')
    );
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ summaries: [] });
  });
});

describe('summary delivery guarantees', () => {
  it('publishes a native session title change inside the activity window', async () => {
    const principal = personal(`summary-title-${crypto.randomUUID()}`);
    const fixture = await hosted(principal, 'Initial title');
    const stub = getSessionSyncDOStub(testEnv, {
      tenant: principal.tenant,
      sessionID: fixture.sessionID,
    });
    const sourceID = crypto.randomUUID();
    await stub.register(
      { principal, sessionID: fixture.sessionID, request: { version: 1, sourceID } },
      { allocationID: ALLOCATION, producerEpoch: 1 }
    );
    // Clear the creation override so the CLI-generated entity title becomes authoritative.
    await stub.updateHostedMetadata({
      sessionID: fixture.sessionID,
      request: { version: 1, principal, title: null },
    });
    // A message-only batch consumes the activity coalescing window.
    await stub.applyBatch(
      {
        principal,
        sessionID: fixture.sessionID,
        body: JSON.stringify(
          batch(sourceID, 0, 1, [{ op: 'put', kind: 'message', id: 'm', value: 'one' }])
        ),
      },
      { allocationID: ALLOCATION, producerEpoch: 1 }
    );
    // The title change in the next batch must publish a summary immediately.
    await stub.applyBatch(
      {
        principal,
        sessionID: fixture.sessionID,
        body: JSON.stringify(
          batch(sourceID, 1, 2, [
            {
              op: 'put',
              kind: 'session',
              id: fixture.sessionID,
              value: { title: 'Native title' },
            },
          ])
        ),
      },
      { allocationID: ALLOCATION, producerEpoch: 1 }
    );
    expect(
      await getTenantStub(testEnv, { type: 'user', id: principal.userID }).lookupSession({
        sessionID: fixture.sessionID,
      })
    ).toMatchObject({ ok: true, value: { title: 'Native title' } });
  });

  it('drops a speculative batch title when a leased attempt rolls back', async () => {
    const principal = personal(`cache-rollback-${crypto.randomUUID()}`);
    const sessionID = newSessionID();
    const sourceID = crypto.randomUUID();
    const stub = getSessionSyncDOStub(testEnv, { tenant: principal.tenant, sessionID });
    expect(
      await stub.register({ principal, sessionID, request: { version: 1, sourceID } })
    ).toMatchObject({ ok: true });

    const outcome = await runInDurableObject(stub, async instance => {
      const events: SessionNotification[] = [];
      const previousNotify = Reflect.get(instance, 'notify');
      Reflect.set(instance, 'notify', (_userID: string, event: SessionNotification | undefined) => {
        if (event) events.push(event);
      });
      installTenantStubOverrides(instance, {
        reserve: async () => ({
          ok: false,
          error: { code: 'tenant_unavailable', message: 'Synthetic reserve failure' },
        }),
      });
      try {
        const rejected = await instance.applyBatch({
          principal,
          sessionID,
          body: JSON.stringify(
            batch(sourceID, 0, 1, [
              {
                op: 'put',
                kind: 'session',
                id: sessionID,
                value: { title: 'Speculative title' },
              },
            ])
          ),
        });
        const applied = await instance.applyBatch({
          principal,
          sessionID,
          body: JSON.stringify(batch(sourceID, 0, 1, [])),
        });
        return { rejected, applied, events };
      } finally {
        Reflect.set(instance, 'notify', previousNotify);
      }
    });

    expect(outcome.rejected).toMatchObject({
      ok: false,
      error: { code: 'tenant_unavailable' },
    });
    expect(outcome.applied).toMatchObject({ ok: true });
    expect(outcome.events).toHaveLength(1);
    expect(outcome.events[0]?.session).not.toHaveProperty('title');
  });

  it('refreshes cached batch titles across hosted rename, clear and generated fallback', async () => {
    const principal = personal(`cache-hosted-${crypto.randomUUID()}`);
    const fixture = await hosted(principal, 'Initial override');
    const sourceID = crypto.randomUUID();
    const stub = getSessionSyncDOStub(testEnv, {
      tenant: principal.tenant,
      sessionID: fixture.sessionID,
    });
    expect(
      await stub.register(
        {
          principal,
          sessionID: fixture.sessionID,
          request: { version: 1, sourceID },
        },
        { allocationID: ALLOCATION, producerEpoch: 1 }
      )
    ).toMatchObject({ ok: true });

    const titles = await runInDurableObject(stub, async instance => {
      const events: SessionNotification[] = [];
      const previousNotify = Reflect.get(instance, 'notify');
      Reflect.set(instance, 'notify', (_userID: string, event: SessionNotification | undefined) => {
        if (event) events.push(event);
      });
      try {
        const apply = async (after: number, through: number, changes: Change[]) => {
          const before = events.length;
          const applied = await instance.applyBatch(
            {
              principal,
              sessionID: fixture.sessionID,
              body: JSON.stringify(batch(sourceID, after, through, changes)),
            },
            { allocationID: ALLOCATION, producerEpoch: 1 }
          );
          expect(applied).toMatchObject({ ok: true });
          return {
            event: events.slice(before).find(event => event.type === 'session.updated'),
          };
        };
        const observed: Array<{ title?: string | null; hasTitle: boolean }> = [];
        const record = async (after: number, through: number, changes: Change[]) => {
          const { event } = await apply(after, through, changes);
          observed.push({
            ...(event?.session.title === undefined ? {} : { title: event.session.title }),
            hasTitle: event ? 'title' in event.session : false,
          });
        };

        await record(0, 1, []);
        expect(
          await instance.updateHostedMetadata({
            sessionID: fixture.sessionID,
            request: { version: 1, principal, title: 'Renamed override' },
          })
        ).toMatchObject({ ok: true });
        await record(1, 2, []);

        expect(
          await instance.updateHostedMetadata({
            sessionID: fixture.sessionID,
            request: { version: 1, principal, title: null },
          })
        ).toMatchObject({ ok: true });
        await record(2, 3, []);

        await record(3, 4, [
          {
            op: 'put',
            kind: 'session',
            id: fixture.sessionID,
            value: { title: 'CLI title' },
          },
        ]);

        await record(4, 5, [
          {
            op: 'put',
            kind: 'session',
            id: fixture.sessionID,
            value: { title: 'New session - 2026-01-01T00:00:00.000Z' },
          },
        ]);

        expect(
          await instance.updateHostedMetadata({
            sessionID: fixture.sessionID,
            request: { version: 1, principal, generatedTitle: 'Generated title' },
          })
        ).toMatchObject({ ok: true });
        await record(5, 6, []);
        return observed;
      } finally {
        Reflect.set(instance, 'notify', previousNotify);
      }
    });

    expect(titles).toEqual([
      { title: 'Initial override', hasTitle: true },
      { title: 'Renamed override', hasTitle: true },
      { hasTitle: false },
      { title: 'CLI title', hasTitle: true },
      { title: 'New session - 2026-01-01T00:00:00.000Z', hasTitle: true },
      { title: 'Generated title', hasTitle: true },
    ]);
  });

  it('refreshes the cached batch title when a local session is adopted', async () => {
    const principal = personal(`cache-adopt-${crypto.randomUUID()}`);
    const sessionID = newSessionID();
    const sourceID = crypto.randomUUID();
    const stub = getSessionSyncDOStub(testEnv, { tenant: principal.tenant, sessionID });
    expect(
      await stub.register({ principal, sessionID, request: { version: 1, sourceID } })
    ).toMatchObject({ ok: true });

    const outcome = await runInDurableObject(stub, async instance => {
      const events: SessionNotification[] = [];
      const previousNotify = Reflect.get(instance, 'notify');
      Reflect.set(instance, 'notify', (_userID: string, event: SessionNotification | undefined) => {
        if (event) events.push(event);
      });
      try {
        const beforeAdopt = await instance.applyBatch({
          principal,
          sessionID,
          body: JSON.stringify(
            batch(sourceID, 0, 1, [
              {
                op: 'put',
                kind: 'session',
                id: sessionID,
                value: { title: 'Local title' },
              },
            ])
          ),
        });
        const adopted = await instance.precreateHostedSession({
          sessionID,
          request: {
            version: 1,
            principal,
            allocationID: ALLOCATION,
            adoptExisting: true,
            title: 'Adopted title',
          },
        });
        const afterAdopt = await instance.applyBatch(
          {
            principal,
            sessionID,
            body: JSON.stringify(batch(sourceID, 1, 2, [])),
          },
          { allocationID: ALLOCATION, producerEpoch: 1 }
        );
        return {
          beforeAdopt,
          adopted,
          afterAdopt,
          enteredTitle: events[0]?.session.title,
          adoptedTitle: events.at(-1)?.session.title,
        };
      } finally {
        Reflect.set(instance, 'notify', previousNotify);
      }
    });

    expect(outcome.beforeAdopt).toMatchObject({ ok: true });
    expect(outcome.adopted).toMatchObject({ ok: true, value: { adopted: true } });
    expect(outcome.afterAdopt).toMatchObject({ ok: true });
    expect(outcome.enteredTitle).toBe('Local title');
    expect(outcome.adoptedTitle).toBe('Adopted title');
  });

  it('retries a failed summary delivery through the alarm without a new mutation', async () => {
    const principal = personal(`summary-retry-${crypto.randomUUID()}`);
    const fixture = await hosted(principal, 'Before rename');
    const tenantStub = getTenantStub(testEnv, { type: 'user', id: principal.userID });
    const stub = getSessionSyncDOStub(testEnv, {
      tenant: principal.tenant,
      sessionID: fixture.sessionID,
    });
    let failures = 1;
    await runInDurableObject(stub, instance => {
      installTenantStubOverrides(instance, {
        upsertSessionSummary: async (_input, forward) => {
          if (failures > 0) {
            failures--;
            return {
              ok: false,
              error: { code: 'tenant_unavailable', message: 'Synthetic summary failure' },
            };
          }
          return forward();
        },
      });
    });

    expect(
      await stub.updateHostedMetadata({
        sessionID: fixture.sessionID,
        request: { version: 1, principal, title: 'Renamed' },
      })
    ).toMatchObject({ ok: true });
    // The failed forced delivery left the old title; the pending marker repairs it.
    expect(await tenantStub.lookupSession({ sessionID: fixture.sessionID })).toMatchObject({
      ok: true,
      value: { title: 'Before rename' },
    });
    await runInDurableObject(stub, async instance => {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + SUMMARY_RETRY_MS + 1);
      try {
        await instance.alarm();
      } finally {
        clock.mockRestore();
      }
    });
    expect(await tenantStub.lookupSession({ sessionID: fixture.sessionID })).toMatchObject({
      ok: true,
      value: { title: 'Renamed' },
    });
  });

  it('keeps a newer pending activity when an older delivery succeeds', async () => {
    const principal = personal(`summary-race-${crypto.randomUUID()}`);
    const fixture = await hosted(principal, 'Race title');
    const stub = getSessionSyncDOStub(testEnv, {
      tenant: principal.tenant,
      sessionID: fixture.sessionID,
    });
    const tenantStub = getTenantStub(testEnv, { type: 'user', id: principal.userID });
    const sourceID = crypto.randomUUID();
    await stub.register(
      { principal, sessionID: fixture.sessionID, request: { version: 1, sourceID } },
      { allocationID: ALLOCATION, producerEpoch: 1 }
    );

    const outcome = await runInDurableObject(stub, async (instance, state) => {
      let release!: () => void;
      const held = new Promise<void>(resolve => (release = resolve));
      let entered!: () => void;
      const started = new Promise<void>(resolve => (entered = resolve));
      let hold = true;
      installTenantStubOverrides(instance, {
        upsertSessionSummary: async (_input, forward) => {
          if (hold) {
            hold = false;
            entered();
            await held;
          }
          return forward();
        },
      });

      const producer = { allocationID: ALLOCATION, producerEpoch: 1 };
      // The source binding above published an activity summary, so advance past its window.
      const firstAt = Date.now() + SUMMARY_ACTIVITY_MS;
      const secondAt = firstAt + 5_000;
      const clock = vi.spyOn(Date, 'now').mockReturnValue(firstAt);
      try {
        // The first activity publish waits on the tenant RPC.
        const firstPublish = instance.applyBatch(
          {
            principal,
            sessionID: fixture.sessionID,
            body: JSON.stringify(
              batch(sourceID, 0, 1, [{ op: 'put', kind: 'message', id: 'm1', value: 'one' }])
            ),
          },
          producer
        );
        await started;
        // A newer activity lands inside the coalescing window and only records a due time.
        clock.mockReturnValue(secondAt);
        const second = await instance.applyBatch(
          {
            principal,
            sessionID: fixture.sessionID,
            body: JSON.stringify(
              batch(sourceID, 1, 2, [{ op: 'put', kind: 'message', id: 'm2', value: 'two' }])
            ),
          },
          producer
        );
        release();
        const first = await firstPublish;
        return { first, second, due: await state.storage.get<number>('summaryDueAt') };
      } finally {
        clock.mockRestore();
      }
    });
    expect(outcome.first).toMatchObject({ ok: true });
    const second = outcome.second;
    if (!second.ok) throw new Error(second.error.code);
    const finalActivityAt = second.value.committedAt;

    // The older successful delivery must not clear the newer intent.
    const due = outcome.due;
    if (due === undefined) throw new Error('Expected a recorded summary retry');
    expect(due).toBeGreaterThanOrEqual(finalActivityAt + SUMMARY_ACTIVITY_MS);

    await runInDurableObject(stub, async instance => {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(due);
      try {
        await instance.alarm();
      } finally {
        clock.mockRestore();
      }
    });
    expect(await tenantStub.lookupSession({ sessionID: fixture.sessionID })).toMatchObject({
      ok: true,
      value: { lastActivityAt: finalActivityAt },
    });
  });

  it('moves a failed alarm delivery to a future deadline', async () => {
    const principal = personal(`summary-backoff-${crypto.randomUUID()}`);
    const fixture = await hosted(principal, 'Backoff title');
    const stub = getSessionSyncDOStub(testEnv, {
      tenant: principal.tenant,
      sessionID: fixture.sessionID,
    });
    await runInDurableObject(stub, instance => {
      installTenantStubOverrides(instance, {
        upsertSessionSummary: async () => ({
          ok: false,
          error: { code: 'tenant_unavailable', message: 'Synthetic summary failure' },
        }),
      });
    });

    // A forced rename fails once and records a retry in the future.
    expect(
      await stub.updateHostedMetadata({
        sessionID: fixture.sessionID,
        request: { version: 1, principal, title: 'Renamed' },
      })
    ).toMatchObject({ ok: true });
    const due = await runInDurableObject(stub, (_instance, state) =>
      state.storage.get<number>('summaryDueAt')
    );
    if (due === undefined) throw new Error('Expected a recorded retry');

    // The alarm retry fails again; its expired deadline must move to a future retry.
    const retryAt = due + 1;
    const next = await runInDurableObject(stub, async (instance, state) => {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(retryAt);
      try {
        await instance.alarm();
      } finally {
        clock.mockRestore();
      }
      return {
        due: await state.storage.get<number>('summaryDueAt'),
        alarm: await state.storage.getAlarm(),
      };
    });
    expect(next.due).toBe(retryAt + SUMMARY_RETRY_MS);
    expect(next.alarm).toBe(retryAt + SUMMARY_RETRY_MS);
  });

  it('removes the title from both stores and never revives a deleted index entry', async () => {
    const principal = personal(`summary-title-scrub-${crypto.randomUUID()}`);
    const fixture = await hosted(principal, 'Secret title');
    const tenantStub = getTenantStub(testEnv, { type: 'user', id: principal.userID });
    const stub = getSessionSyncDOStub(testEnv, {
      tenant: principal.tenant,
      sessionID: fixture.sessionID,
    });

    // A normal delete scrubs the session row and never returns the title.
    expect(
      await stub.deleteHostedSession({
        sessionID: fixture.sessionID,
        request: { version: 1, principal },
      })
    ).toMatchObject({ ok: true, value: { session: { deleted: true, title: null } } });
    await runInDurableObject(stub, (_instance, state) => {
      expect(drizzle(state.storage).select().from(session).get()?.title_override).toBeNull();
    });
    expect(await tenantStub.lookupSession({ sessionID: fixture.sessionID })).toEqual({
      ok: true,
      value: null,
    });

    // The index keeps the title-free tombstone. That row is the durable record which stops a
    // delayed live delivery, whose snapshot predates the delete, from recreating an entry.
    await runInDurableObject(tenantStub, (_instance, state) => {
      expect(
        drizzle(state.storage)
          .select()
          .from(createdSessions)
          .where(eq(createdSessions.session_id, fixture.sessionID))
          .get()
      ).toMatchObject({ title: null, deleted_at: expect.any(Number) });
    });

    // A titled live summary delivered after the delete cannot revive the entry.
    expect(
      await tenantStub.upsertSessionSummary({
        principal,
        sessionID: fixture.sessionID,
        summary: summaryFields('Secret title', Date.now(), null),
      })
    ).toMatchObject({ ok: true });
    expect(await tenantStub.lookupSession({ sessionID: fixture.sessionID })).toEqual({
      ok: true,
      value: null,
    });
    await runInDurableObject(tenantStub, (_instance, state) => {
      expect(
        drizzle(state.storage)
          .select()
          .from(createdSessions)
          .where(eq(createdSessions.session_id, fixture.sessionID))
          .get()
      ).toMatchObject({ title: null, deleted_at: expect.any(Number) });
    });

    // A repeated delete must not insert a second hidden index row.
    expect(
      await stub.deleteHostedSession({
        sessionID: fixture.sessionID,
        request: { version: 1, principal },
      })
    ).toMatchObject({ ok: true, value: { session: { deleted: true, title: null } } });
    await runInDurableObject(tenantStub, (_instance, state) => {
      expect(
        drizzle(state.storage)
          .select()
          .from(createdSessions)
          .where(eq(createdSessions.session_id, fixture.sessionID))
          .all()
      ).toHaveLength(1);
    });

    // A tombstoned index row also carries no title.
    const kept = await hosted(principal, 'Kept title');
    const keptStub = getSessionSyncDOStub(testEnv, {
      tenant: principal.tenant,
      sessionID: kept.sessionID,
    });
    await failTenantRelease(keptStub);
    expect(
      await keptStub.deleteHostedSession({
        sessionID: kept.sessionID,
        request: { version: 1, principal },
      })
    ).toMatchObject({ ok: false, error: { code: 'tenant_unavailable' } });
    await runInDurableObject(tenantStub, (_instance, state) => {
      const row = drizzle(state.storage)
        .select()
        .from(createdSessions)
        .where(eq(createdSessions.session_id, kept.sessionID))
        .get();
      expect(row).toMatchObject({ title: null, deleted_at: expect.any(Number) });
    });
    await runInDurableObject(keptStub, (_instance, state) => {
      expect(drizzle(state.storage).select().from(session).get()?.title_override).toBeNull();
    });
  });
});

describe('coalesced activity delivery', () => {
  it('publishes the final coalesced activity through the alarm', async () => {
    const principal = personal(`summary-final-${crypto.randomUUID()}`);
    const fixture = await hosted(principal, 'Activity task');
    const stub = getSessionSyncDOStub(testEnv, {
      tenant: principal.tenant,
      sessionID: fixture.sessionID,
    });
    const tenantStub = getTenantStub(testEnv, { type: 'user', id: principal.userID });
    const sourceID = crypto.randomUUID();
    await stub.register(
      { principal, sessionID: fixture.sessionID, request: { version: 1, sourceID } },
      { allocationID: ALLOCATION, producerEpoch: 1 }
    );
    // The source binding above published an activity summary, so advance past its window.
    const firstAt = Date.now() + SUMMARY_ACTIVITY_MS;
    const first = await runInDurableObject(stub, async instance => {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(firstAt);
      try {
        return await instance.applyBatch(
          {
            principal,
            sessionID: fixture.sessionID,
            body: JSON.stringify(
              batch(sourceID, 0, 1, [{ op: 'put', kind: 'message', id: 'm', value: 'one' }])
            ),
          },
          { allocationID: ALLOCATION, producerEpoch: 1 }
        );
      } finally {
        clock.mockRestore();
      }
    });
    if (!first.ok) throw new Error(first.error.code);
    // The next batch lands inside the coalescing window, so only the alarm publishes it.
    const secondAt = firstAt + 5_000;
    await runInDurableObject(stub, async instance => {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(secondAt);
      try {
        const second = await instance.applyBatch(
          {
            principal,
            sessionID: fixture.sessionID,
            body: JSON.stringify(
              batch(sourceID, 1, 2, [{ op: 'put', kind: 'message', id: 'm2', value: 'two' }])
            ),
          },
          { allocationID: ALLOCATION, producerEpoch: 1 }
        );
        if (!second.ok) throw new Error(second.error.code);
      } finally {
        clock.mockRestore();
      }
    });
    expect(await tenantStub.lookupSession({ sessionID: fixture.sessionID })).toMatchObject({
      ok: true,
      value: { lastActivityAt: first.value.committedAt },
    });
    await runInDurableObject(stub, async instance => {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(secondAt + 31_000);
      try {
        await instance.alarm();
      } finally {
        clock.mockRestore();
      }
    });
    expect(await tenantStub.lookupSession({ sessionID: fixture.sessionID })).toMatchObject({
      ok: true,
      value: { lastActivityAt: secondAt },
    });
  });

  it('caches the armed alarm across activity batches and re-reads it after the alarm', async () => {
    const principal = personal(`summary-alarm-cache-${crypto.randomUUID()}`);
    const sessionID = newSessionID();
    const sourceID = crypto.randomUUID();
    const stub = getSessionSyncDOStub(testEnv, { tenant: principal.tenant, sessionID });
    await runInDurableObject(stub, async (instance, state) => {
      expect(
        await instance.register({ principal, sessionID, request: { version: 1, sourceID } })
      ).toMatchObject({ ok: true, value: { created: true } });
      const base = Date.now() + 120_000;
      const clock = vi.spyOn(Date, 'now').mockReturnValue(base);
      try {
        const getAlarm = vi.spyOn(state.storage, 'getAlarm');
        const setAlarm = vi.spyOn(state.storage, 'setAlarm');
        const apply = (after: number, through: number, id: string) =>
          instance.applyBatch({
            principal,
            sessionID,
            body: JSON.stringify(
              batch(sourceID, after, through, [{ op: 'put', kind: 'message', id, value: id }])
            ),
          });

        expect(await apply(0, 1, 'm1')).toMatchObject({ ok: true });
        expect(getAlarm).not.toHaveBeenCalled();
        expect(setAlarm).toHaveBeenCalledTimes(1);
        expect(setAlarm).toHaveBeenCalledWith(base + SUMMARY_RETRY_MS);

        const deferred = base + SUMMARY_ACTIVITY_MS;
        expect(await apply(1, 2, 'm2')).toMatchObject({ ok: true });
        expect(getAlarm).not.toHaveBeenCalled();
        expect(setAlarm).toHaveBeenCalledTimes(2);
        expect(setAlarm).toHaveBeenCalledWith(deferred);

        getAlarm.mockClear();
        setAlarm.mockClear();
        expect(await apply(2, 3, 'm3')).toMatchObject({ ok: true });
        expect(getAlarm).not.toHaveBeenCalled();
        expect(setAlarm).not.toHaveBeenCalled();

        clock.mockReturnValue(deferred);
        await instance.alarm();
        expect(getAlarm).toHaveBeenCalled();

        getAlarm.mockClear();
        setAlarm.mockClear();
        clock.mockReturnValue(deferred + 1);
        expect(await apply(3, 4, 'm4')).toMatchObject({ ok: true });
        expect(getAlarm).not.toHaveBeenCalled();
      } finally {
        clock.mockRestore();
      }
    });
  });

  it('returns before a background activity summary and queues forced summaries behind it', async () => {
    const principal = personal(`summary-deferred-${crypto.randomUUID()}`);
    const sessionID = newSessionID();
    const sourceID = crypto.randomUUID();
    const stub = getSessionSyncDOStub(testEnv, { tenant: principal.tenant, sessionID });
    const tenantStub = getTenantStub(testEnv, { type: 'user', id: principal.userID });
    expect(
      await stub.register({ principal, sessionID, request: { version: 1, sourceID } })
    ).toMatchObject({ ok: true, value: { created: true } });

    const result = await runInDurableObject(stub, async (instance, state) => {
      const summaries: { title: string | null; deletedAt: number | null }[] = [];
      const firstStarted = Promise.withResolvers<void>();
      const firstRelease = Promise.withResolvers<void>();
      let gate: { started: () => void; release: Promise<void> } | undefined = {
        started: () => firstStarted.resolve(),
        release: firstRelease.promise,
      };
      const syncStarted = Promise.withResolvers<void>();
      const syncRelease = Promise.withResolvers<void>();
      const forcedAtPublish = Promise.withResolvers<void>();
      let summaryWaits = 0;
      let trackingSummaryWait = false;
      const publish = instance as unknown as {
        publishSummary(
          meta: Meta,
          status: SessionStatus | null,
          options?: { force?: boolean; deletedAt?: number | null }
        ): Promise<boolean>;
      };
      const originalPublish = publish.publishSummary.bind(instance);
      const publishSpy = vi
        .spyOn(publish, 'publishSummary')
        .mockImplementation((meta, status, options) => {
          const tracking = options?.force !== true;
          if (options?.force === true) forcedAtPublish.resolve();
          if (tracking) trackingSummaryWait = true;
          const result = originalPublish(meta, status, options);
          if (tracking) {
            void result.finally(() => {
              trackingSummaryWait = false;
            });
          }
          return result;
        });
      let syncSchedules = 0;
      const sweep = instance as unknown as { scheduleSweep(): Promise<void> };
      const originalSweep = sweep.scheduleSweep.bind(instance);
      const sweepSpy = vi.spyOn(sweep, 'scheduleSweep').mockImplementation(() => {
        syncSchedules++;
        return originalSweep();
      });
      installTenantStubOverrides(instance, {
        upsertSessionSummary: async (input, forward) => {
          summaries.push(
            (
              input as {
                summary: { title: string | null; deletedAt: number | null };
              }
            ).summary
          );
          const current = gate;
          if (current) {
            gate = undefined;
            current.started();
            await current.release;
          }
          return forward();
        },
      });
      const originalWaitUntil = state.waitUntil.bind(state);
      state.waitUntil = promise => {
        if (trackingSummaryWait) summaryWaits++;
        originalWaitUntil(promise);
      };
      try {
        const activity = await instance.applyBatch({
          principal,
          sessionID,
          body: JSON.stringify(
            batch(sourceID, 0, 1, [{ op: 'put', kind: 'message', id: 'm1', value: 'one' }])
          ),
        });
        await firstStarted.promise;
        const beforeForced = { activity, summaryWaits, summaries: summaries.length };

        const forced = instance.applyBatch({
          principal,
          sessionID,
          body: JSON.stringify(
            batch(sourceID, 1, 2, [
              {
                op: 'put',
                kind: 'session',
                id: sessionID,
                value: { title: 'Forced title' },
              },
            ])
          ),
        });
        await forcedAtPublish.promise;
        await Promise.resolve();
        const whileForcedBlocked = { summaries: summaries.length };
        firstRelease.resolve();
        const forcedResult = await forced;
        const afterForced = {
          titles: summaries.map(summary => summary.title),
          deletedAt: summaries[1]?.deletedAt,
        };

        gate = { started: () => syncStarted.resolve(), release: syncRelease.promise };
        const summaryWaitsBeforeSync = summaryWaits;
        syncSchedules = 0;
        const sync = instance.applyBatch({
          principal,
          sessionID,
          body: JSON.stringify(
            batch(sourceID, 2, 3, [
              {
                op: 'put',
                kind: 'session',
                id: sessionID,
                value: { title: 'Synchronous title' },
              },
            ])
          ),
        });
        await syncStarted.promise;
        const syncWaited = summaryWaits - summaryWaitsBeforeSync;
        const syncScheduledWhileBlocked = syncSchedules;
        syncRelease.resolve();
        const syncResult = await sync;
        return {
          beforeForced,
          whileForcedBlocked,
          forcedResult,
          afterForced,
          syncWaited,
          syncScheduledWhileBlocked,
          syncSchedules,
          syncResult,
        };
      } finally {
        publishSpy.mockRestore();
        sweepSpy.mockRestore();
        firstRelease.resolve();
        syncRelease.resolve();
        state.waitUntil = originalWaitUntil;
      }
    });
    expect(result.beforeForced.activity).toMatchObject({ ok: true });
    expect(result.beforeForced.summaryWaits).toBe(1);
    expect(result.beforeForced.summaries).toBe(1);
    expect(result.whileForcedBlocked).toEqual({ summaries: 1 });
    expect(result.forcedResult).toMatchObject({ ok: true });
    expect(result.afterForced.titles[1]).toBe('Forced title');
    expect(result.afterForced.deletedAt).toBeNull();
    expect(result.syncWaited).toBe(0);
    expect(result.syncScheduledWhileBlocked).toBe(0);
    expect(result.syncSchedules).toBe(1);
    expect(result.syncResult).toMatchObject({ ok: true });
    expect(await tenantStub.lookupSession({ sessionID })).toMatchObject({
      ok: true,
      value: { title: 'Synchronous title' },
    });
  });

  it('delivers the deletion tombstone only after an in-flight activity summary', async () => {
    const principal = personal(`summary-deleted-${crypto.randomUUID()}`);
    const fixture = await hosted(principal, 'Deleted title');
    const stub = getSessionSyncDOStub(testEnv, {
      tenant: principal.tenant,
      sessionID: fixture.sessionID,
    });
    const tenantStub = getTenantStub(testEnv, { type: 'user', id: principal.userID });
    const sourceID = crypto.randomUUID();
    const producer = { allocationID: ALLOCATION, producerEpoch: 1 };
    await stub.register(
      { principal, sessionID: fixture.sessionID, request: { version: 1, sourceID } },
      producer
    );

    const result = await runInDurableObject(stub, async (instance, state) => {
      const summaries: { title: string | null; deletedAt: number | null }[] = [];
      const firstStarted = Promise.withResolvers<void>();
      const firstRelease = Promise.withResolvers<void>();
      let gate: { started: () => void; release: Promise<void> } | undefined = {
        started: () => firstStarted.resolve(),
        release: firstRelease.promise,
      };
      installTenantStubOverrides(instance, {
        upsertSessionSummary: async (input, forward) => {
          summaries.push(
            (
              input as {
                summary: { title: string | null; deletedAt: number | null };
              }
            ).summary
          );
          const current = gate;
          if (current) {
            gate = undefined;
            current.started();
            await current.release;
          }
          return forward();
        },
      });
      const originalWaitUntil = state.waitUntil.bind(state);
      state.waitUntil = promise => originalWaitUntil(promise);
      const deletedAtPublish = Promise.withResolvers<void>();
      const publish = instance as unknown as {
        publishSummary(
          meta: Meta,
          status: SessionStatus | null,
          options?: { force?: boolean; deletedAt?: number | null }
        ): Promise<boolean>;
      };
      const originalPublish = publish.publishSummary.bind(instance);
      const publishSpy = vi
        .spyOn(publish, 'publishSummary')
        .mockImplementation((meta, status, options) => {
          const result = originalPublish(meta, status, options);
          if (options?.deletedAt !== undefined && options.deletedAt !== null)
            deletedAtPublish.resolve();
          return result;
        });
      try {
        // The source binding published an activity summary during register; advance past its window.
        const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + SUMMARY_ACTIVITY_MS);
        const activity = await instance
          .applyBatch(
            {
              principal,
              sessionID: fixture.sessionID,
              body: JSON.stringify(
                batch(sourceID, 0, 1, [{ op: 'put', kind: 'message', id: 'm1', value: 'one' }])
              ),
            },
            producer
          )
          .finally(() => clock.mockRestore());
        await firstStarted.promise;
        let deletionSettled = false;
        const deletion = instance
          .deleteHostedSession({
            sessionID: fixture.sessionID,
            request: { version: 1, principal },
          })
          .then(value => {
            deletionSettled = true;
            return value;
          });
        await deletedAtPublish.promise;
        await Promise.resolve();
        const beforeRelease = {
          activity,
          deletionSettled,
          deleted: summaries.map(summary => summary.deletedAt !== null),
        };
        firstRelease.resolve();
        const deleted = await deletion;
        return {
          beforeRelease,
          deleted,
          summaries,
        };
      } finally {
        publishSpy.mockRestore();
        firstRelease.resolve();
        state.waitUntil = originalWaitUntil;
      }
    });
    expect(result.beforeRelease.activity).toMatchObject({ ok: true });
    expect(result.beforeRelease).toEqual({
      activity: result.beforeRelease.activity,
      deletionSettled: false,
      deleted: [false],
    });
    expect(result.deleted).toMatchObject({ ok: true, value: { session: { deleted: true } } });
    expect(result.summaries[0]).toMatchObject({ deletedAt: null });
    expect(result.summaries.at(-1)).toMatchObject({ title: null, deletedAt: expect.any(Number) });
    expect(await tenantStub.lookupSession({ sessionID: fixture.sessionID })).toEqual({
      ok: true,
      value: null,
    });
  });

  it('persists the retry deadline before returning and recovers after a reset', async () => {
    const principal = personal(`summary-reset-${crypto.randomUUID()}`);
    const sessionID = newSessionID();
    const sourceID = crypto.randomUUID();
    const stub = getSessionSyncDOStub(testEnv, { tenant: principal.tenant, sessionID });
    const tenantStub = getTenantStub(testEnv, { type: 'user', id: principal.userID });
    await stub.register({ principal, sessionID, request: { version: 1, sourceID } });

    const base = Date.now() + 120_000;
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    try {
      const outcome = await runInDurableObject(stub, async (instance, state) => {
        let hold = true;
        installTenantStubOverrides(instance, {
          upsertSessionSummary: async (_input, forward) => {
            if (hold) {
              hold = false;
              entered.resolve();
              await release.promise;
            }
            return forward();
          },
        });
        const clock = vi.spyOn(Date, 'now').mockReturnValue(base);
        try {
          const result = await instance.applyBatch({
            principal,
            sessionID,
            body: JSON.stringify(
              batch(sourceID, 0, 1, [{ op: 'put', kind: 'message', id: 'm', value: 'one' }])
            ),
          });
          return {
            result,
            due: await state.storage.get<number>('summaryDueAt'),
            alarm: await state.storage.getAlarm(),
          };
        } finally {
          clock.mockRestore();
        }
      });
      expect(outcome.result).toMatchObject({ ok: true });
      await entered.promise;
      // The due time and wakeup are stored before the 200 response, while the tenant RPC hangs.
      expect(outcome.due).toBe(base + SUMMARY_RETRY_MS);
      expect(outcome.alarm).toBe(base + SUMMARY_RETRY_MS);
      const due = outcome.due;
      if (due === undefined) throw new Error('Expected a persisted summary deadline');

      // Simulate eviction: a fresh instance reads the stored deadline and its alarm delivers it.
      await runInDurableObject(stub, async (_instance, state) => {
        const initialize = vi.spyOn(state, 'blockConcurrencyWhile');
        let restored: SessionSyncDO;
        try {
          restored = new SessionSyncDO(state, testEnv);
          const initialization = initialize.mock.results.at(-1);
          if (initialization?.type !== 'return')
            throw new Error('Constructor initialization was not captured');
          await initialization.value;
        } finally {
          initialize.mockRestore();
        }
        const clock = vi.spyOn(Date, 'now').mockReturnValue(due + 1);
        try {
          await restored.alarm();
        } finally {
          clock.mockRestore();
        }
      });
      expect(await tenantStub.lookupSession({ sessionID })).toMatchObject({
        ok: true,
        value: { lastActivityAt: base },
      });
      expect(
        await runInDurableObject(stub, (_instance, state) => state.storage.get('summaryDueAt'))
      ).toBeUndefined();
    } finally {
      release.resolve();
    }
  });

  it('orders a forced title update after an in-flight activity summary at the same millisecond', async () => {
    const principal = personal(`summary-order-${crypto.randomUUID()}`);
    const fixture = await hosted(principal, 'Initial title');
    const stub = getSessionSyncDOStub(testEnv, {
      tenant: principal.tenant,
      sessionID: fixture.sessionID,
    });
    const tenantStub = getTenantStub(testEnv, { type: 'user', id: principal.userID });
    const sourceID = crypto.randomUUID();
    const producer = { allocationID: ALLOCATION, producerEpoch: 1 };
    await stub.register(
      { principal, sessionID: fixture.sessionID, request: { version: 1, sourceID } },
      producer
    );
    // Drain the binding refresh behind a forced update before observing tenant delivery order.
    expect(
      await stub.updateHostedMetadata({
        sessionID: fixture.sessionID,
        request: { version: 1, principal, title: 'Anchor title' },
      })
    ).toMatchObject({ ok: true });

    const base = Date.now() + 120_000;
    const summaryTitle = (input: unknown): string | null => {
      if (typeof input !== 'object' || input === null || !('summary' in input)) return null;
      const summary = input.summary;
      if (typeof summary !== 'object' || summary === null || !('title' in summary)) return null;
      return typeof summary.title === 'string' ? summary.title : null;
    };
    const outcome = await runInDurableObject(stub, async (instance, state) => {
      const titles: (string | null)[] = [];
      installTenantStubOverrides(instance, {
        upsertSessionSummary: async (input, forward) => {
          titles.push(summaryTitle(input));
          return forward();
        },
      });

      const putEntered = Promise.withResolvers<void>();
      const putRelease = Promise.withResolvers<void>();
      let held = false;
      const originalPut = state.storage.put.bind(state.storage) as (
        ...args: unknown[]
      ) => Promise<unknown>;
      const putSpy = vi.spyOn(state.storage, 'put').mockImplementation(((...args: unknown[]) => {
        if (args[0] === 'summaryDueAt' && !held) {
          held = true;
          putEntered.resolve();
          return putRelease.promise.then(() => originalPut(...args));
        }
        return originalPut(...args);
      }) as typeof state.storage.put);

      const serial = instance as unknown as {
        summarySerial<T>(task: () => Promise<T>): Promise<T>;
      };
      const originalSerial = serial.summarySerial.bind(instance);
      const forcedEnqueued = Promise.withResolvers<void>();
      let waitingForForced = false;
      const serialSpy = vi
        .spyOn(serial, 'summarySerial')
        .mockImplementation(<T>(task: () => Promise<T>): Promise<T> => {
          if (waitingForForced) forcedEnqueued.resolve();
          return originalSerial(task);
        });

      const clock = vi.spyOn(Date, 'now').mockReturnValue(base);
      try {
        const activity = instance.applyBatch(
          {
            principal,
            sessionID: fixture.sessionID,
            body: JSON.stringify(
              batch(sourceID, 0, 1, [{ op: 'put', kind: 'message', id: 'm', value: 'one' }])
            ),
          },
          producer
        );
        await putEntered.promise;
        waitingForForced = true;
        const forced = instance.updateHostedMetadata({
          sessionID: fixture.sessionID,
          request: { version: 1, principal, title: 'New title' },
        });
        await forcedEnqueued.promise;
        putRelease.resolve();
        const [activityResult, forcedResult] = await Promise.all([activity, forced]);
        return {
          activityResult,
          forcedResult,
          titles,
          due: await state.storage.get('summaryDueAt'),
        };
      } finally {
        putRelease.resolve();
        serialSpy.mockRestore();
        putSpy.mockRestore();
        clock.mockRestore();
      }
    });
    expect(outcome.activityResult).toMatchObject({ ok: true });
    expect(outcome.forcedResult).toMatchObject({ ok: true });
    expect(outcome.titles).toEqual(['Anchor title', 'New title']);
    expect(outcome.due).toBeUndefined();
    expect(await tenantStub.lookupSession({ sessionID: fixture.sessionID })).toMatchObject({
      ok: true,
      value: { title: 'New title' },
    });
  });

  it('keeps a newer deferred intent when an earlier summary pauses while persisting its deadline', async () => {
    const principal = personal(`summary-intent-${crypto.randomUUID()}`);
    const sessionID = newSessionID();
    const sourceID = crypto.randomUUID();
    const stub = getSessionSyncDOStub(testEnv, { tenant: principal.tenant, sessionID });
    const tenantStub = getTenantStub(testEnv, { type: 'user', id: principal.userID });
    await stub.register({ principal, sessionID, request: { version: 1, sourceID } });

    const base = Date.now() + 120_000;
    const secondAt = base + 5_000;
    const outcome = await runInDurableObject(stub, async (instance, state) => {
      const waited: Promise<unknown>[] = [];
      const originalWaitUntil = state.waitUntil.bind(state);
      state.waitUntil = promise => {
        waited.push(promise);
        originalWaitUntil(promise);
      };
      const putEntered = Promise.withResolvers<void>();
      const putRelease = Promise.withResolvers<void>();
      let held = false;
      const originalPut = state.storage.put.bind(state.storage) as (
        ...args: unknown[]
      ) => Promise<unknown>;
      const putSpy = vi.spyOn(state.storage, 'put').mockImplementation(((...args: unknown[]) => {
        if (args[0] === 'summaryDueAt' && !held) {
          held = true;
          putEntered.resolve();
          return putRelease.promise.then(() => originalPut(...args));
        }
        return originalPut(...args);
      }) as typeof state.storage.put);
      const clock = vi.spyOn(Date, 'now').mockReturnValue(base);
      try {
        const first = instance.applyBatch({
          principal,
          sessionID,
          body: JSON.stringify(
            batch(sourceID, 0, 1, [{ op: 'put', kind: 'message', id: 'm1', value: 'one' }])
          ),
        });
        await putEntered.promise;
        clock.mockReturnValue(secondAt);
        const second = await instance.applyBatch({
          principal,
          sessionID,
          body: JSON.stringify(
            batch(sourceID, 1, 2, [{ op: 'put', kind: 'message', id: 'm2', value: 'two' }])
          ),
        });
        putRelease.resolve();
        const firstResult = await first;
        await Promise.all(waited);
        return {
          firstResult,
          secondResult: second,
          due: await state.storage.get<number>('summaryDueAt'),
        };
      } finally {
        putRelease.resolve();
        putSpy.mockRestore();
        clock.mockRestore();
        state.waitUntil = originalWaitUntil;
      }
    });
    expect(outcome.firstResult).toMatchObject({ ok: true });
    expect(outcome.secondResult).toMatchObject({ ok: true });
    // The older successful delivery must not clear the deadline recorded for the newer intent.
    expect(outcome.due).toBeDefined();

    await runInDurableObject(stub, async instance => {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(secondAt + SUMMARY_RETRY_MS + 1);
      try {
        await instance.alarm();
      } finally {
        clock.mockRestore();
      }
    });
    expect(await tenantStub.lookupSession({ sessionID })).toMatchObject({
      ok: true,
      value: { lastActivityAt: secondAt },
    });
    expect(
      await runInDurableObject(stub, (_instance, state) => state.storage.get('summaryDueAt'))
    ).toBeUndefined();
  });

  it('runs scheduleSweep once when deferSummary already armed the alarm', async () => {
    const principal = personal(`summary-sweep-${crypto.randomUUID()}`);
    const sessionID = newSessionID();
    const sourceID = crypto.randomUUID();
    const stub = getSessionSyncDOStub(testEnv, { tenant: principal.tenant, sessionID });
    await runInDurableObject(stub, async (instance, state) => {
      expect(
        await instance.register({ principal, sessionID, request: { version: 1, sourceID } })
      ).toMatchObject({ ok: true, value: { created: true } });
      const waited: Promise<unknown>[] = [];
      const originalWaitUntil = state.waitUntil.bind(state);
      state.waitUntil = promise => {
        waited.push(promise);
        originalWaitUntil(promise);
      };
      const base = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(base);
      const scheduleSweep = vi.spyOn(
        instance as unknown as { scheduleSweep(): Promise<void> },
        'scheduleSweep'
      );
      try {
        const firstBody = JSON.stringify(
          batch(sourceID, 0, 1, [{ op: 'put', kind: 'message', id: 'm1', value: 'one' }])
        );
        expect(await instance.applyBatch({ principal, sessionID, body: firstBody })).toMatchObject({
          ok: true,
        });
        await Promise.all(waited);

        scheduleSweep.mockClear();
        clock.mockReturnValue(base + 5_000);
        expect(
          await instance.applyBatch({
            principal,
            sessionID,
            body: JSON.stringify(
              batch(sourceID, 1, 2, [{ op: 'put', kind: 'message', id: 'm2', value: 'two' }])
            ),
          })
        ).toMatchObject({ ok: true });
        expect(scheduleSweep).toHaveBeenCalledTimes(1);

        clock.mockReturnValue(base + 6_000);
        expect(
          await instance.applyBatch({
            principal,
            sessionID,
            body: JSON.stringify(
              batch(sourceID, 2, 3, [{ op: 'put', kind: 'message', id: 'm3', value: 'three' }])
            ),
          })
        ).toMatchObject({ ok: true });
        expect(scheduleSweep).toHaveBeenCalledTimes(2);

        expect(await instance.applyBatch({ principal, sessionID, body: firstBody })).toMatchObject({
          ok: true,
        });
        expect(scheduleSweep).toHaveBeenCalledTimes(3);
      } finally {
        scheduleSweep.mockRestore();
        clock.mockRestore();
        state.waitUntil = originalWaitUntil;
      }
    });
  });
});

describe('summary publication on session mutations', () => {
  async function indexRow(principal: Principal, sessionID: string) {
    return runInDurableObject(
      getTenantStub(testEnv, { type: 'user', id: principal.userID }),
      (_instance, state) =>
        drizzle(state.storage)
          .select()
          .from(createdSessions)
          .where(eq(createdSessions.session_id, sessionID))
          .get()
    );
  }

  async function captureSummaryWrites(
    stub: ReturnType<typeof getSessionSyncDOStub>,
    options: { failTracking?: number } = {}
  ) {
    const writes: unknown[] = [];
    let failTracking = options.failTracking ?? 0;
    await runInDurableObject(stub, instance => {
      installTenantStubOverrides(instance, {
        trackCreatedSession: (_input, forward) => {
          if (failTracking > 0) {
            failTracking--;
            return Promise.resolve({
              ok: false as const,
              error: { code: 'tenant_unavailable', message: 'Synthetic tracking failure' },
            });
          }
          return forward();
        },
        upsertSessionSummary: (input, forward) => {
          writes.push(input);
          return forward();
        },
      });
    });
    return writes;
  }

  const producer = { allocationID: ALLOCATION, producerEpoch: 1 };

  it('publishes a lease advance refresh and skips idempotent replays', async () => {
    const principal = personal(`summary-lease-${crypto.randomUUID()}`);
    const fixture = await hosted(principal, 'Lease task');
    const stub = getSessionSyncDOStub(testEnv, {
      tenant: principal.tenant,
      sessionID: fixture.sessionID,
    });
    const writes = await captureSummaryWrites(stub);
    const transition = {
      version: 1 as const,
      principal,
      expectedEpoch: 1,
      transitionId: crypto.randomUUID(),
      nextAllocationID: 'alloc-next',
    };
    const at = Date.now() + 10_000;
    const advanced = await runInDurableObject(stub, async instance => {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(at);
      try {
        return await instance.advanceProducerLease({
          sessionID: fixture.sessionID,
          request: transition,
        });
      } finally {
        clock.mockRestore();
      }
    });
    expect(advanced).toMatchObject({
      ok: true,
      value: { producerEpoch: 2, allocationID: 'alloc-next' },
    });
    expect(await indexRow(principal, fixture.sessionID)).toMatchObject({
      updated_at: at,
      last_activity_at: at,
    });
    expect(writes).toHaveLength(1);

    const replay = await runInDurableObject(stub, async instance => {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(at + SUMMARY_ACTIVITY_MS + 1_000);
      try {
        return await instance.advanceProducerLease({
          sessionID: fixture.sessionID,
          request: transition,
        });
      } finally {
        clock.mockRestore();
      }
    });
    expect(replay).toMatchObject({
      ok: true,
      value: { producerEpoch: 2, allocationID: 'alloc-next' },
    });
    expect(writes).toHaveLength(1);
    expect(
      await runInDurableObject(stub, (_instance, state) => state.storage.get('summaryDueAt'))
    ).toBeUndefined();
  });

  it('coalesces lease advance activity and delivers the final state through the alarm', async () => {
    const principal = personal(`summary-lease-coalesce-${crypto.randomUUID()}`);
    const fixture = await hosted(principal, 'Coalesced lease task');
    const stub = getSessionSyncDOStub(testEnv, {
      tenant: principal.tenant,
      sessionID: fixture.sessionID,
    });
    const writes = await captureSummaryWrites(stub);
    const base = Date.now();
    const advance = (expectedEpoch: number, nextAllocationID: string, at: number) =>
      runInDurableObject(stub, async instance => {
        const clock = vi.spyOn(Date, 'now').mockReturnValue(at);
        try {
          return await instance.advanceProducerLease({
            sessionID: fixture.sessionID,
            request: {
              version: 1,
              principal,
              expectedEpoch,
              transitionId: crypto.randomUUID(),
              nextAllocationID,
            },
          });
        } finally {
          clock.mockRestore();
        }
      });

    expect(await advance(1, 'alloc-coalesce-a', base)).toMatchObject({ ok: true });
    const secondAt = base + 5_000;
    expect(await advance(2, 'alloc-coalesce-b', secondAt)).toMatchObject({ ok: true });
    expect(await indexRow(principal, fixture.sessionID)).toMatchObject({
      updated_at: base,
      last_activity_at: base,
    });
    expect(writes).toHaveLength(1);
    const due = await runInDurableObject(stub, (_instance, state) =>
      state.storage.get<number>('summaryDueAt')
    );
    if (due === undefined) throw new Error('Expected a recorded summary due time');
    expect(due).toBe(secondAt + SUMMARY_ACTIVITY_MS);

    await runInDurableObject(stub, async instance => {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(due);
      try {
        await instance.alarm();
      } finally {
        clock.mockRestore();
      }
    });
    expect(await indexRow(principal, fixture.sessionID)).toMatchObject({
      updated_at: secondAt,
      last_activity_at: secondAt,
    });
    expect(writes).toHaveLength(2);
  });

  it('publishes a committed blob refresh and skips idempotent replays', async () => {
    const principal = personal(`summary-blob-${crypto.randomUUID()}`);
    const fixture = await hosted(principal, 'Blob task');
    const stub = getSessionSyncDOStub(testEnv, {
      tenant: principal.tenant,
      sessionID: fixture.sessionID,
    });
    const bytes = new TextEncoder().encode('summary blob');
    const blob = { hash: await sha256(bytes), bytes: bytes.byteLength };
    const begun = await stub.beginBlob({ principal, sessionID: fixture.sessionID, blob }, producer);
    if (!begun.ok || begun.value.status !== 'upload') throw new Error('Expected an upload');
    const attempt = begun.value.attempt;
    await testEnv.SESSION_SYNC_R2.put(begun.value.key, bytes, { sha256: blob.hash });
    const writes = await captureSummaryWrites(stub);
    const at = Date.now() + 5_000;
    const committed = await runInDurableObject(stub, async (instance, state) => {
      const waited: Promise<unknown>[] = [];
      const originalWaitUntil = state.waitUntil.bind(state);
      state.waitUntil = promise => {
        waited.push(promise);
      };
      const clock = vi.spyOn(Date, 'now').mockReturnValue(at);
      try {
        const result = await instance.commitBlob(
          { principal, sessionID: fixture.sessionID, blob, attempt },
          producer
        );
        await Promise.all(waited);
        return result;
      } finally {
        state.waitUntil = originalWaitUntil;
        clock.mockRestore();
      }
    });
    expect(committed).toMatchObject({ ok: true, value: { created: true } });
    expect(await indexRow(principal, fixture.sessionID)).toMatchObject({
      updated_at: at,
      last_activity_at: at,
    });
    expect(writes).toHaveLength(1);

    const replay = await runInDurableObject(stub, async (instance, state) => {
      const waited: Promise<unknown>[] = [];
      const originalWaitUntil = state.waitUntil.bind(state);
      state.waitUntil = promise => {
        waited.push(promise);
      };
      const clock = vi.spyOn(Date, 'now').mockReturnValue(at + SUMMARY_ACTIVITY_MS + 1_000);
      try {
        const result = await instance.commitBlob(
          { principal, sessionID: fixture.sessionID, blob, attempt },
          producer
        );
        await Promise.all(waited);
        return result;
      } finally {
        state.waitUntil = originalWaitUntil;
        clock.mockRestore();
      }
    });
    expect(replay).toMatchObject({ ok: true, value: { created: false } });
    expect(writes).toHaveLength(1);
    expect(
      await runInDurableObject(stub, (_instance, state) => state.storage.get('summaryDueAt'))
    ).toBeUndefined();
  });

  it('publishes a source-ID binding refresh and skips idempotent replays', async () => {
    const principal = personal(`summary-bind-${crypto.randomUUID()}`);
    const fixture = await hosted(principal, 'Binding task');
    const stub = getSessionSyncDOStub(testEnv, {
      tenant: principal.tenant,
      sessionID: fixture.sessionID,
    });
    const writes = await captureSummaryWrites(stub);
    const sourceID = crypto.randomUUID();
    const at = Date.now() + 10_000;
    const bound = await runInDurableObject(stub, async instance => {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(at);
      try {
        return await instance.register(
          {
            principal,
            sessionID: fixture.sessionID,
            request: { version: 1, sourceID },
          },
          producer
        );
      } finally {
        clock.mockRestore();
      }
    });
    expect(bound).toMatchObject({ ok: true, value: { created: false } });
    expect(await indexRow(principal, fixture.sessionID)).toMatchObject({
      updated_at: at,
      last_activity_at: at,
    });
    expect(writes).toHaveLength(1);

    const replay = await runInDurableObject(stub, async instance => {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(at + SUMMARY_ACTIVITY_MS + 1_000);
      try {
        return await instance.register(
          {
            principal,
            sessionID: fixture.sessionID,
            request: { version: 1, sourceID },
          },
          producer
        );
      } finally {
        clock.mockRestore();
      }
    });
    expect(replay).toMatchObject({ ok: true, value: { created: false } });
    expect(writes).toHaveLength(1);
    expect(
      await runInDurableObject(stub, (_instance, state) => state.storage.get('summaryDueAt'))
    ).toBeUndefined();
  });

  it('publishes a committed source binding when tracking fails before a retry', async () => {
    const principal = personal(`summary-bind-retry-${crypto.randomUUID()}`);
    const fixture = await hosted(principal, 'Bind retry task');
    const stub = getSessionSyncDOStub(testEnv, {
      tenant: principal.tenant,
      sessionID: fixture.sessionID,
    });
    const writes = await captureSummaryWrites(stub, { failTracking: 1 });
    const sourceID = crypto.randomUUID();
    const at = Date.now() + 10_000;
    const failed = await runInDurableObject(stub, async instance => {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(at);
      try {
        return await instance.register(
          {
            principal,
            sessionID: fixture.sessionID,
            request: { version: 1, sourceID },
          },
          producer
        );
      } finally {
        clock.mockRestore();
      }
    });
    expect(failed).toMatchObject({ ok: false, error: { code: 'tenant_unavailable' } });
    expect(await indexRow(principal, fixture.sessionID)).toMatchObject({
      updated_at: at,
      last_activity_at: at,
    });
    expect(writes).toHaveLength(1);

    const retried = await runInDurableObject(stub, async instance => {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(at + 1_000);
      try {
        return await instance.register(
          {
            principal,
            sessionID: fixture.sessionID,
            request: { version: 1, sourceID },
          },
          producer
        );
      } finally {
        clock.mockRestore();
      }
    });
    expect(retried).toMatchObject({ ok: true, value: { created: false } });
    expect(writes).toHaveLength(1);
    expect(await indexRow(principal, fixture.sessionID)).toMatchObject({
      updated_at: at,
      last_activity_at: at,
    });
  });
});

describe('deletion index recovery', () => {
  async function indexRow(principal: Principal, sessionID: string) {
    return runInDurableObject(
      getTenantStub(testEnv, { type: 'user', id: principal.userID }),
      (_instance, state) =>
        drizzle(state.storage)
          .select()
          .from(createdSessions)
          .where(eq(createdSessions.session_id, sessionID))
          .get()
    );
  }

  async function tenantSessions(tenant: Tenant) {
    return runInDurableObject(getTenantStub(testEnv, tenant), (_instance, state) =>
      drizzle(state.storage).select().from(usage).where(eq(usage.id, 1)).get()
    );
  }

  /** Commits the SQLite tombstone without its index write, like a crash between the two. */
  async function tombstoneWithoutIndex(principal: Principal, sessionID: string) {
    const stub = getSessionSyncDOStub(testEnv, { tenant: principal.tenant, sessionID });
    await runInDurableObject(stub, (_instance, state) => {
      const db = drizzle(state.storage);
      const meta = sessionOps.load(db);
      if (!meta) throw new Error('Expected a stored session');
      state.storage.transactionSync(() =>
        eraseOps.tombstone(db, principal, sessionID, Date.now(), 'hosted')
      );
    });
    return stub;
  }

  async function failTenantSummary(stub: ReturnType<typeof getSessionSyncDOStub>) {
    await runInDurableObject(stub, instance => {
      installTenantStubOverrides(instance, {
        upsertSessionSummary: async () => ({
          ok: false,
          error: { code: 'tenant_unavailable', message: 'Synthetic index failure' },
        }),
      });
    });
  }

  it.each(['the alarm', 'an idempotent delete retry'] as const)(
    'repairs a crash-committed tombstone through %s before releasing quota',
    async recovery => {
      const principal = personal(`summary-recover-${crypto.randomUUID()}`);
      const fixture = await hosted(principal, 'Recovered title');
      const stub = await tombstoneWithoutIndex(principal, fixture.sessionID);
      const tenantStub = getTenantStub(testEnv, { type: 'user', id: principal.userID });

      // Premise: the session is tombstoned, its admission is still held, and the creator index
      // still shows a live titled row because no summary write happened.
      await runInDurableObject(stub, (_instance, state) => {
        const row = drizzle(state.storage).select().from(session).get();
        expect(row?.deleted_at).not.toBeNull();
        expect(row?.tenant_lease).toBeGreaterThanOrEqual(0);
      });
      expect((await indexRow(principal, fixture.sessionID))?.title).toBe('Recovered title');
      expect(await tenantSessions(principal.tenant)).toMatchObject({ sessions: 1 });

      if (recovery === 'the alarm') {
        await runInDurableObject(stub, async instance => {
          await instance.alarm();
        });
      } else {
        expect(
          await stub.deleteHostedSession({
            sessionID: fixture.sessionID,
            request: { version: 1, principal },
          })
        ).toMatchObject({ ok: true, value: { session: { deleted: true } } });
      }

      expect(await indexRow(principal, fixture.sessionID)).toMatchObject({
        title: null,
        deleted_at: expect.any(Number),
      });
      expect(await tenantSessions(principal.tenant)).toMatchObject({ sessions: 0 });
      await runInDurableObject(stub, (_instance, state) => {
        expect(drizzle(state.storage).select().from(session).get()?.tenant_lease).toBe(-1);
      });

      // A delayed live delivery still cannot restore the title or un-delete the index row.
      expect(
        await tenantStub.upsertSessionSummary({
          principal,
          sessionID: fixture.sessionID,
          summary: summaryFields('Recovered title', Date.now(), null),
        })
      ).toMatchObject({ ok: true });
      expect(await tenantStub.lookupSession({ sessionID: fixture.sessionID })).toEqual({
        ok: true,
        value: null,
      });
      expect(await indexRow(principal, fixture.sessionID)).toMatchObject({
        title: null,
        deleted_at: expect.any(Number),
      });
    }
  );

  it('fails the delete and keeps the lease when the creator-index write fails', async () => {
    const principal = personal(`summary-index-fail-${crypto.randomUUID()}`);
    const hostedFixture = await hosted(principal, 'Hosted fail title');
    const localFixture = await local(principal);
    const hostedStub = getSessionSyncDOStub(testEnv, {
      tenant: principal.tenant,
      sessionID: hostedFixture.sessionID,
    });
    const localStub = getSessionSyncDOStub(testEnv, {
      tenant: principal.tenant,
      sessionID: localFixture.sessionID,
    });
    await failTenantSummary(hostedStub);
    await failTenantSummary(localStub);
    expect(await tenantSessions(principal.tenant)).toMatchObject({ sessions: 2 });

    expect(
      await hostedStub.deleteHostedSession({
        sessionID: hostedFixture.sessionID,
        request: { version: 1, principal },
      })
    ).toMatchObject({ ok: false, error: { code: 'tenant_unavailable' } });
    expect(
      await localStub.deleteSession({ principal, sessionID: localFixture.sessionID })
    ).toMatchObject({ ok: false, error: { code: 'tenant_unavailable' } });

    // No success response without the index write, and both admissions stay held for the retry.
    for (const [stub, sessionID] of [
      [hostedStub, hostedFixture.sessionID],
      [localStub, localFixture.sessionID],
    ] as const) {
      await runInDurableObject(stub, (_instance, state) => {
        const row = drizzle(state.storage).select().from(session).get();
        expect(row?.session_id).toBe(sessionID);
        expect(row?.deleted_at).not.toBeNull();
        expect(row?.tenant_lease).toBeGreaterThanOrEqual(0);
      });
    }
    expect(await tenantSessions(principal.tenant)).toMatchObject({ sessions: 2 });
  });

  /** Stops a delete right after its tombstone commit: no index push and no finish sweep. */
  async function stopAfterTombstone(
    stub: ReturnType<typeof getSessionSyncDOStub>,
    run: (instance: SessionSyncDO) => Promise<unknown>
  ): Promise<unknown> {
    return runInDurableObject(stub, async instance => {
      const exposed = instance as unknown as {
        pushSummaryNow: (meta: unknown) => Promise<void>;
        finishDeletion: () => Promise<unknown>;
      };
      const pushSummaryNow = exposed.pushSummaryNow;
      const finishDeletion = exposed.finishDeletion;
      exposed.pushSummaryNow = async () => {};
      exposed.finishDeletion = async () => ({
        ok: false,
        error: { code: 'tenant_unavailable', message: 'Synthetic stop before the sweep' },
      });
      try {
        return await run(instance);
      } finally {
        exposed.pushSummaryNow = pushSummaryNow;
        exposed.finishDeletion = finishDeletion;
      }
    });
  }

  it.each(['the hosted delete step', 'eraseForUser'] as const)(
    'arms a recovery alarm before a quiet hosted tombstone commits (%s)',
    async entry => {
      const principal = personal(`summary-quiet-${crypto.randomUUID()}`);
      const fixture = await hosted(principal, 'Quiet title');
      const stub = getSessionSyncDOStub(testEnv, {
        tenant: principal.tenant,
        sessionID: fixture.sessionID,
      });

      // A quiet hosted_explicit session has no alarm to wake it before the delete: the
      // registration alarm has already fired and nothing else scheduled one.
      await runInDurableObject(stub, (_instance, state) => state.storage.deleteAlarm());
      expect(
        await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm())
      ).toBeNull();

      // The delete stops after its SQLite tombstone commits and before the finish sweep.
      expect(
        await stopAfterTombstone(stub, instance =>
          entry === 'the hosted delete step'
            ? instance.deleteHostedSession({
                sessionID: fixture.sessionID,
                request: { version: 1, principal },
              })
            : instance.eraseForUser({ principal, sessionID: fixture.sessionID })
        )
      ).toMatchObject({ ok: false, error: { code: 'tenant_unavailable' } });

      // The recovery alarm is armed; the index still shows the title and the quota is held.
      expect(
        await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm())
      ).not.toBeNull();
      expect(await indexRow(principal, fixture.sessionID)).toMatchObject({ title: 'Quiet title' });
      expect(await tenantSessions(principal.tenant)).toMatchObject({ sessions: 1 });

      // The armed alarm finishes the deletion without a caller retry.
      await runInDurableObject(stub, async instance => {
        await instance.alarm();
      });

      expect(await indexRow(principal, fixture.sessionID)).toMatchObject({
        title: null,
        deleted_at: expect.any(Number),
      });
      expect(await tenantSessions(principal.tenant)).toMatchObject({ sessions: 0 });
    }
  );

  it('does not arm or tombstone for a refused delete, and a spare alarm is harmless', async () => {
    const organizationID = crypto.randomUUID();
    const owner = member(`quiet-owner-${crypto.randomUUID()}`, organizationID);
    const other = member(`quiet-other-${crypto.randomUUID()}`, organizationID);
    const fixture = await hosted(owner, 'Guarded title');
    const stub = getSessionSyncDOStub(testEnv, {
      tenant: owner.tenant,
      sessionID: fixture.sessionID,
    });

    // The registration alarm has already fired and nothing else scheduled one.
    await runInDurableObject(stub, (_instance, state) => state.storage.deleteAlarm());
    expect(
      await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm())
    ).toBeNull();
    // A non-owner is refused before any recovery work.
    expect(
      await stub.deleteHostedSession({
        sessionID: fixture.sessionID,
        request: { version: 1, principal: other },
      })
    ).toMatchObject({ ok: false, error: { code: 'creator_mismatch' } });
    // A journal entry that does not match the binding is refused the same way.
    expect(
      await stub.deleteHostedSession({
        sessionID: fixture.sessionID,
        request: {
          version: 1,
          principal: owner,
          cleanup: { mode: 'authorized_journal', cloudAgentSessionId: 'cloud-other' },
        },
      })
    ).toMatchObject({ ok: false, error: { code: 'source_conflict' } });
    expect(
      await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm())
    ).toBeNull();

    // An alarm that fires while the session is live only runs the normal maintenance work.
    await runInDurableObject(stub, async (instance, state) => {
      await state.storage.setAlarm(Date.now() + 1_000);
      await instance.alarm();
    });
    expect(
      await runInDurableObject(
        stub,
        (_instance, state) => drizzle(state.storage).select().from(session).get()?.deleted_at
      )
    ).toBeNull();
    expect(
      await getTenantStub(testEnv, { type: 'user', id: owner.userID }).lookupSession({
        sessionID: fixture.sessionID,
      })
    ).toMatchObject({ ok: true, value: { title: 'Guarded title' } });
    expect(await tenantSessions(owner.tenant)).toMatchObject({ sessions: 1 });
  });
});
