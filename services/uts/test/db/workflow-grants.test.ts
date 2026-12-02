import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { AuditEventSchema } from '@kilocode/sts-contracts';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { JtiUse } from '../../src/bff/client-auth';
import { type WebSessionStore, identityStoreWebSessions } from '../../src/bff/store';
import { IdentityStore } from '../../src/db/client';
import {
  type WorkflowGrantStore,
  identityStoreWorkflowGrants,
} from '../../src/workflow-grants/store';
import { TestDatabase, insertAccount, insertBrowserSession } from './harness';

/**
 * The durable workflow grant statements (migration 0038) through the Worker's own store, run as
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
  grants = identityStoreWorkflowGrants(app);
  sessions = identityStoreWebSessions(app);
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

async function member(role = 'member') {
  const accountId = await insertAccount(owner);
  await owner.query(
    'INSERT INTO uts.org_memberships (org_id, account_id, role, event_version) VALUES ($1, $2, $3, 1)',
    [ORG, accountId, role]
  );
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

  it('issues for the grant workload and writes the token audit row', async () => {
    const accountId = await member();
    const grantId = await liveGrant(accountId, { orgId: ORG });
    const result = await mint(accountId, grantId);
    expect(result.outcome).toBe('issued');
    if (result.outcome !== 'issued') return;
    expect(result.subjectId).toBe(accountId);
    expect(result.orgId).toBe(ORG);
    expect(result.purpose).toBe('code-review');
    const audits = await auditRows(accountId);
    expect(audits.map(audit => audit.type)).toContain('ai.kilo.uts.workflow_token.issued');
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
    await owner.query('DELETE FROM uts.org_memberships WHERE account_id = $1', [second]);
    expect((await mint(second, secondGrant)).outcome).toBe('membership_denied');

    const third = await member();
    const thirdGrant = await liveGrant(third, { orgId: ORG });
    await owner.query(
      "UPDATE uts.accounts SET status = 'blocked', blocked_at = now(), updated_at = now() WHERE id = $1",
      [third]
    );
    expect((await mint(third, thirdGrant)).outcome).toBe('account_inactive');
  });

  it('refuses a grant created before a subject-wide revocation', async () => {
    const accountId = await member();
    const grantId = await liveGrant(accountId);
    await owner.query(
      'UPDATE uts.accounts SET revoked_before = now(), updated_at = now() WHERE id = $1',
      [accountId]
    );
    expect((await mint(accountId, grantId)).outcome).toBe('grant_inactive');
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
  });
});
