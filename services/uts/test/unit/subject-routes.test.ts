import { randomUUID } from 'node:crypto';
import {
  AuthorityHoldCancelAnswerSchema,
  KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE,
  KILO_MOBILE_CLIENT_ID,
  SubjectOperationAnswerSchema,
  UTS_ACCOUNT_IMPORT_CONTINUITY_PATH,
  UTS_ACCOUNT_IMPORT_SCOPE,
  UTS_ACCOUNT_IMPORT_PATH,
  UTS_SELECTED_ORGANIZATION_GRANTS_CURRENT_SCOPE,
  UTS_SELECTED_ORGANIZATION_MCP_CURRENT_PATH,
  UTS_SELECTED_ORGANIZATION_MOBILE_CURRENT_PATH,
  UTS_SUBJECT_OPERATIONS,
  UTS_UNCONFIRMED_MAILBOX_PATH,
} from '@kilocode/uts-contracts';
import { describe, expect, it, vi } from 'vitest';
import { IdentityStoreError } from '../../src/db/client';
import type { FeedEntry } from '../../src/revocation/entries';
import type { FeedPublish } from '../../src/revocation/publish';
import type { SubjectDeps } from '../../src/subjects/operations';
import { type InternalDeps, handleInternalRequest } from '../../src/subjects/routes';
import type { ServiceTokenVerifier } from '../../src/subjects/service-tokens';
import { parseTraceContext, runWithTraceContext } from '../../src/trace';
import type {
  OperationRow,
  CredentialRemovalInput,
  CredentialResetInput,
  MembershipRemovalInput,
  SubjectStore,
  SyncRow,
  WorkosRelinkInput,
} from '../../src/subjects/store';

/**
 * The `/internal/` routes (src/subjects/routes.ts) over a stub store, a stub feed publisher and a
 * stub STS token check: the admission order, every typed outcome and its status, and the
 * fail-closed answers while no verifier or no store exists.
 */

const ISSUER = 'http://localhost:8800';
const T0 = 1_800_000_000_000;
const TRACE_A = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
const TRACE_B = '00-11111111111111111111111111111111-2222222222222222-01';
const TRACE_ID_A = '4bf92f3577b34da6a3ce929d0e0e4736';
const TRACE_ID_B = '11111111111111111111111111111111';
const STATE_A = 'vendor=alpha';
const STATE_B = 'vendor=beta';

/** The bearer a test sends: `<workload> <scope>`; the stub check reads it back. */
const tokens: ServiceTokenVerifier = async (authorization, scope) => {
  if (authorization === null) return { status: 'missing' };
  const [workload, granted] = authorization.replace(/^Bearer /, '').split(' ');
  if (granted === undefined) return { status: 'invalid' };
  if (granted !== scope) return { status: 'insufficient_scope' };
  return { status: 'verified', workload };
};

const entry: FeedEntry = {
  kind: 'subject',
  id: 'user-1',
  revokedBefore: T0,
  revokedAt: T0,
  expiresAt: T0 + 70 * 60_000,
};

type Stub = {
  operation?: OperationRow | Error;
  publish?: 'published' | 'unpublished';
  credentialRemoval?: SyncRow;
  credentialReset?: SyncRow | Error;
  workosRelink?: SyncRow;
  membershipRemoval?: SyncRow | Error;
  import?: Error;
  mirror?: { outcome: 'imported'; feedEntries: FeedEntry[] };
};

function deps(stub: Stub = {}): InternalDeps & {
  published: FeedEntry[][];
  removals: CredentialRemovalInput[];
  resets: CredentialResetInput[];
  relinks: WorkosRelinkInput[];
  memberships: MembershipRemovalInput[];
} {
  const published: FeedEntry[][] = [];
  const removals: CredentialRemovalInput[] = [];
  const resets: CredentialResetInput[] = [];
  const relinks: WorkosRelinkInput[] = [];
  const memberships: MembershipRemovalInput[] = [];
  const applyOperation = async () => {
    if (stub.operation instanceof Error) throw stub.operation;
    return stub.operation ?? { outcome: 'applied', feedEntries: [entry] };
  };
  const store: SubjectStore = {
    applyOperation,
    async applyOperations(inputs) {
      const rows: OperationRow[] = [];
      for (const _input of inputs) rows.push(await applyOperation());
      return rows;
    },
    async importAccount() {
      if (stub.import instanceof Error) throw stub.import;
      return { outcome: 'imported' };
    },
    async reconcileWebAccount() {
      if (stub.mirror) return stub.mirror;
      throw new Error('Unexpected Web reconcile');
    },
    async syncPrimaryEmail() {
      return { outcome: 'retry_later', error: 'email_taken' };
    },
    async syncCredentialRemoval(input) {
      removals.push(input);
      return stub.credentialRemoval ?? { outcome: 'applied', feedEntries: [entry] };
    },
    async syncCredentialReset(input) {
      resets.push(input);
      if (stub.credentialReset instanceof Error) throw stub.credentialReset;
      return stub.credentialReset ?? { outcome: 'applied', feedEntries: [entry] };
    },
    async syncWorkosRelink(input) {
      relinks.push(input);
      return stub.workosRelink ?? { outcome: 'applied', feedEntries: [entry] };
    },
    async syncMembershipRemoval(input) {
      memberships.push(input);
      if (stub.membershipRemoval instanceof Error) throw stub.membershipRemoval;
      return stub.membershipRemoval ?? { outcome: 'applied', feedEntries: [entry] };
    },
    async authorityHold({ request }) {
      return {
        outcome: 'prepared',
        intent_id: request.intent_id,
        batch_digest: 'a'.repeat(64),
        applied_count: 0,
      };
    },
    async cancelHold({ request }) {
      return { outcome: 'canceled', intent_id: request.intent_id, subject: request.subject };
    },
  };
  const publish: FeedPublish = async entries => {
    published.push([...entries]);
    return stub.publish ?? 'published';
  };
  const subjects: SubjectDeps = {
    environment: 'development',
    rpId: 'localhost',
    subjects: work => work(store),
    publish,
  };
  return {
    bulkRequested: false,
    serviceTokens: tokens,
    subjects,
    importSubjects: subjects,
    published,
    removals,
    resets,
    relinks,
    memberships,
  };
}

function post(
  path: string,
  body: unknown,
  bearer: string | null,
  extraHeaders: Record<string, string> = {}
) {
  return new Request(`${ISSUER}${path}`, {
    method: 'POST',
    headers: {
      ...(bearer === null ? {} : { Authorization: `Bearer ${bearer}` }),
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  });
}

function operationBody(overrides: Record<string, unknown> = {}) {
  return {
    operation_id: randomUUID(),
    subject: 'user-1',
    reason: 'access_block',
    actor: 'admin:staff-1',
    source_version: 3,
    ...overrides,
  };
}

const REVOKE = 'web uts:subjects.revoke';

async function call(request: Request, routeDeps: InternalDeps) {
  const response = await handleInternalRequest(request, new URL(request.url).pathname, routeDeps);
  if (response === null) throw new Error('not an internal route');
  return {
    status: response.status,
    retryAfter: response.headers.get('Retry-After'),
    body: await response.json(),
  };
}

function tracedCall(request: Request, routeDeps: InternalDeps) {
  return runWithTraceContext(parseTraceContext(request.headers), () => call(request, routeDeps));
}

function captureErrorLogs(): { logs: Record<string, unknown>[]; raw: string[] } {
  const logs: Record<string, unknown>[] = [];
  const raw: string[] = [];
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    for (const arg of args) {
      if (typeof arg !== 'string') continue;
      raw.push(arg);
      logs.push(JSON.parse(arg) as Record<string, unknown>);
    }
  });
  return { logs, raw };
}

it('only reads receiver continuity for a scoped Web workload without caller-supplied registration', async () => {
  const path = UTS_ACCOUNT_IMPORT_CONTINUITY_PATH;
  const read = vi.fn(async () => ({ openai: { status: 'unattested' as const } }));
  const routeDeps = { ...deps(), subjects: null, readImportContinuity: read };
  expect((await call(post(path, {}, null), routeDeps)).status).toBe(401);
  expect((await call(post(path, {}, REVOKE), routeDeps)).status).toBe(403);
  expect((await call(post(path, {}, `other ${UTS_ACCOUNT_IMPORT_SCOPE}`), routeDeps)).status).toBe(
    403
  );
  const web = `web ${UTS_ACCOUNT_IMPORT_SCOPE}`;
  expect(
    (await call(post(path, { provider: 'openai', clientId: 'caller-choice' }, web), routeDeps))
      .status
  ).toBe(400);
  expect(read).not.toHaveBeenCalled();
  const response = await handleInternalRequest(post(path, {}, web), path, routeDeps);
  expect(response?.headers.get('Cache-Control')).toBe('no-store');
  expect(await response?.json()).toEqual({ openai: { status: 'unattested' } });
  expect(read).toHaveBeenCalledTimes(1);
});

describe('Web authority holds', () => {
  it('admits only the Web authority scope and rejects mixed subjects or noncontiguous versions', async () => {
    const path = '/internal/authority/hold/prepare';
    const bearer = 'web uts:authority.sync';
    const body = {
      intent_id: randomUUID(),
      subject: 'user-1',
      predecessor_version: 2,
      mutation_digest: 'b'.repeat(64),
      effects: [{ kind: 'revoke', body: operationBody() }],
    };
    expect((await call(post(path, body, REVOKE), deps())).status).toBe(403);
    expect((await call(post(path, body, 'o11y uts:authority.sync'), deps())).status).toBe(403);
    expect((await call(post(path, { ...body, subject: 'unrelated' }, bearer), deps())).status).toBe(
      400
    );
    expect(
      (await call(post(path, { ...body, predecessor_version: 1 }, bearer), deps())).status
    ).toBe(400);
    expect((await call(post(path, body, bearer), deps())).body).toMatchObject({
      outcome: 'prepared',
      intent_id: body.intent_id,
    });
  });

  it('routes Web’s cancel of an unprepared intent, which answered 404 before', async () => {
    const path = '/internal/authority/hold/cancel';
    const bearer = 'web uts:authority.sync';
    const body = { intent_id: randomUUID(), subject: 'user-1' };
    expect((await call(post(path, body, REVOKE), deps())).status).toBe(403);
    const withDigest = { ...body, batch_digest: 'a'.repeat(64) };
    expect((await call(post(path, withDigest, bearer), deps())).status).toBe(400);
    const answer = await call(post(path, body, bearer), deps());
    expect(answer.status).toBe(200);
    expect(AuthorityHoldCancelAnswerSchema.parse(answer.body)).toEqual({
      outcome: 'canceled',
      ...body,
    });
  });

  it('refuses a valid body padded past the internal cap without parsing it', async () => {
    const path = '/internal/authority/hold/cancel';
    const body = { intent_id: randomUUID(), subject: 'user-1' };
    const padded = new Request(`${ISSUER}${path}`, {
      method: 'POST',
      headers: { Authorization: 'Bearer web uts:authority.sync' },
      body: `${JSON.stringify(body)}${' '.repeat(300 * 1024)}`,
    });
    expect((await call(padded, deps())).status).toBe(400);
    expect((await call(post(path, body, 'web uts:authority.sync'), deps())).status).toBe(200);
  });
});
describe('admission', () => {
  it('leaves other paths to the next handler and takes POST only', async () => {
    const request = post('/internal/subjects/unknown', {}, REVOKE);
    expect(await handleInternalRequest(request, '/internal/subjects/unknown', deps())).toBeNull();
    const get = new Request(`${ISSUER}/internal/subjects/revoke`);
    expect((await call(get, deps())).status).toBe(405);
  });

  it('answers 503 with Retry-After on every route while the STS check cannot run, and writes nothing', async () => {
    const unavailable: ServiceTokenVerifier = async () => ({
      status: 'unavailable',
      retryAfterSeconds: 60,
    });
    const routeDeps = { ...deps(), serviceTokens: unavailable };
    for (const path of [
      ...Object.keys(UTS_SUBJECT_OPERATIONS).map(name => `/internal/subjects/${name}`),
      '/internal/accounts/import',
      '/internal/authority/email',
    ]) {
      const answer = await call(post(path, operationBody(), REVOKE), routeDeps);
      expect({ path, ...answer }).toEqual({
        path,
        status: 503,
        retryAfter: '60',
        body: { error: 'temporarily_unavailable' },
      });
    }
    expect(routeDeps.published).toEqual([]);
  });

  it('refuses a missing or invalid token, a scope of another route and another workload', async () => {
    const path = '/internal/subjects/end-browser-sessions';
    const body = operationBody({ reason: 'sign_out', actor: 'user:user-1' });
    for (const [bearer, challenge] of [
      [null, 'Bearer realm="uts"'],
      ['web', 'Bearer realm="uts", error="invalid_token"'],
    ] as const) {
      const response = await handleInternalRequest(post(path, body, bearer), path, deps());
      expect(response?.status).toBe(401);
      expect(response?.headers.get('WWW-Authenticate')).toBe(challenge);
    }
    expect((await call(post(path, body, REVOKE), deps())).status).toBe(403);
    expect((await call(post(path, body, 'o11y uts:browser-sessions.end'), deps())).status).toBe(
      403
    );
    expect((await call(post(path, body, 'web uts:browser-sessions.end'), deps())).status).toBe(200);
  });

  it('lets the web workload end browser sessions for a user sign out, its outbox reasons and a mailbox move only', async () => {
    const path = '/internal/subjects/end-browser-sessions';
    const scope = 'web uts:browser-sessions.end';
    for (const allowed of [
      operationBody({ reason: 'sign_out', actor: 'user:user-1' }),
      operationBody({ reason: 'apple_consent_revoked', actor: 'system:apple-notification' }),
      operationBody({ reason: 'workos_relink', actor: 'admin:staff-1' }),
      operationBody({ reason: 'staff_signout', actor: 'admin:staff-1' }),
      operationBody({ reason: 'scim_mailbox_move', actor: 'system:scim-mailbox-move' }),
    ]) {
      expect({
        reason: allowed.reason,
        ...(await call(post(path, allowed, scope), deps())),
      }).toMatchObject({ reason: allowed.reason, status: 200 });
    }
    for (const refused of [
      operationBody({ reason: 'scim_mailbox_move', actor: 'system:scim' }),
      operationBody({ reason: 'scim_mailbox_move', actor: 'admin:staff-1' }),
      operationBody({ reason: 'staff_signout', actor: 'user:user-1' }),
      operationBody({ reason: 'staff_signout', actor: 'system:web' }),
      operationBody({ reason: 'sign_out', actor: 'user:user-2' }),
      operationBody({ reason: 'sign_out', actor: 'admin:staff-1' }),
      operationBody({ reason: 'sign_out', actor: 'system:web' }),
    ]) {
      const routeDeps = deps();
      const answer = await call(post(path, refused, scope), routeDeps);
      expect({ reason: refused.reason, status: answer.status, body: answer.body }).toEqual({
        reason: refused.reason,
        status: 409,
        body: { outcome: 'refused', error: 'reason_not_allowed' },
      });
      expect(routeDeps.published).toEqual([]);
    }
    // An empty administrator id never reaches the guard: the actor shape rejects it first.
    const emptyAdmin = deps();
    expect(
      (
        await call(
          post(path, operationBody({ reason: 'staff_signout', actor: 'admin:' }), scope),
          emptyAdmin
        )
      ).status
    ).toBe(400);
    expect(emptyAdmin.published).toEqual([]);
  });

  it('answers a refused workload with a bare 403 and logs the scope and the workload', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const refused: ServiceTokenVerifier = async () => ({
        status: 'workload_refused',
        workload: 'cloud-agent',
      });
      const routeDeps = { ...deps(), serviceTokens: refused };
      const request = post('/internal/subjects/revoke', operationBody(), REVOKE);
      const response = await handleInternalRequest(request, '/internal/subjects/revoke', routeDeps);
      if (response === null) throw new Error('not an internal route');
      expect(response.status).toBe(403);
      expect(response.headers.get('WWW-Authenticate')).toBe(
        'Bearer realm="uts", error="insufficient_scope"'
      );

      expect(await response.json()).toEqual({ error: 'insufficient_scope' });
      expect(routeDeps.published).toEqual([]);
      expect(warn.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([
        {
          event: 'uts.internal.workload_refused',
          scope: 'uts:subjects.revoke',
          workload: 'cloud-agent',
        },
      ]);
    } finally {
      warn.mockRestore();
    }
  });

  it('answers 503 while the identity store is not bound', async () => {
    const answer = await call(post('/internal/subjects/revoke', operationBody(), REVOKE), {
      serviceTokens: tokens,
      bulkRequested: false,
      subjects: null,
    });
    expect(answer).toMatchObject({ status: 503, retryAfter: '60' });
  });
});

describe('subject operation outcomes', () => {
  it('answers 200 only once a vouching feed object took the entries', async () => {
    const body = operationBody();
    const routeDeps = deps();
    const answer = await call(post('/internal/subjects/revoke', body, REVOKE), routeDeps);
    expect(answer).toEqual({
      status: 200,
      retryAfter: null,
      body: { outcome: 'applied', operation_id: body.operation_id },
    });
    expect(SubjectOperationAnswerSchema.parse(answer.body)).toBeTruthy();
    expect(routeDeps.published).toEqual([[entry]]);
    const unvouched = await call(
      post('/internal/subjects/revoke', body, REVOKE),
      deps({ publish: 'unpublished' })
    );
    expect(unvouched).toMatchObject({ status: 503, retryAfter: '2' });
  });

  it('maps unblock_too_soon to a retryable 409, and a deleted account to a final one', async () => {
    const body = operationBody({ reason: 'access_unblock' });
    const early = await call(
      post('/internal/subjects/unblock', body, REVOKE),
      deps({ operation: { outcome: 'retry_later', retryAfterSeconds: 37 } })
    );
    expect(early).toEqual({
      status: 409,
      retryAfter: '37',
      body: { outcome: 'retry_later', error: 'unblock_too_soon', operation_id: body.operation_id },
    });
    const deleted = await call(
      post('/internal/subjects/unblock', body, REVOKE),
      deps({ operation: { outcome: 'refused', error: 'account_deleted' } })
    );
    expect(deleted).toEqual({
      status: 409,
      retryAfter: null,
      body: { outcome: 'refused', error: 'account_deleted' },
    });
  });

  it('refuses a reason of another operation with 409 and a malformed body with 400', async () => {
    const routeDeps = deps();
    const wrongReason = await call(
      post('/internal/subjects/unblock', operationBody({ reason: 'access_block' }), REVOKE),
      routeDeps
    );
    expect(wrongReason).toEqual({
      status: 409,
      retryAfter: null,
      body: { outcome: 'refused', error: 'reason_not_allowed' },
    });
    for (const bad of [
      operationBody({ actor: 'user:has space' }),
      operationBody({ actor: 'system:UPPER' }),
      operationBody({ source_version: 2 ** 53 }),
      operationBody({ source_version: -1 }),
      operationBody({ operation_id: 'not-a-uuid' }),
      operationBody({ extra: true }),
    ]) {
      expect((await call(post('/internal/subjects/revoke', bad, REVOKE), routeDeps)).status).toBe(
        400
      );
    }
    expect(routeDeps.published).toEqual([]);
  });

  it('asks for a retry on a retryable store failure and answers 400 for a reused operation id', async () => {
    const retryable = new IdentityStoreError('retryable', {
      sqlState: '57014',
      constraint: undefined,
      table: undefined,
      systemCode: undefined,
    });
    const reused = new IdentityStoreError('permanent', {
      sqlState: '22023',
      constraint: undefined,
      table: undefined,
      systemCode: undefined,
    });
    const path = '/internal/subjects/revoke';
    expect(
      await call(post(path, operationBody(), REVOKE), deps({ operation: retryable }))
    ).toMatchObject({ status: 503, retryAfter: '2' });
    expect(
      (await call(post(path, operationBody(), REVOKE), deps({ operation: reused }))).status
    ).toBe(400);
  });

  it('includes traceId in store_failed logs for traced requests while preserving responses', async () => {
    const { logs, raw } = captureErrorLogs();
    try {
      const retryable = new IdentityStoreError('retryable', {
        sqlState: '57014',
        constraint: undefined,
        table: undefined,
        systemCode: undefined,
      });
      const reused = new IdentityStoreError('permanent', {
        sqlState: '22023',
        constraint: undefined,
        table: undefined,
        systemCode: undefined,
      });
      const path = '/internal/subjects/revoke';
      const headers = { traceparent: TRACE_A, tracestate: STATE_A };
      const first = await tracedCall(
        post(path, operationBody(), REVOKE, headers),
        deps({ operation: retryable })
      );
      expect(first).toMatchObject({ status: 503, retryAfter: '2' });
      const second = await tracedCall(
        post(path, operationBody(), REVOKE, headers),
        deps({ operation: reused })
      );
      expect(second.status).toBe(400);
      expect(logs).toHaveLength(2);
      expect(logs[0]).toMatchObject({
        event: 'uts.subjects.store_failed',
        statement: 'subjects.revoke',
        failure: 'retryable',
        sqlState: '57014',
        traceId: TRACE_ID_A,
      });
      expect(logs[1]).toMatchObject({
        event: 'uts.subjects.store_failed',
        statement: 'subjects.revoke',
        failure: 'permanent',
        sqlState: '22023',
        traceId: TRACE_ID_A,
      });
      for (const line of raw) {
        expect(line).not.toContain(TRACE_A);
        expect(line).not.toContain(STATE_A);
        expect(line).not.toContain('identity store retryable failure');
        expect(line).not.toContain('identity store permanent failure');
      }
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('omits traceId from store_failed logs when untraced or traceparent is malformed', async () => {
    const { logs } = captureErrorLogs();
    try {
      const retryable = new IdentityStoreError('retryable', {
        sqlState: '57014',
        constraint: undefined,
        table: undefined,
        systemCode: undefined,
      });
      const path = '/internal/subjects/revoke';
      const untraced = await call(
        post(path, operationBody(), REVOKE),
        deps({ operation: retryable })
      );
      expect(untraced.status).toBe(503);
      const malformed = await tracedCall(
        post(path, operationBody(), REVOKE, {
          traceparent: 'not-a-traceparent',
          tracestate: STATE_A,
        }),
        deps({ operation: retryable })
      );
      expect(malformed.status).toBe(503);
      expect(logs).toHaveLength(2);
      for (const log of logs) {
        expect(log.event).toBe('uts.subjects.store_failed');
        expect('traceId' in log).toBe(false);
      }
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('isolates traceId values across concurrent subject requests', async () => {
    const { logs } = captureErrorLogs();
    try {
      let release!: () => void;
      const barrier = new Promise<void>(resolve => {
        release = resolve;
      });
      const errorA = new IdentityStoreError('retryable', {
        sqlState: '57014',
        constraint: undefined,
        table: undefined,
        systemCode: undefined,
      });
      const errorB = new IdentityStoreError('permanent', {
        sqlState: '22023',
        constraint: undefined,
        table: undefined,
        systemCode: undefined,
      });
      const delayed = (routeDeps: InternalDeps): InternalDeps => {
        const subjects = routeDeps.subjects;
        if (subjects === null) throw new Error('subject deps missing');
        return {
          ...routeDeps,
          subjects: {
            ...subjects,
            subjects: function <Result>(work: (store: SubjectStore) => Promise<Result>) {
              return barrier.then(() => subjects.subjects(work));
            },
          },
        };
      };
      const path = '/internal/subjects/revoke';
      const pending = [
        tracedCall(
          post(path, operationBody(), REVOKE, {
            traceparent: TRACE_A,
            tracestate: STATE_A,
          }),
          delayed(deps({ operation: errorA }))
        ),
        tracedCall(
          post(path, operationBody(), REVOKE, {
            traceparent: TRACE_B,
            tracestate: STATE_B,
          }),
          delayed(deps({ operation: errorB }))
        ),
      ];
      release();
      const [answerA, answerB] = await Promise.all(pending);
      expect(answerA.status).toBe(503);
      expect(answerB.status).toBe(400);
      expect(logs).toHaveLength(2);
      const byTrace = new Map(logs.map(log => [log.traceId, log]));
      expect(byTrace.get(TRACE_ID_A)).toMatchObject({
        event: 'uts.subjects.store_failed',
        failure: 'retryable',
        sqlState: '57014',
      });
      expect(byTrace.get(TRACE_ID_B)).toMatchObject({
        event: 'uts.subjects.store_failed',
        failure: 'permanent',
        sqlState: '22023',
      });
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe('credential removal authority', () => {
  const path = '/internal/authority/credential-removal';
  const bearer = 'web uts:authority.sync';
  const body = {
    operation_id: randomUUID(),
    subject: 'web-account',
    actor: 'user:web-account',
    source_version: 8,
    credential: { kind: 'identity', provider: 'linkedin', provider_subject: 'legacy-subject' },
    assurance: { kind: 'not_attested' },
  };

  it('requires Web authority and a strict exact-target payload before writing', async () => {
    const routeDeps = deps();
    expect((await call(post(path, body, null), routeDeps)).status).toBe(401);
    expect((await call(post(path, body, REVOKE), routeDeps)).status).toBe(403);
    expect((await call(post(path, body, 'o11y uts:authority.sync'), routeDeps)).status).toBe(403);
    for (const invalid of [
      { ...body, assurance: undefined },
      { ...body, assurance: { kind: 'confirmed_downgrade', proof_class: 'passkey' } },
      { ...body, subject: `uts_${'a'.repeat(26)}` },
      { ...body, source_version: Number.MAX_SAFE_INTEGER + 1 },
      { ...body, credential: { ...body.credential, credential_id: 'a'.repeat(32) } },
      { ...body, credential: { kind: 'passkey', credential_id: 'invalid=' } },
      {
        ...body,
        credential: { kind: 'identity', provider: 'linkedin', email: 'user@example.com' },
      },
    ]) {
      expect((await call(post(path, invalid, bearer), routeDeps)).status).toBe(400);
    }
    expect(routeDeps.removals).toEqual([]);
    expect(await call(post(path, body, bearer), routeDeps)).toMatchObject({
      status: 200,
      body: { outcome: 'applied', operation_id: body.operation_id },
    });
    expect(routeDeps.removals).toEqual([
      { environment: 'development', workload: 'web', request: body },
    ]);
    expect(routeDeps.published).toEqual([[entry]]);
  });

  it('publishes containment before returning a terminal recovery refusal', async () => {
    const credentialRemoval = {
      outcome: 'refused',
      error: 'credential_recovery_required',
      feedEntries: [entry],
    } satisfies SyncRow;
    const routeDeps = deps({ credentialRemoval });
    expect(await call(post(path, body, bearer), routeDeps)).toEqual({
      status: 409,
      retryAfter: null,
      body: {
        outcome: 'refused',
        error: 'credential_recovery_required',
        operation_id: body.operation_id,
      },
    });
    expect(routeDeps.published).toEqual([[entry]]);
    expect(
      await call(post(path, body, bearer), deps({ credentialRemoval, publish: 'unpublished' }))
    ).toMatchObject({ status: 503, retryAfter: '2' });
  });
});

describe('credential reset authority', () => {
  const path = '/internal/authority/credential-reset';
  const bearer = 'web uts:authority.sync';
  const body = {
    operation_id: randomUUID(),
    subject: 'web-account',
    actor: 'system:account-recovery',
    source_version: 9,
    primary_email: 'user@example.com',
  };

  it('requires Web authority and a strict mailbox-only payload before writing', async () => {
    const routeDeps = deps();
    expect((await call(post(path, body, null), routeDeps)).status).toBe(401);
    expect((await call(post(path, body, REVOKE), routeDeps)).status).toBe(403);
    expect((await call(post(path, body, 'o11y uts:authority.sync'), routeDeps)).status).toBe(403);
    for (const invalid of [
      { ...body, primary_email: undefined },
      { ...body, primary_email: 'User@example.com' },
      { ...body, subject: `uts_${'a'.repeat(26)}` },
      { ...body, keep: [{ provider: 'workos' }] },
    ]) {
      expect((await call(post(path, invalid, bearer), routeDeps)).status).toBe(400);
    }
    expect(routeDeps.resets).toEqual([]);
    expect(await call(post(path, body, bearer), routeDeps)).toMatchObject({
      status: 200,
      body: { outcome: 'applied', operation_id: body.operation_id },
    });
    expect(routeDeps.resets).toEqual([
      { environment: 'development', workload: 'web', request: body },
    ]);
    expect(routeDeps.published).toEqual([[entry]]);
  });

  it('publishes the quarantine before refusing, and retries an unavailable policy read', async () => {
    const credentialReset = {
      outcome: 'refused',
      error: 'credential_recovery_required',
      feedEntries: [entry],
    } satisfies SyncRow;
    const routeDeps = deps({ credentialReset });
    expect(await call(post(path, body, bearer), routeDeps)).toEqual({
      status: 409,
      retryAfter: null,
      body: {
        outcome: 'refused',
        error: 'credential_recovery_required',
        operation_id: body.operation_id,
      },
    });
    expect(routeDeps.published).toEqual([[entry]]);
    const unavailable = new IdentityStoreError('retryable', {
      sqlState: '40001',
      constraint: undefined,
      table: undefined,
      systemCode: undefined,
    });
    expect(
      await call(post(path, body, bearer), deps({ credentialReset: unavailable }))
    ).toMatchObject({ status: 503, retryAfter: '2' });
  });
});

describe('workos relink authority', () => {
  const path = '/internal/authority/workos-relink';
  const bearer = 'web uts:authority.sync';
  const body = {
    operation_id: randomUUID(),
    subject: 'web-account',
    actor: 'system:workos-relink',
    source_version: 9,
    provider_subject: 'user_01relink',
    verified_email: 'member@company.test',
    workos_connection_id: 'conn_01relink',
    delete_passkeys: false,
  };

  it('requires Web authority and the strict relink payload before writing', async () => {
    const routeDeps = deps();
    expect((await call(post(path, body, null), routeDeps)).status).toBe(401);
    expect((await call(post(path, body, REVOKE), routeDeps)).status).toBe(403);
    for (const invalid of [
      { ...body, workos_connection_id: undefined },
      { ...body, delete_passkeys: 'false' },
      { ...body, verified_email: 'Member@company.test' },
      { ...body, subject: `uts_${'a'.repeat(26)}` },
      { ...body, keep: [{ provider: 'email' }] },
    ]) {
      expect((await call(post(path, invalid, bearer), routeDeps)).status).toBe(400);
    }
    expect(routeDeps.relinks).toEqual([]);
    expect(await call(post(path, body, bearer), routeDeps)).toMatchObject({
      status: 200,
      body: { outcome: 'applied', operation_id: body.operation_id },
    });
    expect(routeDeps.relinks).toEqual([
      { environment: 'development', workload: 'web', request: body },
    ]);
    expect(routeDeps.published).toEqual([[entry]]);
  });

  it('publishes the quarantine before refusing', async () => {
    const workosRelink = {
      outcome: 'refused',
      error: 'credential_recovery_required',
      feedEntries: [entry],
    } satisfies SyncRow;
    const routeDeps = deps({ workosRelink });
    expect(await call(post(path, body, bearer), routeDeps)).toEqual({
      status: 409,
      retryAfter: null,
      body: {
        outcome: 'refused',
        error: 'credential_recovery_required',
        operation_id: body.operation_id,
      },
    });
    expect(routeDeps.published).toEqual([[entry]]);
  });
});

describe('membership removal authority', () => {
  const path = '/internal/authority/membership-removed';
  const bearer = 'web uts:authority.sync';
  const body = {
    operation_id: randomUUID(),
    subject: 'web-account',
    actor: 'user:owner-account',
    source_version: 5,
    org_id: randomUUID(),
    change: 'removed',
    notify: ['owner-account'],
  };

  it('requires Web authority and a strict payload before writing', async () => {
    const routeDeps = deps();
    expect((await call(post(path, body, null), routeDeps)).status).toBe(401);
    expect((await call(post(path, body, REVOKE), routeDeps)).status).toBe(403);
    expect((await call(post(path, body, 'o11y uts:authority.sync'), routeDeps)).status).toBe(403);
    for (const invalid of [
      { ...body, role: 'member' },
      { ...body, change: 'added' },
      { ...body, org_id: 'org-1' },
      { ...body, notify: Array.from({ length: 65 }, (_, index) => `owner-${index}`) },
      { ...body, notify: undefined },
    ]) {
      expect((await call(post(path, invalid, bearer), routeDeps)).status).toBe(400);
    }
    expect(routeDeps.memberships).toEqual([]);
    expect(await call(post(path, body, bearer), routeDeps)).toMatchObject({
      status: 200,
      body: { outcome: 'applied', operation_id: body.operation_id },
    });
    expect(routeDeps.memberships).toEqual([
      { environment: 'development', workload: 'web', request: body },
    ]);
    expect(routeDeps.published).toEqual([[entry]]);
  });

  it('answers a reused operation id 400 and an unpublished revocation 503', async () => {
    const reused = new IdentityStoreError('permanent', {
      sqlState: '22023',
      constraint: undefined,
      table: undefined,
      systemCode: undefined,
    });
    expect((await call(post(path, body, bearer), deps({ membershipRemoval: reused }))).status).toBe(
      400
    );
    expect(await call(post(path, body, bearer), deps({ publish: 'unpublished' }))).toMatchObject({
      status: 503,
      retryAfter: '2',
    });
    expect(
      await call(
        post(path, body, bearer),
        deps({ membershipRemoval: { outcome: 'no_subject', feedEntries: [] } })
      )
    ).toMatchObject({ status: 200, body: { outcome: 'no_subject' } });
  });
});

describe('import and authority sync', () => {
  it('maps each answer to its status', async () => {
    const importBody = {
      app_user_id: 'oauth/google:1',
      primary_email: 'user@example.com',
      status: 'active',
      verified_identities: [],
      sso_authority: null,
      passkeys: [],
      source_version: 0,
    };
    expect(
      await call(post('/internal/accounts/import', importBody, 'web uts:accounts.import'), deps())
    ).toMatchObject({ status: 200, body: { outcome: 'imported', account_id: 'oauth/google:1' } });
    expect(
      (
        await call(
          post(
            '/internal/accounts/import',
            { ...importBody, app_user_id: `uts_${'d'.repeat(26)}` },
            'web uts:accounts.import'
          ),
          deps()
        )
      ).status
    ).toBe(400);

    const baseDeps = deps();
    expect(
      (
        await call(
          post(
            '/internal/accounts/import',
            { ...importBody, app_user_id: `uts_${'e'.repeat(26)}` },
            'web uts:accounts.import'
          ),
          baseDeps
        )
      ).status
    ).toBe(400);

    const receivedInputs: Array<{ enforceSsoPolicy?: boolean }> = [];
    const trackingImporter = baseDeps.importSubjects;
    if (!trackingImporter) throw new Error('importSubjects missing');
    expect(
      await call(post('/internal/accounts/import', importBody, 'web uts:accounts.import'), {
        ...baseDeps,
        importSubjects: {
          ...trackingImporter,
          subjects: work =>
            trackingImporter.subjects(inner =>
              work({
                ...inner,
                importAccount: async input => {
                  receivedInputs.push({ enforceSsoPolicy: input.enforceSsoPolicy });
                  return inner.importAccount(input);
                },
              })
            ),
        },
      })
    ).toMatchObject({ status: 200, body: { outcome: 'imported' } });
    expect(receivedInputs).toEqual([{ enforceSsoPolicy: true }]);

    const bulkDeps: InternalDeps = {
      ...baseDeps,
      bulkRequested: true,
    };
    expect(
      await call(post('/internal/accounts/import', importBody, 'web uts:accounts.import'), bulkDeps)
    ).toEqual({
      status: 503,
      retryAfter: '60',
      body: { error: 'bulk_import_not_ready' },
    });
    expect(
      await call(post('/internal/accounts/import', importBody, 'web uts:accounts.read'), bulkDeps)
    ).toMatchObject({ status: 403 });

    const sync = 'web uts:authority.sync';
    const common = { operation_id: randomUUID(), actor: 'system:scim', source_version: 4 };
    expect(
      await call(
        post(
          '/internal/authority/email',
          { ...common, subject: 'u', primary_email: 'a@example.com' },
          sync
        ),
        deps()
      )
    ).toMatchObject({
      status: 409,
      retryAfter: '30',
      body: { outcome: 'retry_later', error: 'email_taken', operation_id: common.operation_id },
    });
  });

  it('refuses a concurrent passkey conflict and fails closed on other unique violations', async () => {
    const importBody = {
      app_user_id: 'oauth/google:1',
      primary_email: 'user@example.com',
      status: 'active',
      verified_identities: [],
      sso_authority: null,
      passkeys: [],
      source_version: 0,
    };
    const bearer = 'web uts:accounts.import';
    const uniqueViolation = (table: string, constraint: string) =>
      new IdentityStoreError('permanent', {
        sqlState: '23505',
        table,
        constraint,
        systemCode: undefined,
      });

    expect(
      await call(
        post(UTS_ACCOUNT_IMPORT_PATH, importBody, bearer),
        deps({
          import: uniqueViolation('passkey_credentials', 'passkey_credentials_credential_id_key'),
        })
      )
    ).toEqual({
      status: 409,
      retryAfter: null,
      body: { outcome: 'refused', error: 'passkey_taken' },
    });

    expect(
      await call(
        post(UTS_ACCOUNT_IMPORT_PATH, importBody, bearer),
        deps({
          import: uniqueViolation('sign_in_methods', 'sign_in_methods_provider_subject_key'),
        })
      )
    ).toEqual({
      status: 409,
      retryAfter: null,
      body: { outcome: 'refused', error: 'identity_taken' },
    });

    for (const [table, constraint] of [
      ['accounts', 'passkey_credentials_credential_id_key'],
      ['passkey_credentials', 'passkey_credentials_gate_pass_key'],
    ] as const) {
      await expect(
        call(
          post(UTS_ACCOUNT_IMPORT_PATH, importBody, bearer),
          deps({ import: uniqueViolation(table, constraint) })
        )
      ).rejects.toBeInstanceOf(IdentityStoreError);
    }
  });
});

it('requires the unconfirmed mailbox discriminator only on the protected route', async () => {
  const token = 'web uts:authority.sync';
  const ordinary = {
    operation_id: randomUUID(),
    actor: 'system:scim',
    source_version: 4,
    subject: 'u',
    primary_email: 'next@example.com',
  };
  const unconfirmed = { ...ordinary, move: { kind: 'unconfirmed' } };
  const legacy = '/internal/authority/email';
  expect((await call(post(legacy, unconfirmed, token), deps())).status).toBe(400);
  expect((await call(post(UTS_UNCONFIRMED_MAILBOX_PATH, ordinary, token), deps())).status).toBe(
    400
  );
  expect((await call(post(UTS_UNCONFIRMED_MAILBOX_PATH, unconfirmed, token), deps())).status).toBe(
    409
  );
});

describe('selected organization current-grant routes', () => {
  const GRANT_ID = '00000000-0000-4000-8000-000000000001';
  const ORG_ID = '00000000-0000-4000-8000-000000000002';
  const bearer = `web ${UTS_SELECTED_ORGANIZATION_GRANTS_CURRENT_SCOPE}`;
  const mcpBody = {
    subject: 'user-1',
    grantId: GRANT_ID,
    organizationId: ORG_ID,
    clientId: 'https://client.example.com/oauth/client.json',
    scope: KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  };
  const mobileBody = {
    subject: 'user-1',
    grantId: GRANT_ID,
    organizationId: ORG_ID,
    clientId: KILO_MOBILE_CLIENT_ID,
    scope: KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE,
  };

  it.each([
    ['selected_org_mcp_current', UTS_SELECTED_ORGANIZATION_MCP_CURRENT_PATH, mcpBody],
    ['selected_org_mobile_current', UTS_SELECTED_ORGANIZATION_MOBILE_CURRENT_PATH, mobileBody],
  ] as const)(
    'logs structured failure attribution for %s without leaking request or error details',
    async (route, path, body) => {
      const error = new IdentityStoreError('permanent', {
        sqlState: '23505',
        constraint: 'grant_pkey',
        table: 'org_pending_interactions_grants',
        systemCode: 'SYS_SECRET_42',
      });
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        const routeDeps: InternalDeps =
          route === 'selected_org_mcp_current'
            ? {
                ...deps(),
                selectedOrganizationMcpCurrent: async () => {
                  throw error;
                },
              }
            : {
                ...deps(),
                selectedOrganizationMobileCurrent: async () => {
                  throw error;
                },
              };
        const answer = await call(post(path, body, bearer), routeDeps);
        expect(answer).toEqual({
          status: 503,
          retryAfter: '60',
          body: { error: 'temporarily_unavailable' },
        });
        const logs = errorSpy.mock.calls.map(([line]) => String(line));
        expect(logs).toHaveLength(1);
        expect(JSON.parse(logs[0]!)).toEqual({
          event: 'uts.internal.selected_org_current_failed',
          route,
          error: 'IdentityStoreError',
          failure: 'permanent',
          sqlState: '23505',
          constraint: 'grant_pkey',
          table: 'org_pending_interactions_grants',
          systemCode: 'SYS_SECRET_42',
        });
        expect(logs[0]).not.toContain('user-1');
        expect(logs[0]).not.toContain(GRANT_ID);
        expect(logs[0]).not.toContain(ORG_ID);
      } finally {
        errorSpy.mockRestore();
      }
    }
  );

  it('logs only the error kind for a generic Error and keeps the successful response', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const failing = await call(
        post(UTS_SELECTED_ORGANIZATION_MCP_CURRENT_PATH, mcpBody, bearer),
        {
          ...deps(),
          selectedOrganizationMcpCurrent: async () => {
            throw new Error('sensitive raw detail');
          },
        }
      );
      expect(failing.status).toBe(503);
      expect(errorSpy.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([
        {
          event: 'uts.internal.selected_org_current_failed',
          route: 'selected_org_mcp_current',
          error: 'Error',
        },
      ]);
      expect(String(errorSpy.mock.calls[0]?.[0])).not.toContain('sensitive raw detail');

      const response = await handleInternalRequest(
        post(UTS_SELECTED_ORGANIZATION_MOBILE_CURRENT_PATH, mobileBody, bearer),
        UTS_SELECTED_ORGANIZATION_MOBILE_CURRENT_PATH,
        {
          ...deps(),
          selectedOrganizationMobileCurrent: async () => ({ current: true }),
        }
      );
      expect(response?.status).toBe(200);
      expect(response?.headers.get('Cache-Control')).toBe('no-store');
      expect(await response?.json()).toEqual({ current: true });
      expect(errorSpy).toHaveBeenCalledTimes(1);
    } finally {
      errorSpy.mockRestore();
    }
  });
});

it('only enables mirror writes for a scoped Web caller and acknowledges the exact version', async () => {
  const body = {
    mode: 'web_mirror',
    app_user_id: 'oauth/existing',
    status: 'deleted',
    source_version: 40,
  };
  const post = (workload: string, deps: InternalDeps, path = UTS_ACCOUNT_IMPORT_PATH) =>
    handleInternalRequest(
      new Request(`${ISSUER}${path}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${workload} ${UTS_ACCOUNT_IMPORT_SCOPE}` },
        body: JSON.stringify(body),
      }),
      path,
      deps
    );
  expect((await post('web', { ...deps(), importSubjects: null }))?.status).toBe(503);
  expect((await post('staff', deps()))?.status).toBe(403);
  const publishing = deps({
    publish: 'unpublished',
    mirror: { outcome: 'imported', feedEntries: [entry] },
  });
  expect((await post('web', publishing))?.status).toBe(503);
  const response = await post(
    'web',
    deps({ mirror: { outcome: 'imported', feedEntries: [entry] } })
  );
  expect(response?.status).toBe(200);
  expect(await response?.json()).toEqual({
    outcome: 'imported',
    account_id: body.app_user_id,
    source_version: 40,
  });
});
