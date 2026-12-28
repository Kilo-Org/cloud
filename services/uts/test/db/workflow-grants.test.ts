import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { AuditEventSchema, LOCAL_STS_ISSUER } from '@kilocode/sts-contracts';
import {
  BITBUCKET_CODE_REVIEW_SCOPES,
  SANDBOX_V1_SCOPES,
  UTS_ENDPOINTS,
  UTS_FACTORY_WORKFLOW_VERIFY_PATH,
  UTS_SANDBOX_WORKLOAD,
  UTS_WORKFLOW_TOKENS_PATH,
  UTS_WORKFLOW_TOKEN_MINT_SCOPE,
  WorkflowTokenResponseSchema,
  readSandboxV1Allowlist,
  deriveMigratedGitForgeGrantId,
  utsScopeEntry,
} from '@kilocode/uts-contracts';
import { decodeJwt, exportJWK, generateKeyPair, SignJWT } from 'jose';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { eq, sql } from 'drizzle-orm';
import { writeAuditEvent } from '../../src/audit/write';
import type { JtiUse } from '../../src/bff/client-auth';
import {
  type DeviceRevokeResult,
  type WebSessionStore,
  identityStoreWebSessions,
} from '../../src/bff/store';
import { IdentityStore } from '../../src/db/client';
import { workflowGrants } from '../../src/db/schema';
import { newExchangeWindows } from '../../src/exchange/limits';
import { deployedStsCallers } from '../../src/sts-callers';
import {
  handleFactoryWorkflowVerifyRequest,
  handleWorkflowTokenRequest,
  type WorkflowTokenDeps,
} from '../../src/workflow-grants/routes';
import {
  type WorkflowGrantStore,
  identityStoreWorkflowGrants,
} from '../../src/workflow-grants/store';
import { TestDatabase, insertAccount, insertBrowserSession } from './harness';
import { AuthorityFixture, type OrgRole, unavailableOrgsDirectory } from './sso-stub';

/** The in-memory organization authority each store in this file reads. */
const authorityFixture = new AuthorityFixture();

/**
 * The durable workflow grant statements through the Worker's own store, run as
 * the app login: the consent and its audit row, the mint and every refusal, and the revocation
 * through the browser-session device revoke with its feed entry.
 */

let db: TestDatabase;
let owner: pg.Client;
let grants: WorkflowGrantStore;
let sessions: WebSessionStore;

beforeAll(async () => {
  db = await TestDatabase.create();
  owner = await db.connectAsOwner();
  const app = new IdentityStore(await db.connect('uts_app_a'));
  grants = identityStoreWorkflowGrants(app, authorityFixture.ports);
  sessions = identityStoreWebSessions(app, authorityFixture.ports);
});
afterAll(() => db.drop());

const environment = 'development' as const;
const SCOPE = 'cloud-agent-next:sessions.read';
const ORG = randomUUID();
const keyJkt = randomBytes(32);
const sha256 = (value: string) => createHash('sha256').update(value).digest();
const handle = () => randomBytes(32).toString('base64url');
const assertion = (jti = `jti-${randomUUID()}`): JtiUse => ({
  jkt: keyJkt,
  jti,
  expiresAt: new Date(Date.now() + 300_000),
});

const AuditRowSchema = z.object({ event_type: z.string(), event: z.unknown() });

async function auditRows(accountId: string) {
  const result = await owner.query(
    'SELECT event_type, event FROM uts.audit_events WHERE account_id = $1 ORDER BY id',
    [accountId]
  );
  return result.rows.map(row => {
    const parsed = AuditRowSchema.parse(row);
    return { type: parsed.event_type, event: AuditEventSchema.parse(parsed.event) };
  });
}

/** A browser session whose handle signs in `accountId`. */
async function sessionFor(accountId: string, handleValue = handle()) {
  const sessionId = await insertBrowserSession(owner, accountId);
  await owner.query(
    `UPDATE uts.browser_sessions
     SET handle_hash = $2, handle_issued_at = now() - interval '1 minute',
       handle_auth_time = now() - interval '1 hour', handle_amr = '{oauth}'
     WHERE id = $1`,
    [sessionId, sha256(handleValue)]
  );
  return { sessionId, handle: handleValue };
}

async function member(role: OrgRole = 'member') {
  const accountId = await insertAccount(owner);
  authorityFixture.member(accountId, ORG, role);
  return accountId;
}

async function created(
  accountId: string,
  options: {
    purpose?: string;
    workload?: string;
    scopes?: string[];
    orgId?: string | null;
    handleValue?: string;
  } = {}
) {
  const session = await sessionFor(accountId, options.handleValue);
  const result = await grants.create({
    environment,
    handleHash: sha256(session.handle),
    assertion: assertion(),
    purpose: options.purpose ?? 'code-review',
    requestingWorkload: options.workload ?? 'web',
    scopes: options.scopes ?? [SCOPE],
    orgId: options.orgId ?? null,
  });
  return { result, session };
}

it('uses an account index covering revoked rows for cascading deletion', async () => {
  const { rows } = await owner.query(
    `SELECT indexrelid::regclass::text AS index_name FROM pg_index
     WHERE indrelid = 'uts.workflow_grants'::regclass AND indpred IS NULL
       AND pg_get_indexdef(indexrelid, 1, false) = 'account_id'`
  );
  expect(rows).toEqual([{ index_name: 'uts.workflow_grants_account_idx' }]);
});

it('retires only the named Bitbucket grant, refuses the next mint and republishes its SID on retry', async () => {
  const manager = await member('owner');
  const { result } = await created(manager, {
    purpose: 'git-forge',
    scopes: Object.values(BITBUCKET_CODE_REVIEW_SCOPES).sort(),
    orgId: ORG,
  });
  if (result.outcome !== 'created') throw new Error(`Bitbucket consent: ${result.outcome}`);
  const { grantId } = result;
  const { result: unrelated } = await created(manager, { orgId: ORG });
  if (unrelated.outcome !== 'created') throw new Error('Unrelated grant missing');
  const revoke = { environment, grantId, organizationId: ORG };
  const mint = {
    environment,
    grantId,
    scope: BITBUCKET_CODE_REVIEW_SCOPES.pullRequest,
    workload: 'web',
    purposes: ['git-forge'],
    lifetimeSeconds: 300,
  };
  await expect(
    grants.revokeBitbucketCodeReview({ ...revoke, organizationId: randomUUID() })
  ).resolves.toEqual([]);
  await expect(
    grants.revokeBitbucketCodeReview({ ...revoke, grantId: unrelated.grantId })
  ).resolves.toEqual([]);
  const bot = `bot-code-review-${ORG}`;
  await expect(grants.mint(mint)).resolves.toEqual({ outcome: 'membership_denied' });
  authorityFixture.member(bot, ORG, 'member');
  await expect(grants.mint(mint)).resolves.toMatchObject({ outcome: 'issued', subjectId: bot });
  const botTombstone = (operation: string, reason: string | null, version: number) =>
    owner.query(
      `INSERT INTO uts.subject_tombstones (subject, operation, reason, source_version, operation_id)
       VALUES ($1, $2, $3, $4, $5)`,
      [bot, operation, reason, version, randomUUID()]
    );
  await botTombstone('revoke', 'access_block', 1);
  await expect(grants.mint(mint)).resolves.toEqual({ outcome: 'account_inactive' });
  await botTombstone('unblock', null, 2);
  await expect(grants.mint(mint)).resolves.toMatchObject({ outcome: 'issued', subjectId: bot });
  authorityFixture.member(manager, ORG, 'member');
  await expect(grants.mint(mint)).resolves.toEqual({ outcome: 'membership_denied' });
  authorityFixture.member(manager, ORG, 'owner');
  await expect(grants.mint(mint)).resolves.toMatchObject({ outcome: 'issued' });
  const entries = await grants.revokeBitbucketCodeReview(revoke);
  expect(entries).toMatchObject([{ kind: 'workflow_grant', id: grantId }]);
  await expect(grants.mint(mint)).resolves.toEqual({ outcome: 'grant_inactive' });
  await expect(grants.revokeBitbucketCodeReview(revoke)).resolves.toEqual(entries);
  await expect(
    grants.mint({ ...mint, grantId: unrelated.grantId, scope: SCOPE, purposes: ['code-review'] })
  ).resolves.toMatchObject({ outcome: 'issued' });
});

describe('uts.create_workflow_grant', () => {
  it('stores the consent and writes the created audit row', async () => {
    const accountId = await member();
    const { result } = await created(accountId, {
      orgId: ORG,
      scopes: ['cloud-agent-next:sessions.read', 'kilo-gateway:inference'],
    });
    expect(result.outcome).toBe('created');
    if (result.outcome !== 'created') return;
    const row = await owner.query(
      `SELECT account_id, purpose, requesting_workload, client_id, allowed_scopes, org_id, status
       FROM uts.workflow_grants WHERE id = $1`,
      [result.grantId]
    );
    expect(row.rows[0]).toEqual({
      account_id: accountId,
      purpose: 'code-review',
      requesting_workload: 'web',
      client_id: 'kilo-web',
      allowed_scopes: ['cloud-agent-next:sessions.read', 'kilo-gateway:inference'],
      org_id: ORG,
      status: 'active',
    });
    const audits = await auditRows(accountId);
    expect(audits.map(audit => audit.type)).toContain('ai.kilo.uts.workflow_grant.created');
  });

  it('binds required SSO consent to an active WorkOS connection of the requested organization', async () => {
    const org = randomUUID();
    const otherOrg = randomUUID();
    const accountId = await insertAccount(owner);
    const session = await sessionFor(accountId);
    const connection = `conn_${randomUUID()}`;
    const workosOrg = `org_${randomUUID()}`;
    authorityFixture.member(accountId, org, 'member');
    authorityFixture.policy(org, 'required');
    authorityFixture.domain(org, `${org}.example`);
    authorityFixture.domain(otherOrg, `${otherOrg}.example`);
    const other = authorityFixture.connection(otherOrg, {
      workosConnectionId: connection,
      workosOrganizationId: workosOrg,
    });
    await owner.query(
      "UPDATE uts.browser_sessions SET amr = '{sso}', handle_amr = '{sso}', sso_connection_id = $2, sso_organization_id = $3, selected_sso_activation = $4 WHERE id = $1",
      [session.sessionId, connection, workosOrg, other.selectedSsoActivation]
    );
    const consent = () =>
      grants.create({
        environment,
        handleHash: sha256(session.handle),
        assertion: assertion(),
        purpose: 'code-review',
        requestingWorkload: 'web',
        scopes: [SCOPE],
        orgId: org,
      });
    expect(await consent()).toEqual({ outcome: 'org_denied' });
    const requestedConnection = `conn_${randomUUID()}`;
    const requested = authorityFixture.connection(org, {
      workosConnectionId: requestedConnection,
      workosOrganizationId: workosOrg,
    });
    await owner.query(
      'UPDATE uts.browser_sessions SET sso_connection_id = $2, selected_sso_activation = $3 WHERE id = $1',
      [session.sessionId, requestedConnection, requested.selectedSsoActivation]
    );
    expect(await consent()).toMatchObject({ outcome: 'created' });
  });

  it('B4-36: persists the authorizer SSO proof on org-bound creation and refuses mint after the connection rotates', async () => {
    const org = randomUUID();
    const accountId = await insertAccount(owner);
    const session = await sessionFor(accountId);
    const connectionId = `conn_${randomUUID()}`;
    const workosOrg = `org_${randomUUID()}`;
    authorityFixture.member(accountId, org, 'member');
    authorityFixture.policy(org, 'required');
    authorityFixture.domain(org, `${org}.example`);
    const connection = authorityFixture.connection(org, {
      workosConnectionId: connectionId,
      workosOrganizationId: workosOrg,
    });
    await owner.query(
      "UPDATE uts.browser_sessions SET amr = '{sso}', handle_amr = '{sso}', sso_connection_id = $2, sso_organization_id = $3, selected_sso_activation = $4 WHERE id = $1",
      [session.sessionId, connectionId, workosOrg, connection.selectedSsoActivation]
    );
    const result = await grants.create({
      environment,
      handleHash: sha256(session.handle),
      assertion: assertion(),
      purpose: 'code-review',
      requestingWorkload: 'web',
      scopes: [SCOPE],
      orgId: org,
    });
    expect(result.outcome).toBe('created');
    if (result.outcome !== 'created') return;
    const row = await owner.query(
      'SELECT sso_connection_id, sso_organization_id FROM uts.workflow_grants WHERE id = $1',
      [result.grantId]
    );
    expect(row.rows[0]).toEqual({
      sso_connection_id: connectionId,
      sso_organization_id: workosOrg,
    });
    const mintInput = {
      environment,
      workload: 'web',
      grantId: result.grantId,
      scope: SCOPE,
      purposes: ['code-review'],
      lifetimeSeconds: 300,
    };
    expect(await grants.mint(mintInput)).toMatchObject({ outcome: 'issued' });
    authorityFixture.replaceConnection(org, `conn_${randomUUID()}`);
    expect(await grants.mint(mintInput)).toEqual({ outcome: 'membership_denied' });
  });

  it('stores the SSO proof on personal creation and refuses create and mint once the connection dies', async () => {
    const org = randomUUID();
    const accountId = await insertAccount(owner);
    const session = await sessionFor(accountId);
    const connectionId = `conn_${randomUUID()}`;
    const workosOrg = `org_${randomUUID()}`;
    authorityFixture.policy(org, 'optional');
    authorityFixture.domain(org, `${org}.example`);
    const connection = authorityFixture.connection(org, {
      workosConnectionId: connectionId,
      workosOrganizationId: workosOrg,
    });
    await owner.query(
      "UPDATE uts.browser_sessions SET amr = '{sso}', handle_amr = '{sso}', sso_connection_id = $2, sso_organization_id = $3, selected_sso_activation = $4 WHERE id = $1",
      [session.sessionId, connectionId, workosOrg, connection.selectedSsoActivation]
    );
    const create = () =>
      grants.create({
        environment,
        handleHash: sha256(session.handle),
        assertion: assertion(),
        purpose: 'code-review',
        requestingWorkload: 'web',
        scopes: [SCOPE],
        orgId: null,
      });
    const result = await create();
    expect(result.outcome).toBe('created');
    if (result.outcome !== 'created') return;
    const row = await owner.query(
      'SELECT sso_connection_id, sso_organization_id FROM uts.workflow_grants WHERE id = $1',
      [result.grantId]
    );
    expect(row.rows[0]).toEqual({
      sso_connection_id: connectionId,
      sso_organization_id: workosOrg,
    });
    const mintInput = {
      environment,
      workload: 'web',
      grantId: result.grantId,
      scope: SCOPE,
      purposes: ['code-review'],
      lifetimeSeconds: 300,
    };
    expect(await grants.mint(mintInput)).toMatchObject({ outcome: 'issued' });
    authorityFixture.connectionStatus(connectionId, 'inactive');
    expect((await create()).outcome).toBe('invalid_session');
    expect(await grants.mint(mintInput)).toEqual({ outcome: 'grant_inactive' });
  });

  it('refuses an unknown handle, a replayed assertion and a non-member organization', async () => {
    const accountId = await member();
    expect(
      (
        await grants.create({
          environment,
          handleHash: sha256(handle()),
          assertion: assertion(),
          purpose: 'code-review',
          requestingWorkload: 'web',
          scopes: [SCOPE],
          orgId: null,
        })
      ).outcome
    ).toBe('invalid_session');

    const session = await sessionFor(accountId);
    const replay = assertion();
    const input = {
      environment,
      handleHash: sha256(session.handle),
      assertion: replay,
      purpose: 'code-review',
      requestingWorkload: 'web',
      scopes: [SCOPE],
      orgId: null,
    };
    expect((await grants.create(input)).outcome).toBe('created');
    expect((await grants.create(input)).outcome).toBe('assertion_replay');

    const outsider = await insertAccount(owner);
    const outsiderSession = await sessionFor(outsider);
    expect(
      (
        await grants.create({
          environment,
          handleHash: sha256(outsiderSession.handle),
          assertion: assertion(),
          purpose: 'code-review',
          requestingWorkload: 'web',
          scopes: [SCOPE],
          orgId: ORG,
        })
      ).outcome
    ).toBe('org_denied');
  });
});

describe('Factory grant binding', () => {
  const factory = {
    workspaceId: randomUUID(),
    workflowId: randomUUID(),
    activationVersion: randomUUID(),
    repository: 'kilo-org/fixture',
  };

  async function enroll({ requireSso = false } = {}) {
    const orgId = randomUUID();
    const accountId = await insertAccount(owner);
    authorityFixture.member(accountId, orgId, 'member');
    const session = await sessionFor(accountId);
    if (requireSso) {
      authorityFixture.policy(orgId, 'required').domain(orgId, 'factory.example.com');
      const connection = authorityFixture.connection(orgId, {
        workosConnectionId: `conn_${randomUUID()}`,
        workosOrganizationId: `org_${randomUUID()}`,
      });
      await owner.query(
        "UPDATE uts.browser_sessions SET amr = '{sso}', handle_amr = '{sso}', sso_connection_id = $2, sso_organization_id = $3, selected_sso_activation = $4 WHERE id = $1",
        [
          session.sessionId,
          connection.workosConnectionId,
          connection.workosOrganizationId,
          connection.selectedSsoActivation,
        ]
      );
    }
    const auth = { environment, handleHash: sha256(session.handle), assertion: assertion() };
    const sandboxV1EnabledIds = readSandboxV1Allowlist(orgId);
    const consent = {
      ...auth,
      purpose: 'factory-workflow',
      requestingWorkload: 'factory',
      scopes: [SANDBOX_V1_SCOPES.use],
      orgId,
      factory,
      idempotencyKey: randomUUID(),
      sandboxV1EnabledIds,
    };
    const result = await grants.create(consent);
    if (result.outcome !== 'created') throw new Error(`Factory consent: ${result.outcome}`);
    const { grantId } = result;
    const verify = { environment, sandboxV1EnabledIds, grantId, accountId, orgId };
    const mint = {
      environment,
      sandboxV1EnabledIds,
      grantId,
      workload: 'factory',
      scope: SANDBOX_V1_SCOPES.use,
      purposes: ['factory-workflow'],
      lifetimeSeconds: 300,
    };
    return {
      consent,
      mint,
      verify,
      management: { ...verify, idempotencyKey: consent.idempotencyKey, factory },
    };
  }

  it('serializes exact consent retries across sessions without creating a second grant or audit event', async () => {
    const { consent, verify } = await enroll();
    const otherSession = await sessionFor(verify.accountId);
    const other = identityStoreWorkflowGrants(
      new IdentityStore(await db.connect('uts_app_a')),
      authorityFixture.ports
    );
    const raced = await Promise.all([
      grants.create({ ...consent, assertion: assertion() }),
      other.create({ ...consent, handleHash: sha256(otherSession.handle), assertion: assertion() }),
    ]);
    expect(raced).toEqual(Array(2).fill({ outcome: 'created', grantId: verify.grantId }));
    expect(await grants.create(consent)).toEqual({ outcome: 'assertion_replay' });
    const otherOrg = randomUUID();
    authorityFixture.member(verify.accountId, otherOrg, 'member');
    for (const edit of [
      { factory: { ...factory, repository: 'kilo-org/changed' } },
      { factory: { ...factory, activationVersion: randomUUID() } },
      { orgId: otherOrg, sandboxV1EnabledIds: readSandboxV1Allowlist(otherOrg) },
    ]) {
      expect(await grants.create({ ...consent, ...edit, assertion: assertion() })).toEqual({
        outcome: 'consent_conflict',
      });
    }
    expect(
      (await auditRows(verify.accountId)).filter(
        row => row.type === 'ai.kilo.uts.workflow_grant.created'
      )
    ).toHaveLength(1);
  });

  it('recovers the exact consent after sign-out and revokes it even after authority or rollout removal', async () => {
    const { consent, mint, verify, management } = await enroll();
    await sessions.end({ environment, handleHash: consent.handleHash, assertion: assertion() });
    expect(await grants.recoverFactory(management)).toBe(verify.grantId);
    for (const edit of [
      { accountId: 'different-user' },
      { orgId: randomUUID() },
      { factory: { ...factory, workspaceId: randomUUID() } },
      { factory: { ...factory, workflowId: randomUUID() } },
      { factory: { ...factory, activationVersion: randomUUID() } },
      { factory: { ...factory, repository: 'kilo-org/different' } },
      { environment: 'production' as const },
    ]) {
      expect(await grants.recoverFactory({ ...management, ...edit })).toBeNull();
      expect(await grants.revokeFactory({ ...management, ...edit })).toBeNull();
    }
    expect(await grants.verifyFactory(verify)).toEqual(factory);
    authorityFixture.removeMember(verify.accountId, verify.orgId);
    expect(await grants.recoverFactory(management)).toBeNull();
    const retirement = { ...management, sandboxV1EnabledIds: undefined };
    const entries = await grants.revokeFactory(retirement);
    expect(entries).toMatchObject([{ kind: 'workflow_grant', id: verify.grantId }]);
    expect(await grants.revokeFactory(retirement)).toEqual(entries);
    expect(await grants.verifyFactory(verify)).toBeNull();
    expect(await grants.mint(mint)).toEqual({ outcome: 'grant_inactive' });
    authorityFixture.member(verify.accountId, verify.orgId, 'member');
    const { handle } = await sessionFor(verify.accountId);
    expect(
      await grants.create({ ...consent, handleHash: sha256(handle), assertion: assertion() })
    ).toEqual({ outcome: 'consent_conflict' });
    expect(
      (await auditRows(verify.accountId)).filter(
        row => row.type === 'ai.kilo.uts.workflow_grant.revoked'
      )
    ).toHaveLength(1);
  });

  it('fences a missing receipt before a delayed create can issue it', async () => {
    const { consent, mint, verify, management } = await enroll();
    const idempotencyKey = randomUUID();
    const cancelled = { ...management, idempotencyKey };
    const entries = await grants.revokeFactory(cancelled);
    expect(entries).toMatchObject([{ kind: 'workflow_grant', id: expect.any(String) }]);
    const grantId = entries?.[0]?.id;
    if (!grantId) throw new Error('Missing cancelled consent receipt');
    expect(grantId).not.toBe(verify.grantId);
    expect(await grants.revokeFactory(cancelled)).toEqual(entries);
    expect(await grants.recoverFactory(cancelled)).toBeNull();
    expect(await grants.verifyFactory({ ...verify, grantId })).toBeNull();
    expect(await grants.mint({ ...mint, grantId })).toEqual({ outcome: 'grant_inactive' });
    expect(await grants.create({ ...consent, idempotencyKey, assertion: assertion() })).toEqual({
      outcome: 'consent_conflict',
    });
    expect(await grants.verifyFactory(verify)).toEqual(factory);
    const creation = (await auditRows(verify.accountId)).filter(
      row => row.type === 'ai.kilo.uts.workflow_grant.created'
    );
    expect(creation).toHaveLength(2);
    expect(creation[1]?.event.data).toMatchObject({
      actor: { kind: 'workload', id: 'web' },
      attributes: { grantId, reason: 'consent_cancelled_before_issuance' },
    });
    expect(creation[1]?.event.data.attributes).not.toHaveProperty('sessionId');
  });

  it('mints and renews the same Factory grant after sign-out until device revocation', async () => {
    const { consent, mint, verify } = await enroll();
    const { accountId, orgId, grantId } = verify;
    const app = await db.connect('uts_app_a');
    await expect(
      app.query('UPDATE uts.workflow_grants SET factory_binding = NULL WHERE id = $1', [grantId])
    ).rejects.toMatchObject({ code: '42501' });
    expect(
      (await sessions.end({ environment, handleHash: consent.handleHash, assertion: assertion() }))
        .outcome
    ).toBe('ended');
    expect(await grants.verifyFactory(verify)).toEqual(factory);
    expect(await grants.verifyFactory({ ...verify, accountId: 'other' })).toBeNull();
    expect(await grants.verifyFactory({ ...verify, orgId: randomUUID() })).toBeNull();
    expect(
      (await auditRows(accountId)).filter(row => row.type === 'ai.kilo.uts.workflow_token.issued')
    ).toHaveLength(0);
    for (const [request, outcome] of [
      [{ ...mint, grantId: randomUUID() }, 'grant_inactive'],
      [{ ...mint, scope: SANDBOX_V1_SCOPES.config }, 'scope_not_granted'],
      [{ ...mint, workload: UTS_SANDBOX_WORKLOAD }, 'wrong_workload'],
    ] as const) {
      expect(await grants.mint(request)).toEqual({ outcome });
    }
    const endpoints = UTS_ENDPOINTS[environment];
    const config: WorkflowTokenDeps['config'] = {
      environment,
      endpoints,
      sandboxV1EnabledIds: mint.sandboxV1EnabledIds,
      jurisdiction: 'none',
      relyingParty: { rpId: 'localhost', origins: [endpoints.issuer], androidOrigins: [] },
      managerBaseUrl: null,
      loginRotation: { status: 'off' },
    };
    const stsKey = await generateKeyPair('EdDSA', { extractable: true });
    const utsKey = await generateKeyPair('EdDSA');
    const stsHeader = { alg: 'EdDSA', typ: 'at+jwt', kid: 'sts-factory-fixture' };
    const stsJwk = {
      ...(await exportJWK(stsKey.publicKey)),
      alg: stsHeader.alg,
      kid: stsHeader.kid,
      use: 'sig',
    };
    const callers = deployedStsCallers(config, { waitUntil: () => {} }, () => async () => ({
      body: { keys: [stsJwk] },
      age: null,
      oldestAge: null,
    })).botTokenCallers;
    const windows = newExchangeWindows();
    const requestMint = async (id: string, workload: string | null = 'factory') => {
      const now = Math.floor(Date.now() / 1000);
      const headers = new Headers({ 'content-type': 'application/json' });
      if (workload !== null) {
        const token = await new SignJWT({
          client_id: workload,
          req: workload,
          scope: UTS_WORKFLOW_TOKEN_MINT_SCOPE,
          env: environment,
        })
          .setProtectedHeader(stsHeader)
          .setIssuer(LOCAL_STS_ISSUER)
          .setAudience('uts')
          .setSubject(`service:${workload}`)
          .setJti(randomUUID())
          .setIssuedAt(now)
          .setExpirationTime(now + 300)
          .sign(stsKey.privateKey);
        headers.set('authorization', `Bearer ${token}`);
      }
      return handleWorkflowTokenRequest(
        new Request(`${endpoints.issuer}${UTS_WORKFLOW_TOKENS_PATH}`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ grant_id: id, scope: SANDBOX_V1_SCOPES.use }),
        }),
        {
          config,
          callers,
          windows,
          scopes: utsScopeEntry,
          grants: work => work(grants),
          policies: {
            status: 'on',
            policies: [
              { workload: 'factory', purpose: 'factory-workflow', scopes: [SANDBOX_V1_SCOPES.use] },
            ],
          },
          nowSeconds: () => now,
          sign: async (_, claims) => ({
            status: 'signed',
            tokens: await Promise.all(
              claims.map(claim =>
                new SignJWT(claim).setProtectedHeader({ alg: 'EdDSA' }).sign(utsKey.privateKey)
              )
            ),
          }),
        }
      );
    };
    expect((await requestMint(grantId, null)).status).toBe(401);
    expect((await requestMint(grantId, 'web')).status).toBe(400);
    expect((await requestMint(randomUUID())).status).toBe(403);
    const tokenIds = new Set<string>();
    for (const response of [await requestMint(grantId), await requestMint(grantId)]) {
      expect(response.status).toBe(200);
      const issued = WorkflowTokenResponseSchema.parse(await response.json());
      expect(issued.scope).toBe(SANDBOX_V1_SCOPES.use);
      const claims = decodeJwt(issued.access_token);
      expect(claims).toMatchObject({ sid: grantId, sub: accountId, org: orgId, req: 'factory' });
      if (claims.jti === undefined) throw new Error('Expected a token ID');
      tokenIds.add(claims.jti);
    }
    expect(tokenIds.size).toBe(2);
    const session = await sessionFor(accountId);
    const revoked = await sessions.revokeDevice({
      environment,
      handleHash: sha256(session.handle),
      assertion: assertion(),
      sid: grantId,
    });
    expect(revoked).toMatchObject({
      outcome: 'ended',
      feedEntries: [{ kind: 'workflow_grant', id: grantId }],
    });
    expect(await grants.verifyFactory(verify)).toBeNull();
    const blocked = await requestMint(grantId);
    expect(blocked.status).toBe(403);
    expect(await blocked.json()).toMatchObject({
      error: 'access_denied',
      error_description: 'grant_inactive',
    });
  });

  it('rechecks rollout, membership, SSO and account standing on both operations', async () => {
    const { consent, mint, verify } = await enroll();
    const { accountId, orgId } = verify;
    const sandboxV1EnabledIds = readSandboxV1Allowlist(randomUUID());
    expect(
      (await grants.create({ ...consent, sandboxV1EnabledIds, assertion: assertion() })).outcome
    ).toBe('org_denied');
    expect((await grants.mint({ ...mint, sandboxV1EnabledIds })).outcome).toBe('grant_inactive');
    expect(await grants.verifyFactory({ ...verify, sandboxV1EnabledIds })).toBeNull();
    authorityFixture.removeMember(accountId, orgId);
    expect((await grants.mint(mint)).outcome).toBe('membership_denied');
    expect(await grants.verifyFactory(verify)).toBeNull();
    expect(await grants.create({ ...consent, assertion: assertion() })).toEqual({
      outcome: 'org_denied',
    });
    authorityFixture.member(accountId, orgId, 'member');
    authorityFixture.policy(orgId, 'required');
    authorityFixture.connection(orgId, {
      workosConnectionId: `conn_${randomUUID()}`,
      workosOrganizationId: `org_${randomUUID()}`,
    });
    expect((await grants.mint(mint)).outcome).toBe('membership_denied');
    expect(await grants.verifyFactory(verify)).toBeNull();
    await owner.query(
      "UPDATE uts.accounts SET status = 'blocked', blocked_at = now(), updated_at = now() WHERE id = $1",
      [accountId]
    );
    expect((await grants.mint(mint)).outcome).toBe('account_inactive');
    expect(await grants.verifyFactory(verify)).toBeNull();
  });

  it('answers retryable 503 for authority outages but 403 for confirmed denial', async () => {
    const { verify } = await enroll({ requireSso: true });
    const { accountId, grantId, orgId, sandboxV1EnabledIds } = verify;
    const endpoints = UTS_ENDPOINTS[environment];
    const app = new IdentityStore(await db.connect('uts_app_a'));
    const check = (unavailable?: 'directory' | 'organization' | 'connection') =>
      handleFactoryWorkflowVerifyRequest(
        new Request(`${endpoints.issuer}${UTS_FACTORY_WORKFLOW_VERIFY_PATH}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ grant_id: grantId, user_id: accountId, org: orgId }),
        }),
        {
          config: {
            environment,
            endpoints,
            sandboxV1EnabledIds,
            jurisdiction: 'none',
            relyingParty: { rpId: 'localhost', origins: [endpoints.issuer], androidOrigins: [] },
            managerBaseUrl: null,
            loginRotation: { status: 'off' },
          },
          scopes: utsScopeEntry,
          policies: {
            status: 'on',
            policies: [
              { workload: 'factory', purpose: 'factory-workflow', scopes: [SANDBOX_V1_SCOPES.use] },
            ],
          },
          callers: async () => ({ status: 'verified', workload: UTS_SANDBOX_WORKLOAD }),
          grants: work =>
            work(
              identityStoreWorkflowGrants(app, {
                orgs:
                  unavailable === 'directory' ? unavailableOrgsDirectory : authorityFixture.orgs,
                sso: async input =>
                  input.kind === unavailable ? { outcome: 'retry' } : authorityFixture.sso(input),
              })
            ),
        }
      );

    for (const unavailable of ['directory', 'organization', 'connection'] as const) {
      const response = await check(unavailable);
      expect(response.status, unavailable).toBe(503);
      expect(response.headers.get('Retry-After')).toBe('2');
      expect(await response.json()).toEqual({ error: 'temporarily_unavailable' });
    }
    const recovered = await check();
    expect(recovered.status).toBe(200);
    expect(await recovered.json()).toEqual({ factory });

    authorityFixture.removeMember(accountId, orgId);
    const denied = await check();
    expect(denied.status).toBe(403);
    expect(await denied.json()).toEqual({ error: 'access_denied' });
  });

  it('refuses persisted personal, over-scoped and malformed Factory grants', async () => {
    for (const change of [
      { orgId: null },
      { allowedScopes: [SANDBOX_V1_SCOPES.config, SANDBOX_V1_SCOPES.use] },
      { factoryBinding: null },
      { factoryBinding: { ...factory, repository: 'org/..' } },
    ]) {
      const { mint, verify } = await enroll();
      await new IdentityStore(owner).drizzle(db =>
        db.update(workflowGrants).set(change).where(eq(workflowGrants.id, mint.grantId))
      );
      expect(
        (await grants.mint({ ...mint, sandboxV1EnabledIds: readSandboxV1Allowlist('*') })).outcome
      ).toBe('grant_inactive');
      expect(await grants.verifyFactory(verify)).toBeNull();
    }
  });
});

describe('uts.mint_workflow_token', () => {
  const mint = (accountId: string, grantId: string, overrides: Record<string, unknown> = {}) =>
    grants.mint({
      environment,
      workload: 'web',
      grantId,
      scope: SCOPE,
      purposes: ['code-review'],
      lifetimeSeconds: 300,
      ...overrides,
    });

  async function liveGrant(accountId: string, options: Parameters<typeof created>[1] = {}) {
    const { result } = await created(accountId, options);
    if (result.outcome !== 'created') throw new Error('the grant was not created');
    return result.grantId;
  }

  it('returns the canonical grant SID for a mixed-case mint and records the token audit', async () => {
    const accountId = await member();
    const grantId = await liveGrant(accountId, { orgId: ORG });
    const result = await mint(accountId, grantId.toUpperCase());
    expect(result.outcome).toBe('issued');
    if (result.outcome !== 'issued') return;
    expect(result.subjectId).toBe(accountId);
    expect(result.orgId).toBe(ORG);
    expect(result.purpose).toBe('code-review');
    expect(result.grantId).toBe(grantId);
    const audits = await auditRows(accountId);
    expect(audits.map(audit => audit.type)).toContain('ai.kilo.uts.workflow_token.issued');
  });

  it('B4-36: refuses mint with no stored SSO proof once the organization requires SSO, and keeps open and personal grants minting', async () => {
    const org = randomUUID();
    const accountId = await insertAccount(owner);
    authorityFixture.member(accountId, org, 'member');
    const grantId = await liveGrant(accountId, { orgId: org });
    const row = await owner.query(
      'SELECT sso_connection_id, sso_organization_id FROM uts.workflow_grants WHERE id = $1',
      [grantId]
    );
    expect(row.rows[0]).toEqual({ sso_connection_id: null, sso_organization_id: null });
    expect((await mint(accountId, grantId)).outcome).toBe('issued');
    authorityFixture.policy(org, 'required');
    authorityFixture.connection(org, {
      workosConnectionId: `conn_${randomUUID()}`,
      workosOrganizationId: `org_${randomUUID()}`,
    });
    expect((await mint(accountId, grantId)).outcome).toBe('membership_denied');
    const personalGrant = await liveGrant(accountId);
    expect((await mint(accountId, personalGrant)).outcome).toBe('issued');
  });

  it('backfills only the creation transaction consent for a legacy Bitbucket git-forge grant', async () => {
    const org = randomUUID();
    const accountId = await insertAccount(owner);
    authorityFixture.member(accountId, org, 'owner');
    const workosOrganization = `org_${randomUUID()}`;
    const connectionId = `conn_${randomUUID()}`;
    authorityFixture.domain(org, `${org}.example`);
    const connection = authorityFixture.connection(org, {
      workosConnectionId: connectionId,
      workosOrganizationId: workosOrganization,
    });
    authorityFixture.policy(org, 'required');
    const session = await sessionFor(accountId);
    await owner.query(
      "UPDATE uts.browser_sessions SET amr = '{sso}', handle_amr = '{sso}', sso_connection_id = $2, sso_organization_id = $3, selected_sso_activation = $4 WHERE id = $1",
      [session.sessionId, connectionId, workosOrganization, connection.selectedSsoActivation]
    );
    const otherSession = await sessionFor(accountId);
    const otherConnectionId = `conn_${randomUUID()}`;
    const otherWorkosOrganization = `org_${randomUUID()}`;
    await owner.query(
      "UPDATE uts.browser_sessions SET amr = '{sso}', handle_amr = '{sso}', sso_connection_id = $2, sso_organization_id = $3 WHERE id = $1",
      [otherSession.sessionId, otherConnectionId, otherWorkosOrganization]
    );
    const scopes = Object.values(BITBUCKET_CODE_REVIEW_SCOPES).sort();
    const createLegacyGrant = async () => {
      const created = await grants.create({
        environment,
        handleHash: sha256(session.handle),
        assertion: assertion(),
        purpose: 'git-forge',
        requestingWorkload: 'web',
        scopes,
        orgId: org,
      });
      if (created.outcome !== 'created') throw new Error(`legacy consent: ${created.outcome}`);
      // The row predates the proof columns: its consent carried the proof, but the row stores none.
      await owner.query(
        'UPDATE uts.workflow_grants SET sso_connection_id = NULL, sso_organization_id = NULL WHERE id = $1',
        [created.grantId]
      );
      return created.grantId;
    };
    const copyCreationEvent = async (grantId: string, sessionId: string, at: 'later' | 'same') => {
      await owner.query(
        `INSERT INTO uts.audit_events (event_id, event_type, account_id, event, created_at)
         SELECT event_id, event_type, account_id,
           jsonb_set(event, '{data,attributes,sessionId}', to_jsonb($3::text)),
           CASE WHEN $4 = 'same' THEN created_at ELSE now() + interval '1 minute' END
         FROM uts.audit_events
         WHERE account_id = $1 AND event_type = 'ai.kilo.uts.workflow_grant.created'
           AND event -> 'data' -> 'attributes' ->> 'grantId' = $2
         LIMIT 1`,
        [accountId, grantId, sessionId, at]
      );
    };
    const grantId = await createLegacyGrant();
    const noConsentGrantId = await createLegacyGrant();
    const ambiguousGrantId = await createLegacyGrant();
    const malformedGrantId = await createLegacyGrant();
    // A later transaction's event names a different session and cannot supply or replace consent.
    await copyCreationEvent(grantId, otherSession.sessionId, 'later');
    await copyCreationEvent(noConsentGrantId, otherSession.sessionId, 'later');
    // Two events at the grant's own timestamp are ambiguous and must not be backfilled.
    await copyCreationEvent(ambiguousGrantId, otherSession.sessionId, 'same');
    // Remove only the original, exact-timestamp event of the no-consent grant.
    await owner.query(
      `DELETE FROM uts.audit_events
       WHERE account_id = $1 AND event_type = 'ai.kilo.uts.workflow_grant.created'
         AND event -> 'data' -> 'attributes' ->> 'grantId' = $2::text
         AND created_at = (SELECT created_at FROM uts.workflow_grants WHERE id = $2::uuid)`,
      [accountId, noConsentGrantId]
    );
    // A malformed session reference is a non-match, not a reason to abort the migration.
    await owner.query(
      `UPDATE uts.audit_events
       SET event = jsonb_set(event, '{data,attributes,sessionId}', to_jsonb('not-a-uuid'::text))
       WHERE account_id = $1 AND event_type = 'ai.kilo.uts.workflow_grant.created'
         AND event -> 'data' -> 'attributes' ->> 'grantId' = $2::text
         AND created_at = (SELECT created_at FROM uts.workflow_grants WHERE id = $2::uuid)`,
      [accountId, malformedGrantId]
    );

    const migration = await readFile(
      fileURLToPath(
        new URL('../../drizzle/0078_workflow_grant_proof_repair.sql', import.meta.url).href
      ),
      'utf8'
    );
    await owner.query('BEGIN');
    try {
      await owner.query(migration);
      await owner.query('COMMIT');
    } catch (error) {
      await owner.query('ROLLBACK');
      throw error;
    }

    const proofOf = async (id: string) => {
      const result = await owner.query(
        'SELECT sso_connection_id, sso_organization_id FROM uts.workflow_grants WHERE id = $1',
        [id]
      );
      return result.rows[0];
    };
    expect(await proofOf(grantId)).toEqual({
      sso_connection_id: connectionId,
      sso_organization_id: workosOrganization,
    });
    expect(await proofOf(noConsentGrantId)).toEqual({
      sso_connection_id: null,
      sso_organization_id: null,
    });
    expect(await proofOf(ambiguousGrantId)).toEqual({
      sso_connection_id: null,
      sso_organization_id: null,
    });
    expect(await proofOf(malformedGrantId)).toEqual({
      sso_connection_id: null,
      sso_organization_id: null,
    });

    authorityFixture.member(`bot-code-review-${org}`, org, 'member');
    const pullRequestMint = {
      scope: BITBUCKET_CODE_REVIEW_SCOPES.pullRequest,
      purposes: ['git-forge'],
    };
    expect((await mint(accountId, grantId, pullRequestMint)).outcome).toBe('issued');
    expect((await mint(accountId, noConsentGrantId, pullRequestMint)).outcome).toBe(
      'membership_denied'
    );
    expect((await mint(accountId, ambiguousGrantId, pullRequestMint)).outcome).toBe(
      'membership_denied'
    );
    expect((await mint(accountId, malformedGrantId, pullRequestMint)).outcome).toBe(
      'membership_denied'
    );

    // A rotated connection still refuses: the backfilled proof is compared with the live authority.
    authorityFixture.replaceConnection(org, `conn_${randomUUID()}`);
    expect((await mint(accountId, grantId, pullRequestMint)).outcome).toBe('membership_denied');
  });

  it('fails fast with retryable 40001 when subject-wide operations hold the subject lock', async () => {
    const accountId = await member();
    const grantId = await liveGrant(accountId);
    await owner.query('BEGIN');
    try {
      await owner.query(
        "SELECT pg_advisory_xact_lock(hashtextextended('uts.subject:' || $1::text, 0))",
        [accountId]
      );
      await expect(mint(accountId, grantId)).rejects.toMatchObject({
        failure: 'retryable',
        sqlState: '40001',
      });
    } finally {
      await owner.query('ROLLBACK');
    }
    expect(await mint(accountId, grantId)).toMatchObject({ outcome: 'issued' });
  });

  it('fences a personal mint under a prepared authority hold, then recovers after abort', async () => {
    const accountId = await insertAccount(owner);
    const grantId = await liveGrant(accountId);
    // A prepared hold masks an active account as blocked while the credential removal is in flight.
    await owner.query(
      `INSERT INTO uts.authority_holds (intent_id, subject, predecessor_version, last_version,
         batch_digest, state, saved_status)
       VALUES ($1, $2, 0, 1, decode(repeat('03', 32), 'hex'), 'prepared', 'active')`,
      [randomUUID(), accountId]
    );
    await owner.query(
      "UPDATE uts.accounts SET status = 'blocked', blocked_at = now(), updated_at = now() WHERE id = $1",
      [accountId]
    );
    await expect(mint(accountId, grantId)).rejects.toMatchObject({
      failure: 'retryable',
      sqlState: '40001',
    });
    expect(
      (await auditRows(accountId)).filter(row => row.type === 'ai.kilo.uts.workflow_token.denied')
    ).toHaveLength(0);
    // Aborting the transient hold restores the saved active standing, and the same mint succeeds.
    await owner.query(
      `UPDATE uts.authority_holds SET state = 'aborted', resolved_at = now() WHERE subject = $1`,
      [accountId]
    );
    await owner.query(
      "UPDATE uts.accounts SET status = 'active', blocked_at = NULL, updated_at = now() WHERE id = $1",
      [accountId]
    );
    expect(await mint(accountId, grantId)).toMatchObject({ outcome: 'issued' });
    // A committed block leaves no prepared hold; the personal mint is terminal again.
    await owner.query(`UPDATE uts.authority_holds SET state = 'committed' WHERE subject = $1`, [
      accountId,
    ]);
    await owner.query(
      "UPDATE uts.accounts SET status = 'blocked', blocked_at = coalesce(blocked_at, now()), updated_at = now() WHERE id = $1",
      [accountId]
    );
    expect(await mint(accountId, grantId)).toEqual({ outcome: 'account_inactive' });
  });

  it('refuses another workload, a scope or purpose the grant lacks', async () => {
    const accountId = await member();
    const grantId = await liveGrant(accountId);
    expect((await mint(accountId, grantId, { workload: 'security-auto-analysis' })).outcome).toBe(
      'wrong_workload'
    );
    expect((await mint(accountId, grantId, { scope: 'kilo-gateway:inference' })).outcome).toBe(
      'scope_not_granted'
    );
    expect((await mint(accountId, grantId, { purposes: ['git-forge'] })).outcome).toBe(
      'purpose_not_allowed'
    );
    expect((await mint(accountId, randomUUID())).outcome).toBe('grant_inactive');
  });

  it('refuses a revoked grant, a removed member and a blocked account', async () => {
    const accountId = await member();
    const grantId = await liveGrant(accountId, { orgId: ORG });
    await owner.query(
      "UPDATE uts.workflow_grants SET status = 'revoked', revoked_at = now() WHERE id = $1",
      [grantId]
    );
    expect((await mint(accountId, grantId)).outcome).toBe('grant_inactive');

    const second = await member();
    const secondGrant = await liveGrant(second, { orgId: ORG });
    authorityFixture.forgetMember(second);
    expect((await mint(second, secondGrant)).outcome).toBe('membership_denied');

    const third = await member();
    const thirdGrant = await liveGrant(third, { orgId: ORG });
    await owner.query(
      "UPDATE uts.accounts SET status = 'blocked', blocked_at = now(), updated_at = now() WHERE id = $1",
      [third]
    );
    expect((await mint(third, thirdGrant)).outcome).toBe('account_inactive');
  });
});

describe('the Bitbucket workspace access-token grant revoke', () => {
  const BITBUCKET_SCOPE = 'git-token-service:bitbucket.workspace-access-token';
  const revoke = (grantId: string, orgId: string) =>
    grants.revokeBitbucketWorkspaceAccessToken({
      environment,
      grantId,
      organizationId: orgId,
    });

  it('ends the workspace grant and answers its feed entry on every retry', async () => {
    const accountId = await member();
    const { result } = await created(accountId, {
      purpose: 'git-forge',
      scopes: [BITBUCKET_SCOPE],
      orgId: ORG,
    });
    expect(result.outcome).toBe('created');
    if (result.outcome !== 'created') return;

    // Another organization, and any grant that is not this one scope, are unknown grants.
    expect(await revoke(result.grantId, randomUUID())).toEqual([]);
    const entries = await revoke(result.grantId, ORG);
    expect(entries).toEqual([
      {
        kind: 'workflow_grant',
        id: result.grantId,
        revokedBefore: null,
        revokedAt: expect.any(Number),
        expiresAt: expect.any(Number),
      },
    ]);

    const ended = await owner.query<{ status: string; revoked_at: Date | null }>(
      'SELECT status, revoked_at FROM uts.workflow_grants WHERE id = $1',
      [result.grantId]
    );
    expect(ended.rows[0]?.status).toBe('revoked');
    expect(ended.rows[0]?.revoked_at).not.toBeNull();
    expect((await auditRows(accountId)).map(audit => audit.type)).toContain(
      'ai.kilo.uts.workflow_grant.revoked'
    );

    // A retried retirement answers the same live entry and changes nothing further.
    expect(await revoke(result.grantId, ORG)).toEqual(entries);
  });

  it('leaves a grant of another purpose or scope alone', async () => {
    const accountId = await member();
    const otherScope = await created(accountId, {
      purpose: 'git-forge',
      scopes: [SCOPE],
      orgId: ORG,
    });
    if (otherScope.result.outcome !== 'created') throw new Error('the grant was not created');
    expect(await revoke(otherScope.result.grantId, ORG)).toEqual([]);
    const kept = await owner.query('SELECT status FROM uts.workflow_grants WHERE id = $1', [
      otherScope.result.grantId,
    ]);
    expect(kept.rows[0]).toEqual({ status: 'active' });
  });
});

describe('POST /account/devices/revoke of a workflow grant', () => {
  it('revokes the grant, publishes its feed entry and stays revoked', async () => {
    const accountId = await member();
    const { result, session } = await created(accountId);
    if (result.outcome !== 'created') throw new Error('the grant was not created');

    const revoked = await sessions.revokeDevice({
      environment,
      handleHash: sha256(session.handle),
      assertion: assertion(),
      sid: result.grantId,
    });
    expect(revoked.outcome).toBe('ended');
    if (revoked.outcome !== 'ended') return;
    expect(revoked.feedEntries).toEqual([
      expect.objectContaining({ kind: 'workflow_grant', id: result.grantId }),
    ]);
    const row = await owner.query(
      'SELECT status, revoked_at FROM uts.workflow_grants WHERE id = $1',
      [result.grantId]
    );
    expect(row.rows[0].status).toBe('revoked');
    expect(row.rows[0].revoked_at).not.toBeNull();

    const again = await sessions.revokeDevice({
      environment,
      handleHash: sha256(session.handle),
      assertion: assertion(),
      sid: result.grantId,
    });
    expect(again.outcome).toBe('ended');
    if (again.outcome !== 'ended') return;
    expect(again.feedEntries).toEqual([
      expect.objectContaining({ kind: 'workflow_grant', id: result.grantId }),
    ]);
    await expect(
      owner.query("UPDATE uts.workflow_grants SET status = 'active' WHERE id = $1", [
        result.grantId,
      ])
    ).rejects.toThrow(/cannot change status/);
    await expect(
      owner.query(
        "UPDATE uts.workflow_grants SET revoked_at = revoked_at - interval '1 second' WHERE id = $1",
        [result.grantId]
      )
    ).rejects.toMatchObject({ code: '23514', constraint: 'workflow_grant_revocation_immutable' });
  });

  it('rolls back a revocation with matching audit evidence but no feed entry', async () => {
    const accountId = await insertAccount(owner);
    const { result } = await created(accountId);
    if (result.outcome !== 'created') throw new Error('the grant was not created');
    const { grantId } = result;
    const writer = new IdentityStore(await db.connect('uts_app_b'));
    await expect(
      writer.transaction(async tx => {
        await tx
          .update(workflowGrants)
          .set({ status: 'revoked', revokedAt: sql`now()` })
          .where(eq(workflowGrants.id, grantId));
        await writeAuditEvent(tx, {
          environment,
          type: 'ai.kilo.uts.workflow_grant.revoked',
          classUid: 3002,
          activityId: 2,
          outcome: 'success',
          accountId,
          attributes: { grantId },
        });
      })
    ).rejects.toMatchObject({ sqlState: '23514', constraint: 'workflow_grant_revocation_feed' });
    expect(
      await grants.mint({
        environment,
        workload: 'web',
        grantId,
        scope: SCOPE,
        purposes: ['code-review'],
        lifetimeSeconds: 300,
      })
    ).toMatchObject({ outcome: 'issued' });
    expect(
      (await auditRows(accountId)).filter(row => row.type === 'ai.kilo.uts.workflow_grant.revoked')
    ).toEqual([]);
  });

  it('audits only the winning workflow revocation when requests overlap', async () => {
    const accountId = await insertAccount(owner);
    const { result, session } = await created(accountId);
    if (result.outcome !== 'created') throw new Error('the grant was not created');
    const observer = await db.connectAsOwner();
    const other = identityStoreWebSessions(
      new IdentityStore(await db.connect('uts_app_a')),
      authorityFixture.ports
    );
    const revoke = (store: WebSessionStore) =>
      store.revokeDevice({
        environment,
        handleHash: sha256(session.handle),
        assertion: assertion(),
        sid: result.grantId,
      });
    await owner.query('BEGIN');
    let results: Promise<DeviceRevokeResult[]> | undefined;
    try {
      await owner.query('SELECT id FROM uts.workflow_grants WHERE id = $1 FOR UPDATE', [
        result.grantId,
      ]);
      results = Promise.all([revoke(sessions), revoke(other)]);
      await vi.waitFor(async () => {
        const {
          rows: [row],
        } = await observer.query<{ count: number }>(
          `SELECT count(*)::integer AS count FROM pg_stat_activity
           WHERE datname = current_database() AND usename = 'uts_app_a' AND wait_event_type = 'Lock'`
        );
        expect(row.count).toBe(2);
      });
    } finally {
      await owner.query('COMMIT');
    }
    expect(await results).toEqual(
      Array.from({ length: 2 }, () => ({
        outcome: 'ended',
        feedEntries: [expect.objectContaining({ kind: 'workflow_grant', id: result.grantId })],
      }))
    );
    expect(
      (await auditRows(accountId)).filter(
        audit => audit.type === 'ai.kilo.uts.workflow_grant.revoked'
      )
    ).toHaveLength(1);
  });
});

it('refuses a source-bound workflow grant without its work source', async () => {
  const accountId = await insertAccount(owner);
  const client = await db.connect('uts_app_b');
  await client.query('begin');
  try {
    await client.query('set constraints uts.workflow_grant_source_binding immediate');
    await expect(
      client.query(
        `insert into uts.workflow_grants
         (id,account_id,purpose,requesting_workload,client_id,allowed_scopes,source_bound)
         values ($1,$2,'code-review','web','kilo-web',$3,true)`,
        [randomUUID(), accountId, [SCOPE]]
      )
    ).rejects.toMatchObject({ code: '23514', constraint: 'workflow_source_binding' });
  } finally {
    await client.query('rollback');
  }
});

describe('the audited git-forge migration mint', () => {
  const GITLAB_SCOPE = 'git-token-service:gitlab.credentials.read';
  const GITHUB_SCOPE = 'git-token-service:github-user-authorizations.read';
  const WORKSPACE_SCOPE = 'git-token-service:bitbucket.workspace-access-token';
  const CODE_REVIEW_SCOPES = Object.values(BITBUCKET_CODE_REVIEW_SCOPES);
  const AUTHORIZED_AT = new Date(Date.now() - 60_000).toISOString();
  const migrate = (
    accountId: string,
    org: string | null = ORG,
    scopes = [GITLAB_SCOPE],
    authorizedAt = AUTHORIZED_AT,
    idempotencyKey: string = randomUUID()
  ) =>
    grants.migrateGitForgeGrant({
      environment,
      accountId,
      scopes,
      org,
      authorizedAt,
      idempotencyKey,
      migratedByWorkload: 'web',
    });

  it('stores the grant with its creation audit event for an active member', async () => {
    const accountId = await member();
    const result = await migrate(accountId);
    expect(result.outcome).toBe('created');
    if (result.outcome !== 'created') return;
    const row = await owner.query(
      `SELECT account_id, purpose, requesting_workload, client_id, allowed_scopes, org_id,
         source_bound, status
       FROM uts.workflow_grants WHERE id = $1`,
      [result.grantId]
    );
    expect(row.rows[0]).toEqual({
      account_id: accountId,
      purpose: 'git-forge',
      requesting_workload: 'web',
      client_id: 'kilo-web',
      allowed_scopes: [GITLAB_SCOPE],
      org_id: ORG,
      source_bound: false,
      status: 'active',
    });
    const audits = await auditRows(accountId);
    expect(
      audits.filter(audit => audit.type === 'ai.kilo.uts.workflow_grant.created')
    ).toMatchObject([
      {
        event: {
          data: {
            actor: { kind: 'workload', id: 'web' },
            attributes: { grantId: result.grantId, source: 'server_migration' },
          },
        },
      },
    ]);
    // The grant is a live consent: the web app can mint its one scope from it.
    await expect(
      grants.mint({
        environment,
        workload: 'web',
        grantId: result.grantId,
        scope: GITLAB_SCOPE,
        purposes: ['git-forge'],
        lifetimeSeconds: 300,
      })
    ).resolves.toMatchObject({ outcome: 'issued', subjectId: accountId, orgId: ORG });
  });

  it('refuses a scope outside git-forge, a missing subject, an outsider and enforced SSO', async () => {
    const accountId = await member();
    expect(await migrate(accountId, ORG, [SCOPE])).toEqual({ outcome: 'invalid_scopes' });
    expect(await migrate(accountId, ORG, [])).toEqual({ outcome: 'invalid_scopes' });
    expect(await migrate(`missing-${randomUUID()}`)).toEqual({
      outcome: 'subject_not_found',
      absent: true,
    });
    const outsider = await insertAccount(owner);
    expect(await migrate(outsider)).toEqual({ outcome: 'org_denied' });
    const ssoOrg = randomUUID();
    authorityFixture.member(accountId, ssoOrg, 'member');
    authorityFixture.policy(ssoOrg, 'required');
    expect(await migrate(accountId, ssoOrg)).toEqual({ outcome: 'sso_required' });
    const rows = await owner.query<{ count: number }>(
      'SELECT count(*)::integer AS count FROM uts.workflow_grants WHERE account_id = $1',
      [accountId]
    );
    expect(rows.rows[0].count).toBe(0);
  });

  it('refuses a blocked subject and a removed member', async () => {
    const blocked = await member();
    await owner.query(
      "UPDATE uts.accounts SET status = 'blocked', blocked_at = now(), updated_at = now() WHERE id = $1",
      [blocked]
    );
    expect(await migrate(blocked)).toEqual({ outcome: 'subject_not_found' });
    const removed = await member();
    authorityFixture.removeMember(removed, ORG);
    expect(await migrate(removed)).toEqual({ outcome: 'org_denied' });
  });

  it('answers the retryable hold refusal under a prepared authority hold, then mints once it aborts', async () => {
    const accountId = await member();
    // A prepared hold masks the account as blocked; without the fence this answered
    // `subject_not_found` and the web backfill recorded a false six-hour cooldown.
    await owner.query(
      `INSERT INTO uts.authority_holds (intent_id, subject, predecessor_version, last_version,
         batch_digest, state, saved_status)
       VALUES ($1, $2, 0, 1, decode(repeat('03', 32), 'hex'), 'prepared', 'active')`,
      [randomUUID(), accountId]
    );
    await owner.query(
      "UPDATE uts.accounts SET status = 'blocked', blocked_at = now(), updated_at = now() WHERE id = $1",
      [accountId]
    );
    await expect(migrate(accountId)).rejects.toMatchObject({
      failure: 'retryable',
      sqlState: '40001',
    });
    // Aborting the hold restores the saved active standing, and the same mint succeeds.
    await owner.query(
      `UPDATE uts.authority_holds SET state = 'aborted', resolved_at = now() WHERE subject = $1`,
      [accountId]
    );
    await owner.query(
      "UPDATE uts.accounts SET status = 'active', blocked_at = NULL, updated_at = now() WHERE id = $1",
      [accountId]
    );
    expect(await migrate(accountId)).toMatchObject({ outcome: 'created' });
  });

  it('refuses a scope set that names no single forge connection', async () => {
    const accountId = await member();
    const cases: [string[], string | null][] = [
      [CODE_REVIEW_SCOPES.slice(0, 2), ORG],
      [[WORKSPACE_SCOPE, ...CODE_REVIEW_SCOPES], ORG],
      [[GITHUB_SCOPE, GITLAB_SCOPE], null],
      [[GITHUB_SCOPE], ORG],
      [[WORKSPACE_SCOPE], null],
      [[GITLAB_SCOPE, GITLAB_SCOPE], null],
      [[WORKSPACE_SCOPE, CODE_REVIEW_SCOPES[0]], ORG],
    ];
    for (const [scopes, org] of cases) {
      expect(await migrate(accountId, org, scopes), scopes.join(',')).toEqual({
        outcome: 'invalid_scopes',
      });
    }
    const rows = await owner.query<{ count: number }>(
      'SELECT count(*)::integer AS count FROM uts.workflow_grants WHERE account_id = $1',
      [accountId]
    );
    expect(rows.rows[0].count).toBe(0);
  });

  it('refuses an authorization instant in the future beyond the clock skew', async () => {
    const accountId = await member();
    const future = new Date(Date.now() + 60 * 60_000).toISOString();
    expect(await migrate(accountId, ORG, [GITLAB_SCOPE], future)).toEqual({
      outcome: 'invalid_request',
    });
    const unparseable = await migrate(accountId, ORG, [GITLAB_SCOPE], 'not-a-date');
    expect(unparseable).toEqual({ outcome: 'invalid_request' });
  });

  it('refuses an authorization a later account revocation outlived', async () => {
    const accountId = await member();
    await owner.query(
      `UPDATE uts.accounts SET revoked_before = now() - interval '10 minutes', updated_at = now()
       WHERE id = $1`,
      [accountId]
    );
    const hourAgo = new Date(Date.now() - 60 * 60_000).toISOString();
    expect(await migrate(accountId, ORG, [GITLAB_SCOPE], hourAgo)).toEqual({
      outcome: 'subject_revoked',
    });
    // An authorization after the cutoff is the subject's live consent again.
    expect(await migrate(accountId, ORG, [GITLAB_SCOPE])).toMatchObject({ outcome: 'created' });
  });

  it('refuses an authorization a later revocation row outlived', async () => {
    const accountId = await member();
    await owner.query(
      `INSERT INTO uts.revocations (kind, subject_id, revoked_before, feed_expires_at)
       VALUES ('subject', $1, now() - interval '10 minutes', now() + interval '1 hour')`,
      [accountId]
    );
    const hourAgo = new Date(Date.now() - 60 * 60_000).toISOString();
    expect(await migrate(accountId, ORG, [GITLAB_SCOPE], hourAgo)).toEqual({
      outcome: 'subject_revoked',
    });
    expect(await migrate(accountId, ORG, [GITLAB_SCOPE])).toMatchObject({ outcome: 'created' });
  });

  it('replays one checkpoint key as the same grant with one creation audit event', async () => {
    const accountId = await member();
    const idempotencyKey = `backfill-${randomUUID()}`;
    const first = await migrate(accountId, ORG, [GITLAB_SCOPE], AUTHORIZED_AT, idempotencyKey);
    const replay = await migrate(accountId, ORG, [GITLAB_SCOPE], AUTHORIZED_AT, idempotencyKey);
    expect(replay).toEqual(first);
    if (first.outcome !== 'created')
      throw new Error(`the migration minted nothing: ${first.outcome}`);
    const rows = await owner.query<{ id: string; count: number }>(
      `SELECT min(id::text) AS id, count(*)::integer AS count
       FROM uts.workflow_grants WHERE account_id = $1`,
      [accountId]
    );
    expect(rows.rows[0]).toEqual({ id: first.grantId, count: 1 });
    const created = (await auditRows(accountId)).filter(
      audit => audit.type === 'ai.kilo.uts.workflow_grant.created'
    );
    expect(created).toHaveLength(1);
    expect(created[0].event.data).toMatchObject({
      attributes: { grantId: first.grantId, idempotencyKey },
    });
  });
});

describe('the audited git-forge migration revocation', () => {
  const GITLAB_SCOPE = 'git-token-service:gitlab.credentials.read';
  const AUTHORIZED_AT = new Date(Date.now() - 60_000).toISOString();

  async function migrated(
    accountId: string,
    idempotencyKey: string = randomUUID()
  ): Promise<string> {
    const result = await grants.migrateGitForgeGrant({
      environment,
      accountId,
      scopes: [GITLAB_SCOPE],
      org: ORG,
      authorizedAt: AUTHORIZED_AT,
      idempotencyKey,
      migratedByWorkload: 'web',
    });
    if (result.outcome !== 'created') {
      throw new Error(`the migration minted nothing: ${result.outcome}`);
    }
    return result.grantId;
  }

  it('ends the migration grant with its audit row and republishes the feed entry on retry', async () => {
    const accountId = await member();
    const grantId = await migrated(accountId);
    const revoke = { environment, grantId, accountId, revokedByWorkload: 'web' };
    const entries = await grants.revokeMigratedGitForgeGrant(revoke);
    expect(entries).toEqual([expect.objectContaining({ kind: 'workflow_grant', id: grantId })]);
    const row = await owner.query<{ status: string; revoked_at: Date | null }>(
      'SELECT status, revoked_at FROM uts.workflow_grants WHERE id = $1',
      [grantId]
    );
    expect(row.rows[0].status).toBe('revoked');
    expect(row.rows[0].revoked_at).not.toBeNull();
    const revoked = (await auditRows(accountId)).filter(
      audit => audit.type === 'ai.kilo.uts.workflow_grant.revoked'
    );
    expect(revoked).toMatchObject([
      {
        event: {
          data: {
            actor: { kind: 'workload', id: 'web' },
            attributes: { grantIds: [grantId], reason: 'migration_abandoned' },
          },
        },
      },
    ]);
    expect(await grants.revokeMigratedGitForgeGrant(revoke)).toEqual([
      expect.objectContaining({ kind: 'workflow_grant', id: grantId }),
    ]);
    expect(
      await grants.mint({
        environment,
        workload: 'web',
        grantId,
        scope: GITLAB_SCOPE,
        purposes: ['git-forge'],
        lifetimeSeconds: 300,
      })
    ).toMatchObject({ outcome: 'grant_inactive' });
  });

  it('never ends a browser-consented grant or another account’s grant', async () => {
    const accountId = await member();
    const session = await sessionFor(accountId);
    const consent = await grants.create({
      environment,
      handleHash: sha256(session.handle),
      assertion: assertion(),
      purpose: 'git-forge',
      requestingWorkload: 'web',
      scopes: [GITLAB_SCOPE],
      orgId: ORG,
    });
    if (consent.outcome !== 'created') {
      throw new Error(`the consent minted nothing: ${consent.outcome}`);
    }
    const migrationGrantId = await migrated(accountId);
    const otherAccount = await member();
    const revoke = (grantId: string, account: string) => ({
      environment,
      grantId,
      accountId: account,
      revokedByWorkload: 'web',
    });

    expect(await grants.revokeMigratedGitForgeGrant(revoke(consent.grantId, accountId))).toEqual(
      []
    );
    expect(
      await grants.revokeMigratedGitForgeGrant(revoke(migrationGrantId, otherAccount))
    ).toEqual([]);
    const rows = await owner.query<{ id: string; status: string }>(
      'SELECT id, status FROM uts.workflow_grants WHERE id IN ($1, $2)',
      [consent.grantId, migrationGrantId]
    );
    expect(rows.rows).toEqual(
      expect.arrayContaining([
        { id: consent.grantId, status: 'active' },
        { id: migrationGrantId, status: 'active' },
      ])
    );
    // The migration grant still ends for the account that owns it.
    expect(await grants.revokeMigratedGitForgeGrant(revoke(migrationGrantId, accountId))).toEqual([
      expect.objectContaining({ id: migrationGrantId }),
    ]);
  });

  it('ends the grant from the connection fields the backfill re-presents', async () => {
    const accountId = await member();
    const idempotencyKey = `backfill-${randomUUID()}`;
    const grantId = await migrated(accountId, idempotencyKey);
    expect(
      await grants.revokeMigratedGitForgeGrant({
        environment,
        accountId,
        revokedByWorkload: 'web',
        idempotencyKey,
        scopes: [GITLAB_SCOPE],
        org: ORG,
      })
    ).toEqual([expect.objectContaining({ kind: 'workflow_grant', id: grantId })]);
    const row = await owner.query<{ status: string }>(
      'SELECT status FROM uts.workflow_grants WHERE id = $1',
      [grantId]
    );
    expect(row.rows[0].status).toBe('revoked');
    // A derived revocation of a scope set that names no connection ends nothing.
    expect(
      await grants.revokeMigratedGitForgeGrant({
        environment,
        accountId,
        revokedByWorkload: 'web',
        idempotencyKey: `other-${randomUUID()}`,
        scopes: ['git-token-service:bitbucket.workspace-access-token'],
        org: null,
      })
    ).toEqual([]);
  });

  it('cancels a grant that never existed so a late mint cannot create it', async () => {
    const accountId = await member();
    const idempotencyKey = `backfill-${randomUUID()}`;
    const grantId = await deriveMigratedGitForgeGrantId({
      environment,
      accountId,
      org: ORG,
      scopes: [GITLAB_SCOPE],
      idempotencyKey,
    });

    // The retirement reaches the store before the delayed mint created any row.
    expect(
      await grants.revokeMigratedGitForgeGrant({
        environment,
        accountId,
        revokedByWorkload: 'web',
        idempotencyKey,
        scopes: [GITLAB_SCOPE],
        org: ORG,
      })
    ).toEqual([]);
    // No row exists yet, so no consumer holds a token: the cancellation is durable and names the
    // abandoning account, and it publishes no ownerless feed entry another account's retirement
    // could plant against the grant's real owner.
    const retired = await owner.query<{ grant_id: string; account_id: string }>(
      'SELECT grant_id, account_id FROM uts.retired_workflow_migrations WHERE grant_id = $1',
      [grantId]
    );
    expect(retired.rows).toEqual([{ grant_id: grantId, account_id: accountId }]);
    const feed = await owner.query<{ kind: string }>(
      `SELECT kind FROM uts.revocations WHERE kind = 'workflow_grant' AND subject_id = $1`,
      [grantId]
    );
    expect(feed.rows).toHaveLength(0);

    // The mint that arrives late refuses the tombstoned grant and creates no row.
    expect(
      await grants.migrateGitForgeGrant({
        environment,
        accountId,
        scopes: [GITLAB_SCOPE],
        org: ORG,
        authorizedAt: AUTHORIZED_AT,
        idempotencyKey,
        migratedByWorkload: 'web',
      })
    ).toEqual({ outcome: 'subject_revoked' });
    const rows = await owner.query<{ count: number }>(
      'SELECT count(*)::integer AS count FROM uts.workflow_grants WHERE account_id = $1',
      [accountId]
    );
    expect(rows.rows[0].count).toBe(0);
  });

  it('ends the grant after its creation audit rows are purged', async () => {
    const accountId = await member();
    const idempotencyKey = `backfill-${randomUUID()}`;
    const grantId = await migrated(accountId, idempotencyKey);
    const purged = await owner.query(
      `DELETE FROM uts.audit_events
        WHERE event_type = 'ai.kilo.uts.workflow_grant.created' AND account_id = $1`,
      [accountId]
    );
    expect(purged.rowCount ?? 0).toBeGreaterThan(0);

    // The grant's own provenance outlives the audit partitions: a replay is still the same grant
    // and a retirement still ends it.
    expect(
      await grants.migrateGitForgeGrant({
        environment,
        accountId,
        scopes: [GITLAB_SCOPE],
        org: ORG,
        authorizedAt: AUTHORIZED_AT,
        idempotencyKey,
        migratedByWorkload: 'web',
      })
    ).toEqual({ outcome: 'created', grantId });
    const provenance = await owner.query<{ server_migration: boolean }>(
      'SELECT server_migration FROM uts.workflow_grants WHERE id = $1',
      [grantId]
    );
    expect(provenance.rows).toEqual([{ server_migration: true }]);
    expect(
      await grants.revokeMigratedGitForgeGrant({
        environment,
        grantId,
        accountId,
        revokedByWorkload: 'web',
      })
    ).toEqual([expect.objectContaining({ kind: 'workflow_grant', id: grantId })]);
    const row = await owner.query<{ status: string }>(
      'SELECT status FROM uts.workflow_grants WHERE id = $1',
      [grantId]
    );
    expect(row.rows[0].status).toBe('revoked');
  });

  it('keeps a pre-mint cancellation after the feed entry expires', async () => {
    const accountId = await member();
    const idempotencyKey = `backfill-${randomUUID()}`;
    const grantId = await deriveMigratedGitForgeGrantId({
      environment,
      accountId,
      org: ORG,
      scopes: [GITLAB_SCOPE],
      idempotencyKey,
    });
    const revoke = {
      environment,
      accountId,
      revokedByWorkload: 'web',
      idempotencyKey,
      scopes: [GITLAB_SCOPE],
      org: ORG,
    };
    expect(await grants.revokeMigratedGitForgeGrant(revoke)).toEqual([]);
    const retired = await owner.query<{ grant_id: string; account_id: string }>(
      'SELECT grant_id, account_id FROM uts.retired_workflow_migrations WHERE grant_id = $1',
      [grantId]
    );
    expect(retired.rows).toEqual([{ grant_id: grantId, account_id: accountId }]);

    // The 20-minute window the old feed entry lived in has long expired (and no entry was written
    // for a grant that never existed): the durable tombstone alone must refuse the mint.
    await owner.query(
      `DELETE FROM uts.revocations WHERE kind = 'workflow_grant' AND subject_id = $1`,
      [grantId]
    );
    expect(
      await grants.migrateGitForgeGrant({
        environment,
        accountId,
        scopes: [GITLAB_SCOPE],
        org: ORG,
        authorizedAt: AUTHORIZED_AT,
        idempotencyKey,
        migratedByWorkload: 'web',
      })
    ).toEqual({ outcome: 'subject_revoked' });
    const rows = await owner.query<{ count: number }>(
      'SELECT count(*)::integer AS count FROM uts.workflow_grants WHERE account_id = $1',
      [accountId]
    );
    expect(rows.rows[0].count).toBe(0);
  });

  it('keeps a cancellation recorded for another account from blocking the owner', async () => {
    const accountId = await member();
    const otherAccountId = await member();
    const idempotencyKey = `backfill-${randomUUID()}`;
    const grantId = await deriveMigratedGitForgeGrantId({
      environment,
      accountId,
      org: ORG,
      scopes: [GITLAB_SCOPE],
      idempotencyKey,
    });

    // A retirement that names another account records its own tombstone, and it publishes no
    // ownerless feed entry that would block the grant's real owner for its 20-minute window.
    expect(
      await grants.revokeMigratedGitForgeGrant({
        environment,
        grantId,
        accountId: otherAccountId,
        revokedByWorkload: 'web',
      })
    ).toEqual([]);
    const retired = await owner.query<{ account_id: string }>(
      'SELECT account_id FROM uts.retired_workflow_migrations WHERE grant_id = $1',
      [grantId]
    );
    expect(retired.rows).toEqual([{ account_id: otherAccountId }]);

    // The owner's delayed mint still creates the grant it derives.
    expect(
      await grants.migrateGitForgeGrant({
        environment,
        accountId,
        scopes: [GITLAB_SCOPE],
        org: ORG,
        authorizedAt: AUTHORIZED_AT,
        idempotencyKey,
        migratedByWorkload: 'web',
      })
    ).toEqual({ outcome: 'created', grantId });
  });

  it('still refuses a mint an older Worker cancelled through the feed alone', async () => {
    const accountId = await member();
    const idempotencyKey = `backfill-${randomUUID()}`;
    const grantId = await deriveMigratedGitForgeGrantId({
      environment,
      accountId,
      org: ORG,
      scopes: [GITLAB_SCOPE],
      idempotencyKey,
    });
    // A Worker from before the durable table recorded the cancellation only as the 20-minute feed
    // entry: the mint keeps honouring it for the rest of that window.
    await owner.query(
      `INSERT INTO uts.revocations (kind, subject_id, feed_expires_at)
       VALUES ('workflow_grant', $1, now() + interval '20 minutes')`,
      [grantId]
    );
    expect(
      await grants.migrateGitForgeGrant({
        environment,
        accountId,
        scopes: [GITLAB_SCOPE],
        org: ORG,
        authorizedAt: AUTHORIZED_AT,
        idempotencyKey,
        migratedByWorkload: 'web',
      })
    ).toEqual({ outcome: 'subject_revoked' });
  });

  it('never resurrects a revoked migration grant when its checkpoint key replays', async () => {
    const accountId = await member();
    const idempotencyKey = `backfill-${randomUUID()}`;
    const grantId = await migrated(accountId, idempotencyKey);
    expect(
      await grants.revokeMigratedGitForgeGrant({
        environment,
        accountId,
        revokedByWorkload: 'web',
        idempotencyKey,
        scopes: [GITLAB_SCOPE],
        org: ORG,
      })
    ).toEqual([expect.objectContaining({ kind: 'workflow_grant', id: grantId })]);
    const replay = await grants.migrateGitForgeGrant({
      environment,
      accountId,
      scopes: [GITLAB_SCOPE],
      org: ORG,
      authorizedAt: AUTHORIZED_AT,
      idempotencyKey,
      migratedByWorkload: 'web',
    });
    expect(replay).toEqual({ outcome: 'subject_revoked' });
    const rows = await owner.query<{ id: string; status: string }>(
      'SELECT id, status FROM uts.workflow_grants WHERE account_id = $1',
      [accountId]
    );
    expect(rows.rows).toEqual([{ id: grantId, status: 'revoked' }]);
    const created = (await auditRows(accountId)).filter(
      audit => audit.type === 'ai.kilo.uts.workflow_grant.created'
    );
    expect(created).toHaveLength(1);
  });

  it('audits a pre-mint cancellation once, and not again on a retry', async () => {
    const accountId = await member();
    const revoke = {
      environment,
      accountId,
      revokedByWorkload: 'web',
      idempotencyKey: `backfill-${randomUUID()}`,
      scopes: [GITLAB_SCOPE],
      org: ORG,
    };
    expect(await grants.revokeMigratedGitForgeGrant(revoke)).toEqual([]);
    expect(await grants.revokeMigratedGitForgeGrant(revoke)).toEqual([]);
    const cancelled = (await auditRows(accountId)).filter(
      audit => audit.type === 'ai.kilo.uts.workflow_grant.migration_cancelled'
    );
    expect(cancelled).toMatchObject([
      {
        event: {
          data: {
            actor: { kind: 'workload', id: 'web' },
            attributes: { reason: 'migration_abandoned' },
          },
        },
      },
    ]);
  });

  it('answers unproven for an active unflagged grant whose creation audit is gone', async () => {
    const accountId = await member();
    const grantId = randomUUID();
    await owner.query(
      `INSERT INTO uts.workflow_grants
        (id, account_id, purpose, requesting_workload, client_id, allowed_scopes, org_id,
         server_migration)
       VALUES ($1, $2, 'git-forge', 'web', 'kilo-web', ARRAY[$3::text], $4, false)`,
      [grantId, accountId, GITLAB_SCOPE, ORG]
    );
    expect(
      await grants.revokeMigratedGitForgeGrant({
        environment,
        grantId,
        accountId,
        revokedByWorkload: 'web',
      })
    ).toEqual({ outcome: 'unproven' });
    const row = await owner.query<{ status: string }>(
      'SELECT status FROM uts.workflow_grants WHERE id = $1',
      [grantId]
    );
    expect(row.rows).toEqual([{ status: 'active' }]);
  });
});
