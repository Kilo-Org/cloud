import { randomUUID } from 'node:crypto';
import {
  type AppUserCreatedEvent,
  SubjectOperationAnswerSchema,
  UTS_ACCOUNT_IMPORT_CONTINUITY_PATH,
  UTS_ACCOUNT_IMPORT_SCOPE,
  UTS_ACCOUNT_IMPORT_PATH,
  UTS_AUTHORITY_SCOPE,
  UTS_MEMBERSHIP_PROJECTION_PATH,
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
import type {
  OperationRow,
  CredentialRemovalInput,
  SsoOrganizationSyncInput,
  SubjectStore,
  SyncRow,
} from '../../src/subjects/store';

/**
 * The `/internal/` routes (src/subjects/routes.ts) over a stub store, a stub feed publisher and a
 * stub STS token check: the admission order, every typed outcome and its status, and the
 * fail-closed answers while no verifier or no store exists.
 */

const ISSUER = 'http://localhost:8800';
const T0 = 1_800_000_000_000;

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
  sso?: SyncRow | Error;
  credentialRemoval?: SyncRow;
  mirror?: { outcome: 'imported'; feedEntries: FeedEntry[] };
};

function deps(stub: Stub = {}): InternalDeps & {
  published: FeedEntry[][];
  ssoSyncs: SsoOrganizationSyncInput[];
  removals: CredentialRemovalInput[];
} {
  const published: FeedEntry[][] = [];
  const ssoSyncs: SsoOrganizationSyncInput[] = [];
  const removals: CredentialRemovalInput[] = [];
  const store: SubjectStore = {
    async applyOperation() {
      if (stub.operation instanceof Error) throw stub.operation;
      return stub.operation ?? { outcome: 'applied', feedEntries: [entry] };
    },
    async importAccount() {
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
    async syncMembership() {
      return { outcome: 'applied', feedEntries: [entry] };
    },
    async readMembershipProjection() {
      return { outcome: 'active', memberships: [] };
    },
    async syncSsoOrganization(input) {
      ssoSyncs.push(input);
      if (stub.sso instanceof Error) throw stub.sso;
      return stub.sso ?? { outcome: 'already_applied', feedEntries: [] };
    },
    async authorityHold({ request }) {
      return {
        outcome: 'prepared',
        intent_id: request.intent_id,
        batch_digest: 'a'.repeat(64),
        applied_count: 0,
      };
    },
    async readAppEvents(limit) {
      const event: AppUserCreatedEvent = {
        event_id: randomUUID(),
        type: 'user.created',
        occurred_at: new Date(T0).toISOString(),
        account: { id: `uts_${'c'.repeat(26)}`, primary_email: 'new@example.com' },
      };
      return Array.from({ length: Math.min(limit, 1) }, () => event);
    },
    async ackAppEvents(ids) {
      return ids.length;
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
    authoritySyncEnabled: true,
    credentialRemovalEnabled: true,
    bulkRequested: false,
    serviceTokens: tokens,
    canary: { environment: 'development', appUserId: null },
    subjects,
    importSubjects: subjects,
    published,
    ssoSyncs,
    removals,
  };
}

function post(path: string, body: unknown, bearer: string | null) {
  return new Request(`${ISSUER}${path}`, {
    method: 'POST',
    headers: bearer === null ? {} : { Authorization: `Bearer ${bearer}` },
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

it('only reads a bounded membership projection for the authorized Web workload', async () => {
  const path = UTS_MEMBERSHIP_PROJECTION_PATH;
  const body = { subject: 'oauth/test-user', organization_ids: [randomUUID()] };
  const routeDeps = deps();
  const web = `web ${UTS_AUTHORITY_SCOPE}`;
  expect((await call(post(path, body, null), routeDeps)).status).toBe(401);
  expect((await call(post(path, body, REVOKE), routeDeps)).status).toBe(403);
  expect((await call(post(path, body, `other ${UTS_AUTHORITY_SCOPE}`), routeDeps)).status).toBe(
    403
  );
  expect((await call(post(path, { ...body, organization_ids: [] }, web), routeDeps)).status).toBe(
    400
  );
  expect((await call(post(path, body, web), { ...routeDeps, subjects: null })).status).toBe(503);
  expect(await call(post(path, body, web), routeDeps)).toMatchObject({
    status: 200,
    body: { outcome: 'active', memberships: [] },
  });
  expect(routeDeps.published).toEqual([]);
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
    expect((await call(post(path, body, bearer), deps())).status).toBe(503);
    const enabled = { ...deps(), authorityHoldEnabled: true };
    expect((await call(post(path, body, REVOKE), enabled)).status).toBe(403);
    expect((await call(post(path, body, 'o11y uts:authority.sync'), enabled)).status).toBe(403);
    expect(
      (await call(post(path, { ...body, subject: 'unrelated' }, bearer), enabled)).status
    ).toBe(400);
    expect(
      (await call(post(path, { ...body, predecessor_version: 1 }, bearer), enabled)).status
    ).toBe(400);
    expect((await call(post(path, body, bearer), enabled)).body).toMatchObject({
      outcome: 'prepared',
      intent_id: body.intent_id,
    });
  });
});
describe('admission', () => {
  it('leaves other paths to the next handler and takes POST only', async () => {
    const request = post('/internal/subjects/unknown', {}, REVOKE);
    expect(await handleInternalRequest(request, '/internal/subjects/unknown', deps())).toBeNull();
    const get = new Request(`${ISSUER}/internal/subjects/revoke`);
    expect((await call(get, deps())).status).toBe(405);
  });

  it('pauses only import and authority sync without verifying credentials or reading the body', async () => {
    const routeDeps = { ...deps(), authoritySyncEnabled: false, serviceTokens: vi.fn(tokens) };
    for (const path of [
      '/internal/accounts/import',
      '/internal/authority/email',
      '/internal/authority/membership',
      '/internal/authority/sso-organization',
      '/internal/authority/credential-removal',
    ]) {
      const request = post(path, {}, 'web uts:accounts.import');
      expect(await call(request, routeDeps)).toEqual({
        status: 503,
        retryAfter: '60',
        body: { error: 'temporarily_unavailable' },
      });
      expect(request.bodyUsed).toBe(false);
    }
    expect(routeDeps.serviceTokens).not.toHaveBeenCalled();
    expect(routeDeps.published).toEqual([]);
    expect(routeDeps.ssoSyncs).toEqual([]);

    expect(
      (await call(post('/internal/subjects/revoke', operationBody(), REVOKE), routeDeps)).status
    ).toBe(200);
    const events = 'web uts:app-events.read';
    expect(
      (await call(post('/internal/app-events/read', { limit: 1 }, events), routeDeps)).status
    ).toBe(200);
    expect(
      (
        await call(
          post('/internal/app-events/ack', { event_ids: [randomUUID()] }, events),
          routeDeps
        )
      ).status
    ).toBe(200);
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
      '/internal/app-events/read',
      '/internal/app-events/ack',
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
    expect((await call(post(path, body, null), deps())).status).toBe(401);
    expect((await call(post(path, body, 'web'), deps())).status).toBe(401);
    expect((await call(post(path, body, REVOKE), deps())).status).toBe(403);
    expect((await call(post(path, body, 'o11y uts:browser-sessions.end'), deps())).status).toBe(
      403
    );
    expect((await call(post(path, body, 'web uts:browser-sessions.end'), deps())).status).toBe(200);
  });

  it('lets the web workload end browser sessions for a user sign out and its outbox reasons only', async () => {
    const path = '/internal/subjects/end-browser-sessions';
    const scope = 'web uts:browser-sessions.end';
    for (const allowed of [
      operationBody({ reason: 'sign_out', actor: 'user:user-1' }),
      operationBody({ reason: 'apple_consent_revoked', actor: 'system:apple-notification' }),
      operationBody({ reason: 'workos_relink', actor: 'admin:staff-1' }),
    ]) {
      expect({
        reason: allowed.reason,
        ...(await call(post(path, allowed, scope), deps())),
      }).toMatchObject({ reason: allowed.reason, status: 200 });
    }
    for (const refused of [
      operationBody({ reason: 'staff_signout', actor: 'admin:staff-1' }),
      operationBody({ reason: 'scim_mailbox_move', actor: 'system:scim' }),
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
      expect(response.headers.get('WWW-Authenticate')).toBeNull();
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
      authoritySyncEnabled: false,
      bulkRequested: false,
      canary: { environment: 'development', appUserId: null },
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

  it('does not open the authority route unless its own receiver is on', async () => {
    const routeDeps = { ...deps(), credentialRemovalEnabled: false, serviceTokens: vi.fn(tokens) };
    expect(await call(post(path, body, bearer), routeDeps)).toMatchObject({
      status: 503,
      retryAfter: '60',
    });
    expect(routeDeps.serviceTokens).not.toHaveBeenCalled();
    expect(routeDeps.removals).toEqual([]);
  });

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

describe('import, authority sync and app events', () => {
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

    // Production admits only the one configured app user id, after the body checks and before any
    // store work; an absent id fails closed.
    const canaryId = 'oauth/google:canary';
    const canaryDeps: InternalDeps = {
      ...deps(),
      canary: { environment: 'production', appUserId: canaryId },
    };
    const importer = canaryDeps.importSubjects;
    if (!importer) throw new Error('Canary import fixture missing');
    const unopened: InternalDeps = {
      ...canaryDeps,
      importSubjects: {
        ...importer,
        subjects: () => {
          throw new Error('the store must not open for a refused import');
        },
      },
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const outsider = await call(
        post(
          '/internal/accounts/import',
          { ...importBody, app_user_id: 'oauth/google:other' },
          'web uts:accounts.import'
        ),
        unopened
      );
      expect(outsider).toEqual({
        status: 403,
        retryAfter: null,
        body: { error: 'account_not_allowed' },
      });
      expect(JSON.stringify(outsider.body)).not.toContain('oauth/google');
      expect(warn.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([
        { event: 'uts.account_canary.refused', scope: 'uts:accounts.import' },
      ]);
      expect(warn.mock.calls.map(([line]) => String(line)).join('\n')).not.toContain(
        'oauth/google'
      );

      expect(
        (
          await call(
            post(
              '/internal/accounts/import',
              { ...importBody, app_user_id: `uts_${'e'.repeat(26)}` },
              'web uts:accounts.import'
            ),
            unopened
          )
        ).status
      ).toBe(400);

      expect(
        (
          await call(post('/internal/accounts/import', importBody, 'web uts:accounts.import'), {
            ...unopened,
            canary: { environment: 'production', appUserId: null },
          })
        ).status
      ).toBe(403);

      expect(
        await call(
          post(
            '/internal/accounts/import',
            { ...importBody, app_user_id: canaryId },
            'web uts:accounts.import'
          ),
          canaryDeps
        )
      ).toMatchObject({ status: 200, body: { outcome: 'imported' } });

      const bulkDeps: InternalDeps = {
        ...unopened,
        bulkRequested: true,
        canary: { environment: 'production', appUserId: null },
      };
      expect(
        await call(
          post('/internal/accounts/import', importBody, 'web uts:accounts.import'),
          bulkDeps
        )
      ).toEqual({
        status: 503,
        retryAfter: '60',
        body: { error: 'bulk_import_not_ready' },
      });
      expect(
        await call(
          post(
            '/internal/accounts/import',
            { ...importBody, app_user_id: canaryId },
            'web uts:accounts.import'
          ),
          { ...canaryDeps, bulkRequested: true }
        )
      ).toMatchObject({ status: 200, body: { outcome: 'imported' } });
      expect(
        await call(post('/internal/accounts/import', importBody, 'web uts:accounts.import'), {
          ...bulkDeps,
          authoritySyncEnabled: false,
        })
      ).toMatchObject({ status: 503 });
      expect(
        await call(post('/internal/accounts/import', importBody, 'web uts:accounts.read'), bulkDeps)
      ).toMatchObject({ status: 403 });

      // Outside production the import admits any account id, as before.
      expect(
        await call(
          post(
            '/internal/accounts/import',
            { ...importBody, app_user_id: 'oauth/google:other' },
            'web uts:accounts.import'
          ),
          { ...canaryDeps, canary: { environment: 'development', appUserId: null } }
        )
      ).toMatchObject({ status: 200, body: { outcome: 'imported' } });
    } finally {
      warn.mockRestore();
    }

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
    const routeDeps = deps();
    expect(
      await call(
        post(
          '/internal/authority/membership',
          { ...common, subject: 'u', app_organization_id: randomUUID(), role: null },
          sync
        ),
        routeDeps
      )
    ).toMatchObject({
      status: 200,
      body: { outcome: 'applied', operation_id: common.operation_id },
    });
    expect(routeDeps.published).toEqual([[entry]]);

    const ssoBody = {
      ...common,
      app_organization_id: randomUUID(),
      workos_organization_id: 'org_1',
      workos_connection_ids: ['conn_1'],
      verified_domains: ['example.com', 'eu.example.org'],
      enforcement: 'required',
    };
    const ssoDeps = deps({ sso: { outcome: 'retry_later', error: 'domain_conflict' } });
    expect(
      await call(post('/internal/authority/sso-organization', ssoBody, sync), ssoDeps)
    ).toEqual({
      status: 409,
      retryAfter: '30',
      body: {
        outcome: 'retry_later',
        error: 'domain_conflict',
        operation_id: common.operation_id,
      },
    });
    expect(ssoDeps.ssoSyncs.map(input => input.verifiedDomains)).toEqual([
      ['example.com', 'eu.example.org'],
    ]);
    // The aborted side of a deadlock between two organizations' syncs asks for a retry.
    const deadlock = new IdentityStoreError('retryable', {
      sqlState: '40P01',
      constraint: undefined,
      table: undefined,
      systemCode: undefined,
    });
    expect(
      await call(
        post('/internal/authority/sso-organization', ssoBody, sync),
        deps({ sso: deadlock })
      )
    ).toMatchObject({ status: 503, retryAfter: '2' });
    for (const invalid of [
      Object.fromEntries(Object.entries(ssoBody).filter(([key]) => key !== 'verified_domains')),
      { ...ssoBody, verified_domains: ['Example.com'] },
      { ...ssoBody, verified_domains: ['example.com', 'example.com'] },
      { ...ssoBody, verified_domains: ['localhost'] },
      { ...ssoBody, verified_domains: ['-a.example.com'] },
    ]) {
      const refusedDeps = deps();
      expect(
        (await call(post('/internal/authority/sso-organization', invalid, sync), refusedDeps))
          .status
      ).toBe(400);
      expect(refusedDeps.ssoSyncs).toEqual([]);
    }

    const events = 'web uts:app-events.read';
    const read = await call(post('/internal/app-events/read', { limit: 5 }, events), deps());
    expect(read).toMatchObject({ status: 200, body: { events: [{ type: 'user.created' }] } });
    const ack = await call(
      post('/internal/app-events/ack', { event_ids: [randomUUID(), randomUUID()] }, events),
      deps()
    );
    expect(ack).toEqual({ status: 200, retryAfter: null, body: { acknowledged: 2 } });
    expect(
      (await call(post('/internal/app-events/read', { limit: 101 }, events), deps())).status
    ).toBe(400);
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
  expect((await post('web', deps()))?.status).toBe(503);
  expect(
    (await post('web', { ...deps(), importSubjects: null, webAccountCopyEnabled: true }))?.status
  ).toBe(503);
  expect((await post('staff', { ...deps(), webAccountCopyEnabled: true }))?.status).toBe(403);
  const publishing = deps({
    publish: 'unpublished',
    mirror: { outcome: 'imported', feedEntries: [entry] },
  });
  expect((await post('web', { ...publishing, webAccountCopyEnabled: true }))?.status).toBe(503);
  const response = await post('web', {
    ...deps({ mirror: { outcome: 'imported', feedEntries: [entry] } }),
    webAccountCopyEnabled: true,
  });
  expect(response?.status).toBe(200);
  expect(await response?.json()).toEqual({
    outcome: 'imported',
    account_id: body.app_user_id,
    source_version: 40,
  });
});
