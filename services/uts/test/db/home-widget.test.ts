import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  KILO_API_HOME_WIDGET_SCOPE,
  UTS_HOME_WIDGET_GRANTS_PER_HOUR,
} from '@kilocode/uts-contracts';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { IdentityStore } from '../../src/db/client';
import {
  type GrantStore,
  type HomeWidgetExchangeInput,
  identityStoreGrants,
} from '../../src/grants/store';
import { exchangeWidget } from '../../src/grants/widget';
import { type SubjectStore, identityStoreSubjects } from '../../src/subjects/store';
import { identityStoreTickets } from '../../src/tickets/store';
import { widgetGrantStates } from '../../src/widget-grant-status';
import {
  TestDatabase,
  insertAccount,
  insertDeviceSession,
  proofOf,
  sqlStateOf,
  waitForLockWaiters,
} from './harness';
import { AuthorityFixture } from './sso-stub';

/** The in-memory organization authority each store in this file reads. */
const authorityFixture = new AuthorityFixture();

/**
 * The home-widget exchange (migration 0024) through the Worker's own statement
 * (`src/grants/store.ts`), run as the app login against the migrated schema. The app grant a test
 * starts from is inserted as the owner, as a `kilo-mobile` code exchange would have stored it.
 */

let db: TestDatabase;
let owner: pg.Client;
let app: pg.Client;
let grants: GrantStore;

beforeAll(async () => {
  db = await TestDatabase.create();
  owner = await db.connectAsOwner();
  app = await db.connect('uts_app_a');
  grants = identityStoreGrants(new IdentityStore(app), authorityFixture.ports);
});
afterAll(() => db.drop());

const environment = 'development';
const sha256 = (value: string) => createHash('sha256').update(value).digest();
const refreshToken = () => `kilo_rt_${randomBytes(48).toString('base64url')}`;
const MOBILE_SCOPES = [KILO_API_HOME_WIDGET_SCOPE, 'notifications:badges.read'];

type AppGrant = {
  accountId: string;
  sessionId: string;
  grantId: string;
  token: string;
  jkt: Buffer;
};

/** A live `kilo-mobile` grant of a new account, or of `accountId`. */
async function appGrant(
  options: { accountId?: string; orgId?: string | null; scopes?: string[]; clientId?: string } = {}
): Promise<AppGrant> {
  const accountId = options.accountId ?? (await insertAccount(owner));
  const sessionId = await insertDeviceSession(owner, accountId, 'mobile');
  const grantId = randomUUID();
  const token = refreshToken();
  const jkt = randomBytes(32);
  await owner.query(
    `INSERT INTO uts.refresh_grants (
       id, account_id, device_session_id, client_id, client_class, token_hash, dpop_jkt,
       allowed_scopes, org_id, idle_expires_at, expires_at
     ) VALUES ($1, $2, $3, $4, 'mobile', $5, $6, $7, $8, now() + interval '60 days',
       now() + interval '365 days')`,
    [
      grantId,
      accountId,
      sessionId,
      options.clientId ?? 'kilo-mobile',
      sha256(token),
      jkt,
      options.scopes ?? MOBILE_SCOPES,
      options.orgId ?? null,
    ]
  );
  return { accountId, sessionId, grantId, token, jkt };
}

/** A widget exchange of `parent`, with a fresh proof of its key and a new widget grant. */
function widgetExchange(parent: AppGrant, overrides: Partial<HomeWidgetExchangeInput> = {}) {
  const token = refreshToken();
  const input: HomeWidgetExchangeInput = {
    environment,
    parentTokenHash: sha256(parent.token),
    parentGrantId: parent.grantId,
    clientId: 'kilo-mobile',
    proof: proofOf(parent.jkt),
    widgetGrantId: randomUUID(),
    widgetTokenHash: sha256(token),
    scope: KILO_API_HOME_WIDGET_SCOPE,
    orgId: null,
    ...overrides,
  };
  return { input, token, grantId: input.widgetGrantId };
}

async function issuedWidget(parent: AppGrant, overrides: Partial<HomeWidgetExchangeInput> = {}) {
  const exchange = widgetExchange(parent, overrides);
  const result = await grants.exchangeHomeWidget(exchange.input);
  if (result.outcome !== 'issued') throw new Error(`exchange answered ${result.outcome}`);
  return { ...exchange, result };
}

const GrantRowSchema = z.object({
  status: z.enum(['active', 'revoked']),
  revoke_reason: z.string().nullable(),
  parent_grant_id: z.string().nullable(),
  device_session_id: z.string(),
  client_id: z.string(),
  client_class: z.string(),
  dpop_jkt: z.instanceof(Buffer),
  allowed_scopes: z.array(z.string()),
  org_id: z.string().nullable(),
  audit_environment: z.string().nullable(),
  expires_at: z.date(),
  idle_expires_at: z.date(),
});

async function grantRow(id: string) {
  const result = await owner.query(
    `SELECT status, revoke_reason, parent_grant_id, device_session_id, client_id, client_class,
       dpop_jkt, allowed_scopes::text[] AS allowed_scopes, org_id, audit_environment, expires_at,
       idle_expires_at
     FROM uts.refresh_grants WHERE id = $1`,
    [id]
  );
  return GrantRowSchema.parse(result.rows[0]);
}

async function sessionStatus(id: string): Promise<string> {
  const result = await owner.query<{ status: string }>(
    'SELECT status FROM uts.device_sessions WHERE id = $1',
    [id]
  );
  return result.rows[0].status;
}

async function auditTypes(accountId: string) {
  const result = await owner.query<{ event_type: string; attributes: Record<string, unknown> }>(
    `SELECT event_type, event #> '{data,attributes}' AS attributes
     FROM uts.audit_events WHERE account_id = $1 ORDER BY id`,
    [accountId]
  );
  return result.rows;
}

async function member(accountId: string, orgId: string) {
  authorityFixture.member(accountId, orgId, 'member');
}

const refresh = (grantId: string, token: string, jkt: Buffer, scopes: string[] | null = null) =>
  grants.refreshFirstParty({
    environment,
    tokenHash: sha256(token),
    grantId,
    clientId: 'kilo-mobile',
    proof: proofOf(jkt),
    scopes,
    resources: null,
  });

describe('the home-widget exchange', () => {
  it('stores a widget grant of the same session and key that holds only the widget scope', async () => {
    const parent = await appGrant();
    const signIns = async () =>
      (
        await owner.query<{ count: number }>(
          'SELECT count(*)::int AS count FROM uts.sign_ins WHERE account_id = $1',
          [parent.accountId]
        )
      ).rows[0].count;
    const before = await signIns();

    const widget = await issuedWidget(parent);

    expect(widget.result).toMatchObject({
      subjectId: parent.accountId,
      orgId: null,
      orgRole: null,
      amr: ['passkey'],
      scopes: [KILO_API_HOME_WIDGET_SCOPE],
      feedEntries: [],
    });
    expect(widget.result.tokenIds).toHaveLength(1);
    const parentRow = await grantRow(parent.grantId);
    const row = await grantRow(widget.grantId);
    expect(row).toMatchObject({
      status: 'active',
      parent_grant_id: parent.grantId,
      audit_environment: 'development',
      device_session_id: parent.sessionId,
      client_id: 'kilo-mobile',
      client_class: 'mobile',
      allowed_scopes: [KILO_API_HOME_WIDGET_SCOPE],
      org_id: null,
    });
    expect(row.dpop_jkt).toEqual(parent.jkt);
    expect(row.expires_at).toEqual(parentRow.idle_expires_at);
    expect(widget.result.refreshExpiresAt).toEqual(parentRow.idle_expires_at);
    expect(await signIns()).toBe(before);
    const created = (await auditTypes(parent.accountId)).find(
      event => event.event_type === 'ai.kilo.uts.grant.created'
    );
    expect(created?.attributes).toMatchObject({
      grantType: 'token_exchange',
      grantId: widget.grantId,
      parentGrantId: parent.grantId,
      scopes: [KILO_API_HOME_WIDGET_SCOPE],
    });
  });

  it('lets the widget refresh with its own token and key, for the widget scope only', async () => {
    const parent = await appGrant();
    const widget = await issuedWidget(parent);
    expect(await refresh(widget.grantId, widget.token, parent.jkt)).toMatchObject({
      outcome: 'issued',
      scopes: [KILO_API_HOME_WIDGET_SCOPE],
    });
    expect(
      await refresh(widget.grantId, widget.token, parent.jkt, ['notifications:badges.read'])
    ).toEqual({ outcome: 'invalid_scope' });
    expect(await refresh(widget.grantId, widget.token, randomBytes(32))).toEqual({
      outcome: 'dpop_mismatch',
    });
  });

  it('replaces the previous widget grant of the app grant, with its feed entry', async () => {
    const parent = await appGrant();
    const first = await issuedWidget(parent);
    const second = await issuedWidget(parent);

    expect(second.result.feedEntries).toEqual([
      expect.objectContaining({ kind: 'grant', id: first.grantId, revokedBefore: null }),
    ]);
    expect(await grantRow(first.grantId)).toMatchObject({
      status: 'revoked',
      revoke_reason: 'replaced',
    });
    expect((await grantRow(second.grantId)).status).toBe('active');
    expect(await refresh(first.grantId, first.token, parent.jkt)).toEqual({
      outcome: 'invalid_grant',
    });
    const revoked = (await auditTypes(parent.accountId)).find(
      event => event.event_type === 'ai.kilo.uts.grant.revoked'
    );
    expect(revoked?.attributes).toMatchObject({ grantId: first.grantId, reason: 'replaced' });
    expect(await sessionStatus(parent.sessionId)).toBe('active');
  });

  it('ends only the widget when the widget grant is revoked', async () => {
    const parent = await appGrant();
    const widget = await issuedWidget(parent);
    const revoked = await grants.revoke({
      environment,
      tokenHash: sha256(widget.token),
      clientId: 'kilo-mobile',
    });
    expect(revoked).toEqual({
      outcome: 'revoked',
      feedEntries: [expect.objectContaining({ kind: 'grant', id: widget.grantId })],
    });
    expect((await grantRow(parent.grantId)).status).toBe('active');
    expect(await sessionStatus(parent.sessionId)).toBe('active');
    expect(await refresh(widget.grantId, widget.token, parent.jkt)).toEqual({
      outcome: 'invalid_grant',
    });
    expect(await refresh(parent.grantId, parent.token, parent.jkt)).toMatchObject({
      outcome: 'issued',
    });
  });

  it('ends the widget with the app grant, each with its feed entry, and then the session', async () => {
    const parent = await appGrant();
    const widget = await issuedWidget(parent);
    const revoked = await grants.revoke({
      environment,
      tokenHash: sha256(parent.token),
      clientId: 'kilo-mobile',
    });
    expect(revoked.outcome).toBe('revoked');
    expect(revoked.feedEntries.map(entry => entry.id).sort()).toEqual(
      [parent.grantId, widget.grantId].sort()
    );
    expect(await grantRow(widget.grantId)).toMatchObject({
      status: 'revoked',
      revoke_reason: 'sign_out',
    });
    expect(await sessionStatus(parent.sessionId)).toBe('revoked');
    const widgetAudit = await owner.query<{ actor: unknown; attributes: unknown; source: string }>(
      `SELECT event #> '{data,actor}' AS actor, event #> '{data,attributes}' AS attributes,
         event ->> 'source' AS source
       FROM uts.audit_events
       WHERE account_id = $1 AND event_type = 'ai.kilo.uts.grant.revoked'
         AND event #>> '{data,attributes,grantId}' = $2`,
      [parent.accountId, widget.grantId]
    );
    expect(widgetAudit.rows).toEqual([
      {
        actor: expect.objectContaining({ kind: 'system' }),
        attributes: expect.objectContaining({ parentGrantId: parent.grantId, reason: 'sign_out' }),
        source: 'kilo:uts:development',
      },
    ]);
    // A retry of the sign-out publishes both entries again.
    const retry = await grants.revoke({
      environment,
      tokenHash: sha256(parent.token),
      clientId: 'kilo-mobile',
    });
    expect(retry.outcome).toBe('already_revoked');
    expect(retry.feedEntries.map(entry => entry.id).sort()).toEqual(
      [parent.grantId, widget.grantId].sort()
    );
  });

  /**
   * An exchange held at its app-grant lock (by `holder`) after it took the account and membership
   * locks, and `revoking`, a statement on another app connection that starts meanwhile. Releasing
   * the holder must let both finish, the revoking one last, with no deadlock (40P01).
   */
  async function exchangeThenRevoke(
    parent: AppGrant,
    exchangeOverrides: Partial<HomeWidgetExchangeInput>,
    revoking: (subjects: SubjectStore) => Promise<{ outcome: string }>
  ) {
    const holder = await db.connectAsOwner();
    const other = await db.connect('uts_app_a');
    await holder.query('BEGIN');
    await holder.query('SELECT 1 FROM uts.refresh_grants WHERE id = $1 FOR NO KEY UPDATE', [
      parent.grantId,
    ]);
    const exchange = widgetExchange(parent, exchangeOverrides);
    const exchanged = grants.exchangeHomeWidget(exchange.input);
    await sleep(200);
    let revokeSettled = false;
    const revoked = revoking(identityStoreSubjects(new IdentityStore(other))).finally(() => {
      revokeSettled = true;
    });
    await sleep(200);
    expect(revokeSettled).toBe(false);
    await holder.query('COMMIT');
    const [exchangeResult, revokeResult] = await Promise.all([exchanged, revoked]);
    await holder.end();
    await other.end();
    return { exchange, exchangeResult, revokeResult };
  }

  it('lets a subject operation that arrives during an exchange wait for it, then revoke the new widget', async () => {
    const parent = await appGrant();
    await issuedWidget(parent);
    const { exchange, exchangeResult, revokeResult } = await exchangeThenRevoke(
      parent,
      {},
      subjects =>
        subjects.applyOperation({
          environment,
          workload: 'web',
          operation: 'end-device-sessions',
          operationId: randomUUID(),
          subject: parent.accountId,
          reason: 'apple_consent_revoked',
          actor: 'admin:staff-1',
          sourceVersion: 1,
        })
    );
    expect(exchangeResult.outcome).toBe('issued');
    expect(revokeResult.outcome).toBe('applied');
    expect((await grantRow(exchange.grantId)).status).toBe('revoked');
    expect((await grantRow(parent.grantId)).status).toBe('revoked');
    expect(await sessionStatus(parent.sessionId)).toBe('revoked');
  });

  it('refuses a mismatched key, a replayed proof, a missing scope, a widget subject and another client', async () => {
    const parent = await appGrant();
    expect(
      await grants.exchangeHomeWidget(
        widgetExchange(parent, { proof: proofOf(randomBytes(32)) }).input
      )
    ).toEqual({ outcome: 'dpop_mismatch' });
    const proof = proofOf(parent.jkt);
    expect((await grants.exchangeHomeWidget(widgetExchange(parent, { proof }).input)).outcome).toBe(
      'issued'
    );
    expect(await grants.exchangeHomeWidget(widgetExchange(parent, { proof }).input)).toEqual({
      outcome: 'dpop_replay',
    });
    expect(
      await grants.exchangeHomeWidget(
        widgetExchange(parent, { scope: 'notifications:badges.read' }).input
      )
    ).toEqual({ outcome: 'invalid_scope' });
    const withoutScope = await appGrant({ scopes: ['notifications:badges.read'] });
    expect(await grants.exchangeHomeWidget(widgetExchange(withoutScope).input)).toEqual({
      outcome: 'invalid_scope',
    });
    expect(
      await grants.exchangeHomeWidget(widgetExchange(parent, { parentGrantId: randomUUID() }).input)
    ).toEqual({ outcome: 'invalid_grant' });
    const widget = await issuedWidget(parent);
    const asSubject: AppGrant = { ...parent, grantId: widget.grantId, token: widget.token };
    expect(await grants.exchangeHomeWidget(widgetExchange(asSubject).input)).toEqual({
      outcome: 'invalid_grant',
    });
    const cli = await appGrant({ clientId: 'kilo-cli' });
    expect(
      await grants.exchangeHomeWidget(widgetExchange(cli, { clientId: 'kilo-cli' }).input)
    ).toEqual({ outcome: 'invalid_grant' });
  });

  it(`creates at most ${UTS_HOME_WIDGET_GRANTS_PER_HOUR} widget grants per app grant in an hour`, async () => {
    const parent = await appGrant();
    for (let index = 0; index < UTS_HOME_WIDGET_GRANTS_PER_HOUR; index += 1) {
      await issuedWidget(parent);
    }
    const limited = await grants.exchangeHomeWidget(widgetExchange(parent).input);
    if (limited.outcome !== 'rate_limited') throw new Error(`answered ${limited.outcome}`);
    expect(limited.retryAfterSeconds).toBeGreaterThan(3500);
    expect(limited.retryAfterSeconds).toBeLessThanOrEqual(3600);
    const live = await owner.query(
      `SELECT count(*)::int AS count FROM uts.refresh_grants
       WHERE parent_grant_id = $1 AND status = 'active'`,
      [parent.grantId]
    );
    expect(live.rows[0]).toEqual({ count: 1 });
  });

  it('refuses a ticket from a widget grant, which the app grant still mints', async () => {
    const parent = await appGrant();
    const widget = await issuedWidget(parent);
    const tickets = identityStoreTickets(new IdentityStore(app), authorityFixture.ports);
    const ticket = (grantId: string, token: string) =>
      tickets.issue({
        environment,
        tokenHash: sha256(token),
        grantId,
        clientId: 'kilo-mobile',
        proof: proofOf(parent.jkt),
        ticketHash: randomBytes(32),
        purpose: 'stream',
        audience: 'kilo-api',
        resource: null,
      });
    expect((await ticket(widget.grantId, widget.token)).outcome).toBe('invalid_grant');
    expect((await ticket(parent.grantId, parent.token)).outcome).toBe('issued');
  });

  it('keeps every stored widget grant to the widget scope on a mobile grant', async () => {
    const parent = await appGrant();
    const insert = (
      scopes: string[],
      clientClass: 'desktop' | 'mobile',
      environmentName: string | null = 'development'
    ) =>
      owner.query(
        `INSERT INTO uts.refresh_grants (
           account_id, device_session_id, client_id, client_class, token_hash, dpop_jkt,
           allowed_scopes, idle_expires_at, expires_at, parent_grant_id, audit_environment
         ) VALUES ($1, $2, 'kilo-mobile', $3, $4, $5, $6, now() + interval '1 day',
           now() + interval '1 day', $7, $8)`,
        [
          parent.accountId,
          parent.sessionId,
          clientClass,
          sha256(refreshToken()),
          parent.jkt,
          scopes,
          parent.grantId,
          environmentName,
        ]
      );
    expect(await sqlStateOf(() => insert(MOBILE_SCOPES, 'mobile'))).toBe('23514');
    expect(await sqlStateOf(() => insert([KILO_API_HOME_WIDGET_SCOPE], 'desktop'))).toBe('23514');
    expect(await sqlStateOf(() => insert([KILO_API_HOME_WIDGET_SCOPE], 'mobile', null))).toBe(
      '23514'
    );
  });
});

describe('the home-widget exchange in an organization', () => {
  it('binds a personal app grant to an organization the account is a member of', async () => {
    const parent = await appGrant();
    const orgId = randomUUID();
    await member(parent.accountId, orgId);
    const widget = await issuedWidget(parent, { orgId });
    expect(widget.result).toMatchObject({ orgId, orgRole: 'member' });
    expect((await grantRow(widget.grantId)).org_id).toBe(orgId);
    expect((await grantRow(parent.grantId)).org_id).toBeNull();
  });

  it('refuses an organization without a membership, or whose SSO requirement the sign-in misses', async () => {
    const parent = await appGrant();
    expect(
      await grants.exchangeHomeWidget(widgetExchange(parent, { orgId: randomUUID() }).input)
    ).toEqual({ outcome: 'org_denied' });
    const ssoOrg = randomUUID();
    await member(parent.accountId, ssoOrg);
    authorityFixture.policy(ssoOrg, 'required');
    expect(
      await grants.exchangeHomeWidget(widgetExchange(parent, { orgId: ssoOrg }).input)
    ).toEqual({ outcome: 'org_denied' });
  });

  it("keeps an org-bound app grant's widget in that organization only", async () => {
    const accountId = await insertAccount(owner);
    const orgId = randomUUID();
    await member(accountId, orgId);
    const parent = await appGrant({ accountId, orgId });
    expect((await issuedWidget(parent)).result.orgId).toBe(orgId);
    expect((await issuedWidget(parent, { orgId })).result.orgId).toBe(orgId);
    expect(
      await grants.exchangeHomeWidget(widgetExchange(parent, { orgId: randomUUID() }).input)
    ).toEqual({ outcome: 'org_denied' });
  });

  it('answers a wrong key or a dead grant before it reveals anything about another org (B3-18)', async () => {
    const parent = await appGrant();
    const foreignOrg = randomUUID();
    expect(
      await grants.exchangeHomeWidget(
        widgetExchange(parent, { orgId: foreignOrg, proof: proofOf(randomBytes(32)) }).input
      )
    ).toEqual({ outcome: 'dpop_mismatch' });
    await owner.query(
      `UPDATE uts.refresh_grants SET status = 'revoked', revoked_at = now(), revoke_reason = 'sign_out'
       WHERE id = $1`,
      [parent.grantId]
    );
    expect(
      await grants.exchangeHomeWidget(widgetExchange(parent, { orgId: foreignOrg }).input)
    ).toEqual({ outcome: 'invalid_grant' });
  });

  it('carries the SSO organization the app sign-in proved onto the widget mint (B3-32)', async () => {
    const parent = await appGrant();
    const ssoOrganization = `org_${randomUUID()}`;
    await owner.query('UPDATE uts.device_sessions SET sso_organization_id = $2 WHERE id = $1', [
      parent.sessionId,
      ssoOrganization,
    ]);
    expect((await issuedWidget(parent)).result).toMatchObject({
      ssoOrganizationId: ssoOrganization,
    });
  });

  it('revokes an optional-SSO organization widget once its approving connection is inactive', async () => {
    const accountId = await insertAccount(owner);
    const orgId = randomUUID();
    authorityFixture.member(accountId, orgId, 'member');
    authorityFixture.policy(orgId, 'optional');
    authorityFixture.domain(orgId, `${orgId.slice(0, 8)}.example.test`);
    const connection = authorityFixture.connection(orgId, {
      workosConnectionId: `conn_${randomUUID()}`,
      workosOrganizationId: `org_${randomUUID()}`,
    });
    const parent = await appGrant({ accountId, orgId });
    await owner.query(
      `UPDATE uts.refresh_grants
       SET selected_sso_connection = $2, selected_sso_organization = $3,
         selected_sso_activation = $4
       WHERE id = $1`,
      [
        parent.grantId,
        connection.workosConnectionId,
        connection.workosOrganizationId,
        connection.selectedSsoActivation,
      ]
    );
    expect((await issuedWidget(parent)).result.orgId).toBe(orgId);
    authorityFixture.connectionStatus(connection.workosConnectionId, 'inactive');
    expect(
      await grants.exchangeHomeWidget(
        widgetExchange(parent, {
          widgetGrantId: randomUUID(),
          widgetTokenHash: sha256(refreshToken()),
        }).input
      )
    ).toEqual({ outcome: 'invalid_grant' });
  });

  it('B3-C6: carries the SSO organization of a personal app grant onto a widget minted for an organization', async () => {
    const parent = await appGrant();
    const ssoOrganization = `org_${randomUUID()}`;
    await owner.query('UPDATE uts.device_sessions SET sso_organization_id = $2 WHERE id = $1', [
      parent.sessionId,
      ssoOrganization,
    ]);
    const orgId = randomUUID();
    await member(parent.accountId, orgId);
    expect((await issuedWidget(parent, { orgId })).result).toMatchObject({
      orgId,
      ssoOrganizationId: ssoOrganization,
    });
  });

  it('revokes a widget committed while the parent revocation waits for its lock', async () => {
    const accountId = await insertAccount(owner);
    const orgId = randomUUID();
    await member(accountId, orgId);
    const parent = await appGrant({ accountId, orgId });
    const widget = widgetExchange(parent);
    const observer = await db.connectAsOwner();
    const {
      rows: [{ pid }],
    } = await owner.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    await owner.query('BEGIN');
    let open = true;
    let revoking: ReturnType<typeof grants.revoke> | undefined;
    try {
      await owner.query(`SELECT id FROM uts.refresh_grants WHERE id = $1 FOR NO KEY UPDATE`, [
        parent.grantId,
      ]);
      await owner.query(
        `INSERT INTO uts.refresh_grants (
           id, account_id, device_session_id, client_id, client_class, token_hash, dpop_jkt,
           allowed_scopes, org_id, idle_expires_at, expires_at, parent_grant_id, audit_environment
         ) VALUES ($1, $2, $3, 'kilo-mobile', 'mobile', $4, $5,
           ARRAY['kilo-api:home-widget.use']::text[], $6, now() + interval '60 days',
           now() + interval '365 days', $7, $8)`,
        [
          widget.grantId,
          parent.accountId,
          parent.sessionId,
          widget.input.widgetTokenHash,
          parent.jkt,
          orgId,
          parent.grantId,
          environment,
        ]
      );
      revoking = grants.revoke({
        environment,
        tokenHash: sha256(parent.token),
        clientId: 'kilo-mobile',
      });
      void revoking.catch(() => undefined);
      await waitForLockWaiters(observer, pid, 1);
      await owner.query('COMMIT');
      open = false;
      const revoked = await revoking;
      expect(revoked.outcome).toBe('revoked');
      expect(await grantRow(widget.grantId)).toMatchObject({
        status: 'revoked',
        revoke_reason: 'sign_out',
      });
    } finally {
      if (open) await owner.query('ROLLBACK').catch(() => undefined);
      await revoking?.catch(() => undefined);
    }
  });

  it('revoking an org-bound app grant terminates its widget and writes the cascade audit', async () => {
    const accountId = await insertAccount(owner);
    const orgId = randomUUID();
    await member(accountId, orgId);
    const parent = await appGrant({ accountId, orgId });
    const widget = await issuedWidget(parent);
    const revoked = await grants.revoke({
      environment,
      tokenHash: sha256(parent.token),
      clientId: 'kilo-mobile',
    });
    expect(revoked.outcome).toBe('revoked');
    expect(revoked.feedEntries.map(entry => entry.id).sort()).toEqual(
      [parent.grantId, widget.grantId].sort()
    );
    expect(await grantRow(widget.grantId)).toMatchObject({
      status: 'revoked',
      revoke_reason: 'sign_out',
    });
    expect(await sessionStatus(parent.sessionId)).toBe('revoked');
    const widgetAudit = await owner.query<{ attributes: unknown; source: string }>(
      `SELECT event #> '{data,attributes}' AS attributes, event ->> 'source' AS source
       FROM uts.audit_events
       WHERE account_id = $1 AND event_type = 'ai.kilo.uts.grant.revoked'
         AND event #>> '{data,attributes,grantId}' = $2`,
      [parent.accountId, widget.grantId]
    );
    expect(widgetAudit.rows).toEqual([
      {
        attributes: expect.objectContaining({ parentGrantId: parent.grantId, reason: 'sign_out' }),
        source: 'kilo:uts:development',
      },
    ]);
  });
});

describe('widget grant status reads', () => {
  const revoke = (grantId: string) =>
    owner.query(
      `UPDATE uts.refresh_grants SET status = 'revoked', revoked_at = now(), revoke_reason = 'sign_out'
       WHERE id = $1`,
      [grantId]
    );
  const states = (sid: string) => widgetGrantStates(new IdentityStore(app), [sid]);

  it('answers every SID that is not a live widget grant, and no live widget grant', async () => {
    const widget = await issuedWidget(await appGrant());
    expect(await states(widget.grantId)).toEqual({ revoked: [], held: [] });
    await revoke(widget.grantId);
    expect((await states(widget.grantId)).revoked).toEqual([widget.grantId]);
    expect((await states(randomUUID())).revoked).toHaveLength(1);
  });

  it('answers an ordinary grant the same way whether it is active or revoked', async () => {
    const parent = await appGrant();
    // An ordinary grant is never a live widget grant, so both states disclose nothing.
    expect((await states(parent.grantId)).revoked).toEqual([parent.grantId]);
    await revoke(parent.grantId);
    expect((await states(parent.grantId)).revoked).toEqual([parent.grantId]);
  });

  it('answers the widget grant once its account is deleted, though the row cascades away', async () => {
    const parent = await appGrant();
    const widget = await issuedWidget(parent);
    await owner.query('DELETE FROM uts.accounts WHERE id = $1', [parent.accountId]);
    expect((await states(widget.grantId)).revoked).toEqual([widget.grantId]);
  });

  it('answers the widget grant once its account is blocked', async () => {
    const parent = await appGrant();
    const widget = await issuedWidget(parent);
    await owner.query(
      `UPDATE uts.accounts SET status = 'blocked', blocked_at = now() WHERE id = $1`,
      [parent.accountId]
    );
    expect((await states(widget.grantId)).revoked).toEqual([widget.grantId]);
  });

  it('names a grant a prepared hold masks as held, and keeps one blocked before the hold revoked', async () => {
    const parent = await appGrant();
    const widget = await issuedWidget(parent);
    const intentId = randomUUID();
    await owner.query(
      `INSERT INTO uts.authority_holds (intent_id, subject, predecessor_version, last_version,
         batch_digest, state, saved_status)
       VALUES ($1, $2, 0, 1, decode(repeat('02', 32), 'hex'), 'prepared', 'active')`,
      [intentId, parent.accountId]
    );
    await owner.query(
      `UPDATE uts.accounts SET status = 'blocked', blocked_at = now() WHERE id = $1`,
      [parent.accountId]
    );
    // The grant lives; only its account is masked by a hold that clears on its own.
    expect(await states(widget.grantId)).toEqual({ revoked: [], held: [widget.grantId] });
    // A hold that began on an account blocked already never makes the grant seem live.
    await owner.query(
      `UPDATE uts.authority_holds SET saved_status = 'blocked' WHERE intent_id = $1`,
      [intentId]
    );
    expect(await states(widget.grantId)).toEqual({ revoked: [widget.grantId], held: [] });
  });

  it('answers the widget grant once its device session ends', async () => {
    const parent = await appGrant();
    const widget = await issuedWidget(parent);
    await owner.query(
      `UPDATE uts.device_sessions SET status = 'revoked', revoked_at = now(),
         revoke_reason = 'session_ended' WHERE id = $1`,
      [parent.sessionId]
    );
    expect((await states(widget.grantId)).revoked).toEqual([widget.grantId]);
  });

  it('answers a retryable 503 while a prepared hold masks the app grant, and resumes after the abort', async () => {
    const parent = await appGrant();
    const intentId = randomUUID();
    await owner.query(
      `INSERT INTO uts.authority_holds (intent_id, subject, predecessor_version, last_version,
         batch_digest, state, saved_status)
       VALUES ($1, $2, 0, 1, decode(repeat('02', 32), 'hex'), 'prepared', 'active')`,
      [intentId, parent.accountId]
    );
    await owner.query(
      `UPDATE uts.accounts SET status = 'blocked', blocked_at = now() WHERE id = $1`,
      [parent.accountId]
    );
    // The app latches no refusal: the exchange retries once the hold aborts.
    expect(await grants.exchangeHomeWidget(widgetExchange(parent).input)).toEqual({
      outcome: 'temporarily_unavailable',
    });
    // An ended parent grant stays terminal despite the same hold: the hold never revives it.
    const revoked = await appGrant({ accountId: parent.accountId });
    await owner.query(
      `UPDATE uts.refresh_grants SET status = 'revoked', revoked_at = now(),
         revoke_reason = 'sign_out' WHERE id = $1`,
      [revoked.grantId]
    );
    expect(await grants.exchangeHomeWidget(widgetExchange(revoked).input)).toEqual({
      outcome: 'invalid_grant',
    });
    const expired = await appGrant({ accountId: parent.accountId });
    await owner.query(
      `UPDATE uts.refresh_grants
         SET created_at = now() - interval '300 days',
             last_used_at = now() - interval '2 days',
             idle_expires_at = now() - interval '1 day',
             expires_at = now() - interval '1 day'
       WHERE id = $1`,
      [expired.grantId]
    );
    expect(await grants.exchangeHomeWidget(widgetExchange(expired).input)).toEqual({
      outcome: 'invalid_grant',
    });
    // A hold that began on an account blocked already keeps the terminal answer.
    await owner.query(
      `UPDATE uts.authority_holds SET saved_status = 'blocked' WHERE intent_id = $1`,
      [intentId]
    );
    expect(await grants.exchangeHomeWidget(widgetExchange(parent).input)).toEqual({
      outcome: 'invalid_grant',
    });
    // The abort restores the account and resolves the hold: the same app grant exchanges again.
    await owner.query(
      `UPDATE uts.authority_holds SET saved_status = 'active' WHERE intent_id = $1`,
      [intentId]
    );
    await owner.query(
      `UPDATE uts.accounts SET status = 'active', blocked_at = NULL WHERE id = $1`,
      [parent.accountId]
    );
    await owner.query(
      `UPDATE uts.authority_holds SET state = 'aborted', resolved_at = now() WHERE intent_id = $1`,
      [intentId]
    );
    expect((await grants.exchangeHomeWidget(widgetExchange(parent).input)).outcome).toBe('issued');
  });

  it('answers the widget grant once it expires', async () => {
    const widget = await issuedWidget(await appGrant());
    // Move the whole lifetime into the past, so every lifetime check still holds.
    await owner.query(
      `UPDATE uts.refresh_grants
         SET created_at = now() - interval '2 days',
             last_used_at = now() - interval '2 days',
             idle_expires_at = now() - interval '1 day',
             expires_at = now() - interval '1 day'
       WHERE id = $1`,
      [widget.grantId]
    );
    expect((await states(widget.grantId)).revoked).toEqual([widget.grantId]);
  });

  it('refuses an org-bound widget exchange when pre-read authority is null (B4-01)', async () => {
    const parent = await appGrant();
    const { input } = widgetExchange(parent, { orgId: randomUUID() });
    const store = new IdentityStore(app);
    await expect(store.transaction(tx => exchangeWidget(tx, input, null))).rejects.toMatchObject({
      failure: 'retryable',
      sqlState: '40001',
    });
  });
});
