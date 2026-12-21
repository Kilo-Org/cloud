import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  KILO_API_HOME_WIDGET_SCOPE,
  KILO_API_PROFILE_READ_SCOPE,
  KILO_API_UTS_SCOPES,
  KILO_GATEWAY_INFERENCE_SCOPE,
} from '@kilocode/uts-contracts';
import { WorktreeGrantBindingSchema } from '@kilocode/worker-utils/worktree-runtime-grant';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { IdentityStore } from '../../src/db/client';
import { worktreeGrant } from '../../src/exchange/workspace-grant-store';
import { identityStoreGrants } from '../../src/grants/store';
import { type SandboxGrantInput, identityStoreSandboxGrants } from '../../src/sandbox/store';
import { type AuthorityPorts, resolveOrgAuthority } from '../../src/sso-authority/ports';
import {
  TestDatabase,
  insertAccount,
  insertBrowserSession,
  insertDeviceSession,
  proofOf,
  randomHash,
} from './harness';
import { AuthorityFixture } from './sso-stub';

/**
 * The versioned org-authority fence: a prefetched `member` answer read at user-stream
 * `authority_version = V` must not mint after a subject operation committed at `V + 1`
 * (a membership removal the answer cannot have seen). The mint refuses retryable
 * (`40001`) so the caller re-prefetches, and issues nothing. An answer with no version
 * (old Web) dual-accepts, and a fresh answer at or above the newest operation mints.
 * Every case builds its own account and subject operation, so no case depends on an
 * earlier one's rows, and counts are that account's own.
 */

const fixture = new AuthorityFixture();
const VERSION = 41;
const environment = 'development' as const;
const sha256 = (value: string) => createHash('sha256').update(value).digest();

let db: TestDatabase;
let owner: pg.Client;
let identity: IdentityStore;

beforeAll(async () => {
  db = await TestDatabase.create();
  owner = await db.connectAsOwner();
  identity = new IdentityStore(await db.connect('uts_app_a'));
});
afterAll(() => db.drop());

/** Ports whose orgs answer carries `authority_version`, or none for an old Web. */
function portsAt(version: number | undefined): AuthorityPorts {
  return {
    orgs: async input => {
      const answer = await fixture.orgs(input);
      return answer.outcome === 'ok' && version !== undefined
        ? { ...answer, authority_version: version }
        : answer;
    },
    sso: fixture.sso,
  };
}

/** One case's own account and open (non-SSO) organization it belongs to. */
async function setup() {
  const accountId = await insertAccount(owner);
  const orgId = randomUUID();
  fixture.organization(orgId).policy(orgId, 'off').member(accountId, orgId, 'member');
  return { accountId, orgId };
}

/** A membership-sync subject operation for `accountId` committed at `version`. */
async function insertSubjectOperation(accountId: string, version: number) {
  await owner.query(
    `INSERT INTO uts.subject_operations
       (operation_id, operation, target, source_version, feed_entries, created_at, expires_at)
     VALUES ($1, 'membership_sync', $2, $3, '[]'::jsonb, now(), now() + interval '7 days')`,
    [randomUUID(), accountId, version]
  );
}

function sandboxInput(accountId: string, orgId: string): SandboxGrantInput {
  return {
    accountId,
    orgId,
    sessionId: `session-${randomUUID()}:0`,
    authorizationId: `auth-${randomUUID()}`,
    allocationId: `alloc-${randomUUID()}`,
    scopes: ['kilo-api:profile.read'],
    ttlSeconds: 3600,
    requestedAt: new Date(),
  };
}

async function sandboxGrantCount(accountId: string): Promise<number> {
  const { rows } = await owner.query<{ count: number }>(
    'SELECT count(*)::int AS count FROM uts.sandbox_grants WHERE account_id = $1',
    [accountId]
  );
  return rows[0].count;
}

/** A live first-party refresh grant of `accountId`, inserted as a code exchange stored it. */
async function refreshGrant(
  accountId: string,
  client: { id: string; clientClass: 'desktop' | 'mobile'; scopes: string[] }
) {
  const sessionId = await insertDeviceSession(owner, accountId, client.clientClass);
  const grantId = randomUUID();
  const token = `kilo_rt_${randomBytes(48).toString('base64url')}`;
  const jkt = randomBytes(32);
  await owner.query(
    `INSERT INTO uts.refresh_grants (
       id, account_id, device_session_id, client_id, client_class, token_hash, dpop_jkt,
       allowed_scopes, org_id, idle_expires_at, expires_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NULL, now() + interval '30 days',
       now() + interval '180 days')`,
    [
      grantId,
      accountId,
      sessionId,
      client.id,
      client.clientClass,
      sha256(token),
      jkt,
      client.scopes,
    ]
  );
  return { grantId, tokenHash: sha256(token), jkt };
}

const fenced = { failure: 'retryable', sqlState: '40001' } as const;

describe('versioned org-authority fence', () => {
  it('refuses retryable and issues nothing when a newer subject operation fences the answer', async () => {
    const { accountId, orgId } = await setup();
    await insertSubjectOperation(accountId, VERSION + 1);
    const store = identityStoreSandboxGrants(identity, portsAt(VERSION), environment);
    await expect(store.issue(sandboxInput(accountId, orgId))).rejects.toMatchObject(fenced);
    expect(await sandboxGrantCount(accountId)).toBe(0);
  });

  it('dual-accepts an answer with no authority version (old Web)', async () => {
    const { accountId, orgId } = await setup();
    await insertSubjectOperation(accountId, VERSION + 1);
    const store = identityStoreSandboxGrants(identity, portsAt(undefined), environment);
    await expect(store.issue(sandboxInput(accountId, orgId))).resolves.toMatchObject({
      outcome: 'issued',
    });
    expect(await sandboxGrantCount(accountId)).toBe(1);
  });

  it('mints on a fresh answer at the newest subject operation version', async () => {
    const { accountId, orgId } = await setup();
    await insertSubjectOperation(accountId, VERSION + 1);
    const store = identityStoreSandboxGrants(identity, portsAt(VERSION + 1), environment);
    await expect(store.issue(sandboxInput(accountId, orgId))).resolves.toMatchObject({
      outcome: 'issued',
    });
    expect(await sandboxGrantCount(accountId)).toBe(1);
  });

  it('fences a silent-org refresh from a personal grant against the requested-org answer', async () => {
    const { accountId, orgId } = await setup();
    const grant = await refreshGrant(accountId, {
      id: 'kilo-cli',
      clientClass: 'desktop',
      scopes: [KILO_API_PROFILE_READ_SCOPE, KILO_GATEWAY_INFERENCE_SCOPE],
    });
    await insertSubjectOperation(accountId, VERSION + 1);
    const refresh = (ports: AuthorityPorts) =>
      identityStoreGrants(identity, ports).refreshFirstParty({
        environment,
        tokenHash: grant.tokenHash,
        grantId: grant.grantId,
        clientId: 'kilo-cli',
        proof: proofOf(grant.jkt),
        requestedOrgId: orgId,
        scopes: [KILO_API_UTS_SCOPES.permissionPolicyRead],
        resources: ['kilo-api'],
      });
    await expect(refresh(portsAt(VERSION))).rejects.toMatchObject(fenced);
    await expect(refresh(portsAt(VERSION + 1))).resolves.toMatchObject({
      outcome: 'issued',
      orgId,
    });
  });

  it('reads the silent-org fence only under the shared subject lock', async () => {
    const { accountId, orgId } = await setup();
    const grant = await refreshGrant(accountId, {
      id: 'kilo-cli',
      clientClass: 'desktop',
      scopes: [KILO_API_PROFILE_READ_SCOPE, KILO_GATEWAY_INFERENCE_SCOPE],
    });
    await insertSubjectOperation(accountId, VERSION + 1);
    // One proof for every attempt: an attempt that consumed it before refusing would make the
    // final fresh attempt answer `dpop_replay` instead of issuing, so its success also proves
    // no write preceded the lock or the fence.
    const proof = proofOf(grant.jkt);
    const refresh = (ports: AuthorityPorts) =>
      identityStoreGrants(identity, ports).refreshFirstParty({
        environment,
        tokenHash: grant.tokenHash,
        grantId: grant.grantId,
        clientId: 'kilo-cli',
        proof,
        requestedOrgId: orgId,
        scopes: [KILO_API_UTS_SCOPES.permissionPolicyRead],
        resources: ['kilo-api'],
      });
    // A membership removal in flight holds the subject lock exclusively. The committed newer
    // operation already fences this answer, so a fence read before the shared lock would throw
    // retryable here; answering `temporarily_unavailable` instead proves the shared-lock
    // attempt (and its outcome mapping) runs first and the fence never reads unlocked.
    const blocker = await db.connectAsOwner();
    await blocker.query('BEGIN');
    try {
      await blocker.query(
        `SELECT pg_advisory_xact_lock(hashtextextended('uts.subject:' || $1::text, 0))`,
        [accountId]
      );
      await expect(refresh(portsAt(VERSION))).resolves.toEqual({
        outcome: 'temporarily_unavailable',
      });
      await blocker.query('COMMIT');
    } finally {
      await blocker.end();
    }
    // With the lock free, the same stale answer meets the fence under the shared lock and
    // refuses retryable; only a fresh answer mints.
    await expect(refresh(portsAt(VERSION))).rejects.toMatchObject(fenced);
    await expect(refresh(portsAt(VERSION + 1))).resolves.toMatchObject({
      outcome: 'issued',
      orgId,
    });
  });

  it('fences a cross-org widget exchange from a personal parent grant', async () => {
    const { accountId, orgId } = await setup();
    const parent = await refreshGrant(accountId, {
      id: 'kilo-mobile',
      clientClass: 'mobile',
      scopes: [KILO_API_HOME_WIDGET_SCOPE],
    });
    await insertSubjectOperation(accountId, VERSION + 1);
    const exchange = (ports: AuthorityPorts) =>
      identityStoreGrants(identity, ports).exchangeHomeWidget({
        environment,
        parentTokenHash: parent.tokenHash,
        parentGrantId: parent.grantId,
        clientId: 'kilo-mobile',
        proof: proofOf(parent.jkt),
        widgetGrantId: randomUUID(),
        widgetTokenHash: randomBytes(32),
        scope: KILO_API_HOME_WIDGET_SCOPE,
        orgId,
      });
    await expect(exchange(portsAt(VERSION))).rejects.toMatchObject(fenced);
    await expect(exchange(portsAt(VERSION + 1))).resolves.toMatchObject({
      outcome: 'issued',
      orgId,
    });
    const { rows } = await owner.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM uts.refresh_grants WHERE parent_grant_id = $1',
      [parent.grantId]
    );
    // Only the fresh (unfenced) exchange wrote a widget grant.
    expect(rows[0].count).toBe(1);
  });

  it('fences worktree renew, not only issue', async () => {
    const { accountId, orgId } = await setup();
    const sessionId = await insertBrowserSession(owner, accountId);
    const issuedAt = new Date();
    await owner.query(
      "UPDATE uts.browser_sessions SET handle_hash=$3, handle_issued_at=$2, handle_auth_time=$2, handle_amr='{oauth}' WHERE id=$1",
      [sessionId, issuedAt, randomHash()]
    );
    const source = { id: sessionId, issuedAt, kid: 'fence-fixture' };
    const destination = {
      grantId: randomUUID(),
      destinationSessionId: `workspace_${randomUUID()}` as const,
      destinationKiloSessionId: 'ses_destination',
      ownerId: accountId,
      organizationId: null,
    };
    const binding = WorktreeGrantBindingSchema.parse({
      ...destination,
      sourceSessionId: `workspace_${randomUUID()}`,
      sourceKiloSessionId: 'ses_source',
      worktreeId: `worktree_${randomUUID()}`,
      operationKey: randomUUID(),
      allocationId: 'allocation',
      payer: { type: 'personal', userId: accountId },
    });
    const authority = await resolveOrgAuthority(portsAt(VERSION), accountId, orgId);
    expect(
      await worktreeGrant(
        identity,
        environment,
        { action: 'issue', admission: 'fixture', binding },
        destination,
        source,
        authority
      )
    ).not.toBeNull();
    await insertSubjectOperation(accountId, VERSION + 1);
    await expect(
      worktreeGrant(
        identity,
        environment,
        { action: 'renew', binding },
        destination,
        null,
        authority
      )
    ).rejects.toMatchObject(fenced);
    const fresh = await resolveOrgAuthority(portsAt(VERSION + 1), accountId, orgId);
    expect(
      await worktreeGrant(
        identity,
        environment,
        { action: 'renew', binding },
        destination,
        null,
        fresh
      )
    ).not.toBeNull();
  });
});
