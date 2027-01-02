import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { AuditEventSchema } from '@kilocode/sts-contracts';
import {
  KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  KILO_GATEWAY_INFERENCE_SCOPE,
  KILO_MCP_CATALOG_INVOKE_SCOPE,
  KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  type SelectedOrganizationMcpCurrentRequest,
  UTS_DEVICE_GRANTS_PER_CLIENT_MAX,
  UTS_ENDPOINTS,
  UTS_GRANT_TYPES,
  UTS_PREREGISTERED_THIRD_PARTY_CLIENT_IDS,
  UTS_PREREGISTERED_THIRD_PARTY_SCOPES,
  UTS_RUNTIME_DELEGATION_ACTOR,
  UTS_SCOPE_REGISTRY,
  utsScopeEntry,
} from '@kilocode/uts-contracts';
import { eq } from 'drizzle-orm';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { maintainRows } from '../../src/audit/outbox';
import {
  createUtsDb,
  IdentityStore,
  type IdentityStoreTransactionOptions,
  type UtsDb,
} from '../../src/db/client';
import { thirdPartyGrantFamilies } from '../../src/db/schema';
import { exchangeCode } from '../../src/grants/codes';
import { maintainThirdPartyClients } from '../../src/grants/maintenance';
import {
  type DelegatedExchangeInput,
  type ExchangeCodeInput,
  type GrantStore,
  identityStoreGrants,
} from '../../src/grants/store';
import { grantIssuanceAllowed } from '../../src/grants/limits';
import { refreshThirdParty } from '../../src/grants/third-party-refresh';
import { endAllWebSessions, endWebSession, lockReplacedSession } from '../../src/bff/session-end';
import { endGrant, revokeThirdPartyFamilies } from '../../src/grants/end';
import { MAX_BACKCHANNEL_LOGOUT_TARGETS } from '../../src/oauth/backchannel-logout-dispatch';
import { identityStoreBackchannelLogoutOutbox } from '../../src/oauth/backchannel-logout-outbox';
import type { FeedPublish } from '../../src/revocation/publish';
import type { SignInDeps } from '../../src/signin/deps';
import { approvalSession } from '../../src/signin/device/continuation';
import { handleDeviceSignOut } from '../../src/signin/device/verification';
import { openBrowserSession } from '../../src/signin/identity-settlement';
import { SESSION_COOKIE } from '../../src/signin/session';
import { identityStoreSignIn, type SignInStore } from '../../src/signin/store';
import { handleSwitchAccount } from '../../src/signin/switch-account';
import { devOrgsDirectory, setDevOrganizations } from '../../src/sso-authority/dev-resolver';
import { resolveOrgAuthorityOrNull } from '../../src/sso-authority/ports';
import { selectedOrganizationMcpCurrent } from '../../src/subjects/selected-organization-mcp';
import { withdrawConsent } from '../../src/third-party/consent-store';
import { clientRegistrationBudget, handleClientRegistration } from '../../src/third-party/register';
import { type ThirdPartyStore, identityStoreThirdParty } from '../../src/third-party/store';
import {
  TestDatabase,
  insertAccount,
  insertDeviceSession,
  insertGatePass,
  proofOf,
  sqlStateOf,
  waitForLockWaiters,
} from './harness';
import { AuthorityFixture } from './sso-stub';

/** The in-memory organization authority each store in this file reads. */
const authorityFixture = new AuthorityFixture();

/**
 * Third-party clients, consent and the broker exchange (migration 0012) through the Worker's own
 * statements (`src/third-party/store.ts`, `src/grants/store.ts`), run as the app login. Browser
 * sessions and organization memberships, which the sign-in slice writes, are inserted as the owner.
 */

let db: TestDatabase;
let owner: pg.Client;
let app: pg.Client;
let grants: GrantStore;
let thirdParty: ThirdPartyStore;
let signIn: SignInStore;

beforeAll(async () => {
  db = await TestDatabase.create();
  owner = await db.connectAsOwner();
  app = await db.connect('uts_app_a');
  const store = new IdentityStore(app);
  grants = identityStoreGrants(store, authorityFixture.ports);
  thirdParty = identityStoreThirdParty(store, authorityFixture.orgs, authorityFixture.sso);
  signIn = identityStoreSignIn(store, authorityFixture.sso, {
    freshOrgs: authorityFixture.orgs,
  });
});
afterAll(() => db.drop());

const environment = 'development' as const;
const SCOPE = 'kilo-mcp:catalog.read';
const DELEGATED = 'kilo-api:mcp.read';
/** Any relying party: these device approvals hold no passkey, so the read finds neither. */
const RP_ID = 'localhost';
const sha256 = (value: string) => createHash('sha256').update(value).digest();
const token = () => randomBytes(32).toString('base64url');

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

/** A browser session whose sign-in was `minutesAgo` minutes ago; returns its cookie's hash. */
async function browserSession(accountId: string, minutesAgo = 1): Promise<Buffer> {
  const hash = sha256(token());
  await owner.query(
    `INSERT INTO uts.browser_sessions (account_id, token_hash, auth_time, amr, idle_expires_at, expires_at)
     VALUES ($1, $2, now() - make_interval(mins => $3), '{passkey}', now() + interval '14 days',
             now() + interval '29 days')`,
    [accountId, hash, minutesAgo]
  );
  return hash;
}

async function client(
  deviceGrant = false,
  grantTypes?: Array<
    | typeof UTS_GRANT_TYPES.authorizationCode
    | typeof UTS_GRANT_TYPES.refreshToken
    | typeof UTS_GRANT_TYPES.deviceCode
  >
): Promise<string> {
  const clientId = `https://client.example.com/${randomUUID()}/client.json`;
  await thirdParty.saveClient({
    clientId,
    metadata: {
      client_id: clientId,
      client_name: 'Example MCP client',
      redirect_uris: deviceGrant ? [] : ['https://client.example.com/callback'],
      ...(grantTypes !== undefined
        ? { grant_types: grantTypes }
        : deviceGrant && { grant_types: [UTS_GRANT_TYPES.deviceCode] }),
    },
    etag: '"v1"',
    cacheSeconds: 600,
    expectedFetchedAt: null,
  });
  return clientId;
}

async function thirdPartyDevice(
  clientId: string,
  sessionTokenHash: Uint8Array,
  scopes: readonly string[] = [SCOPE]
) {
  const userCodeHash = randomBytes(32);
  const deviceCodeHash = randomBytes(32);
  expect(
    await signIn.createDeviceCode({
      deviceCodeHash,
      userCodeHash,
      clientId,
      scopes,
      orgId: null,
      network: { clientIp: null, userAgent: null, asn: null, city: null, country: null },
    })
  ).toMatchObject({ outcome: 'created' });
  const pending = await signIn.readDeviceCode({
    userCodeHash,
    sessionTokenHash,
    clientIp: null,
    rpId: RP_ID,
  });
  if (pending.outcome !== 'pending_third_party') throw new Error('expected pending code');
  return {
    approval: {
      environment,
      userCodeHash,
      sessionTokenHash,
      source: 'typed' as const,
      clientIp: null,
      approve: true,
      deviceCodeId: pending.deviceCodeId,
      thirdParty: { orgId: null, consent: scopes, scopes: utsScopeEntry },
    },
    exchange: {
      environment,
      clientId,
      deviceCodeHash,
      refreshTokenHash: randomBytes(32),
      scopes: null,
      resources: null,
    },
  };
}

async function ageDeviceCode(id: string, minutes: number) {
  await owner.query(
    `UPDATE uts.device_codes
     SET created_at = now() - make_interval(mins => $2::int + 10),
         expires_at = now() - make_interval(mins => $2::int)
     WHERE id = $1`,
    [id, minutes]
  );
}

/**
 * A store that approves a pending code just before its first redemption transaction, as an
 * approval that commits after the polling statement began: the transaction sees the family and
 * must ask for authority again, not treat it as a personal grant.
 */
class ApprovalAfterPrefetch extends IdentityStore {
  #raced = false;
  readonly #approve: () => Promise<void>;

  constructor(client: pg.Client, approve: () => Promise<void>) {
    super(client);
    this.#approve = approve;
  }

  override async transaction<Result>(
    work: (tx: UtsDb) => PromiseLike<Result>,
    options?: IdentityStoreTransactionOptions
  ): Promise<Result> {
    if (!this.#raced) {
      this.#raced = true;
      await this.#approve();
    }
    return super.transaction(work, options);
  }
}

describe('pre-registered third-party clients', () => {
  it('migrates all four registrations and binds a bearer device family to the consent organization', async () => {
    const names = ['oh-my-pi', 'OpenCode', 'OpenClaw', 'Hermes Agent'];
    const registeredIds = [
      'https://uts.kiloapps.io/oauth/clients/omp',
      'https://uts.kiloapps.io/oauth/clients/opencode',
      'https://uts.kiloapps.io/oauth/clients/openclaw',
      'https://uts.kiloapps.io/oauth/clients/hermes',
    ] as const;
    expect(UTS_PREREGISTERED_THIRD_PARTY_CLIENT_IDS).toEqual(registeredIds);
    for (const [index, clientId] of registeredIds.entries()) {
      expect(await thirdParty.readClient(clientId)).toMatchObject({
        status: 'active',
        fresh: true,
        record: {
          clientId,
          name: names[index],
          redirectUris: ['http://127.0.0.1:49152/callback'],
          authorizationCode: true,
          deviceGrant: true,
        },
      });
    }

    const [clientId] = registeredIds;
    const scopes = UTS_PREREGISTERED_THIRD_PARTY_SCOPES;
    const accountId = await insertAccount(owner);
    const sessionTokenHash = await browserSession(accountId);
    const orgId = randomUUID();
    authorityFixture.member(accountId, orgId, 'member');
    const consent = await thirdParty.grantConsent({
      environment,
      sessionTokenHash,
      clientId,
      orgId,
      scopes,
    });
    if (consent.outcome !== 'granted') throw new Error(`expected consent, got ${consent.outcome}`);
    const { approval, exchange } = await thirdPartyDevice(clientId, sessionTokenHash, scopes);
    expect(
      await signIn.decideDeviceCode({ ...approval, thirdParty: { ...approval.thirdParty, orgId } })
    ).toBe('approved');
    const familyId = approval.deviceCodeId;
    expect(await signIn.exchangeDeviceCode(exchange)).toMatchObject({
      outcome: 'issued',
      grantId: familyId,
      orgId,
      orgRole: 'member',
      scopes,
      refreshExpiresAt: expect.any(Date),
    });
    const { rows } = await app.query(
      `SELECT code.org_id AS code_org_id, family.org_id, family.consent_id
       FROM uts.device_codes code JOIN uts.third_party_grant_families family ON family.id = code.id
       WHERE code.id = $1`,
      [familyId]
    );
    expect(rows).toEqual([{ code_org_id: null, org_id: orgId, consent_id: consent.consentId }]);

    const refreshedTokenHash = sha256(token());
    const refresh = (tokenHash: Uint8Array, newTokenHash: Uint8Array) =>
      grants.refreshThirdParty({
        environment,
        clientId,
        tokenHash,
        newTokenHash,
        scopes: null,
        resources: null,
      });
    expect(await refresh(exchange.refreshTokenHash, refreshedTokenHash)).toMatchObject({
      outcome: 'issued',
      familyId,
      orgId,
    });
    expect(
      await thirdParty.withdrawConsent({
        environment,
        sessionTokenHash,
        consentId: consent.consentId,
      })
    ).toMatchObject({
      outcome: 'withdrawn',
      endedFamilies: 1,
      feedEntries: [expect.objectContaining({ kind: 'third_party_family', id: familyId })],
    });
    expect(await refresh(refreshedTokenHash, sha256(token()))).toMatchObject({
      outcome: 'invalid_grant',
    });
  });
});

describe('third-party device approval and redemption', () => {
  it('releases an expired approval slot and retires the family when cleaning up its code', async () => {
    const accountId = await insertAccount(owner);
    const sessionTokenHash = await browserSession(accountId);
    const clientId = await client(true);
    const { approval: abandoned } = await thirdPartyDevice(clientId, sessionTokenHash);
    expect(await signIn.decideDeviceCode(abandoned)).toBe('approved');
    await owner.query(
      `INSERT INTO uts.third_party_grant_families
         (account_id, client_id, consent_id, scopes, auth_time, amr, expires_at)
       SELECT account_id, client_id, consent_id, scopes, auth_time, '{passkey}', expires_at
       FROM uts.third_party_grant_families CROSS JOIN generate_series(1, 29) WHERE id = $1`,
      [abandoned.deviceCodeId]
    );
    const { approval: next, exchange } = await thirdPartyDevice(clientId, sessionTokenHash);
    expect(await signIn.decideDeviceCode(next)).toBe('grant_limit');
    await ageDeviceCode(abandoned.deviceCodeId, 1);
    expect(await signIn.decideDeviceCode(next)).toBe('approved');
    expect(await signIn.exchangeDeviceCode(exchange)).toMatchObject({
      outcome: 'issued',
      grantId: next.deviceCodeId,
    });

    await ageDeviceCode(abandoned.deviceCodeId, 61);
    await maintainRows(new IdentityStore(app), 'sign_in_rows');
    const states = await owner.query(
      `SELECT family.status, code.id AS code, entry.id AS feed
       FROM uts.third_party_grant_families AS family
       LEFT JOIN uts.device_codes AS code ON code.id = family.id
       LEFT JOIN uts.revocations AS entry
         ON entry.kind = 'third_party_family' AND entry.subject_id = family.id::text
       WHERE family.id = $1`,
      [abandoned.deviceCodeId]
    );
    expect(states.rows).toEqual([{ status: 'revoked', code: null, feed: null }]);
  });

  it('refuses a blocked client even after the code allowance is spent', async () => {
    const accountId = await insertAccount(owner);
    const sessionTokenHash = await browserSession(accountId);
    const clientId = await client(true);
    for (let granted = 0; granted < 10; granted++) {
      const { approval } = await thirdPartyDevice(clientId, sessionTokenHash);
      expect(await signIn.decideDeviceCode(approval)).toBe('approved');
    }
    const { approval } = await thirdPartyDevice(clientId, sessionTokenHash);
    expect(await signIn.decideDeviceCode(approval)).toBe('rate_limited');
    await owner.query(
      `UPDATE uts.third_party_clients SET status = 'blocked' WHERE client_id = $1`,
      [clientId]
    );
    expect(await signIn.decideDeviceCode(approval)).toBe('client_denied');
  });

  it('counts and revokes redeemed families by refresh liveness after device code cleanup', async () => {
    const accountId = await insertAccount(owner);
    const sessionTokenHash = await browserSession(accountId);
    const clientId = await client(true);
    const { approval, exchange } = await thirdPartyDevice(clientId, sessionTokenHash);
    expect(await signIn.decideDeviceCode(approval)).toBe('approved');
    expect(await signIn.exchangeDeviceCode(exchange)).toMatchObject({
      outcome: 'issued',
      refreshExpiresAt: expect.any(Date),
    });
    await ageDeviceCode(approval.deviceCodeId, 61);
    await maintainRows(new IdentityStore(app), 'sign_in_rows');
    const { rows } = await owner.query<{ consent_id: string }>(
      `SELECT consent_id FROM uts.third_party_grant_families WHERE id = $1`,
      [approval.deviceCodeId]
    );
    const consentId = rows[0].consent_id;
    await owner.query(
      `WITH seeded AS (
         INSERT INTO uts.third_party_grant_families
           (account_id, client_id, consent_id, scopes, auth_time, amr, created_at, expires_at)
         SELECT account_id, client_id, consent_id, scopes, now() - interval '31 days', amr,
                now() - interval '31 days', now() + interval '59 days'
         FROM uts.third_party_grant_families CROSS JOIN generate_series(1, 29) WHERE id = $1
         RETURNING id
       )
       INSERT INTO uts.third_party_refresh_tokens (family_id, token_hash, issued_at, idle_expires_at)
       SELECT id, sha256(uuid_send(id)), now() - interval '31 days', now() - interval '1 day'
       FROM seeded`,
      [approval.deviceCodeId]
    );
    const { approval: next } = await thirdPartyDevice(clientId, sessionTokenHash);
    expect(await signIn.decideDeviceCode(next)).toBe('approved');

    expect(
      await thirdParty.withdrawConsent({ environment, sessionTokenHash, consentId })
    ).toMatchObject({
      outcome: 'withdrawn',
      endedFamilies: 31,
      feedEntries: [
        expect.objectContaining({ kind: 'third_party_family', id: approval.deviceCodeId }),
      ],
    });
  });

  it.each(['withdrawal', 'client block'])(
    'adds no feed entry for an unredeemed code on %s',
    async action => {
      const accountId = await insertAccount(owner);
      const sessionTokenHash = await browserSession(accountId);
      const clientId = await client(true);
      const { approval } = await thirdPartyDevice(clientId, sessionTokenHash);
      expect(await signIn.decideDeviceCode(approval)).toBe('approved');
      await ageDeviceCode(approval.deviceCodeId, 1);

      if (action === 'withdrawal') {
        const { rows } = await owner.query<{ consent_id: string }>(
          `SELECT consent_id FROM uts.third_party_grant_families WHERE id = $1`,
          [approval.deviceCodeId]
        );
        expect(
          await thirdParty.withdrawConsent({
            environment,
            sessionTokenHash,
            consentId: rows[0].consent_id,
          })
        ).toMatchObject({ outcome: 'withdrawn', endedFamilies: 1, feedEntries: [] });
      } else {
        await owner.query(
          `UPDATE uts.third_party_clients SET status = 'blocked' WHERE client_id = $1`,
          [clientId]
        );
        await maintainRows(new IdentityStore(app), 'oauth_rows');
      }

      const { rows } = await owner.query(
        `SELECT family.status, entry.id AS feed FROM uts.third_party_grant_families AS family
         LEFT JOIN uts.revocations AS entry
           ON entry.kind = 'third_party_family' AND entry.subject_id = family.id::text
         WHERE family.id = $1`,
        [approval.deviceCodeId]
      );
      expect(rows).toEqual([{ status: 'revoked', feed: null }]);
    }
  );

  it.each(['quota', 'code'])('rechecks redemption after waiting for the %s lock', async lock => {
    const accountId = await insertAccount(owner);
    const sessionTokenHash = await browserSession(accountId);
    const clientId = await client(true);
    const { approval, exchange } = await thirdPartyDevice(clientId, sessionTokenHash);
    expect(await signIn.decideDeviceCode(approval)).toBe('approved');

    const { rows } = await owner.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    await owner.query('BEGIN');
    let redeem: Promise<{ outcome: string }> | undefined;
    let committed = false;
    try {
      if (lock === 'quota') {
        await owner.query(
          `SELECT pg_advisory_xact_lock(hashtextextended('uts.issuance:grant:' || $1::text, 0))`,
          [accountId]
        );
      } else {
        await owner.query('SELECT id FROM uts.device_codes WHERE id = $1 FOR UPDATE', [
          approval.deviceCodeId,
        ]);
      }
      redeem = signIn.exchangeDeviceCode(exchange);
      await waitForLockWaiters(owner, rows[0].pid, 1);
      if (lock === 'quota') {
        await owner.query(
          'SELECT id FROM uts.third_party_grant_families WHERE id = $1 FOR UPDATE NOWAIT',
          [approval.deviceCodeId]
        );
        await owner.query(
          'UPDATE uts.third_party_clients SET cache_expires_at = clock_timestamp() WHERE client_id = $1',
          [clientId]
        );
      } else {
        await owner.query(
          'UPDATE uts.device_codes SET expires_at = clock_timestamp() WHERE id = $1',
          [approval.deviceCodeId]
        );
      }
      await owner.query('COMMIT');
      committed = true;
      expect(await redeem).toMatchObject({
        outcome: lock === 'quota' ? 'issued' : 'expired_token',
      });
    } finally {
      if (!committed) await owner.query('ROLLBACK');
      await redeem?.catch(() => undefined);
    }
  });

  it.each(['refresh_token', 'device_code', 'withdrawal'] as const)(
    'ends the device family on %s',
    async action => {
      const accountId = await insertAccount(owner);
      const sessionTokenHash = await browserSession(accountId);
      const clientId = await client(true);
      const userCodeHash = randomBytes(32);
      const deviceCodeHash = randomBytes(32);
      expect(
        await signIn.createDeviceCode({
          deviceCodeHash,
          userCodeHash,
          clientId,
          scopes: [SCOPE],
          orgId: null,
          network: { clientIp: null, userAgent: null, asn: null, city: null, country: null },
        })
      ).toMatchObject({ outcome: 'created' });
      const exchange = {
        environment,
        clientId,
        deviceCodeHash,
        refreshTokenHash: sha256(token()),
        scopes: null,
        resources: null,
      };
      expect(await signIn.exchangeDeviceCode(exchange)).toMatchObject({
        outcome: 'authorization_pending',
      });
      const orgId = randomUUID();
      authorityFixture.member(accountId, orgId, 'member');
      const pending = await signIn.readDeviceCode({
        userCodeHash,
        sessionTokenHash,
        clientIp: null,
        rpId: RP_ID,
      });
      if (pending.outcome !== 'pending_third_party')
        throw new Error('expected a pending third-party code');
      const approve = {
        environment,
        userCodeHash,
        sessionTokenHash,
        source: 'typed' as const,
        clientIp: null,
        approve: true,
        deviceCodeId: pending.deviceCodeId,
        thirdParty: {
          orgId: null,
          consent: [SCOPE],
          scopes: (name: string) => UTS_SCOPE_REGISTRY[name] ?? null,
        },
      };
      expect(
        await signIn.decideDeviceCode({
          ...approve,
          deviceCodeId: randomUUID(),
        })
      ).toBe('unknown_code');
      expect(await signIn.decideDeviceCode({ ...approve, source: 'link' })).toBe('gate_required');
      expect(
        await signIn.decideDeviceCode({
          ...approve,
          thirdParty: { ...approve.thirdParty, consent: [] },
        })
      ).toBe('consent_required');
      authorityFixture.removeMember(accountId, orgId);
      expect(
        await signIn.decideDeviceCode({ ...approve, thirdParty: { ...approve.thirdParty, orgId } })
      ).toBe('org_denied');
      expect(await signIn.decideDeviceCode(approve)).toBe('approved');
      const { rows } = await owner.query<{
        id: string;
        consent_id: string;
        tier: string;
        action: string;
      }>(
        `SELECT family.id, family.consent_id, gate.tier, gate.action
        FROM uts.third_party_grant_families AS family
        JOIN uts.third_party_consents AS consent ON consent.id = family.consent_id AND consent.status = 'active'
        JOIN uts.gate_passes AS gate ON gate.id = consent.gate_pass_id AND gate.status = 'consumed'
        WHERE family.account_id = $1 AND family.client_id = $2`,
        [accountId, clientId]
      );
      expect(rows).toEqual([
        {
          id: expect.any(String),
          consent_id: expect.any(String),
          tier: 'b',
          action: 'third_party_approve',
        },
      ]);
      const [{ id, consent_id: consentId }] = rows;
      const refresh = {
        environment,
        clientId,
        tokenHash: exchange.refreshTokenHash,
        newTokenHash: sha256(token()),
        scopes: null,
        resources: null,
      };
      if (action === 'withdrawal') {
        const withdrawn = await thirdParty.withdrawConsent({
          environment,
          sessionTokenHash,
          consentId,
        });
        expect(withdrawn).toMatchObject({ outcome: 'withdrawn', endedFamilies: 1 });
        expect(await signIn.exchangeDeviceCode(exchange)).toMatchObject({
          outcome: 'invalid_grant',
        });
      } else {
        expect(await signIn.exchangeDeviceCode(exchange)).toMatchObject({
          outcome: 'issued',
          grantId: id,
          subjectId: accountId,
          scopes: [SCOPE],
        });
        if (action === 'device_code') {
          expect(await signIn.exchangeDeviceCode(exchange)).toMatchObject({
            outcome: 'invalid_grant',
            feedEntries: [expect.objectContaining({ id, kind: 'third_party_family' })],
          });
          expect(await grants.refreshThirdParty(refresh)).toMatchObject({
            outcome: 'invalid_grant',
          });
        } else {
          expect(await grants.refreshThirdParty(refresh)).toMatchObject({
            outcome: 'issued',
            familyId: id,
          });
          expect(await grants.refreshThirdParty(refresh)).toMatchObject({
            outcome: 'reuse_detected',
            feedEntries: [expect.objectContaining({ id, kind: 'third_party_family' })],
          });
          expect(
            await grants.refreshThirdParty({
              ...refresh,
              tokenHash: refresh.newTokenHash,
              newTokenHash: sha256(token()),
            })
          ).toMatchObject({ outcome: 'invalid_grant' });
        }
      }
    }
  );

  it('refuses an SSO sign-in of another organization on approval', async () => {
    const accountId = await insertAccount(owner);
    const sessionTokenHash = await browserSession(accountId);
    const clientId = await client(true);
    const orgA = randomUUID();
    const orgB = randomUUID();
    authorityFixture.member(accountId, orgA, 'member');
    authorityFixture.member(accountId, orgB, 'member');
    const connectionOf = new Map<string, { connection: string; organization: string }>();
    for (const orgId of [orgA, orgB]) {
      authorityFixture.policy(orgId, 'required');
      const workosConnectionId = `conn_${randomUUID()}`;
      const workosOrganizationId = `org_${randomUUID()}`;
      const seeded = authorityFixture.connection(orgId, {
        workosConnectionId,
        workosOrganizationId,
      });
      authorityFixture.domain(orgId, `${orgId.slice(0, 8)}.example.test`);
      connectionOf.set(orgId, {
        connection: seeded.workosConnectionId,
        organization: workosOrganizationId,
      });
    }
    // The session signed in with organization A; an `sso` AMR alone must not admit B.
    const signedInWith = connectionOf.get(orgA);
    if (signedInWith === undefined) throw new Error('missing organization A connection');
    await owner.query(
      `UPDATE uts.browser_sessions
       SET amr = '{sso}', sso_connection_id = $2, sso_organization_id = $3,
         selected_sso_activation = $4
       WHERE token_hash = $1`,
      [
        sessionTokenHash,
        signedInWith.connection,
        signedInWith.organization,
        authorityFixture.connectionOf(orgA).selectedSsoActivation,
      ]
    );
    const userCodeHash = randomBytes(32);
    const deviceCodeHash = randomBytes(32);
    expect(
      await signIn.createDeviceCode({
        deviceCodeHash,
        userCodeHash,
        clientId,
        scopes: [SCOPE],
        orgId: null,
        network: { clientIp: null, userAgent: null, asn: null, city: null, country: null },
      })
    ).toMatchObject({ outcome: 'created' });
    const pending = await signIn.readDeviceCode({
      userCodeHash,
      sessionTokenHash,
      clientIp: null,
      rpId: RP_ID,
    });
    if (pending.outcome !== 'pending_third_party')
      throw new Error('expected a pending third-party code');
    const approve = {
      environment,
      userCodeHash,
      sessionTokenHash,
      source: 'typed' as const,
      clientIp: null,
      approve: true,
      deviceCodeId: pending.deviceCodeId,
      thirdParty: {
        orgId: null,
        consent: [SCOPE],
        scopes: (name: string) => UTS_SCOPE_REGISTRY[name] ?? null,
      },
    };
    expect(
      await signIn.decideDeviceCode({
        ...approve,
        thirdParty: { ...approve.thirdParty, orgId: orgB },
      })
    ).toBe('org_denied');
    expect(
      await signIn.decideDeviceCode({
        ...approve,
        thirdParty: { ...approve.thirdParty, orgId: orgA },
      })
    ).toBe('approved');
    // The approval persisted organization A's proof, so a non-MCP scope redeems and refreshes.
    const refreshTokenHash = sha256(token());
    expect(
      await signIn.exchangeDeviceCode({
        environment,
        clientId,
        deviceCodeHash,
        refreshTokenHash,
        scopes: null,
        resources: null,
      })
    ).toMatchObject({ outcome: 'issued', orgId: orgA, orgRole: 'member', scopes: [SCOPE] });
    const refreshedTokenHash = sha256(token());
    expect(
      await grants.refreshThirdParty({
        environment,
        clientId,
        tokenHash: refreshTokenHash,
        newTokenHash: refreshedTokenHash,
        scopes: null,
        resources: null,
      })
    ).toMatchObject({ outcome: 'issued', familyId: pending.deviceCodeId });
    // The organization now serves a different WorkOS connection, so the approval's stored proof
    // no longer names its live authority and the device refresh must stop minting.
    authorityFixture.replaceConnection(orgA, `conn_${randomUUID()}`);
    expect(
      await grants.refreshThirdParty({
        environment,
        clientId,
        tokenHash: refreshedTokenHash,
        newTokenHash: sha256(token()),
        scopes: null,
        resources: null,
      })
    ).toEqual({ outcome: 'invalid_grant', feedEntries: [] });
  });

  it('resolves the organization of an approval that committed after the exchange began, once', async () => {
    const accountId = await insertAccount(owner);
    const sessionTokenHash = await browserSession(accountId);
    const clientId = await client(true);
    const orgId = randomUUID();
    authorityFixture.member(accountId, orgId, 'member');
    const pendingCode = async () => {
      const userCodeHash = randomBytes(32);
      const deviceCodeHash = randomBytes(32);
      expect(
        await signIn.createDeviceCode({
          deviceCodeHash,
          userCodeHash,
          clientId,
          scopes: [SCOPE],
          orgId: null,
          network: { clientIp: null, userAgent: null, asn: null, city: null, country: null },
        })
      ).toMatchObject({ outcome: 'created' });
      const pending = await signIn.readDeviceCode({
        userCodeHash,
        sessionTokenHash,
        clientIp: null,
        rpId: RP_ID,
      });
      if (pending.outcome !== 'pending_third_party')
        throw new Error('expected a pending third-party code');
      return {
        deviceCodeHash,
        approve: () =>
          signIn.decideDeviceCode({
            environment,
            userCodeHash,
            sessionTokenHash,
            source: 'typed',
            clientIp: null,
            approve: true,
            deviceCodeId: pending.deviceCodeId,
            thirdParty: {
              orgId,
              consent: [SCOPE],
              scopes: (name: string) => UTS_SCOPE_REGISTRY[name] ?? null,
            },
          }),
      };
    };
    const exchange = (deviceCodeHash: Buffer) => ({
      environment,
      clientId,
      deviceCodeHash,
      refreshTokenHash: sha256(token()),
      scopes: null,
      resources: null,
    });
    const kept = await pendingCode();
    const racing = identityStoreSignIn(
      new ApprovalAfterPrefetch(app, async () => {
        expect(await kept.approve()).toBe('approved');
      }),
      authorityFixture.sso,
      { freshOrgs: authorityFixture.orgs }
    );
    expect(await racing.exchangeDeviceCode(exchange(kept.deviceCodeHash))).toMatchObject({
      outcome: 'issued',
      orgId,
      orgRole: 'member',
    });
    const removed = await pendingCode();
    const removedRacing = identityStoreSignIn(
      new ApprovalAfterPrefetch(app, async () => {
        expect(await removed.approve()).toBe('approved');
        authorityFixture.removeMember(accountId, orgId);
      }),
      authorityFixture.sso,
      { freshOrgs: authorityFixture.orgs }
    );
    // The retry reads the authority after the removal, so it refuses instead of issuing the
    // organization's grant as a personal one.
    expect(await removedRacing.exchangeDeviceCode(exchange(removed.deviceCodeHash))).toEqual({
      outcome: 'invalid_grant',
      feedEntries: [],
    });
  });

  /** A pending third-party device code of a new account, its approval and its exchange. */
  async function approvableCode(decide: SignInStore = signIn) {
    const accountId = await insertAccount(owner);
    const sessionTokenHash = await browserSession(accountId);
    const clientId = await client(true);
    const userCodeHash = randomBytes(32);
    const deviceCodeHash = randomBytes(32);
    expect(
      await signIn.createDeviceCode({
        deviceCodeHash,
        userCodeHash,
        clientId,
        scopes: [SCOPE],
        orgId: null,
        network: { clientIp: null, userAgent: null, asn: null, city: null, country: null },
      })
    ).toMatchObject({ outcome: 'created' });
    const pending = await signIn.readDeviceCode({
      userCodeHash,
      sessionTokenHash,
      clientIp: null,
      rpId: RP_ID,
    });
    if (pending.outcome !== 'pending_third_party') throw new Error('expected a third-party code');
    const decision = (approve: boolean, orgId: string | null = null) =>
      decide.decideDeviceCode({
        environment,
        userCodeHash,
        sessionTokenHash,
        source: 'typed',
        clientIp: null,
        approve,
        deviceCodeId: pending.deviceCodeId,
        thirdParty: {
          orgId,
          consent: [SCOPE],
          scopes: (name: string) => UTS_SCOPE_REGISTRY[name] ?? null,
        },
      });
    const exchange = {
      environment,
      clientId,
      deviceCodeHash,
      refreshTokenHash: sha256(token()),
      scopes: null,
      resources: null,
    };
    return { accountId, decision, exchange };
  }

  it('refuses to mint a third-party device family approved before the subject revocation (B3-05)', async () => {
    const code = await approvableCode();
    expect(await code.decision(true)).toBe('approved');
    await owner.query('UPDATE uts.accounts SET revoked_before = clock_timestamp() WHERE id = $1', [
      code.accountId,
    ]);
    expect(await signIn.exchangeDeviceCode(code.exchange)).toMatchObject({
      outcome: 'invalid_grant',
    });
  });

  it('reads no organization authority for a denial, whatever org the page names (B3-22)', async () => {
    let orgReads = 0;
    const counting = identityStoreSignIn(new IdentityStore(app), authorityFixture.sso, {
      freshOrgs: async request => {
        orgReads += 1;
        return await authorityFixture.orgs(request);
      },
    });
    const code = await approvableCode(counting);
    expect(await code.decision(false, randomUUID())).toBe('denied');
    expect(orgReads).toBe(0);
  });
});

it('refuses an MCP consent for an optional organization whose session proved another', async () => {
  const accountId = await insertAccount(owner);
  const sessionTokenHash = await browserSession(accountId);
  const clientId = await client();
  const targetOrg = randomUUID();
  authorityFixture.member(accountId, targetOrg, 'member');
  authorityFixture.policy(targetOrg, 'optional');
  authorityFixture.connection(targetOrg, {
    workosConnectionId: 'conn_target',
    workosOrganizationId: 'org_target',
  });
  // Register the foreign organization's connection as live so the session itself is valid,
  // proving the refusal comes from cross-organization mismatch rather than an inactive connection.
  const foreignOrg = randomUUID();
  authorityFixture.connection(foreignOrg, {
    workosConnectionId: 'conn_foreign',
    workosOrganizationId: 'org_foreign',
  });
  authorityFixture.domain(foreignOrg, `${foreignOrg.slice(0, 8)}.example.test`);
  // The browser proved another organization's connection: an optional policy is no excuse for the
  // selected scope, which always carries the target organization's own proof.
  await owner.query(
    `UPDATE uts.browser_sessions SET amr = '{sso,passkey}', sso_connection_id = 'conn_foreign',
       sso_organization_id = 'org_foreign', selected_sso_activation = gen_random_uuid()
     WHERE token_hash = $1`,
    [sessionTokenHash]
  );
  expect(
    await thirdParty.grantConsent({
      environment,
      sessionTokenHash,
      clientId,
      orgId: targetOrg,
      scopes: [KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE],
    })
  ).toEqual({ outcome: 'org_denied' });
});

it('reads the latest consent for the same account and client as the organization default', async () => {
  const accountId = await insertAccount(owner);
  const sessionTokenHash = await browserSession(accountId);
  const clientId = await client();
  const otherClient = await client();
  const older = randomUUID();
  const latest = randomUUID();
  expect(await thirdParty.consentOrganizations(accountId, clientId)).toEqual([]);
  for (const org of [older, latest]) {
    authorityFixture.member(accountId, org, 'member');
    expect(
      await thirdParty.grantConsent({
        environment,
        sessionTokenHash,
        clientId,
        orgId: org,
        scopes: [SCOPE],
      })
    ).toMatchObject({ outcome: 'granted' });
  }
  expect(
    await thirdParty.grantConsent({
      environment,
      sessionTokenHash,
      clientId: otherClient,
      orgId: older,
      scopes: [SCOPE],
    })
  ).toMatchObject({ outcome: 'granted' });
  expect(await thirdParty.consentOrganizations(accountId, clientId)).toEqual(
    expect.arrayContaining([
      { id: older, name: expect.any(String), lastConsented: false },
      { id: latest, name: expect.any(String), lastConsented: true },
    ])
  );
});

it('reads a consent view in one statement with the live organization default and reusable consents', async () => {
  const accountId = await insertAccount(owner);
  const sessionTokenHash = await browserSession(accountId);
  const clientId = await client();
  const org = randomUUID();
  authorityFixture.member(accountId, org, 'member');
  for (const orgId of [null, org] as const) {
    expect(
      await thirdParty.grantConsent({
        environment,
        sessionTokenHash,
        clientId,
        orgId,
        scopes: [SCOPE],
      })
    ).toMatchObject({ outcome: 'granted' });
  }
  const { rows } = await owner.query<{ id: string }>(
    'SELECT id FROM uts.browser_sessions WHERE token_hash = $1',
    [sessionTokenHash]
  );
  const browserSessionId = rows[0]?.id;
  if (browserSessionId === undefined) throw new Error('expected the browser session');

  const view = await thirdParty.readConsentView({
    accountId,
    clientId,
    browserSessionId,
    rpId: RP_ID,
    scopes: [SCOPE],
    organizations: true,
    freshGateStepUp: true,
    passkey: true,
    exactConsentedOrganizations: true,
  });
  expect(view.organizations).toEqual(
    expect.arrayContaining([expect.objectContaining({ id: org, lastConsented: true })])
  );
  expect(view.hasFreshGateStepUp).toBe(false);
  expect(view.hasPasskey).toBe(false);
  expect(view.exactConsentedOrganizations).toEqual(new Set([null, org]));
});

it('reads a fresh gate step-up and passkey, then skips the checks it short-circuits', async () => {
  const accountId = await insertAccount(owner);
  const sessionTokenHash = await browserSession(accountId);
  const clientId = await client();
  const org = randomUUID();
  authorityFixture.member(accountId, org, 'member');
  expect(
    await thirdParty.grantConsent({
      environment,
      sessionTokenHash,
      clientId,
      orgId: org,
      scopes: [SCOPE],
    })
  ).toMatchObject({ outcome: 'granted' });
  const { rows } = await owner.query<{ id: string }>(
    'SELECT id FROM uts.browser_sessions WHERE token_hash = $1',
    [sessionTokenHash]
  );
  const browserSessionId = rows[0]?.id;
  if (browserSessionId === undefined) throw new Error('expected the browser session');
  const passkey = await owner.query<{ id: string }>(
    `INSERT INTO uts.passkey_credentials (account_id, credential_id, public_key, backup_eligible,
       backed_up, rp_id, name, user_handle, gate_pass_id)
     VALUES ($1, $2, $3, false, false, 'app.kilo.ai', 'laptop', $4, $5)
     RETURNING id`,
    [
      accountId,
      randomBytes(32),
      randomBytes(32),
      randomBytes(32),
      await insertGatePass(owner, accountId, 'passkey_add'),
    ]
  );
  const passkeyId = passkey.rows[0]?.id;
  if (passkeyId === undefined) throw new Error('expected the passkey');
  const read = () =>
    thirdParty.readConsentView({
      accountId,
      clientId,
      browserSessionId,
      rpId: 'app.kilo.ai',
      scopes: [SCOPE],
      organizations: true,
      freshGateStepUp: true,
      passkey: true,
      exactConsentedOrganizations: true,
    });

  const beforeStepUp = await read();
  expect(beforeStepUp.organizations).toEqual(
    expect.arrayContaining([expect.objectContaining({ id: org, lastConsented: true })])
  );
  expect(beforeStepUp.hasFreshGateStepUp).toBe(false);
  expect(beforeStepUp.hasPasskey).toBe(true);
  expect(beforeStepUp.exactConsentedOrganizations).toEqual(new Set([org]));

  await owner.query(
    `INSERT INTO uts.step_ups (account_id, browser_session_id, purpose, passkey_credential_id, expires_at)
     VALUES ($1, $2, 'gate', $3, now() + interval '10 minutes')`,
    [accountId, browserSessionId, passkeyId]
  );
  const afterStepUp = await read();
  expect(afterStepUp.hasFreshGateStepUp).toBe(true);
  expect(afterStepUp.hasPasskey).toBeUndefined();
  expect(afterStepUp.exactConsentedOrganizations).toBeUndefined();
});

it('issues no refresh token when grant_types omits refresh_token, and refuses refresh after the metadata drops it', async () => {
  const accountId = await insertAccount(owner);
  const sessionTokenHash = await browserSession(accountId);
  const consentFor = async (clientId: string) => {
    const granted = await thirdParty.grantConsent({
      environment,
      sessionTokenHash,
      clientId,
      orgId: null,
      scopes: [SCOPE],
    });
    if (granted.outcome !== 'granted') throw new Error(`expected granted, got ${granted.outcome}`);
    return granted.consentId;
  };

  const noRefreshId = await client(false, [UTS_GRANT_TYPES.authorizationCode]);
  const noRefreshInput = await consentCode(accountId, noRefreshId, await consentFor(noRefreshId));
  expect(await grants.exchangeCode(noRefreshInput)).toMatchObject({
    outcome: 'issued',
    refreshExpiresAt: null,
  });
  expect(
    (
      await owner.query('SELECT 1 FROM uts.third_party_refresh_tokens WHERE family_id = $1', [
        noRefreshInput.grantId,
      ])
    ).rows
  ).toEqual([]);

  // An omitted grant_types keeps refresh eligibility, until the document drops it explicitly.
  const plainId = await client();
  const plainInput = await consentCode(accountId, plainId, await consentFor(plainId));
  const issued = await grants.exchangeCode(plainInput);
  if (issued.outcome !== 'issued') throw new Error(`expected issued, got ${issued.outcome}`);
  expect(issued.refreshExpiresAt).not.toBeNull();
  await owner.query(
    `UPDATE uts.third_party_clients
     SET document = document || '{"grant_types":["authorization_code"]}'::jsonb WHERE client_id = $1`,
    [plainId]
  );
  expect(
    await grants.refreshThirdParty({
      environment,
      clientId: plainId,
      tokenHash: plainInput.refreshTokenHash,
      newTokenHash: sha256(token()),
      scopes: null,
      resources: null,
    })
  ).toMatchObject({ outcome: 'invalid_grant' });
});

it('counts bearer-only grants only while their access credentials can still affect the feed', async () => {
  const accountId = await insertAccount(owner);
  const sessionTokenHash = await browserSession(accountId);
  const clientId = await client(false, [UTS_GRANT_TYPES.authorizationCode]);
  const consent = await thirdParty.grantConsent({
    environment,
    sessionTokenHash,
    clientId,
    orgId: null,
    scopes: [SCOPE],
  });
  if (consent.outcome !== 'granted') throw new Error('expected a granted consent');
  const first = await consentCode(accountId, clientId, consent.consentId);
  expect(await grants.exchangeCode(first)).toMatchObject({
    outcome: 'issued',
    refreshExpiresAt: null,
  });
  const next = await consentCode(accountId, clientId, consent.consentId);
  await owner.query(
    `INSERT INTO uts.third_party_grant_families
       (account_id, client_id, consent_id, scopes, auth_time, amr, expires_at)
     SELECT account_id, client_id, consent_id, scopes, auth_time, amr, expires_at
     FROM uts.third_party_grant_families CROSS JOIN generate_series(1, 29) WHERE id = $1`,
    [first.grantId]
  );
  expect(await grants.exchangeCode(next)).toEqual({ outcome: 'grant_limit', feedEntries: [] });
  await owner.query(
    `UPDATE uts.third_party_grant_families SET created_at = now() - interval '45 minutes',
       expires_at = now() + interval '89 days' WHERE consent_id = $1`,
    [consent.consentId]
  );
  expect(await grants.exchangeCode(next)).toMatchObject({
    outcome: 'issued',
    refreshExpiresAt: null,
  });
  const { rows } = await owner.query(
    `SELECT extract(epoch FROM expires_at - created_at)::int AS lifetime
     FROM uts.third_party_grant_families WHERE id = $1`,
    [next.grantId]
  );
  expect(rows).toEqual([{ lifetime: 660 }]);

  const withdrawn = await thirdParty.withdrawConsent({
    environment,
    sessionTokenHash,
    consentId: consent.consentId,
  });
  expect(withdrawn).toMatchObject({
    outcome: 'withdrawn',
    feedEntries: [expect.objectContaining({ id: next.grantId, kind: 'third_party_family' })],
  });
});

it('refuses an OIDC scope at the exchange while the document names an unserved ID Token algorithm, without spending the code', async () => {
  const accountId = await insertAccount(owner);
  const sessionTokenHash = await browserSession(accountId);
  const clientId = `https://client.example.com/${randomUUID()}/client.json`;
  await thirdParty.saveClient({
    clientId,
    metadata: {
      client_id: clientId,
      client_name: 'Example OAuth client',
      redirect_uris: ['https://client.example.com/callback'],
      id_token_signed_response_alg: 'RS256',
    },
    etag: null,
    cacheSeconds: 600,
    expectedFetchedAt: null,
  });
  const issue = async (granted?: { audiences: string[]; scopes: string[] }) => {
    const consent = await thirdParty.grantConsent({
      environment,
      sessionTokenHash,
      clientId,
      orgId: null,
      scopes: granted?.scopes ?? [SCOPE],
    });
    if (consent.outcome !== 'granted') throw new Error('expected a granted consent');
    return await consentCode(accountId, clientId, consent.consentId, granted);
  };
  // The client keeps its plain OAuth grants.
  expect(await grants.exchangeCode(await issue())).toMatchObject({ outcome: 'issued' });

  const oidc = await issue({ audiences: ['uts'], scopes: ['uts:openid'] });
  expect(await grants.exchangeCode(oidc)).toEqual({ outcome: 'invalid_scope', feedEntries: [] });
  // The family would keep the code's OIDC scope, so narrowing it away does not help.
  const mixed = await issue({ audiences: ['kilo-mcp', 'uts'], scopes: [SCOPE, 'uts:openid'] });
  expect(await grants.exchangeCode({ ...mixed, scopes: [SCOPE] })).toEqual({
    outcome: 'invalid_scope',
    feedEntries: [],
  });
  await owner.query(
    `UPDATE uts.third_party_clients
     SET document = document - 'id_token_signed_response_alg' WHERE client_id = $1`,
    [clientId]
  );
  expect(await grants.exchangeCode(oidc)).toMatchObject({ outcome: 'issued' });
});

it('reads the ID Token algorithm from the client document, and narrows openid email to openid on refresh', async () => {
  const accountId = await insertAccount(owner);
  const sessionTokenHash = await browserSession(accountId);
  const exchange = async (alg: 'ES384' | 'ML-DSA-87' | undefined) => {
    const clientId = `https://client.example.com/${randomUUID()}/client.json`;
    await thirdParty.saveClient({
      clientId,
      metadata: {
        client_id: clientId,
        client_name: 'Example OIDC client',
        redirect_uris: ['https://client.example.com/callback'],
        id_token_signed_response_alg: alg,
      },
      etag: null,
      cacheSeconds: 600,
      expectedFetchedAt: null,
    });
    const consent = await thirdParty.grantConsent({
      environment,
      sessionTokenHash,
      clientId,
      orgId: null,
      scopes: ['uts:openid.email'],
    });
    if (consent.outcome !== 'granted') throw new Error('expected a granted consent');
    const input = await consentCode(accountId, clientId, consent.consentId, {
      audiences: ['uts'],
      scopes: ['uts:openid.email'],
    });
    const result = await grants.exchangeCode(input);
    if (result.outcome !== 'issued') throw new Error(`answered ${result.outcome}`);
    return { clientId, input, oidc: result.oidc };
  };
  const optedIn = await exchange('ES384');
  expect(optedIn.oidc?.signedResponseAlg).toBe('ES384');
  expect((await exchange('ML-DSA-87')).oidc?.signedResponseAlg).toBe('ML-DSA-87');
  expect((await exchange(undefined)).oidc).not.toHaveProperty('signedResponseAlg');

  const rotated = sha256(token());
  expect(
    await grants.refreshThirdParty({
      environment,
      clientId: optedIn.clientId,
      tokenHash: optedIn.input.refreshTokenHash,
      newTokenHash: rotated,
      scopes: ['uts:openid'],
      resources: null,
    })
  ).toMatchObject({ outcome: 'issued', scopes: ['uts:openid'] });
});

async function consentCode(
  accountId: string,
  clientId: string,
  consentId: string,
  granted = { audiences: ['kilo-mcp'], scopes: [SCOPE] }
): Promise<ExchangeCodeInput> {
  const code = token();
  const verifier = token();
  const challenge = sha256(verifier).toString('base64url');
  expect(
    await grants.issueCode({
      environment,
      codeHash: sha256(code),
      client: { kind: 'third_party', clientId, consentId },
      accountId,
      browserSessionId: null,
      redirectUri: 'https://client.example.com/callback',
      ...granted,
      orgId: null,
      codeChallenge: challenge,
      authTime: new Date(),
      amr: ['passkey'],
    })
  ).toEqual({ outcome: 'issued', orgRole: null });
  return {
    environment,
    codeHash: sha256(code),
    clientId,
    redirectUri: 'https://client.example.com/callback',
    codeChallenge: challenge,
    binding: { kind: 'third_party' },
    grantId: randomUUID(),
    refreshTokenHash: sha256(token()),
    scopes: null,
    resources: null,
  };
}

async function consentFamily(accountId: string, clientId: string, consentId: string) {
  const input = await consentCode(accountId, clientId, consentId);
  expect((await grants.exchangeCode(input)).outcome).toBe('issued');
  return input.grantId;
}

/** A first-party CLI grant holding the MCP scope, through a code exchange. */
async function cliGrant(accountId: string): Promise<string> {
  const code = token();
  const verifier = token();
  const challenge = sha256(verifier).toString('base64url');
  const jkt = randomBytes(32);
  await grants.issueCode({
    environment,
    codeHash: sha256(code),
    client: { kind: 'first_party', clientId: 'kilo-cli', dpopJkt: jkt },
    accountId,
    browserSessionId: null,
    redirectUri: 'http://127.0.0.1:4100/callback',
    audiences: ['kilo-mcp'],
    scopes: [SCOPE],
    orgId: null,
    codeChallenge: challenge,
    authTime: new Date(),
    amr: ['passkey'],
  });
  const grantId = randomUUID();
  const exchanged = await grants.exchangeCode({
    environment,
    codeHash: sha256(code),
    clientId: 'kilo-cli',
    redirectUri: 'http://127.0.0.1:4100/callback',
    codeChallenge: challenge,
    binding: {
      kind: 'first_party',
      proof: proofOf(jkt),
      clientClass: 'desktop',
      device: {
        label: 'Kilo CLI',
        platform: 'linux',
        clientIp: '192.0.2.10',
        asn: 64500,
        country: 'DE',
        city: 'Berlin',
      },
    },
    grantId,
    refreshTokenHash: sha256(`kilo_rt_${token()}`),
    scopes: null,
    resources: null,
  });
  expect(exchanged.outcome).toBe('issued');
  return grantId;
}

function exchangeInput(
  overrides: Partial<DelegatedExchangeInput> &
    Pick<DelegatedExchangeInput, 'accountId' | 'clientId' | 'grantId'>
): DelegatedExchangeInput {
  return {
    environment,
    clientKind: 'third_party',
    orgId: null,
    subjectScope: SCOPE,
    subjectIssuedAt: new Date(Math.floor(Date.now() / 1000) * 1000),
    subjectTokenId: randomUUID(),
    subjectKid: `uts-token-04-${'K'.repeat(43)}`,
    scope: DELEGATED,
    actor: 'kilo-mcp',
    lifetimeSeconds: 300,
    ...overrides,
  };
}

describe('client metadata cache', () => {
  it('reads the same grant defaults fresh from a save as cached from the stored document', async () => {
    const cases = [
      { grantTypes: undefined, authorizationCode: true, deviceGrant: false },
      {
        grantTypes: [UTS_GRANT_TYPES.authorizationCode],
        authorizationCode: true,
        deviceGrant: false,
      },
      {
        grantTypes: [UTS_GRANT_TYPES.deviceCode],
        authorizationCode: false,
        deviceGrant: true,
      },
      {
        grantTypes: [UTS_GRANT_TYPES.authorizationCode, UTS_GRANT_TYPES.deviceCode],
        authorizationCode: true,
        deviceGrant: true,
      },
    ] as const;
    for (const { grantTypes, authorizationCode, deviceGrant } of cases) {
      const clientId = `https://client.example.com/${randomUUID()}/client.json`;
      const fresh = await thirdParty.saveClient({
        clientId,
        metadata: {
          client_id: clientId,
          client_name: 'Example MCP client',
          redirect_uris: authorizationCode ? ['https://client.example.com/callback'] : [],
          ...(grantTypes !== undefined ? { grant_types: [...grantTypes] } : {}),
        },
        etag: '"v1"',
        cacheSeconds: 600,
        expectedFetchedAt: null,
      });
      expect(fresh).toMatchObject({
        status: 'active',
        record: { authorizationCode, deviceGrant },
      });
      expect(await thirdParty.readClient(clientId)).toMatchObject({
        status: 'active',
        record: { authorizationCode, deviceGrant },
      });
    }
  });

  it('stores and refreshes an active client, and keeps a blocked one blocked with its old copy', async () => {
    const clientId = await client();
    expect(await thirdParty.readClient(clientId)).toMatchObject({
      status: 'active',
      record: {
        clientId,
        name: 'Example MCP client',
        redirectUris: ['https://client.example.com/callback'],
        authorizationCode: true,
        deviceGrant: false,
      },
      etag: '"v1"',
      fresh: true,
    });
    await owner.query(
      `UPDATE uts.third_party_clients SET cache_expires_at = fetched_at WHERE client_id = $1`,
      [clientId]
    );
    expect(await thirdParty.readClient(clientId)).toMatchObject({ fresh: false });
    await thirdParty.extendClient(clientId, 900, '"v1"');
    expect(await thirdParty.readClient(clientId)).toMatchObject({ fresh: true });

    await owner.query(
      `UPDATE uts.third_party_clients SET status = 'blocked' WHERE client_id = $1`,
      [clientId]
    );
    expect(
      await thirdParty.saveClient({
        clientId,
        metadata: {
          client_id: clientId,
          client_name: 'Renamed',
          redirect_uris: ['https://other.example.com/callback'],
        },
        etag: null,
        cacheSeconds: 600,
        expectedFetchedAt: null,
      })
    ).toEqual({ status: 'blocked' });
    const row = await owner.query(
      'SELECT status, client_name FROM uts.third_party_clients WHERE client_id = $1',
      [clientId]
    );
    expect(row.rows).toEqual([{ status: 'blocked', client_name: 'Example MCP client' }]);
    expect(await thirdParty.readClient(`https://client.example.com/${randomUUID()}`)).toBeNull();
  });

  it('rejects cache times outside the registration window without writing a client', async () => {
    const clientId = `https://client.example.com/${randomUUID()}/client.json`;
    await expect(
      thirdParty.saveClient({
        clientId,
        metadata: {
          client_id: clientId,
          client_name: 'Long',
          redirect_uris: ['https://client.example.com/callback'],
        },
        etag: null,
        cacheSeconds: 86401,
        expectedFetchedAt: null,
      })
    ).rejects.toMatchObject({ sqlState: '22023' });
    expect(await thirdParty.readClient(clientId)).toBeNull();
  });

  it('prunes an active client that no consent names a day after its cache time, and keeps the rest', async () => {
    const [stale, consented, blocked, fresh] = [
      await client(),
      await client(),
      await client(),
      await client(),
    ];
    const accountId = await insertAccount(owner);
    await owner.query(
      `INSERT INTO uts.third_party_consents (account_id, client_id, scopes, gate_pass_id)
       VALUES ($1, $2, $3, $4)`,
      [accountId, consented, [SCOPE], await insertGatePass(owner, accountId, 'third_party_approve')]
    );
    await owner.query(
      `UPDATE uts.third_party_clients
       SET fetched_at = now() - interval '3 days', cache_expires_at = now() - interval '25 hours'
       WHERE client_id = ANY ($1)`,
      [[stale, consented, blocked]]
    );
    await owner.query(
      `UPDATE uts.third_party_clients SET status = 'blocked' WHERE client_id = $1`,
      [blocked]
    );
    const pruned = await new IdentityStore(app).drizzle(tx => maintainThirdPartyClients(tx));
    expect(pruned).toEqual([{ kind: 'third_party_clients', deleted: 1 }]);
    expect(await thirdParty.readClient(stale)).toBeNull();
    expect(await thirdParty.readClient(consented)).toMatchObject({ status: 'active' });
    expect(await thirdParty.readClient(blocked)).toEqual({ status: 'blocked' });
    expect(await thirdParty.readClient(fresh)).toMatchObject({ status: 'active', fresh: true });
  });
});

describe('consent', () => {
  it('writes the consumed tier B pass, the consent, the notice and the audit row in one statement', async () => {
    const accountId = await insertAccount(owner);
    const clientId = await client();
    const session = await browserSession(accountId);
    const granted = await thirdParty.grantConsent({
      environment,
      sessionTokenHash: session,
      clientId,
      orgId: null,
      scopes: [SCOPE],
    });
    if (granted.outcome !== 'granted') throw new Error(`expected granted, got ${granted.outcome}`);
    const consent = await owner.query(
      `SELECT consent.scopes, consent.status, pass.status AS pass_status, pass.action, pass.tier,
         pass.satisfied_by::text AS checks
       FROM uts.third_party_consents AS consent
       JOIN uts.gate_passes AS pass ON pass.id = consent.gate_pass_id
       WHERE consent.id = $1`,
      [granted.consentId]
    );
    expect(consent.rows).toEqual([
      {
        scopes: [SCOPE],
        status: 'active',
        pass_status: 'consumed',
        action: 'third_party_approve',
        tier: 'b',
        checks: '{recent_sign_in}',
      },
    ]);
    const notices = await owner.query(
      'SELECT kind, details FROM uts.notices WHERE account_id = $1',
      [accountId]
    );
    expect(notices.rows).toEqual([{ kind: 'third_party_client_approved', details: { clientId } }]);
    const rows = await auditRows(accountId);
    expect(rows.map(row => row.type)).toEqual(['ai.kilo.uts.consent.granted']);
    expect(rows[0].event.data.attributes).toMatchObject({
      clientId,
      consentId: granted.consentId,
      scopes: [SCOPE],
      gateChecks: ['recent_sign_in'],
    });

    // A second submit finds the consent and writes nothing.
    expect(
      await thirdParty.grantConsent({
        environment,
        sessionTokenHash: session,
        clientId,
        orgId: null,
        scopes: [SCOPE],
      })
    ).toEqual(granted);
    expect(await auditRows(accountId)).toHaveLength(1);
    expect(
      await thirdParty.findConsent({ accountId, clientId, orgId: null, scopes: [SCOPE] })
    ).toBe(granted.consentId);
    expect(
      await thirdParty.findConsent({ accountId, clientId, orgId: null, scopes: [DELEGATED] })
    ).toBeNull();
  });

  it('lists only the active exact-scope consents the picker may reuse', async () => {
    const accountId = await insertAccount(owner);
    const clientId = await client();
    const session = await browserSession(accountId);
    const org = randomUUID();
    authorityFixture.member(accountId, org, 'member');
    const granted = async (orgId: string | null, scopes: string[]) => {
      const result = await thirdParty.grantConsent({
        environment,
        sessionTokenHash: session,
        clientId,
        orgId,
        scopes,
      });
      if (result.outcome !== 'granted') throw new Error(`expected granted, got ${result.outcome}`);
      return result.consentId;
    };
    await granted(null, [SCOPE]);
    await granted(org, [SCOPE]);
    // A different scope set is a different consent, and a withdrawn one no longer counts.
    const delegated = await granted(null, [DELEGATED]);
    expect(await thirdParty.exactConsentedOrganizations(accountId, clientId, [SCOPE])).toEqual(
      new Set([null, org])
    );
    expect(await thirdParty.exactConsentedOrganizations(accountId, clientId, [DELEGATED])).toEqual(
      new Set([null])
    );
    expect(
      await thirdParty.withdrawConsent({
        environment,
        sessionTokenHash: session,
        consentId: delegated,
      })
    ).toMatchObject({ outcome: 'withdrawn' });
    expect(await thirdParty.exactConsentedOrganizations(accountId, clientId, [DELEGATED])).toEqual(
      new Set()
    );
    // A consent bound to a selected SSO activation belongs to that sign-in, never to the picker.
    await owner.query(
      `INSERT INTO uts.third_party_consents
         (account_id, client_id, org_id, scopes, gate_pass_id, selected_sso_activation)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        accountId,
        clientId,
        randomUUID(),
        [KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE],
        await insertGatePass(owner, accountId, 'third_party_approve'),
        randomUUID(),
      ]
    );
    expect(
      await thirdParty.exactConsentedOrganizations(accountId, clientId, [
        KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
      ])
    ).toEqual(new Set());
    // Another account's consents never answer, even for the same client and scopes.
    expect(
      await thirdParty.exactConsentedOrganizations(await insertAccount(owner), clientId, [SCOPE])
    ).toEqual(new Set());
  });

  it('keeps one consent per resource set and reuses only the exact set (CIMD section 10.12)', async () => {
    const accountId = await insertAccount(owner);
    const clientId = await client();
    const session = await browserSession(accountId);
    const API = 'https://api.kilo.ai';
    const MCP = 'urn:kilo:service:kilo-mcp';
    const granted = async (resources?: readonly string[]) => {
      const result = await thirdParty.grantConsent({
        environment,
        sessionTokenHash: session,
        clientId,
        orgId: null,
        scopes: [SCOPE],
        ...(resources !== undefined && { resources }),
      });
      if (result.outcome !== 'granted') throw new Error(`expected granted, got ${result.outcome}`);
      return result.consentId;
    };
    const find = (resources?: readonly string[]) =>
      thirdParty.findConsent({
        accountId,
        clientId,
        orgId: null,
        scopes: [SCOPE],
        ...(resources !== undefined && { resources }),
      });

    const one = await granted([MCP]);
    // The same set reuses its consent without another tier B pass or audit row.
    expect(await granted([MCP])).toBe(one);
    expect(await auditRows(accountId)).toHaveLength(1);
    expect(await find([MCP])).toBe(one);
    // A request without resources, or for another set, never answers with a resource-scoped
    // consent: each is its own consent beside it under the active key.
    expect(await find()).toBeNull();
    expect(await find([API, MCP])).toBeNull();
    const none = await granted();
    const both = await granted([API, MCP]);
    expect(new Set([one, none, both]).size).toBe(3);
    expect(await find()).toBe(none);
    expect(await find([API, MCP])).toBe(both);
    expect(await find([API])).toBeNull();
    const stored = await owner.query<{ id: string; resources: string[] | null }>(
      'SELECT id, resources FROM uts.third_party_consents WHERE account_id = $1 ORDER BY granted_at',
      [accountId]
    );
    expect(stored.rows).toEqual([
      { id: one, resources: [MCP] },
      { id: none, resources: null },
      { id: both, resources: [API, MCP] },
    ]);
    expect(
      await thirdParty.exactConsentedOrganizations(accountId, clientId, [SCOPE], [MCP])
    ).toEqual(new Set([null]));
    expect(
      await thirdParty.exactConsentedOrganizations(accountId, clientId, [SCOPE], [API])
    ).toEqual(new Set());
    // A withdrawn resource consent leaves the others standing.
    expect(
      await thirdParty.withdrawConsent({ environment, sessionTokenHash: session, consentId: one })
    ).toMatchObject({ outcome: 'withdrawn', remainingForClient: 2 });
    expect(await find([MCP])).toBeNull();
    expect(await find()).toBe(none);
  });

  it('never reuses a consent written for an RFC 9396 request to approve a later one', async () => {
    const accountId = await insertAccount(owner);
    const clientId = await client();
    const session = await browserSession(accountId);
    const input = {
      environment,
      sessionTokenHash: session,
      clientId,
      orgId: null,
      scopes: [SCOPE],
    } as const;
    const find = () =>
      thirdParty.findConsent({ accountId, clientId, orgId: null, scopes: [SCOPE] });

    const detailed = await thirdParty.grantConsent({ ...input, requiresReview: true });
    if (detailed.outcome !== 'granted')
      throw new Error(`expected granted, got ${detailed.outcome}`);
    // The approval stands for its own request, but a later request without details finds no
    // stored consent and goes back to the consent page.
    expect(await find()).toBeNull();
    const stored = await owner.query<{ requires_review: boolean }>(
      'SELECT requires_review FROM uts.third_party_consents WHERE id = $1',
      [detailed.consentId]
    );
    expect(stored.rows).toEqual([{ requires_review: true }]);
    expect(await thirdParty.exactConsentedOrganizations(accountId, clientId, [SCOPE])).toEqual(
      new Set()
    );

    // A stale session cannot silently reuse the requires_review row for a plain approval on the same client.
    const staleSession = await browserSession(accountId, 20);
    expect(await thirdParty.grantConsent({ ...input, sessionTokenHash: staleSession })).toEqual({
      outcome: 'gate_required',
    });

    // A fresh plain approval on the same client/scope inserts a reusable consent alongside the
    // requires_review row without tripping third_party_consents_active_key.
    const sameClientPlain = await thirdParty.grantConsent(input);
    if (sameClientPlain.outcome !== 'granted')
      throw new Error(`expected granted, got ${sameClientPlain.outcome}`);
    expect(sameClientPlain.consentId).not.toBe(detailed.consentId);
    expect(await find()).toBe(sameClientPlain.consentId);

    // A subsequent requiresReview approval on the same client still requires Tier B and inserts a
    // distinct append-only row while keeping the standing plain consent reusable.
    expect(
      await thirdParty.grantConsent({
        ...input,
        sessionTokenHash: staleSession,
        requiresReview: true,
      })
    ).toEqual({ outcome: 'gate_required' });
    const detailedAgain = await thirdParty.grantConsent({ ...input, requiresReview: true });
    if (detailedAgain.outcome !== 'granted')
      throw new Error(`expected granted, got ${detailedAgain.outcome}`);
    expect(detailedAgain.consentId).not.toBe(sameClientPlain.consentId);
    expect(detailedAgain.consentId).not.toBe(detailed.consentId);
    expect(await find()).toBe(sameClientPlain.consentId);
  });

  it('accepts only a canonical resource set and keeps one active consent per set', async () => {
    const accountId = await insertAccount(owner);
    const clientId = await client();
    const insert = async (resources: unknown) =>
      owner.query(
        `INSERT INTO uts.third_party_consents (account_id, client_id, scopes, gate_pass_id, resources)
         VALUES ($1, $2, $3, $4, $5)`,
        [
          accountId,
          clientId,
          [SCOPE],
          await insertGatePass(owner, accountId, 'third_party_approve'),
          resources,
        ]
      );
    for (const resources of [
      '{}',
      '{b,a}',
      '{a,a}',
      '{a,NULL}',
      '{""}',
      // 256 characters.
      [`https://${'a'.repeat(248)}`],
      Array.from({ length: 17 }, (_, index) => `r${String(index).padStart(2, '0')}`),
      '[0:1]={a,b}',
      '{{a},{b}}',
    ]) {
      expect(await sqlStateOf(() => insert(resources)), JSON.stringify(resources)).toBe('23514');
    }
    // Byte order, not the database collation: upper case sorts before lower case.
    await insert(['B', 'a']);
    await insert(Array.from({ length: 16 }, (_, index) => `r${String(index).padStart(2, '0')}`));
    // 255 characters.
    await insert([`https://${'a'.repeat(247)}`]);
    // NULLS NOT DISTINCT: a second active consent for the same set, or for no set, is refused.
    await insert(null);
    expect(await sqlStateOf(() => insert(['B', 'a']))).toBe('23505');
    expect(await sqlStateOf(() => insert(null))).toBe('23505');
  });

  it('refuses a sign-in older than 10 minutes with one denied row a minute, and writes no consent', async () => {
    const accountId = await insertAccount(owner);
    const clientId = await client();
    const session = await browserSession(accountId, 20);
    const input = {
      environment,
      sessionTokenHash: session,
      clientId,
      orgId: null,
      scopes: [SCOPE],
    };
    expect(await thirdParty.grantConsent(input)).toEqual({ outcome: 'gate_required' });
    expect(await thirdParty.grantConsent(input)).toEqual({ outcome: 'gate_required' });
    const rows = await auditRows(accountId);
    expect(rows.map(row => row.type)).toEqual(['ai.kilo.uts.gate.refused']);
    expect(
      (
        await owner.query('SELECT 1 FROM uts.third_party_consents WHERE account_id = $1', [
          accountId,
        ])
      ).rowCount
    ).toBe(0);
  });

  it('finds a fresh gate step-up of its browser session and ignores an old one', async () => {
    const accountId = await insertAccount(owner);
    const sessionHash = await browserSession(accountId, 20);
    const { rows } = await owner.query<{ id: string }>(
      'SELECT id FROM uts.browser_sessions WHERE token_hash = $1',
      [sessionHash]
    );
    const browserSessionId = rows[0]?.id;
    if (browserSessionId === undefined) throw new Error('expected the browser session');
    const passkey = await owner.query<{ id: string }>(
      `INSERT INTO uts.passkey_credentials (account_id, credential_id, public_key, backup_eligible,
         backed_up, rp_id, name, user_handle, gate_pass_id)
       VALUES ($1, $2, $3, false, false, 'app.kilo.ai', 'laptop', $4, $5)
       RETURNING id`,
      [
        accountId,
        randomBytes(32),
        randomBytes(32),
        randomBytes(32),
        await insertGatePass(owner, accountId, 'passkey_add'),
      ]
    );
    const passkeyId = passkey.rows[0]?.id;
    if (passkeyId === undefined) throw new Error('expected the passkey');
    const stepUp = await owner.query<{ id: string }>(
      `INSERT INTO uts.step_ups (account_id, browser_session_id, purpose, passkey_credential_id, expires_at)
       VALUES ($1, $2, 'gate', $3, now() + interval '10 minutes')
       RETURNING id`,
      [accountId, browserSessionId, passkeyId]
    );
    expect(await thirdParty.hasPasskey(accountId, 'app.kilo.ai')).toBe(true);
    expect(await thirdParty.hasPasskey(accountId, 'other.example')).toBe(false);
    expect(await thirdParty.hasPasskey(randomUUID(), 'app.kilo.ai')).toBe(false);
    expect(await thirdParty.hasFreshGateStepUp(accountId, browserSessionId)).toBe(true);
    expect(await thirdParty.hasFreshGateStepUp(accountId, randomUUID())).toBe(false);
    // A completion older than 10 minutes no longer passes the gate.
    await owner.query(
      `UPDATE uts.step_ups
       SET completed_at = now() - interval '11 minutes', expires_at = now() - interval '1 minute'
       WHERE id = $1`,
      [stepUp.rows[0]?.id]
    );
    expect(await thirdParty.hasFreshGateStepUp(accountId, browserSessionId)).toBe(false);
  });

  it('answers no_session, unknown_client and org_denied without writing', async () => {
    const accountId = await insertAccount(owner);
    const clientId = await client();
    const session = await browserSession(accountId);
    const base = { environment, sessionTokenHash: session, clientId, orgId: null, scopes: [SCOPE] };
    expect(await thirdParty.grantConsent({ ...base, sessionTokenHash: sha256(token()) })).toEqual({
      outcome: 'no_session',
    });
    expect(
      await thirdParty.grantConsent({
        ...base,
        clientId: `https://client.example.com/${randomUUID()}`,
      })
    ).toEqual({ outcome: 'unknown_client' });
    expect(await thirdParty.grantConsent({ ...base, orgId: randomUUID() })).toEqual({
      outcome: 'org_denied',
    });
    // The picker's list is live, so an organization it does not carry writes no consent row.
    expect(
      (
        await owner.query('SELECT 1 FROM uts.third_party_consents WHERE account_id = $1', [
          accountId,
        ])
      ).rowCount
    ).toBe(0);
    expect(await auditRows(accountId)).toEqual([]);
  });

  it('refuses an organization whose SSO the session proved only for another organization', async () => {
    const accountId = await insertAccount(owner);
    const clientId = await client();
    const session = await browserSession(accountId);
    const org = async (enforcement: 'required' | 'optional') => {
      const orgId = randomUUID();
      const connection = `conn_${randomUUID()}`;
      const workosOrganization = `org_${randomUUID()}`;
      const seeded = authorityFixture.connection(orgId, {
        workosConnectionId: connection,
        workosOrganizationId: workosOrganization,
      });
      authorityFixture.domain(orgId, `${orgId.slice(0, 8)}.example.test`);
      authorityFixture.member(accountId, orgId, 'member');
      authorityFixture.policy(orgId, enforcement);
      return {
        orgId,
        connection,
        workosOrganization,
        activation: seeded.selectedSsoActivation,
      };
    };
    const orgA = await org('required');
    const orgB = await org('required');
    // The browser session signed in through Org A's identity provider, and nothing else.
    await owner.query(`UPDATE uts.browser_sessions SET amr = '{sso}' WHERE token_hash = $1`, [
      session,
    ]);
    await owner.query(
      `UPDATE uts.browser_sessions
       SET sso_connection_id = $2, sso_organization_id = $3, selected_sso_activation = $4
       WHERE token_hash = $1`,
      [session, orgA.connection, orgA.workosOrganization, orgA.activation]
    );
    const input = { environment, sessionTokenHash: session, clientId, scopes: [SCOPE] };
    expect(await thirdParty.grantConsent({ ...input, orgId: orgB.orgId })).toEqual({
      outcome: 'org_denied',
    });
    expect(
      (
        await owner.query('SELECT 1 FROM uts.third_party_consents WHERE account_id = $1', [
          accountId,
        ])
      ).rowCount
    ).toBe(0);
    // The organization the session itself proved admits the consent.
    expect(await thirdParty.grantConsent({ ...input, orgId: orgA.orgId })).toMatchObject({
      outcome: 'granted',
    });
  });

  it('lists the account consents for its session only, and nothing without a session', async () => {
    const accountId = await insertAccount(owner);
    const { rows: emailRows } = await owner.query<{ primary_email: string }>(
      'SELECT primary_email FROM uts.accounts WHERE id = $1',
      [accountId]
    );
    const session = await browserSession(accountId);
    expect(await thirdParty.listConsents(session)).toEqual({
      accountId,
      primaryEmail: emailRows[0].primary_email,
      consents: [],
      nextCursor: null,
    });
    const clientId = await client();
    const granted = await thirdParty.grantConsent({
      environment,
      sessionTokenHash: session,
      clientId,
      orgId: null,
      scopes: [SCOPE],
    });
    expect(await thirdParty.listConsents(session)).toEqual({
      accountId,
      primaryEmail: emailRows[0].primary_email,
      consents: [
        expect.objectContaining({
          consentId: granted.outcome === 'granted' ? granted.consentId : null,
          clientId,
          clientName: 'Example MCP client',
          scopes: [SCOPE],
          orgId: null,
        }),
      ],
      nextCursor: null,
    });
    expect(await thirdParty.listConsents(sha256(token()))).toBeNull();
    // Another account's session sees none of them.
    const otherAccountId = await insertAccount(owner);
    expect(await thirdParty.listConsents(await browserSession(otherAccountId))).toMatchObject({
      accountId: otherAccountId,
      consents: [],
    });
  });

  it('keeps the session row on a stale cursor page and orders same-millisecond consents by microsecond', async () => {
    const accountId = await insertAccount(owner);
    const session = await browserSession(accountId);
    const consentIds: string[] = [];
    for (let index = 0; index < 2; index += 1) {
      const granted = await thirdParty.grantConsent({
        environment,
        sessionTokenHash: session,
        clientId: await client(),
        orgId: null,
        scopes: [SCOPE],
      });
      if (granted.outcome !== 'granted') throw new Error('expected a consent');
      consentIds.push(granted.consentId);
    }
    // Same millisecond, one microsecond apart: a millisecond-truncated cursor would either
    // repeat or skip the second consent.
    await owner.query(
      `UPDATE uts.third_party_consents SET granted_at = '2026-01-01 00:00:00.123456+00' WHERE id = $1`,
      [consentIds[0]]
    );
    await owner.query(
      `UPDATE uts.third_party_consents SET granted_at = '2026-01-01 00:00:00.123457+00' WHERE id = $1`,
      [consentIds[1]]
    );
    const afterNewer = await thirdParty.listConsents(session, {
      grantedAt: '2026-01-01 00:00:00.123457+00',
      consentId: consentIds[1],
    });
    expect(afterNewer?.consents.map(consent => consent.consentId)).toEqual([consentIds[0]]);
    // A cursor older than every consent is an empty page of a live session, never a sign-in.
    expect(
      await thirdParty.listConsents(session, {
        grantedAt: '2020-01-01 00:00:00+00',
        consentId: randomUUID(),
      })
    ).toMatchObject({ accountId, consents: [], nextCursor: null });
  });

  it('refuses a withdrawal bound to another account and leaves the consent and its families active', async () => {
    const accountId = await insertAccount(owner);
    const { rows: emailRows } = await owner.query<{ primary_email: string }>(
      'SELECT primary_email FROM uts.accounts WHERE id = $1',
      [accountId]
    );
    const session = await browserSession(accountId);
    const clientId = await client();
    const granted = await thirdParty.grantConsent({
      environment,
      sessionTokenHash: session,
      clientId,
      orgId: null,
      scopes: [SCOPE],
    });
    if (granted.outcome !== 'granted') throw new Error('expected a consent');
    const familyId = await consentFamily(accountId, clientId, granted.consentId);
    expect(
      await thirdParty.withdrawConsent({
        environment,
        sessionTokenHash: session,
        consentId: granted.consentId,
        expectedAccountId: 'another-account',
      })
    ).toEqual({ outcome: 'wrong_account', primaryEmail: emailRows[0].primary_email });
    const consent = await owner.query<{ status: string }>(
      'SELECT status FROM uts.third_party_consents WHERE id = $1',
      [granted.consentId]
    );
    expect(consent.rows[0].status).toBe('active');
    const family = await owner.query<{ status: string }>(
      'SELECT status FROM uts.third_party_grant_families WHERE id = $1',
      [familyId]
    );
    expect(family.rows[0].status).toBe('active');
  });
});

describe('the broker exchange statement', () => {
  async function consentedFamily() {
    const accountId = await insertAccount(owner);
    const clientId = await client();
    const session = await browserSession(accountId);
    const granted = await thirdParty.grantConsent({
      environment,
      sessionTokenHash: session,
      clientId,
      orgId: null,
      scopes: [SCOPE],
    });
    if (granted.outcome !== 'granted') throw new Error('expected a consent');
    const familyId = await consentFamily(accountId, clientId, granted.consentId);
    return { accountId, clientId, session, consentId: granted.consentId, familyId };
  }

  it('issues for a live consent family and writes token.exchanged with the token, actor and subject token', async () => {
    const { accountId, clientId, familyId } = await consentedFamily();
    const input = exchangeInput({ accountId, clientId, grantId: familyId });
    const result = await grants.exchangeDelegated(input);
    if (result.outcome !== 'issued') throw new Error(`expected issued, got ${result.outcome}`);
    const [row] = (await auditRows(accountId)).filter(
      audit => audit.type === 'ai.kilo.uts.token.exchanged'
    );
    expect(row.event.data.outcome).toBe('success');
    expect(row.event.data.attributes).toEqual({
      grantType: 'token_exchange',
      clientId,
      clientKind: 'third_party',
      grantId: familyId,
      actor: 'kilo-mcp',
      subjectTokenRef: input.subjectTokenId,
      subjectScope: SCOPE,
      tokenRefs: [result.tokenId],
      scopes: [DELEGATED],
      audiences: ['kilo-api'],
      tokenLifetimeSeconds: ['300'],
    });
  });

  it('refuses a scope the subject does not delegate, and one the consent does not hold', async () => {
    const { accountId, clientId, familyId } = await consentedFamily();
    expect(
      await grants.exchangeDelegated(
        exchangeInput({ accountId, clientId, grantId: familyId, scope: 'kilo-api:profile.read' })
      )
    ).toEqual({ outcome: 'invalid_scope' });
    expect(
      await grants.exchangeDelegated(
        exchangeInput({
          accountId,
          clientId,
          grantId: familyId,
          subjectScope: 'kilo-mcp:tools.read',
        })
      )
    ).toEqual({ outcome: 'invalid_scope' });
  });

  it('refuses after the consent is withdrawn: the families end with third_party_family feed entries', async () => {
    const { accountId, clientId, session, consentId, familyId } = await consentedFamily();
    const secondFamily = await consentFamily(accountId, clientId, consentId);
    const withdrawn = await thirdParty.withdrawConsent({
      environment,
      sessionTokenHash: session,
      consentId,
    });
    if (withdrawn.outcome !== 'withdrawn') throw new Error('expected withdrawn');
    expect(withdrawn.endedFamilies).toBe(2);
    expect(withdrawn.feedEntries.map(entry => [entry.kind, entry.id]).sort()).toEqual(
      [
        ['third_party_family', familyId],
        ['third_party_family', secondFamily],
      ].sort()
    );
    expect(withdrawn.feedEntries.every(entry => entry.revokedBefore === null)).toBe(true);
    // No subject-wide entry: other grants of the account keep working.
    expect(
      (
        await owner.query(
          `SELECT 1 FROM uts.revocations WHERE kind = 'subject' AND subject_id = $1`,
          [accountId]
        )
      ).rowCount
    ).toBe(0);
    expect(
      await grants.exchangeDelegated(exchangeInput({ accountId, clientId, grantId: familyId }))
    ).toEqual({ outcome: 'invalid_grant' });
    expect(
      await grants.exchangeDelegated(exchangeInput({ accountId, clientId, grantId: familyId }))
    ).toEqual({ outcome: 'invalid_grant' });
    const types = (await auditRows(accountId)).map(row => row.type);
    expect(types.filter(type => type === 'ai.kilo.uts.consent.withdrawn')).toHaveLength(1);
    // Two refusals within the minute write one denied row.
    expect(types.filter(type => type === 'ai.kilo.uts.token.exchange_refused')).toHaveLength(1);
    expect(
      await thirdParty.withdrawConsent({ environment, sessionTokenHash: session, consentId })
    ).toEqual({ outcome: 'not_found' });
  });

  it.each(['withdrawal', 'exchange'] as const)(
    'serializes a code exchange and consent withdrawal when %s gets the lock first',
    async first => {
      const accountId = await insertAccount(owner);
      const clientId = await client();
      const sessionTokenHash = await browserSession(accountId);
      const consent = await thirdParty.grantConsent({
        environment,
        sessionTokenHash,
        clientId,
        orgId: null,
        scopes: [SCOPE],
      });
      if (consent.outcome !== 'granted') throw new Error('expected a consent');
      const withdrawal = { environment, sessionTokenHash, consentId: consent.consentId };
      const exchange = await consentCode(accountId, clientId, consent.consentId);
      const locker = await db.connect('uts_app_b');
      const tx = createUtsDb(locker);
      const { rows } = await locker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      const pid = rows[0].pid;
      await locker.query('BEGIN');
      try {
        if (first === 'withdrawal') {
          expect(await withdrawConsent(tx, withdrawal)).toMatchObject({
            outcome: 'withdrawn',
            endedFamilies: 0,
          });
          const waiting = grants.exchangeCode(exchange);
          void waiting.catch(() => undefined);
          await waitForLockWaiters(owner, pid, 1);
          await locker.query('COMMIT');
          await expect(waiting).resolves.toMatchObject({ outcome: 'invalid_grant' });
        } else {
          expect(await exchangeCode(tx, exchange, null)).toMatchObject({ outcome: 'issued' });
          const waiting = thirdParty.withdrawConsent(withdrawal);
          void waiting.catch(() => undefined);
          await waitForLockWaiters(owner, pid, 1);
          await locker.query('COMMIT');
          await expect(waiting).resolves.toMatchObject({
            outcome: 'withdrawn',
            endedFamilies: 1,
            feedEntries: [{ kind: 'third_party_family', id: exchange.grantId }],
          });
        }
      } finally {
        await locker.query('ROLLBACK');
      }
    }
  );

  it('refuses another account, another client, another organization and an unknown grant', async () => {
    const { accountId, clientId, familyId } = await consentedFamily();
    for (const input of [
      exchangeInput({ accountId: await insertAccount(owner), clientId, grantId: familyId }),
      exchangeInput({ accountId, clientId: await client(), grantId: familyId }),
      exchangeInput({ accountId, clientId, grantId: familyId, orgId: randomUUID() }),
      exchangeInput({ accountId, clientId, grantId: randomUUID() }),
    ]) {
      expect(await grants.exchangeDelegated(input)).toEqual({ outcome: 'invalid_grant' });
    }
  });

  it('refuses a blocked client at once', async () => {
    const { accountId, clientId, familyId } = await consentedFamily();
    await owner.query(
      `UPDATE uts.third_party_clients SET status = 'blocked' WHERE client_id = $1`,
      [clientId]
    );
    expect(
      await grants.exchangeDelegated(exchangeInput({ accountId, clientId, grantId: familyId }))
    ).toEqual({ outcome: 'invalid_grant' });
  });

  it('issues for a live kilo-cli grant without a consent, and refuses once the subject or the key is revoked', async () => {
    const accountId = await insertAccount(owner);
    const grantId = await cliGrant(accountId);
    const input = exchangeInput({
      accountId,
      clientId: 'kilo-cli',
      clientKind: 'first_party',
      grantId,
      subjectIssuedAt: new Date(Date.now() - 60_000),
    });
    expect((await grants.exchangeDelegated(input)).outcome).toBe('issued');

    const app = await db.connect('uts_app_b');
    const revokeKey = `INSERT INTO uts.revocations (kind, subject_id, feed_expires_at)
       VALUES ('kid', $1, now() + interval '1 hour')`;
    await expect(app.query(revokeKey, [input.subjectKid])).rejects.toMatchObject({ code: '42501' });

    await owner.query(revokeKey, [input.subjectKid]);
    expect(await grants.exchangeDelegated(input)).toEqual({ outcome: 'invalid_grant' });
    const otherKid = { ...input, subjectKid: `uts-token-07-${'Q'.repeat(43)}` };
    expect((await grants.exchangeDelegated(otherKid)).outcome).toBe('issued');

    await owner.query(
      `INSERT INTO uts.revocations (kind, subject_id, revoked_before, feed_expires_at)
       VALUES ('subject', $1, now(), now() + interval '1 hour')`,
      [accountId]
    );
    expect(await grants.exchangeDelegated(otherKid)).toEqual({ outcome: 'invalid_grant' });
    // A subject token issued after the revocation is not refused by it.
    const later = { ...otherKid, subjectIssuedAt: new Date(Date.now() + 2_000) };
    expect((await grants.exchangeDelegated(later)).outcome).toBe('issued');

    await owner.query(
      `UPDATE uts.refresh_grants SET status = 'revoked', revoked_at = now(), revoke_reason = 'sign_out'
       WHERE id = $1`,
      [grantId]
    );
    expect(await grants.exchangeDelegated(later)).toEqual({ outcome: 'invalid_grant' });
  });

  it('refuses a lifetime outside 1 to 300 seconds', async () => {
    const { accountId, clientId, familyId } = await consentedFamily();
    await expect(
      grants.exchangeDelegated(
        exchangeInput({ accountId, clientId, grantId: familyId, lifetimeSeconds: 301 })
      )
    ).rejects.toMatchObject({ sqlState: '22023' });
  });

  it('re-checks an organization-bound third-party family on exchange, refresh and introspection', async () => {
    const accountId = await insertAccount(owner);
    const clientId = await client();
    const orgId = randomUUID();
    const browserSessionId = randomUUID();
    const sessionTokenHash = sha256(token());
    const authTime = new Date();
    const workosConnectionId = `conn_${randomUUID()}`;
    const workosOrganizationId = `org_${randomUUID()}`;
    authorityFixture.member(accountId, orgId, 'member');
    authorityFixture.policy(orgId, 'required');
    const seeded = authorityFixture.connection(orgId, {
      workosConnectionId,
      workosOrganizationId,
    });
    authorityFixture.domain(orgId, `${orgId.slice(0, 8)}.example.test`);
    await owner.query(
      `INSERT INTO uts.browser_sessions
       (id, account_id, token_hash, auth_time, amr, idle_expires_at, expires_at,
         sso_connection_id, sso_organization_id, selected_sso_activation)
       VALUES ($1, $2, $3, $4, '{sso}', now() + interval '1 day', now() + interval '2 days',
         $5, $6, $7)`,
      [
        browserSessionId,
        accountId,
        sessionTokenHash,
        authTime,
        workosConnectionId,
        workosOrganizationId,
        seeded.selectedSsoActivation,
      ]
    );
    const consent = await thirdParty.grantConsent({
      environment,
      sessionTokenHash,
      clientId,
      orgId,
      scopes: [SCOPE],
    });
    if (consent.outcome !== 'granted') throw new Error('expected a required-SSO consent');
    const codeHash = sha256(token());
    const codeChallenge = sha256(token()).toString('base64url');
    const redirectUri = 'https://client.example.com/callback';
    await expect(
      grants.issueCode({
        environment,
        codeHash,
        client: { kind: 'third_party', clientId, consentId: consent.consentId },
        accountId,
        browserSessionId,
        redirectUri,
        audiences: ['kilo-mcp'],
        scopes: [SCOPE],
        orgId,
        codeChallenge,
        authTime,
        amr: ['sso'],
      })
    ).resolves.toEqual({ outcome: 'issued', orgRole: 'member' });
    const grantId = randomUUID();
    let current = sha256(token());
    await expect(
      grants.exchangeCode({
        environment,
        codeHash,
        clientId,
        redirectUri,
        codeChallenge,
        binding: { kind: 'third_party' },
        grantId,
        refreshTokenHash: current,
        scopes: null,
        resources: null,
      })
    ).resolves.toMatchObject({ outcome: 'issued', orgId });
    const rotate = async () => {
      const next = sha256(token());
      const result = await grants.refreshThirdParty({
        environment,
        clientId,
        tokenHash: current,
        newTokenHash: next,
        scopes: null,
        resources: null,
      });
      if (result.outcome === 'issued') current = next;
      return result;
    };
    const delegated = exchangeInput({
      accountId,
      clientId,
      grantId,
      orgId,
      subjectKid: `uts-token-04-${randomBytes(32).toString('base64url')}`,
    });
    await expect(rotate()).resolves.toMatchObject({
      outcome: 'issued',
      familyId: grantId,
      orgRole: 'member',
    });
    await expect(grants.exchangeDelegated(delegated)).resolves.toMatchObject({
      outcome: 'issued',
    });
    // A removed membership refuses the family's refresh and broker exchange.
    authorityFixture.removeMember(accountId, orgId);
    await expect(rotate()).resolves.toEqual({ outcome: 'invalid_grant', feedEntries: [] });
    await expect(grants.exchangeDelegated(delegated)).resolves.toEqual({
      outcome: 'invalid_grant',
    });
    authorityFixture.member(accountId, orgId, 'member');
    // The family rotated moments ago: let its 30-second rotation floor pass first.
    await owner.query(
      `UPDATE uts.third_party_refresh_tokens
       SET issued_at = issued_at - interval '31 seconds',
           idle_expires_at = idle_expires_at - interval '31 seconds'
       WHERE family_id = $1`,
      [grantId]
    );
    await expect(rotate()).resolves.toMatchObject({ outcome: 'issued', familyId: grantId });
    await expect(grants.exchangeDelegated(delegated)).resolves.toMatchObject({
      outcome: 'issued',
    });
    // A re-bound connection no longer matches the proof the family was issued under.
    authorityFixture.replaceConnection(orgId, `conn_${randomUUID()}`);
    await expect(rotate()).resolves.toEqual({ outcome: 'invalid_grant', feedEntries: [] });
    await expect(grants.exchangeDelegated(delegated)).resolves.toEqual({
      outcome: 'invalid_grant',
    });
  });

  it('re-checks every organization-bound first-party exchange, not only the extension', async () => {
    const accountId = await insertAccount(owner);
    const orgId = randomUUID();
    const workosConnectionId = `conn_${randomUUID()}`;
    const workosOrganizationId = `org_${randomUUID()}`;
    authorityFixture.member(accountId, orgId, 'member');
    authorityFixture.policy(orgId, 'required');
    authorityFixture.domain(orgId, `${orgId}.example`);
    const seeded = authorityFixture.connection(orgId, {
      workosConnectionId,
      workosOrganizationId,
    });
    const deviceSessionId = await insertDeviceSession(owner, accountId, 'mobile');
    const grantId = randomUUID();
    await owner.query(
      `INSERT INTO uts.refresh_grants (
         id, account_id, device_session_id, client_id, client_class, token_hash, dpop_jkt,
         allowed_scopes, org_id, idle_expires_at, expires_at,
         selected_sso_connection, selected_sso_organization, selected_sso_activation
       ) VALUES ($1, $2, $3, 'kilo-mobile', 'mobile', $4, $5,
         ARRAY['kilo-api:cloud-agent.sessions.write']::text[], $6,
         now() + interval '30 days', now() + interval '90 days', $7, $8, $9)`,
      [
        grantId,
        accountId,
        deviceSessionId,
        randomBytes(32),
        randomBytes(32),
        orgId,
        workosConnectionId,
        workosOrganizationId,
        seeded.selectedSsoActivation,
      ]
    );
    const input = exchangeInput({
      accountId,
      clientId: 'kilo-mobile',
      clientKind: 'first_party',
      grantId,
      orgId,
      subjectScope: 'kilo-api:cloud-agent.sessions.write',
      scope: KILO_GATEWAY_INFERENCE_SCOPE,
      actor: UTS_RUNTIME_DELEGATION_ACTOR,
      subjectKid: `uts-token-04-${randomBytes(32).toString('base64url')}`,
    });
    await expect(grants.exchangeDelegated(input)).resolves.toMatchObject({ outcome: 'issued' });
    authorityFixture.removeMember(accountId, orgId);
    await expect(grants.exchangeDelegated(input)).resolves.toEqual({ outcome: 'invalid_grant' });
    authorityFixture.member(accountId, orgId, 'member');
    await expect(grants.exchangeDelegated(input)).resolves.toMatchObject({ outcome: 'issued' });
    authorityFixture.replaceConnection(orgId, `conn_${randomUUID()}`);
    await expect(grants.exchangeDelegated(input)).resolves.toEqual({ outcome: 'invalid_grant' });
  });

  it('treats a prepared hold masking an active account as retryable across personal and organization-bound exchanges', async () => {
    const accountId = await insertAccount(owner);
    const orgId = randomUUID();
    const workosConnectionId = `conn_${randomUUID()}`;
    const workosOrganizationId = `org_${randomUUID()}`;
    authorityFixture.member(accountId, orgId, 'member');
    authorityFixture.policy(orgId, 'required');
    authorityFixture.domain(orgId, `${orgId}.example`);
    const seeded = authorityFixture.connection(orgId, {
      workosConnectionId,
      workosOrganizationId,
    });

    const personalGrantId = await cliGrant(accountId);
    const personalFirstParty = exchangeInput({
      accountId,
      clientId: 'kilo-cli',
      clientKind: 'first_party',
      grantId: personalGrantId,
      subjectIssuedAt: new Date(Date.now() - 60_000),
      subjectKid: `uts-token-04-${randomBytes(32).toString('base64url')}`,
    });

    const deviceSessionId = await insertDeviceSession(owner, accountId, 'mobile');
    const orgGrantId = randomUUID();
    await owner.query(
      `INSERT INTO uts.refresh_grants (
         id, account_id, device_session_id, client_id, client_class, token_hash, dpop_jkt,
         allowed_scopes, org_id, idle_expires_at, expires_at,
         selected_sso_connection, selected_sso_organization, selected_sso_activation
       ) VALUES ($1, $2, $3, 'kilo-mobile', 'mobile', $4, $5,
         ARRAY['kilo-api:cloud-agent.sessions.write']::text[], $6,
         now() + interval '30 days', now() + interval '90 days', $7, $8, $9)`,
      [
        orgGrantId,
        accountId,
        deviceSessionId,
        randomBytes(32),
        randomBytes(32),
        orgId,
        workosConnectionId,
        workosOrganizationId,
        seeded.selectedSsoActivation,
      ]
    );
    const orgFirstParty = exchangeInput({
      accountId,
      clientId: 'kilo-mobile',
      clientKind: 'first_party',
      grantId: orgGrantId,
      orgId,
      subjectScope: 'kilo-api:cloud-agent.sessions.write',
      scope: KILO_GATEWAY_INFERENCE_SCOPE,
      actor: UTS_RUNTIME_DELEGATION_ACTOR,
      subjectKid: `uts-token-04-${randomBytes(32).toString('base64url')}`,
    });

    const personalClientId = await client();
    const personalSession = await browserSession(accountId);
    const personalConsent = await thirdParty.grantConsent({
      environment,
      sessionTokenHash: personalSession,
      clientId: personalClientId,
      orgId: null,
      scopes: [SCOPE],
    });
    if (personalConsent.outcome !== 'granted') throw new Error('expected a consent');
    const personalFamilyId = await consentFamily(
      accountId,
      personalClientId,
      personalConsent.consentId
    );
    const personalThirdParty = exchangeInput({
      accountId,
      clientId: personalClientId,
      grantId: personalFamilyId,
      subjectKid: `uts-token-04-${randomBytes(32).toString('base64url')}`,
    });

    const orgClientId = await client();
    const orgBrowserSessionId = randomUUID();
    const orgSessionTokenHash = sha256(token());
    const authTime = new Date();
    await owner.query(
      `INSERT INTO uts.browser_sessions
       (id, account_id, token_hash, auth_time, amr, idle_expires_at, expires_at,
         sso_connection_id, sso_organization_id, selected_sso_activation)
       VALUES ($1, $2, $3, $4, '{sso}', now() + interval '1 day', now() + interval '2 days',
         $5, $6, $7)`,
      [
        orgBrowserSessionId,
        accountId,
        orgSessionTokenHash,
        authTime,
        workosConnectionId,
        workosOrganizationId,
        seeded.selectedSsoActivation,
      ]
    );
    const orgConsent = await thirdParty.grantConsent({
      environment,
      sessionTokenHash: orgSessionTokenHash,
      clientId: orgClientId,
      orgId,
      scopes: [SCOPE],
    });
    if (orgConsent.outcome !== 'granted') throw new Error('expected a required-SSO consent');
    const orgCodeHash = sha256(token());
    const orgCodeChallenge = sha256(token()).toString('base64url');
    const redirectUri = 'https://client.example.com/callback';
    await expect(
      grants.issueCode({
        environment,
        codeHash: orgCodeHash,
        client: { kind: 'third_party', clientId: orgClientId, consentId: orgConsent.consentId },
        accountId,
        browserSessionId: orgBrowserSessionId,
        redirectUri,
        audiences: ['kilo-mcp'],
        scopes: [SCOPE],
        orgId,
        codeChallenge: orgCodeChallenge,
        authTime,
        amr: ['sso'],
      })
    ).resolves.toEqual({ outcome: 'issued', orgRole: 'member' });
    const orgFamilyId = randomUUID();
    await expect(
      grants.exchangeCode({
        environment,
        codeHash: orgCodeHash,
        clientId: orgClientId,
        redirectUri,
        codeChallenge: orgCodeChallenge,
        binding: { kind: 'third_party' },
        grantId: orgFamilyId,
        refreshTokenHash: sha256(token()),
        scopes: null,
        resources: null,
      })
    ).resolves.toMatchObject({ outcome: 'issued', orgId });
    const orgThirdParty = exchangeInput({
      accountId,
      clientId: orgClientId,
      grantId: orgFamilyId,
      orgId,
      subjectKid: `uts-token-04-${randomBytes(32).toString('base64url')}`,
    });

    const exchanges = [personalFirstParty, orgFirstParty, personalThirdParty, orgThirdParty];
    const deniedAudits = async () =>
      (await auditRows(accountId)).filter(row => row.type === 'ai.kilo.uts.token.exchange_refused')
        .length;

    const seedHold = async (savedStatus: 'active' | 'blocked') => {
      const intentId = randomUUID();
      await owner.query(
        `UPDATE uts.accounts SET status = 'blocked', blocked_at = now() WHERE id = $1`,
        [accountId]
      );
      await owner.query(
        `INSERT INTO uts.authority_holds (intent_id, subject, predecessor_version, last_version,
           batch_digest, state, saved_status)
         VALUES ($1, $2, 0, 1, decode(repeat('02', 32), 'hex'), 'prepared', $3)`,
        [intentId, accountId, savedStatus]
      );
      return intentId;
    };
    const abortHold = async (intentId: string) => {
      await owner.query(
        `UPDATE uts.authority_holds
         SET state = 'aborted', resolved_at = now(), saved_status = NULL, saved_blocked_at = NULL
         WHERE intent_id = $1`,
        [intentId]
      );
      await owner.query(
        `UPDATE uts.accounts SET status = 'active', blocked_at = NULL WHERE id = $1`,
        [accountId]
      );
    };

    // A prepared hold on an active account (not yet blocked) still fences every exchange.
    const activeIntent = randomUUID();
    await owner.query(
      `INSERT INTO uts.authority_holds (intent_id, subject, predecessor_version, last_version,
         batch_digest, state)
       VALUES ($1, $2, 0, 1, decode(repeat('02', 32), 'hex'), 'prepared')`,
      [activeIntent, accountId]
    );
    const deniedBefore = await deniedAudits();
    for (const input of exchanges) {
      await expect(grants.exchangeDelegated(input)).rejects.toMatchObject({
        failure: 'retryable',
        sqlState: '40001',
      });
    }
    expect(await deniedAudits()).toBe(deniedBefore);
    await abortHold(activeIntent);
    for (const input of exchanges) {
      await expect(
        grants.exchangeDelegated({ ...input, subjectTokenId: randomUUID() })
      ).resolves.toMatchObject({ outcome: 'issued' });
    }

    const heldIntent = await seedHold('active');
    for (const input of exchanges) {
      await expect(grants.exchangeDelegated(input)).rejects.toMatchObject({
        failure: 'retryable',
        sqlState: '40001',
      });
    }
    expect(await deniedAudits()).toBe(deniedBefore);

    await abortHold(heldIntent);
    for (const input of exchanges) {
      await expect(
        grants.exchangeDelegated({ ...input, subjectTokenId: randomUUID() })
      ).resolves.toMatchObject({ outcome: 'issued' });
    }

    const blockedIntent = await seedHold('blocked');
    for (const input of exchanges) {
      await expect(grants.exchangeDelegated(input)).resolves.toEqual({ outcome: 'invalid_grant' });
    }
    await abortHold(blockedIntent);

    const liveIntent = await seedHold('active');
    await owner.query(
      `UPDATE uts.refresh_grants
       SET status = 'revoked', revoked_at = now(), revoke_reason = 'user_revoke'
       WHERE id = ANY ($1::uuid[])`,
      [[personalGrantId, orgGrantId]]
    );
    await owner.query(
      `UPDATE uts.third_party_grant_families
       SET status = 'revoked', revoked_at = now(), revoke_reason = 'user_revoke'
       WHERE id = ANY ($1::uuid[])`,
      [[personalFamilyId, orgFamilyId]]
    );
    for (const input of exchanges) {
      await expect(grants.exchangeDelegated(input)).resolves.toEqual({ outcome: 'invalid_grant' });
    }
    await abortHold(liveIntent);
  });
});

describe('selected organization MCP delegation', () => {
  it('requires exact consent, origin-session SSO and live membership for the exchange', async () => {
    const accountId = await insertAccount(owner);
    const clientId = await client();
    const orgId = randomUUID();
    const browserSessionId = randomUUID();
    const sessionTokenHash = sha256(token());
    const workosOrganizationId = `org_${randomUUID()}`;
    const workosConnectionId = `conn_${randomUUID()}`;
    const authTime = new Date();
    authorityFixture.member(accountId, orgId, 'member');
    authorityFixture.connection(orgId, {
      workosConnectionId: workosConnectionId,
      workosOrganizationId: workosOrganizationId,
    });
    authorityFixture.domain(orgId, `${orgId.slice(0, 8)}.example.test`);
    authorityFixture.policy(orgId, 'required');
    await owner.query(
      `INSERT INTO uts.browser_sessions
       (id, account_id, token_hash, auth_time, amr, idle_expires_at, expires_at)
       VALUES ($1, $2, $3, $4, '{sso}', now() + interval '1 day', now() + interval '2 days')`,
      [browserSessionId, accountId, sessionTokenHash, authTime]
    );

    const approval = { environment, sessionTokenHash, clientId, orgId };
    const selectedScopes = [KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE];
    await expect(thirdParty.grantConsent({ ...approval, scopes: selectedScopes })).resolves.toEqual(
      {
        outcome: 'org_denied',
      }
    );
    const seededProof = authorityFixture.connectionOf(orgId);
    await owner.query(
      `UPDATE uts.browser_sessions
       SET sso_connection_id = $2, sso_organization_id = $3, selected_sso_activation = $4
       WHERE id = $1`,
      [
        browserSessionId,
        seededProof.workosConnectionId,
        seededProof.workosOrganizationId,
        seededProof.selectedSsoActivation,
      ]
    );
    // The required policy admits no consent for this organization until the session proves its SSO.
    const genericConsent = await thirdParty.grantConsent({ ...approval, scopes: [SCOPE] });
    const exactConsent = await thirdParty.grantConsent({ ...approval, scopes: selectedScopes });
    if (genericConsent.outcome !== 'granted' || exactConsent.outcome !== 'granted') {
      throw new Error('expected consent from the active browser');
    }
    const codeHash = sha256(token());
    const codeChallenge = sha256(token()).toString('base64url');
    const redirectUri = 'https://client.example.com/callback';
    const issue = {
      environment,
      codeHash,
      client: { kind: 'third_party' as const, clientId, consentId: exactConsent.consentId },
      accountId,
      browserSessionId,
      redirectUri,
      audiences: ['kilo-mcp'],
      scopes: [KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE],
      orgId,
      codeChallenge,
      authTime,
      amr: ['sso'],
    };
    await expect(
      grants.issueCode({
        ...issue,
        client: { ...issue.client, consentId: genericConsent.consentId },
      })
    ).resolves.toEqual({ outcome: 'consent_required' });
    await expect(grants.issueCode(issue)).resolves.toEqual({
      outcome: 'issued',
      orgRole: 'member',
    });

    const grantId = randomUUID();
    const refreshTokenHash = sha256(token());
    await expect(
      grants.exchangeCode({
        environment,
        codeHash,
        clientId,
        redirectUri,
        codeChallenge,
        binding: { kind: 'third_party' },
        grantId,
        refreshTokenHash,
        scopes: null,
        resources: null,
      })
    ).resolves.toMatchObject({ outcome: 'issued', orgId });

    const scope = KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE;
    const input = exchangeInput({
      accountId,
      clientId,
      grantId,
      orgId,
      subjectScope: KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
      subjectKid: `uts-token-04-${randomBytes(32).toString('base64url')}`,
      scope,
    });
    const request: SelectedOrganizationMcpCurrentRequest = {
      subject: accountId,
      grantId,
      clientId,
      organizationId: orgId,
      scope,
    };
    const currentPort = selectedOrganizationMcpCurrent(
      { IDENTITY_STORE: { connectionString: db.url('uts_app_a') } },
      { waitUntil: () => undefined },
      authorityFixture.ports
    );
    if (!currentPort) throw new Error('Missing selected MCP current store');
    const current = async () => (await currentPort(request)).current;
    const exchange = (overrides: Partial<DelegatedExchangeInput> = {}) =>
      grants.exchangeDelegated({ ...input, ...overrides });
    await expect(current()).resolves.toBe(true);
    // The live authority is read before the transaction; only UTS's own session row is locked in it.
    await owner.query('BEGIN');
    try {
      await owner.query('SELECT 1 FROM uts.browser_sessions WHERE id = $1 FOR UPDATE', [
        browserSessionId,
      ]);
      await expect(currentPort(request)).rejects.toMatchObject({ sqlState: '55P03' });
    } finally {
      await owner.query('ROLLBACK');
    }
    await expect(exchange()).resolves.toMatchObject({ outcome: 'issued' });
    for (const overrides of [
      { orgId: randomUUID() },
      { clientId: await client() },
      { actor: 'web' },
      { subjectScope: 'kilo-mcp:catalog.invoke' },
    ]) {
      await expect(exchange(overrides)).resolves.toEqual({ outcome: 'invalid_grant' });
    }

    await expect(
      grants.refreshThirdParty({
        environment,
        tokenHash: refreshTokenHash,
        clientId,
        newTokenHash: sha256(token()),
        scopes: null,
        resources: null,
      })
    ).resolves.toMatchObject({ outcome: 'invalid_scope' });
    await expect(
      owner.query(
        'SELECT 1 FROM uts.third_party_refresh_tokens WHERE family_id = $1 AND token_hash = $2',
        [grantId, refreshTokenHash]
      )
    ).resolves.toMatchObject({ rowCount: 1 });

    await owner.query(
      "UPDATE uts.browser_sessions SET idle_expires_at = now() - interval '1 second' WHERE id = $1",
      [browserSessionId]
    );
    await expect(current()).resolves.toBe(false);
    await expect(exchange()).resolves.toEqual({ outcome: 'invalid_grant' });
    await expect(
      grants.refreshThirdParty({
        environment,
        tokenHash: refreshTokenHash,
        clientId,
        newTokenHash: sha256(token()),
        selectedMcpEnabled: true,
        scopes: null,
        resources: null,
      })
    ).resolves.toMatchObject({ outcome: 'invalid_grant' });

    await owner.query(
      "UPDATE uts.browser_sessions SET idle_expires_at = now() + interval '1 day' WHERE id = $1",
      [browserSessionId]
    );
    await expect(current()).resolves.toBe(true);
    authorityFixture.connectionStatus(workosConnectionId, 'inactive');
    await expect(current()).resolves.toBe(false);
    await expect(exchange()).resolves.toEqual({ outcome: 'invalid_grant' });
    authorityFixture.connectionStatus(workosConnectionId, 'active');
    // Re-enabling keeps the same connection ids, so the live authority still names the proof.
    await expect(current()).resolves.toBe(true);
    await expect(exchange()).resolves.toMatchObject({ outcome: 'issued' });
    // Rotating the token moves the old hash to the rotated table. Replaying a rotated token
    // must always trigger reuse containment and revoke the active family even when the MCP
    // selection flag is absent (matching base behavior and tombstone security guarantees).
    await expect(
      grants.refreshThirdParty({
        environment,
        tokenHash: refreshTokenHash,
        clientId,
        newTokenHash: sha256(token()),
        selectedMcpEnabled: true,
        scopes: null,
        resources: null,
      })
    ).resolves.toMatchObject({ outcome: 'issued', familyId: grantId });
    await expect(
      grants.refreshThirdParty({
        environment,
        tokenHash: refreshTokenHash,
        clientId,
        newTokenHash: sha256(token()),
        scopes: null,
        resources: null,
      })
    ).resolves.toMatchObject({ outcome: 'reuse_detected' });
    await expect(
      owner.query('SELECT status FROM uts.third_party_grant_families WHERE id = $1', [grantId])
    ).resolves.toMatchObject({ rows: [{ status: 'revoked' }] });

    const freshBrowserId = randomUUID();
    const freshBrowserToken = sha256(token());
    const freshAuthTime = new Date();
    const freshProof = authorityFixture.connectionOf(orgId);
    await owner.query(
      `INSERT INTO uts.browser_sessions
       (id, account_id, token_hash, auth_time, amr, idle_expires_at, expires_at,
         sso_connection_id, sso_organization_id, selected_sso_activation)
       VALUES ($1, $2, $3, $4, '{sso}', now() + interval '1 day', now() + interval '2 days',
         $5, $6, $7)`,
      [
        freshBrowserId,
        accountId,
        freshBrowserToken,
        freshAuthTime,
        freshProof.workosConnectionId,
        freshProof.workosOrganizationId,
        freshProof.selectedSsoActivation,
      ]
    );
    const freshLookup = {
      accountId,
      clientId,
      orgId,
      scopes: selectedScopes,
      selectedOrganizationBrowser: { sessionId: freshBrowserId, authTime: freshAuthTime },
    };
    await expect(thirdParty.findConsent(freshLookup)).resolves.toBeNull();
    await expect(
      grants.issueCode({
        ...issue,
        codeHash: sha256(token()),
        browserSessionId: freshBrowserId,
        authTime: freshAuthTime,
      })
    ).resolves.toEqual({ outcome: 'consent_required' });
    const freshConsent = await thirdParty.grantConsent({
      ...approval,
      sessionTokenHash: freshBrowserToken,
      scopes: selectedScopes,
    });
    if (freshConsent.outcome !== 'granted')
      throw new Error('fresh SSO must allow explicit consent');
    expect(freshConsent.consentId).not.toBe(exactConsent.consentId);
    await expect(thirdParty.findConsent(freshLookup)).resolves.toBe(freshConsent.consentId);

    const freshCode = sha256(token());
    const freshGrantId = randomUUID();
    const freshRefresh = sha256(token());
    await expect(
      grants.issueCode({
        ...issue,
        codeHash: freshCode,
        client: { ...issue.client, consentId: freshConsent.consentId },
        browserSessionId: freshBrowserId,
        authTime: freshAuthTime,
      })
    ).resolves.toMatchObject({ outcome: 'issued' });
    await expect(
      grants.exchangeCode({
        environment,
        codeHash: freshCode,
        clientId,
        redirectUri,
        codeChallenge,
        binding: { kind: 'third_party' },
        grantId: freshGrantId,
        refreshTokenHash: freshRefresh,
        scopes: null,
        resources: null,
      })
    ).resolves.toMatchObject({ outcome: 'issued', orgId });

    // Withdrawal locks the consent before the families. A refresh that already holds the family
    // must not wait on the consent, or the two deadlock.
    const refresher = await db.connect('uts_app_b');
    const withdrawer = await db.connectAsOwner();
    const pidOf = async (connection: pg.Client) =>
      z.number().parse((await connection.query('SELECT pg_backend_pid() AS pid')).rows[0]?.pid);
    const rotated = token();
    try {
      const [refresherPid, withdrawerPid] = [await pidOf(refresher), await pidOf(withdrawer)];
      await withdrawer.query('BEGIN');
      await withdrawer.query('SELECT 1 FROM uts.third_party_consents WHERE id = $1 FOR UPDATE', [
        freshConsent.consentId,
      ]);
      const authority = await resolveOrgAuthorityOrNull(authorityFixture.ports, accountId, orgId, {
        requireSsoAuthority: true,
      });
      await refresher.query("BEGIN; SET LOCAL lock_timeout = '1s'");
      const refreshed = await refreshThirdParty(
        createUtsDb(refresher),
        {
          environment,
          tokenHash: freshRefresh,
          clientId,
          newTokenHash: sha256(rotated),
          selectedMcpEnabled: true,
          scopes: null,
          resources: null,
        },
        authority
      );
      expect(refreshed).toMatchObject({ outcome: 'issued', familyId: freshGrantId });

      const withdrawing = withdrawConsent(createUtsDb(withdrawer), {
        environment,
        sessionTokenHash: freshBrowserToken,
        consentId: freshConsent.consentId,
      });
      void withdrawing.catch(() => undefined);
      await vi.waitFor(
        async () => {
          const blocked = await owner.query('SELECT $2 = ANY(pg_blocking_pids($1)) AS blocked', [
            withdrawerPid,
            refresherPid,
          ]);
          expect(blocked.rows).toEqual([{ blocked: true }]);
        },
        { timeout: 1_000, interval: 10 }
      );
      await refresher.query('COMMIT');
      expect(await withdrawing).toMatchObject({ outcome: 'withdrawn', endedFamilies: 1 });
      await withdrawer.query('COMMIT');
    } finally {
      // Release the family before rolling back a withdrawal that may still be waiting for it.
      await refresher.query('ROLLBACK');
      await withdrawer.query('ROLLBACK');
      await Promise.all([refresher.end(), withdrawer.end()]);
    }

    await expect(
      owner.query('SELECT status FROM uts.third_party_grant_families WHERE id = $1', [freshGrantId])
    ).resolves.toMatchObject({ rows: [{ status: 'revoked' }] });
    await expect(
      grants.refreshThirdParty({
        environment,
        tokenHash: sha256(rotated),
        clientId,
        newTokenHash: sha256(token()),
        selectedMcpEnabled: true,
        scopes: null,
        resources: null,
      })
    ).resolves.toMatchObject({ outcome: 'invalid_grant' });
  });
});

describe('bearer-only selected organization MCP families', () => {
  it('keeps a bearer-only family current: no refresh row, still live for the MCP exchange', async () => {
    const accountId = await insertAccount(owner);
    const clientId = await client(false, [UTS_GRANT_TYPES.authorizationCode]);
    const orgId = randomUUID();
    const browserSessionId = randomUUID();
    const sessionTokenHash = sha256(token());
    const authTime = new Date();
    authorityFixture.member(accountId, orgId, 'member');
    authorityFixture.connection(orgId, {
      workosConnectionId: `conn_${randomUUID()}`,
      workosOrganizationId: `org_${randomUUID()}`,
    });
    authorityFixture.domain(orgId, `${orgId.slice(0, 8)}.example.test`);
    authorityFixture.policy(orgId, 'required');
    await owner.query(
      `INSERT INTO uts.browser_sessions
       (id, account_id, token_hash, auth_time, amr, idle_expires_at, expires_at)
       VALUES ($1, $2, $3, $4, '{sso}', now() + interval '1 day', now() + interval '2 days')`,
      [browserSessionId, accountId, sessionTokenHash, authTime]
    );
    const seededProof = authorityFixture.connectionOf(orgId);
    await owner.query(
      `UPDATE uts.browser_sessions
       SET sso_connection_id = $2, sso_organization_id = $3, selected_sso_activation = $4
       WHERE id = $1`,
      [
        browserSessionId,
        seededProof.workosConnectionId,
        seededProof.workosOrganizationId,
        seededProof.selectedSsoActivation,
      ]
    );
    const selectedScopes = [KILO_MCP_ORG_PENDING_INTERACTIONS_SCOPE];
    const granted = await thirdParty.grantConsent({
      environment,
      sessionTokenHash,
      clientId,
      orgId,
      scopes: selectedScopes,
    });
    if (granted.outcome !== 'granted') throw new Error('expected consent from the SSO session');
    const codeHash = sha256(token());
    const codeChallenge = sha256(token()).toString('base64url');
    const redirectUri = 'https://client.example.com/callback';
    await expect(
      grants.issueCode({
        environment,
        codeHash,
        client: { kind: 'third_party', clientId, consentId: granted.consentId },
        accountId,
        browserSessionId,
        redirectUri,
        audiences: ['kilo-mcp'],
        scopes: selectedScopes,
        orgId,
        codeChallenge,
        authTime,
        amr: ['sso'],
      })
    ).resolves.toMatchObject({ outcome: 'issued' });
    const grantId = randomUUID();
    // The client declared no refresh_token grant, so the exchange creates no refresh row.
    await expect(
      grants.exchangeCode({
        environment,
        codeHash,
        clientId,
        redirectUri,
        codeChallenge,
        binding: { kind: 'third_party' },
        grantId,
        refreshTokenHash: sha256(token()),
        scopes: null,
        resources: null,
      })
    ).resolves.toMatchObject({ outcome: 'issued', orgId, refreshExpiresAt: null });
    expect(
      (
        await owner.query('SELECT 1 FROM uts.third_party_refresh_tokens WHERE family_id = $1', [
          grantId,
        ])
      ).rows
    ).toEqual([]);
    const currentPort = selectedOrganizationMcpCurrent(
      { IDENTITY_STORE: { connectionString: db.url('uts_app_a') } },
      { waitUntil: () => undefined },
      authorityFixture.ports
    );
    if (!currentPort) throw new Error('Missing selected MCP current store');
    await expect(
      currentPort({
        subject: accountId,
        grantId,
        clientId,
        organizationId: orgId,
        scope: KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
      })
    ).resolves.toMatchObject({ current: true });
  });
});

describe('the development organization directory', () => {
  it('lists a member organization with its fixture policy', async () => {
    const accountId = await insertAccount(owner);
    const offOrg = randomUUID();
    const requiredOrg = randomUUID();
    setDevOrganizations([
      {
        id: offOrg,
        enforcement: 'off',
        workosConnectionIds: [],
        verifiedDomains: [],
        members: [{ appUserId: accountId, role: 'member' }],
      },
      {
        id: requiredOrg,
        enforcement: 'required',
        workosConnectionIds: [],
        verifiedDomains: [],
        members: [{ appUserId: accountId, role: 'admin' }],
      },
    ]);
    try {
      const list = await devOrgsDirectory()({ appUserId: accountId });
      if (list.outcome !== 'ok') throw new Error(`expected a list, got ${list.outcome}`);
      const enforcement = new Map(list.organizations.map(row => [row.id, row.ssoEnforcement]));
      expect(enforcement.get(offOrg)).toBe('off');
      expect(enforcement.get(requiredOrg)).toBe('required');
      expect(new Map(list.organizations.map(row => [row.id, row.role]))).toEqual(
        new Map([
          [offOrg, 'member'],
          [requiredOrg, 'admin'],
        ])
      );
    } finally {
      setDevOrganizations([]);
    }
  });
});

describe('dynamic client registration storage and 24h unconsented cleanup', () => {
  it('persists DCR rows as uts_app, prunes expired unconsented rows, and retains consented rows', async () => {
    const accountId = await insertAccount(owner);
    const gatePass = await insertGatePass(owner, accountId, 'third_party_approve');
    const storeAccess = <R>(work: (store: ThirdPartyStore) => Promise<R>) => work(thirdParty);

    const registerOne = async (name: string) => {
      const response = await handleClientRegistration(
        new Request('https://uts.kiloapps.io/register', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            client_name: name,
            redirect_uris: ['http://127.0.0.1:19876/mcp/oauth/callback'],
          }),
        }),
        {
          store: storeAccess,
          budget: clientRegistrationBudget(),
          registerRetryAfter: () => null,
        }
      );
      expect(response.status).toBe(201);
      const body = (await response.json()) as { client_id: string };
      return body.client_id;
    };

    const unconsentedId = await registerOne('Ephemeral Unconsented');
    const consentedId = await registerOne('Consented Harness');

    // Attach an active consent to consentedId.
    await owner.query(
      `INSERT INTO uts.third_party_consents
         (account_id, client_id, scopes, gate_pass_id)
       VALUES ($1, $2, ARRAY['kilo-mcp:catalog.invoke']::text[], $3)`,
      [accountId, consentedId, gatePass]
    );

    // Age both rows past the 1-day maintenance retention grace period.
    await owner.query(
      `UPDATE uts.third_party_clients
          SET fetched_at = now() - interval '2 days',
              cache_expires_at = now() - interval '25 hours'
        WHERE client_id = ANY($1::text[])`,
      [[unconsentedId, consentedId]]
    );

    await new IdentityStore(app).drizzle(tx => maintainThirdPartyClients(tx));

    const remaining = await owner.query<{ client_id: string }>(
      `SELECT client_id FROM uts.third_party_clients WHERE client_id = ANY($1::text[])`,
      [[unconsentedId, consentedId]]
    );
    expect(remaining.rows.map(r => r.client_id)).toEqual([consentedId]);
  });

  it('persists device_codes resources + authorization_details, returns details on readDeviceCode, and allows scope-only narrowing', async () => {
    const accountId = await insertAccount(owner);
    const sessionTokenHash = await browserSession(accountId);
    const clientId = await client(true);

    const deviceCodeHash = randomBytes(32);
    const userCodeHash = randomBytes(32);
    const resources = ['urn:kilo:service:kilo-gateway', 'urn:kilo:service:kilo-mcp'];
    const authorizationDetails = [
      {
        type: 'kilo_mcp_tool' as const,
        server: 'github',
        actions: ['read'],
        repo: 'Kilo-Org/cloud',
      },
    ];
    const scopes = [KILO_GATEWAY_INFERENCE_SCOPE, KILO_MCP_CATALOG_INVOKE_SCOPE];

    const created = await signIn.createDeviceCode({
      deviceCodeHash,
      userCodeHash,
      clientId,
      scopes,
      resources,
      authorizationDetails,
      orgId: null,
      network: { clientIp: null, userAgent: 'TestCLI/1.0', asn: null, city: null, country: null },
    });
    expect(created).toMatchObject({ outcome: 'created' });

    const pending = await signIn.readDeviceCode({
      userCodeHash,
      sessionTokenHash,
      clientIp: null,
      rpId: RP_ID,
    });
    if (pending.outcome !== 'pending_third_party')
      throw new Error(`expected pending_third_party, got ${pending.outcome}`);
    expect(pending.authorizationDetails).toEqual(authorizationDetails);

    expect(
      await signIn.decideDeviceCode({
        environment,
        userCodeHash,
        sessionTokenHash,
        source: 'typed',
        clientIp: null,
        approve: true,
        deviceCodeId: pending.deviceCodeId,
        thirdParty: {
          orgId: null,
          consent: scopes,
          scopes: (name: string) => UTS_SCOPE_REGISTRY[name] ?? null,
        },
      })
    ).toBe('approved');

    const consents = await owner.query<{
      id: string;
      requires_review: boolean;
      resources: string[];
    }>(
      `SELECT id, requires_review, resources
         FROM uts.third_party_consents
        WHERE account_id = $1 AND client_id = $2`,
      [accountId, clientId]
    );
    expect(consents.rows).toEqual([expect.objectContaining({ requires_review: true, resources })]);
    expect(
      await thirdParty.findConsent({
        accountId,
        clientId,
        orgId: null,
        scopes,
        resources,
      })
    ).toBeNull();
    expect(
      await thirdParty.readConsentView({
        accountId,
        clientId,
        browserSessionId: randomUUID(),
        rpId: RP_ID,
        scopes,
        resources,
        organizations: false,
        freshGateStepUp: false,
        passkey: false,
        exactConsentedOrganizations: false,
        reusableConsent: { orgId: null },
      })
    ).toMatchObject({ reusableConsentId: null });

    // Requesting an unapproved resource audience fails with invalid_target.
    expect(
      await signIn.exchangeDeviceCode({
        environment,
        clientId,
        deviceCodeHash,
        refreshTokenHash: sha256(token()),
        scopes: null,
        resources: ['kilo-cloud-agent'],
      })
    ).toMatchObject({ outcome: 'invalid_target' });

    // Scope-only narrowing (without repeating resource) succeeds and preserves authorization_details.
    const issued = await signIn.exchangeDeviceCode({
      environment,
      clientId,
      deviceCodeHash,
      refreshTokenHash: sha256(token()),
      scopes: [KILO_MCP_CATALOG_INVOKE_SCOPE],
      resources: null,
    });
    expect(issued).toMatchObject({
      outcome: 'issued',
      scopes: [KILO_MCP_CATALOG_INVOKE_SCOPE],
      authorizationDetails,
    });
  });

  it('marks device approval consents with authorization_details for review and keeps plain approvals reusable', async () => {
    const accountId = await insertAccount(owner);
    const sessionTokenHash = await browserSession(accountId);
    const clientId = await client(true);
    const scopes = [KILO_MCP_CATALOG_INVOKE_SCOPE];

    const approve = async (
      authorizationDetails?: Array<{
        type: 'kilo_mcp_tool';
        server: string;
        actions: string[];
      }>
    ) => {
      const deviceCodeHash = randomBytes(32);
      const userCodeHash = randomBytes(32);
      const created = await signIn.createDeviceCode({
        deviceCodeHash,
        userCodeHash,
        clientId,
        scopes,
        resources: null,
        ...(authorizationDetails !== undefined ? { authorizationDetails } : {}),
        orgId: null,
        network: { clientIp: null, userAgent: 'TestCLI/1.0', asn: null, city: null, country: null },
      });
      expect(created).toMatchObject({ outcome: 'created' });
      const pending = await signIn.readDeviceCode({
        userCodeHash,
        sessionTokenHash,
        clientIp: null,
        rpId: RP_ID,
      });
      if (pending.outcome !== 'pending_third_party')
        throw new Error(`expected pending_third_party, got ${pending.outcome}`);
      expect(
        await signIn.decideDeviceCode({
          environment,
          userCodeHash,
          sessionTokenHash,
          source: 'typed',
          clientIp: null,
          approve: true,
          deviceCodeId: pending.deviceCodeId,
          thirdParty: {
            orgId: null,
            consent: scopes,
            scopes: (name: string) => UTS_SCOPE_REGISTRY[name] ?? null,
          },
        })
      ).toBe('approved');
    };

    await approve([{ type: 'kilo_mcp_tool', server: 'github', actions: ['read'] }]);
    const detailed = await owner.query<{ requires_review: boolean; resources: string[] | null }>(
      `SELECT requires_review, resources FROM uts.third_party_consents
        WHERE account_id = $1 AND client_id = $2`,
      [accountId, clientId]
    );
    expect(detailed.rows).toEqual([{ requires_review: true, resources: null }]);
    expect(await thirdParty.findConsent({ accountId, clientId, orgId: null, scopes })).toBeNull();
    expect(
      await thirdParty.readConsentView({
        accountId,
        clientId,
        browserSessionId: randomUUID(),
        rpId: RP_ID,
        scopes,
        organizations: false,
        freshGateStepUp: false,
        passkey: false,
        exactConsentedOrganizations: false,
        reusableConsent: { orgId: null },
      })
    ).toMatchObject({ reusableConsentId: null });

    const plainClientId = await client(true);
    const plainAccountId = await insertAccount(owner);
    const plainSessionTokenHash = await browserSession(plainAccountId);
    const deviceCodeHash = randomBytes(32);
    const userCodeHash = randomBytes(32);
    expect(
      await signIn.createDeviceCode({
        deviceCodeHash,
        userCodeHash,
        clientId: plainClientId,
        scopes,
        resources: null,
        orgId: null,
        network: { clientIp: null, userAgent: 'TestCLI/1.0', asn: null, city: null, country: null },
      })
    ).toMatchObject({ outcome: 'created' });
    const pendingPlain = await signIn.readDeviceCode({
      userCodeHash,
      sessionTokenHash: plainSessionTokenHash,
      clientIp: null,
      rpId: RP_ID,
    });
    if (pendingPlain.outcome !== 'pending_third_party')
      throw new Error(`expected pending_third_party, got ${pendingPlain.outcome}`);
    expect(
      await signIn.decideDeviceCode({
        environment,
        userCodeHash,
        sessionTokenHash: plainSessionTokenHash,
        source: 'typed',
        clientIp: null,
        approve: true,
        deviceCodeId: pendingPlain.deviceCodeId,
        thirdParty: {
          orgId: null,
          consent: scopes,
          scopes: (name: string) => UTS_SCOPE_REGISTRY[name] ?? null,
        },
      })
    ).toBe('approved');
    const plain = await owner.query<{ id: string; requires_review: boolean }>(
      `SELECT id, requires_review FROM uts.third_party_consents
        WHERE account_id = $1 AND client_id = $2`,
      [plainAccountId, plainClientId]
    );
    expect(plain.rows).toEqual([{ id: expect.any(String), requires_review: false }]);
    expect(
      await thirdParty.findConsent({
        accountId: plainAccountId,
        clientId: plainClientId,
        orgId: null,
        scopes,
      })
    ).toBe(plain.rows[0]!.id);
    expect(
      await thirdParty.readConsentView({
        accountId: plainAccountId,
        clientId: plainClientId,
        browserSessionId: randomUUID(),
        rpId: RP_ID,
        scopes,
        organizations: false,
        freshGateStepUp: false,
        passkey: false,
        exactConsentedOrganizations: false,
        reusableConsent: { orgId: null },
      })
    ).toMatchObject({ reusableConsentId: plain.rows[0]!.id });
  });

  it('endSession scopes by issuer_browser_session_id even under remembered-consent reuse, revokes OIDC families atomically, and preserves feed entries on retry', async () => {
    const accountId = await insertAccount(owner);
    const sessionATokenHash = await browserSession(accountId);
    const sessionBTokenHash = await browserSession(accountId);

    const { rows: sessionRows } = await owner.query<{ id: string; token_hash: Buffer }>(
      `SELECT id, token_hash FROM uts.browser_sessions WHERE account_id = $1`,
      [accountId]
    );
    const sessionAId = sessionRows.find(r => r.token_hash.equals(sessionATokenHash))!.id;
    const sessionBId = sessionRows.find(r => r.token_hash.equals(sessionBTokenHash))!.id;

    const logoutUri = 'https://rp.example.com/oidc/backchannel-logout';
    const seedClient = async (members: Record<string, unknown> = {}) => {
      const clientId = `https://rp-${randomUUID().slice(0, 8)}.example.com/client.json`;
      await owner.query(
        `INSERT INTO uts.third_party_clients
           (client_id, client_name, redirect_uris, document, fetched_at, cache_expires_at, cache_seconds, status)
         VALUES ($1, 'OIDC RP', ARRAY['https://rp.example.com/cb']::text[], $2::jsonb, now(), now() + interval '1 hour', 3600, 'active')`,
        [
          clientId,
          JSON.stringify({
            client_id: clientId,
            client_name: 'OIDC RP',
            redirect_uris: ['https://rp.example.com/cb'],
            backchannel_logout_uri: logoutUri,
            backchannel_logout_session_required: true,
            ...members,
          }),
        ]
      );
      return clientId;
    };
    const seedConsent = async (clientId: string, scopes: string[]) => {
      const gatePassId = await insertGatePass(owner, accountId, 'third_party_approve');
      const {
        rows: [{ id: consentId }],
      } = await owner.query<{ id: string }>(
        `INSERT INTO uts.third_party_consents
           (account_id, client_id, scopes, gate_pass_id)
         VALUES ($1, $2, $3::text[], $4)
         RETURNING id`,
        [accountId, clientId, scopes, gatePassId]
      );
      return consentId;
    };
    const seedFamily = async (
      clientId: string,
      consentId: string,
      scopes: string[],
      issuerBrowserSessionId: string
    ) => {
      const {
        rows: [{ id: familyId }],
      } = await owner.query<{ id: string }>(
        `INSERT INTO uts.third_party_grant_families
           (account_id, client_id, consent_id, scopes, auth_time, amr, expires_at, issuer_browser_session_id)
         VALUES ($1, $2, $3, $4::text[], now(), ARRAY['passkey']::uts.auth_method[], now() + interval '30 days', $5)
         RETURNING id`,
        [accountId, clientId, consentId, scopes, issuerBrowserSessionId]
      );
      return familyId;
    };

    // Reuse the SAME consent across Browser Session A and Browser Session B to verify strict
    // issuer_browser_session_id isolation even under remembered-consent re-authorization.
    const rpClientA = await seedClient();
    const sharedOidcConsent = await seedConsent(rpClientA, ['uts:openid', 'uts:openid.email']);
    const oidcFamilyA = await seedFamily(
      rpClientA,
      sharedOidcConsent,
      ['uts:openid', 'uts:openid.email'],
      sessionAId
    );
    const oidcFamilyB = await seedFamily(
      rpClientA,
      sharedOidcConsent,
      ['uts:openid', 'uts:openid.email'],
      sessionBId
    );
    // Also seed a non-OIDC family on Session A to confirm non-OIDC families are untouched.
    const nonOidcClient = await seedClient();
    const nonOidcConsent = await seedConsent(nonOidcClient, [KILO_GATEWAY_INFERENCE_SCOPE]);
    const nonOidcFamilyA = await seedFamily(
      nonOidcClient,
      nonOidcConsent,
      [KILO_GATEWAY_INFERENCE_SCOPE],
      sessionAId
    );

    // A client that asks for an unserved algorithm gets no Logout Token, but its family still ends.
    const unservedClient = await seedClient({ id_token_signed_response_alg: 'RS256' });
    const unservedConsent = await seedConsent(unservedClient, ['uts:openid']);
    const unservedFamily = await seedFamily(
      unservedClient,
      unservedConsent,
      ['uts:openid'],
      sessionAId
    );

    const ended = await signIn.endSession(environment, sessionATokenHash);
    expect(ended.targets).toEqual([
      {
        clientId: rpClientA,
        subject: accountId,
        sid: oidcFamilyA,
        backchannelLogoutUri: logoutUri,
      },
    ]);
    // Only oidcFamilyA was revoked; nonOidcFamilyA and oidcFamilyB (same consent, other session) stay active.
    const { rows: statuses } = await owner.query<{ id: string; status: string }>(
      `SELECT id, status FROM uts.third_party_grant_families WHERE id = ANY($1::uuid[])`,
      [[oidcFamilyA, nonOidcFamilyA, oidcFamilyB, unservedFamily]]
    );
    const byId = new Map(statuses.map(r => [r.id, r.status]));
    expect(byId.get(unservedFamily)).toBe('revoked');
    expect(byId.get(oidcFamilyA)).toBe('revoked');
    expect(byId.get(nonOidcFamilyA)).toBe('active');
    expect(byId.get(oidcFamilyB)).toBe('active');

    // Retrying endSession returns no duplicate targets while still returning
    // live feed entries for the ended session and revoked family.
    const retry = await signIn.endSession(environment, sessionATokenHash);
    expect(retry.targets).toEqual([]);
    expect(
      retry.feedEntries.some(entry => entry.kind === 'session' && entry.id === sessionAId)
    ).toBe(true);
    expect(
      retry.feedEntries.some(
        entry => entry.kind === 'third_party_family' && entry.id === oidcFamilyA
      )
    ).toBe(true);

    // Durable outbox received the revoked OIDC family atomically inside endSession.
    const { rows: outboxRows } = await owner.query<{
      client_id: string;
      subject_id: string;
      sid: string;
      logout_uri: string;
      status: string;
    }>(
      `SELECT client_id, subject_id, sid, logout_uri, status
         FROM uts.backchannel_logout_outbox
        WHERE sid = ANY($1::uuid[])`,
      [[oidcFamilyA, nonOidcFamilyA, oidcFamilyB]]
    );
    expect(outboxRows).toEqual([
      {
        client_id: rpClientA,
        subject_id: accountId,
        sid: oidcFamilyA,
        logout_uri: logoutUri,
        status: 'pending',
      },
    ]);
  });

  it('enqueues durable backchannel_logout_outbox rows across BFF endWebSession, endAllWebSessions, /apps withdrawal, and /revoke, and enforces claim/settle/retention invariants', async () => {
    const accountId = await insertAccount(owner);
    const seedRpAndFamily = async (browserSessionId: string | null) => {
      const clientId = `https://rp-ob-${randomUUID().slice(0, 8)}.example.com/client.json`;
      const logoutUri = new URL('/oidc/backchannel-logout', clientId).href;
      await owner.query(
        `INSERT INTO uts.third_party_clients
           (client_id, client_name, redirect_uris, document, fetched_at, cache_expires_at, cache_seconds, status)
         VALUES ($1, 'OIDC RP', ARRAY['https://rp.example.com/cb']::text[], $2::jsonb, now(), now() + interval '1 hour', 3600, 'active')`,
        [
          clientId,
          JSON.stringify({
            client_id: clientId,
            client_name: 'OIDC RP',
            redirect_uris: ['https://rp.example.com/cb'],
            backchannel_logout_uri: logoutUri,
            backchannel_logout_session_required: true,
          }),
        ]
      );
      const gatePassId = await insertGatePass(owner, accountId, 'third_party_approve');
      const {
        rows: [{ id: consentId }],
      } = await owner.query<{ id: string }>(
        `INSERT INTO uts.third_party_consents
           (account_id, client_id, scopes, gate_pass_id)
         VALUES ($1, $2, ARRAY['uts:openid']::text[], $3)
         RETURNING id`,
        [accountId, clientId, gatePassId]
      );
      const {
        rows: [{ id: familyId }],
      } = await owner.query<{ id: string }>(
        `INSERT INTO uts.third_party_grant_families
           (account_id, client_id, consent_id, scopes, auth_time, amr, expires_at, issuer_browser_session_id)
         VALUES ($1, $2, $3, ARRAY['uts:openid']::text[], now(), ARRAY['passkey']::uts.auth_method[], now() + interval '30 days', $4)
         RETURNING id`,
        [accountId, clientId, consentId, browserSessionId]
      );
      return { clientId, consentId, familyId };
    };

    const seedBffSession = async () => {
      const tokenHash = randomBytes(32);
      const handleHash = randomBytes(32);
      const {
        rows: [{ id }],
      } = await owner.query<{ id: string }>(
        `INSERT INTO uts.browser_sessions
           (account_id, token_hash, handle_hash, auth_time, amr, idle_expires_at, expires_at, handle_issued_at, handle_auth_time, handle_amr)
         VALUES ($1, $2, $3, now(), ARRAY['passkey']::uts.auth_method[], now() + interval '1 day', now() + interval '7 days', now(), now(), ARRAY['passkey']::uts.auth_method[])
         RETURNING id`,
        [accountId, tokenHash, handleHash]
      );
      return { id, handleHash };
    };

    const bffSession1 = await seedBffSession();
    const bffSession2 = await seedBffSession();
    const bffSession3 = await seedBffSession();

    const fEndOne = await seedRpAndFamily(bffSession1.id);
    const fEndAll = await seedRpAndFamily(bffSession3.id);
    const fWithdraw = await seedRpAndFamily(null);
    const fRevoke = await seedRpAndFamily(null);

    const appStore = new IdentityStore(app);
    const assertion = () => ({
      jkt: randomBytes(32),
      jti: `bff-jti-${randomUUID()}`,
      expiresAt: new Date(Date.now() + 60_000),
    });

    // 1. BFF endWebSession revokes & enqueues only bffSession1's OIDC family; replay preserves family feed entries.
    const endedOne = await appStore.transaction(tx =>
      endWebSession(tx, {
        environment,
        handleHash: bffSession1.handleHash,
        assertion: assertion(),
      })
    );
    expect(endedOne.outcome).toBe('ended');
    if (endedOne.outcome === 'ended') {
      expect(
        endedOne.feedEntries.some(
          entry => entry.kind === 'third_party_family' && entry.id === fEndOne.familyId
        )
      ).toBe(true);
    }
    const endedOneReplay = await appStore.transaction(tx =>
      endWebSession(tx, {
        environment,
        handleHash: bffSession1.handleHash,
        assertion: assertion(),
      })
    );
    expect(endedOneReplay.outcome).toBe('already_ended');
    if (endedOneReplay.outcome === 'already_ended') {
      expect(
        endedOneReplay.feedEntries.some(
          entry => entry.kind === 'third_party_family' && entry.id === fEndOne.familyId
        )
      ).toBe(true);
    }

    // 2. BFF endAllWebSessions revokes & enqueues remaining sessions' OIDC families (bffSession3); replay preserves family feed entries.
    const endedAll = await appStore.transaction(tx =>
      endAllWebSessions(tx, {
        environment,
        handleHash: bffSession2.handleHash,
        assertion: assertion(),
      })
    );
    expect(endedAll.outcome).toBe('ended');
    const endedAllReplay = await appStore.transaction(tx =>
      endAllWebSessions(tx, {
        environment,
        handleHash: bffSession2.handleHash,
        assertion: assertion(),
      })
    );
    expect(endedAllReplay.outcome).toBe('ended');
    if (endedAllReplay.outcome === 'ended') {
      expect(endedAllReplay.replayed).toBe(true);
      expect(
        endedAllReplay.feedEntries.some(
          entry => entry.kind === 'third_party_family' && entry.id === fEndAll.familyId
        )
      ).toBe(true);
    }

    // 3. /apps consent withdrawal revokes & enqueues fWithdraw.
    const withdrawTokenHash = await browserSession(accountId);
    const withdrawn = await thirdParty.withdrawConsent({
      environment,
      sessionTokenHash: withdrawTokenHash,
      consentId: fWithdraw.consentId,
    });
    expect(withdrawn.outcome).toBe('withdrawn');

    // 4. /revoke (endGrant) revokes & enqueues fRevoke.
    await appStore.transaction(tx => endGrant(tx, 'third_party', fRevoke.familyId, 'user_revoke'));

    const allFamilyIds = [fEndOne.familyId, fEndAll.familyId, fWithdraw.familyId, fRevoke.familyId];
    const { rows: queued } = await owner.query<{ sid: string; status: string }>(
      `SELECT sid, status FROM uts.backchannel_logout_outbox WHERE sid = ANY($1::uuid[])`,
      [allFamilyIds]
    );
    expect(queued.map(r => r.sid).sort()).toEqual([...allFamilyIds].sort());
    expect(queued.every(r => r.status === 'pending')).toBe(true);

    // 5. Scoped sids claim returns only the requested sid; global claim enforces per-host fairness
    //    and reports current clientActive + currentLogoutUri.
    const outbox = identityStoreBackchannelLogoutOutbox(appStore);
    const t0 = new Date(Date.now() + 1_000);
    const scopedClaim = await outbox.claim(10, t0, { sids: [fEndOne.familyId] });
    expect(scopedClaim.map(r => r.sid)).toEqual([fEndOne.familyId]);
    expect(scopedClaim[0].clientActive).toBe(true);
    expect(scopedClaim[0].currentLogoutUri).toBe(scopedClaim[0].backchannelLogoutUri);

    // While scopedClaim is still leased at t0, a global claim skips it and returns the other 3 rows.
    const fairClaim = await outbox.claim(10, t0, { perHostLimit: 1 });
    const rest = fairClaim.filter(row => allFamilyIds.includes(row.sid));
    expect(rest).toHaveLength(3);
    // After the 120s claim lease elapses, scopedClaim is reclaimable.
    const tLeaseExpired = new Date(t0.getTime() + 121_000);
    const reclaimedScoped = await outbox.claim(10, tLeaseExpired, { sids: [fEndOne.familyId] });
    expect(reclaimedScoped.map(r => r.sid)).toEqual([fEndOne.familyId]);
    expect(reclaimedScoped[0].claimId).not.toBe(scopedClaim[0].claimId);
    const mine = [...reclaimedScoped, ...rest];
    expect(mine).toHaveLength(4);

    // Live pending row cannot be deleted by uts_app (23514 trigger guard).
    expect(
      await sqlStateOf(() =>
        app.query(`DELETE FROM uts.backchannel_logout_outbox WHERE id = $1`, [mine[0].id])
      )
    ).toBe('23514');

    // Retryable 503 moves next_attempt_at forward and clears claim.
    expect(
      await outbox.settle(
        mine[0],
        { clientId: mine[0].clientId, status: 'failed', reason: 'http_503' },
        t0
      )
    ).toEqual({ status: 'pending' });
    // Stale claim is refused.
    expect(
      await outbox.settle(
        mine[0],
        { clientId: mine[0].clientId, status: 'sent', httpStatus: 200 },
        t0
      )
    ).toEqual({ status: 'stale_claim' });

    // Reclaim after 60s backoff and settle sent with a signed token jti, writing the issuance audit.
    const t1 = new Date(t0.getTime() + 61_000);
    const reclaimed = (await outbox.claim(10, t1)).find(r => r.id === mine[0].id);
    expect(reclaimed).toBeDefined();
    const issuedJti = randomUUID();
    expect(
      await outbox.settle(
        reclaimed!,
        { clientId: reclaimed!.clientId, status: 'sent', httpStatus: 200, tokenJti: issuedJti },
        t1,
        environment
      )
    ).toEqual({ status: 'sent' });
    const { rows: issuedAudits } = await owner.query<{
      event_type: string;
      account_id: string;
      attributes: Record<string, unknown>;
    }>(
      `SELECT event_type, account_id, event #> '{data,attributes}' AS attributes
       FROM uts.audit_events
       WHERE account_id = $1 AND event_type = 'ai.kilo.uts.backchannel_logout.issued'`,
      [reclaimed!.subject]
    );
    expect(issuedAudits).toContainEqual({
      event_type: 'ai.kilo.uts.backchannel_logout.issued',
      account_id: reclaimed!.subject,
      attributes: expect.objectContaining({
        sid: reclaimed!.sid,
        jti: issuedJti,
        httpStatus: 200,
      }),
    });

    // Per-host fairness: a receiver cannot crowd out another host by publishing a second client_id
    // (or by its host's letter case), and an older retry never goes ahead of a first attempt.
    const [slowSid1, slowSid2, otherSid, retriedSid] = Array.from({ length: 4 }, () =>
      randomUUID()
    );
    await owner.query(
      `INSERT INTO uts.backchannel_logout_outbox
         (client_id, subject_id, sid, logout_uri, attempts, next_attempt_at)
       VALUES
         ($1, $3, $4, 'https://slow.example.net/bcl', 0, now() - interval '10 minutes'),
         ($2, $3, $5, 'https://SLOW.example.net/other', 0, now() - interval '9 minutes'),
         ($1, $3, $6, 'https://other.example.org/bcl', 0, now() - interval '1 minute'),
         ($1, $3, $7, 'https://retried.example.org/bcl', 1, now() - interval '30 minutes')`,
      [fEndOne.clientId, fEndAll.clientId, accountId, slowSid1, slowSid2, otherSid, retriedSid]
    );
    const fairnessClaim = await outbox.claim(2, t1);
    expect(fairnessClaim.map(r => r.sid).sort()).toEqual([slowSid1, otherSid].sort());
    expect((await outbox.claim(1, t1)).map(r => r.sid)).toEqual([slowSid2]);
    expect((await outbox.claim(1, t1)).map(r => r.sid)).toEqual([retriedSid]);

    // Aged completed row (>7 days) is pruned cleanly by uts_app.
    await owner.query(
      `UPDATE uts.backchannel_logout_outbox SET created_at = now() - interval '8 days' WHERE id = $1`,
      [mine[0].id]
    );
    expect(await outbox.prune(100)).toBeGreaterThanOrEqual(1);
  });

  it('refuses service-account delegated code issue, exchange, and refresh after the approver is demoted or the service account loses standing', async () => {
    const adminId = await insertAccount(owner);
    const orgId = randomUUID();
    const serviceAccountId = `bot-sa-${randomUUID()}`;
    const clientId = await client(false, [
      UTS_GRANT_TYPES.authorizationCode,
      UTS_GRANT_TYPES.refreshToken,
    ]);
    authorityFixture.member(adminId, orgId, 'admin');
    authorityFixture.member(serviceAccountId, orgId, 'member');
    const redirectUri = 'https://client.example.com/callback';
    const consentId = (
      await owner.query<{ id: string }>(
        `INSERT INTO uts.third_party_consents
           (account_id, client_id, org_id, scopes, gate_pass_id, service_account_id)
         VALUES ($1, $2, $3, '{kilo-gateway:inference}', $4, $5)
         RETURNING id`,
        [
          adminId,
          clientId,
          orgId,
          await insertGatePass(owner, adminId, 'third_party_approve'),
          serviceAccountId,
        ]
      )
    ).rows[0].id;

    // 1. Issue as admin, demote to member before exchange -> invalid_grant with no family row.
    const demotedCode = token();
    const demotedChallenge = sha256(token()).toString('base64url');
    expect(
      await grants.issueCode({
        environment,
        codeHash: sha256(demotedCode),
        client: { kind: 'third_party', clientId, consentId },
        accountId: adminId,
        browserSessionId: null,
        redirectUri,
        audiences: ['kilo-gateway'],
        scopes: ['kilo-gateway:inference'],
        orgId,
        serviceAccountId,
        codeChallenge: demotedChallenge,
        authTime: new Date(),
        amr: ['oauth'],
      })
    ).toMatchObject({ outcome: 'issued' });

    authorityFixture.member(adminId, orgId, 'member');
    expect(
      await grants.exchangeCode({
        environment,
        codeHash: sha256(demotedCode),
        clientId,
        redirectUri,
        codeChallenge: demotedChallenge,
        binding: { kind: 'third_party' },
        grantId: randomUUID(),
        refreshTokenHash: sha256(token()),
        scopes: null,
        resources: null,
      })
    ).toMatchObject({ outcome: 'invalid_grant' });
    expect(
      (
        await owner.query('SELECT 1 FROM uts.third_party_grant_families WHERE consent_id = $1', [
          consentId,
        ])
      ).rowCount
    ).toBe(0);

    // 2. Issue while demoted -> access_denied.
    expect(
      await grants.issueCode({
        environment,
        codeHash: sha256(token()),
        client: { kind: 'third_party', clientId, consentId },
        accountId: adminId,
        browserSessionId: null,
        redirectUri,
        audiences: ['kilo-gateway'],
        scopes: ['kilo-gateway:inference'],
        orgId,
        serviceAccountId,
        codeChallenge: sha256(token()).toString('base64url'),
        authTime: new Date(),
        amr: ['oauth'],
      })
    ).toEqual({ outcome: 'access_denied' });

    // 3. Restore admin, exchange to create family, then remove service account -> refresh refuses.
    authorityFixture.member(adminId, orgId, 'admin');
    const liveCode = token();
    const liveChallenge = sha256(token()).toString('base64url');
    const refreshToken = token();
    expect(
      await grants.issueCode({
        environment,
        codeHash: sha256(liveCode),
        client: { kind: 'third_party', clientId, consentId },
        accountId: adminId,
        browserSessionId: null,
        redirectUri,
        audiences: ['kilo-gateway'],
        scopes: ['kilo-gateway:inference'],
        orgId,
        serviceAccountId,
        codeChallenge: liveChallenge,
        authTime: new Date(),
        amr: ['oauth'],
      })
    ).toMatchObject({ outcome: 'issued' });
    expect(
      await grants.exchangeCode({
        environment,
        codeHash: sha256(liveCode),
        clientId,
        redirectUri,
        codeChallenge: liveChallenge,
        binding: { kind: 'third_party' },
        grantId: randomUUID(),
        refreshTokenHash: sha256(refreshToken),
        scopes: null,
        resources: null,
      })
    ).toMatchObject({ outcome: 'issued', subjectId: serviceAccountId });

    authorityFixture.removeMember(serviceAccountId, orgId);
    expect(
      await grants.refreshThirdParty({
        environment,
        tokenHash: sha256(refreshToken),
        clientId,
        newTokenHash: sha256(token()),
        scopes: null,
        resources: null,
      })
    ).toMatchObject({ outcome: 'invalid_grant' });
  });
});

describe('relying-party sessions of an issuer browser session', () => {
  const network = { userAgent: null, clientIp: null, asn: null, country: null, city: null };

  /** An issuer session, with a web BFF handle when `handleHash` is given. */
  async function issuerSession(accountId: string, handleHash: Buffer | null = null) {
    const cookie = token();
    const { rows } = await owner.query<{ id: string }>(
      `INSERT INTO uts.browser_sessions (account_id, token_hash, auth_time, amr, idle_expires_at,
         expires_at, handle_hash, handle_issued_at, handle_auth_time, handle_amr)
       VALUES ($1, $2, now(), '{passkey}', now() + interval '14 days', now() + interval '29 days',
         $3::bytea, CASE WHEN $3::bytea IS NOT NULL THEN now() END,
         CASE WHEN $3::bytea IS NOT NULL THEN now() END,
         CASE WHEN $3::bytea IS NOT NULL THEN '{passkey}'::uts.auth_method[] END)
       RETURNING id`,
      [accountId, sha256(cookie), handleHash]
    );
    return { id: rows[0].id, cookie, hash: sha256(cookie) };
  }

  /**
   * The family of one sign-in to a new `authorization_code`-only relying party, whose tokens
   * expired two hours ago while its own session lasts.
   */
  async function expiredFamily(accountId: string, issuerSessionId: string) {
    const clientId = `https://rp-${randomUUID().slice(0, 8)}.example.com/client.json`;
    await owner.query(
      `INSERT INTO uts.third_party_clients
         (client_id, client_name, redirect_uris, document, fetched_at, cache_expires_at, cache_seconds, status)
       VALUES ($1, 'OIDC RP', ARRAY['https://rp.example.com/cb']::text[], $2::jsonb, now(), now() + interval '1 hour', 3600, 'active')`,
      [
        clientId,
        JSON.stringify({
          client_id: clientId,
          client_name: 'OIDC RP',
          redirect_uris: ['https://rp.example.com/cb'],
          grant_types: ['authorization_code'],
          backchannel_logout_uri: new URL('/bcl', clientId).href,
        }),
      ]
    );
    const gatePassId = await insertGatePass(owner, accountId, 'third_party_approve');
    const consent = await owner.query<{ id: string }>(
      `INSERT INTO uts.third_party_consents (account_id, client_id, scopes, gate_pass_id)
       VALUES ($1, $2, ARRAY['uts:openid']::text[], $3) RETURNING id`,
      [accountId, clientId, gatePassId]
    );
    const family = await owner.query<{ id: string }>(
      `INSERT INTO uts.third_party_grant_families (account_id, client_id, consent_id, scopes,
         auth_time, amr, created_at, expires_at, issuer_browser_session_id)
       VALUES ($1, $2, $3, ARRAY['uts:openid']::text[], now() - interval '2 hours', '{passkey}',
         now() - interval '2 hours', now() - interval '2 hours' + interval '660 seconds', $4)
       RETURNING id`,
      [accountId, clientId, consent.rows[0].id, issuerSessionId]
    );
    return { id: family.rows[0].id, clientId, consentId: consent.rows[0].id };
  }

  const queuedLogouts = async (sids: string[]) =>
    (
      await owner.query<{ sid: string }>(
        'SELECT sid FROM uts.backchannel_logout_outbox WHERE sid = ANY($1::uuid[]) ORDER BY sid',
        [sids]
      )
    ).rows.map(row => row.sid);

  const familyRow = async (id: string) =>
    (
      await owner.query<{ status: string; session: string | null }>(
        `SELECT status, issuer_browser_session_id AS session
         FROM uts.third_party_grant_families WHERE id = $1`,
        [id]
      )
    ).rows[0];

  const sessionStatus = async (id: string) =>
    (
      await owner.query<{ status: string }>(
        'SELECT status FROM uts.browser_sessions WHERE id = $1',
        [id]
      )
    ).rows[0].status;

  /** A finished sign-in of `accountId` in the browser that still sends `replaced`'s cookie. */
  async function signInOver(accountId: string, replaced: { hash: Buffer }) {
    const hash = sha256(token());
    const opened = await new IdentityStore(app).transaction(tx =>
      openBrowserSession(
        tx,
        {
          environment,
          network,
          sessionTokenHash: hash,
          replacedSessionTokenHash: replaced.hash,
        },
        accountId,
        'passkey',
        {}
      )
    );
    return { id: opened.id, hash };
  }

  it('sends Logout Tokens after the tokens of an authorization_code-only client expired', async () => {
    const accountId = await insertAccount(owner);
    const issuer = await issuerSession(accountId);
    const signedOut = await expiredFamily(accountId, issuer.id);
    const ended = await signIn.endSession(environment, issuer.hash);
    expect(ended.targets.map(target => target.sid)).toEqual([signedOut.id]);
    // No access token of the family is live, so the feed names the browser session alone.
    expect(ended.feedEntries.map(entry => entry.kind)).toEqual(['session']);

    const handleHash = randomBytes(32);
    const web = await issuerSession(accountId, handleHash);
    const webSignedOut = await expiredFamily(accountId, web.id);
    const webEnded = await new IdentityStore(app).transaction(tx =>
      endWebSession(tx, {
        environment,
        handleHash,
        assertion: {
          jkt: randomBytes(32),
          jti: randomUUID(),
          expiresAt: new Date(Date.now() + 60_000),
        },
      })
    );
    expect(webEnded.outcome).toBe('ended');

    for (const family of [signedOut, webSignedOut]) {
      expect((await familyRow(family.id)).status).toBe('revoked');
      expect(await queuedLogouts([family.id])).toEqual([family.id]);
    }
  });

  async function repeatExpiredFamily(id: string, count: number) {
    const { rows } = await owner.query<{ id: string }>(
      `INSERT INTO uts.third_party_grant_families (account_id, client_id, consent_id, scopes,
         auth_time, amr, created_at, expires_at, issuer_browser_session_id)
       SELECT account_id, client_id, consent_id, scopes, auth_time, amr,
         created_at + make_interval(secs => n), expires_at, issuer_browser_session_id
       FROM uts.third_party_grant_families
       CROSS JOIN generate_series(1, $2::integer) AS n
       WHERE id = $1
       RETURNING id`,
      [id, count]
    );
    return rows.map(row => row.id);
  }

  it('bounds expired family revocations and logout messages without charging grant slots', async () => {
    const accountId = await insertAccount(owner);
    const issuer = await issuerSession(accountId);
    const old = await expiredFamily(accountId, issuer.id);
    const extra = await repeatExpiredFamily(old.id, UTS_DEVICE_GRANTS_PER_CLIENT_MAX);
    const live = await expiredFamily(accountId, issuer.id);
    await owner.query(
      `UPDATE uts.third_party_grant_families SET
         auth_time = now(), created_at = now(), expires_at = now() + interval '660 seconds'
       WHERE id = $1`,
      [live.id]
    );
    const ended = await signIn.endSession(environment, issuer.hash);
    expect(ended.feedEntries).toContainEqual(
      expect.objectContaining({ kind: 'third_party_family', id: live.id })
    );
    const ids = [old.id, ...extra, live.id];
    const { rows: revoked } = await owner.query<{ id: string }>(
      `SELECT id FROM uts.third_party_grant_families
       WHERE id = ANY($1::uuid[]) AND status = 'revoked' ORDER BY id`,
      [ids]
    );
    const revokedIds = revoked.map(row => row.id);
    const expectedIds = [...extra.slice(-MAX_BACKCHANNEL_LOGOUT_TARGETS), live.id].sort();
    expect(revokedIds).toEqual(expectedIds);
    expect(await queuedLogouts(ids)).toEqual(expectedIds);
    expect(
      await new IdentityStore(app).transaction(tx =>
        grantIssuanceAllowed(tx, accountId, old.clientId)
      )
    ).toBe(true);
  });

  it('does not let malformed backchannel_logout_uri rows starve valid expired families', async () => {
    const accountId = await insertAccount(owner);
    const issuer = await issuerSession(accountId);
    const valid = await expiredFamily(accountId, issuer.id);
    const mixedCase = await expiredFamily(accountId, issuer.id);
    const badHttp = await expiredFamily(accountId, issuer.id);
    const badLoopback = await expiredFamily(accountId, issuer.id);
    await owner.query(
      `UPDATE uts.third_party_clients
       SET document = jsonb_set(
         document,
         '{backchannel_logout_uri}',
         to_jsonb(' ' || replace(document ->> 'backchannel_logout_uri', 'https://', 'HTTPS://'))
       )
       WHERE client_id = $1`,
      [mixedCase.clientId]
    );
    await owner.query(
      `UPDATE uts.third_party_clients
       SET document = jsonb_set(document, '{backchannel_logout_uri}', '"http://evil.example/logout"'::jsonb)
       WHERE client_id = $1`,
      [badHttp.clientId]
    );
    await owner.query(
      `UPDATE uts.third_party_clients
       SET document = jsonb_set(document, '{backchannel_logout_uri}', '"https://127.0.0.1/logout"'::jsonb)
       WHERE client_id = $1`,
      [badLoopback.clientId]
    );
    await owner.query(
      `UPDATE uts.third_party_grant_families
       SET created_at = created_at + interval '10 seconds'
       WHERE id = ANY($1::uuid[])`,
      [[badHttp.id, badLoopback.id]]
    );
    const badHttpClones = await repeatExpiredFamily(badHttp.id, MAX_BACKCHANNEL_LOGOUT_TARGETS);
    const badLoopbackClones = await repeatExpiredFamily(
      badLoopback.id,
      MAX_BACKCHANNEL_LOGOUT_TARGETS * 5
    );

    await signIn.endSession(environment, issuer.hash);
    expect((await familyRow(valid.id)).status).toBe('revoked');
    expect((await familyRow(mixedCase.id)).status).toBe('revoked');
    expect(await queuedLogouts([valid.id, mixedCase.id])).toEqual([valid.id, mixedCase.id].sort());
    const invalidIds = [badHttp.id, ...badHttpClones, badLoopback.id, ...badLoopbackClones];
    expect(await queuedLogouts(invalidIds)).toEqual([]);
  });

  it('retains the grant slots of expired families while their conservative feed entries live', async () => {
    const accountId = await insertAccount(owner);
    const issuer = await issuerSession(accountId);
    const family = await expiredFamily(accountId, issuer.id);
    await repeatExpiredFamily(family.id, UTS_DEVICE_GRANTS_PER_CLIENT_MAX - 1);
    const store = new IdentityStore(app);
    const allowed = () =>
      store.transaction(tx => grantIssuanceAllowed(tx, accountId, family.clientId));
    expect(await allowed()).toBe(true);
    await store.transaction(tx =>
      revokeThirdPartyFamilies(
        tx,
        eq(thirdPartyGrantFamilies.issuerBrowserSessionId, issuer.id),
        'account_recovery',
        'conservative'
      )
    );
    expect(await allowed()).toBe(false);
  });

  it.each([
    [
      'Switch account',
      '/signin/switch-account',
      (request: Request, deps: SignInDeps, publish: FeedPublish) =>
        handleSwitchAccount(request, deps, publish),
    ],
    [
      'Device sign-out',
      '/device/sign-out',
      (request: Request, deps: SignInDeps, publish: FeedPublish) =>
        handleDeviceSignOut(request, deps, publish),
    ],
  ] as const)('%s revokes the OIDC families and queues their logouts', async (_, path, handle) => {
    const accountId = await insertAccount(owner);
    const issuer = await issuerSession(accountId);
    const family = await expiredFamily(accountId, issuer.id);
    const origin = new URL(UTS_ENDPOINTS.development.issuer).origin;
    const published: string[] = [];
    const response = await handle(
      new Request(`${origin}${path}`, {
        method: 'POST',
        headers: {
          Origin: origin,
          'Content-Type': 'application/x-www-form-urlencoded',
          Cookie: `${SESSION_COOKIE}=${issuer.cookie}`,
        },
        body: new URLSearchParams({
          return_to: '/authorize?client_id=kilo-cli',
          approval_session: await approvalSession(issuer.cookie),
        }).toString(),
      }),
      {
        config: {
          environment,
          endpoints: UTS_ENDPOINTS.development,
          jurisdiction: 'none',
          relyingParty: { rpId: RP_ID, origins: ['http://localhost:3000'] },
          managerBaseUrl: null,
          loginRotation: { status: 'off' },
        },
        signIn: work => work(signIn),
        // Neither route reads the sign-in methods.
        methods: {} as SignInDeps['methods'],
      },
      async entries => {
        published.push(...entries.map(entry => `${entry.kind}:${entry.id}`));
        return 'published';
      }
    );
    expect(response.status).toBe(303);
    expect(response.headers.get('Set-Cookie')).toContain(`${SESSION_COOKIE}=;`);
    expect(published).toEqual([`session:${issuer.id}`]);
    expect(await sessionStatus(issuer.id)).toBe('revoked');
    expect((await familyRow(family.id)).status).toBe('revoked');
    expect(await queuedLogouts([family.id])).toEqual([family.id]);
  });

  const endWeb = (handleHash: Buffer) =>
    new IdentityStore(app).transaction(tx =>
      endWebSession(tx, {
        environment,
        handleHash,
        assertion: {
          jkt: randomBytes(32),
          jti: randomUUID(),
          expiresAt: new Date(Date.now() + 60_000),
        },
      })
    );

  async function liveOidcFamily(
    accountId: string,
    issuerSessionId: string,
    backchannelLogoutUri: string | null
  ) {
    const clientId = `https://rp-live-${randomUUID().slice(0, 8)}.example.com/client.json`;
    const doc: Record<string, unknown> = {
      client_id: clientId,
      client_name: 'OIDC RP',
      redirect_uris: ['https://rp.example.com/cb'],
      ...(backchannelLogoutUri === null ? {} : { backchannel_logout_uri: backchannelLogoutUri }),
    };
    await owner.query(
      `INSERT INTO uts.third_party_clients
         (client_id, client_name, redirect_uris, document, fetched_at, cache_expires_at, cache_seconds, status)
       VALUES ($1, 'OIDC RP', ARRAY['https://rp.example.com/cb']::text[], $2::jsonb, now(), now() + interval '1 hour', 3600, 'active')`,
      [clientId, JSON.stringify(doc)]
    );
    const gatePassId = await insertGatePass(owner, accountId, 'third_party_approve');
    const consent = await owner.query<{ id: string }>(
      `INSERT INTO uts.third_party_consents (account_id, client_id, scopes, gate_pass_id)
       VALUES ($1, $2, ARRAY['uts:openid']::text[], $3) RETURNING id`,
      [accountId, clientId, gatePassId]
    );
    const family = await owner.query<{ id: string }>(
      `INSERT INTO uts.third_party_grant_families (account_id, client_id, consent_id, scopes,
         auth_time, amr, expires_at, issuer_browser_session_id)
       VALUES ($1, $2, $3, ARRAY['uts:openid']::text[], now(), '{passkey}',
         now() + interval '30 days', $4)
       RETURNING id`,
      [accountId, clientId, consent.rows[0].id, issuerSessionId]
    );
    return { id: family.rows[0].id, clientId, consentId: consent.rows[0].id };
  }

  it('revokes live OIDC families and returns feed entries even when backchannel_logout_uri is absent or invalid across endSession, endWebSession, and endAllWebSessions', async () => {
    const accountId = await insertAccount(owner);

    // 1. Issuer browser endSession with absent, invalid, and valid backchannel_logout_uri.
    const issuer = await issuerSession(accountId);
    const validUri = 'https://valid-rp.example.com/oidc/backchannel-logout';
    const noUri = await liveOidcFamily(accountId, issuer.id, null);
    const badHttp = await liveOidcFamily(accountId, issuer.id, 'http://evil.example/logout');
    const badLoopback = await liveOidcFamily(accountId, issuer.id, 'https://127.0.0.1/logout');
    const valid = await liveOidcFamily(accountId, issuer.id, validUri);

    const ended = await signIn.endSession(environment, issuer.hash);
    expect(ended.targets).toEqual([
      {
        clientId: valid.clientId,
        subject: accountId,
        sid: valid.id,
        backchannelLogoutUri: validUri,
      },
    ]);
    for (const family of [noUri, badHttp, badLoopback, valid]) {
      expect((await familyRow(family.id)).status).toBe('revoked');
      expect(ended.feedEntries).toContainEqual(
        expect.objectContaining({ kind: 'third_party_family', id: family.id })
      );
    }
    expect(await queuedLogouts([noUri.id, badHttp.id, badLoopback.id, valid.id])).toEqual([
      valid.id,
    ]);

    // Retry preserves feed entries for all revoked families (including absent/invalid URI).
    const retried = await signIn.endSession(environment, issuer.hash);
    expect(retried.targets).toEqual([]);
    for (const family of [noUri, badHttp, badLoopback, valid]) {
      expect(retried.feedEntries).toContainEqual(
        expect.objectContaining({ kind: 'third_party_family', id: family.id })
      );
    }

    // 2. BFF endWebSession with absent, invalid, and valid backchannel_logout_uri.
    const handleHash1 = randomBytes(32);
    const web1 = await issuerSession(accountId, handleHash1);
    const web1NoUri = await liveOidcFamily(accountId, web1.id, null);
    const web1BadUri = await liveOidcFamily(accountId, web1.id, 'http://evil.example/logout');
    const web1Valid = await liveOidcFamily(accountId, web1.id, validUri);

    const web1Ended = await endWeb(handleHash1);
    if (web1Ended.outcome !== 'ended') throw new Error(web1Ended.outcome);
    for (const family of [web1NoUri, web1BadUri, web1Valid]) {
      expect((await familyRow(family.id)).status).toBe('revoked');
      expect(web1Ended.feedEntries).toContainEqual(
        expect.objectContaining({ kind: 'third_party_family', id: family.id })
      );
    }
    expect(await queuedLogouts([web1NoUri.id, web1BadUri.id, web1Valid.id])).toEqual([
      web1Valid.id,
    ]);

    // 3. BFF endAllWebSessions with absent, invalid, and valid backchannel_logout_uri.
    const handleHash2 = randomBytes(32);
    const web2 = await issuerSession(accountId, handleHash2);
    const web2NoUri = await liveOidcFamily(accountId, web2.id, null);
    const web2BadUri = await liveOidcFamily(accountId, web2.id, 'https://127.0.0.1/logout');
    const web2Valid = await liveOidcFamily(accountId, web2.id, validUri);

    const web2EndedAll = await new IdentityStore(app).transaction(tx =>
      endAllWebSessions(tx, {
        environment,
        handleHash: handleHash2,
        assertion: {
          jkt: randomBytes(32),
          jti: randomUUID(),
          expiresAt: new Date(Date.now() + 60_000),
        },
      })
    );
    if (web2EndedAll.outcome !== 'ended') throw new Error(web2EndedAll.outcome);
    for (const family of [web2NoUri, web2BadUri, web2Valid]) {
      expect((await familyRow(family.id)).status).toBe('revoked');
      expect(web2EndedAll.feedEntries).toContainEqual(
        expect.objectContaining({ kind: 'third_party_family', id: family.id })
      );
    }
    expect(await queuedLogouts([web2NoUri.id, web2BadUri.id, web2Valid.id])).toEqual([
      web2Valid.id,
    ]);

    // 4. More than MAX_BACKCHANNEL_LOGOUT_TARGETS live OIDC families are ALL revoked on endSession
    // even when some lack backchannel_logout_uri, while immediate targets stay capped.
    const manySession = await issuerSession(accountId);
    const manyValid = await Promise.all(
      Array.from({ length: MAX_BACKCHANNEL_LOGOUT_TARGETS + 2 }, () =>
        liveOidcFamily(accountId, manySession.id, validUri)
      )
    );
    const manyNoUri = await liveOidcFamily(accountId, manySession.id, null);
    const manyEnded = await signIn.endSession(environment, manySession.hash);
    expect(manyEnded.targets).toHaveLength(MAX_BACKCHANNEL_LOGOUT_TARGETS);
    for (const family of [...manyValid, manyNoUri]) {
      expect((await familyRow(family.id)).status).toBe('revoked');
      expect(manyEnded.feedEntries).toContainEqual(
        expect.objectContaining({ kind: 'third_party_family', id: family.id })
      );
    }
    expect(await queuedLogouts([manyNoUri.id])).toEqual([]);
  });

  it.each([
    [
      'Switch account',
      '/signin/switch-account',
      (request: Request, deps: SignInDeps, publish: FeedPublish) =>
        handleSwitchAccount(request, deps, publish),
    ],
    [
      'Device sign-out',
      '/device/sign-out',
      (request: Request, deps: SignInDeps, publish: FeedPublish) =>
        handleDeviceSignOut(request, deps, publish),
    ],
  ] as const)(
    '%s revokes live OIDC families and publishes feed entries even when backchannel_logout_uri is absent or invalid',
    async (_, path, handle) => {
      const accountId = await insertAccount(owner);
      const issuer = await issuerSession(accountId);
      const validUri = 'https://valid-signin-rp.example.com/oidc/logout';
      const noUri = await liveOidcFamily(accountId, issuer.id, null);
      const badUri = await liveOidcFamily(accountId, issuer.id, 'http://evil.example/logout');
      const valid = await liveOidcFamily(accountId, issuer.id, validUri);

      const origin = new URL(UTS_ENDPOINTS.development.issuer).origin;
      const published: string[] = [];
      const response = await handle(
        new Request(`${origin}${path}`, {
          method: 'POST',
          headers: {
            Origin: origin,
            'Content-Type': 'application/x-www-form-urlencoded',
            Cookie: `${SESSION_COOKIE}=${issuer.cookie}`,
          },
          body: new URLSearchParams({
            return_to: '/authorize?client_id=kilo-cli',
            approval_session: await approvalSession(issuer.cookie),
          }).toString(),
        }),
        {
          config: {
            environment,
            endpoints: UTS_ENDPOINTS.development,
            jurisdiction: 'none',
            relyingParty: { rpId: RP_ID, origins: ['http://localhost:3000'] },
            managerBaseUrl: null,
            loginRotation: { status: 'off' },
          },
          signIn: work => work(signIn),
          methods: {} as SignInDeps['methods'],
        },
        async entries => {
          published.push(...entries.map(entry => `${entry.kind}:${entry.id}`));
          return 'published';
        }
      );
      expect(response.status).toBe(303);
      expect(response.headers.get('Set-Cookie')).toContain(`${SESSION_COOKIE}=;`);
      expect(await sessionStatus(issuer.id)).toBe('revoked');
      expect(published).toContain(`session:${issuer.id}`);
      for (const family of [noUri, badUri, valid]) {
        expect((await familyRow(family.id)).status).toBe('revoked');
        expect(published).toContain(`third_party_family:${family.id}`);
      }
      expect(await queuedLogouts([noUri.id, badUri.id, valid.id])).toEqual([valid.id]);
    }
  );

  it('moves the families of a repeated sign-in, so one sign-out notifies every relying party', async () => {
    const accountId = await insertAccount(owner);
    const first = await issuerSession(accountId);
    const before = await expiredFamily(accountId, first.id);
    const elsewhere = await issuerSession(accountId);
    const otherBrowser = await expiredFamily(accountId, elsewhere.id);

    const second = await signInOver(accountId, first);
    expect(await familyRow(before.id)).toEqual({ status: 'active', session: second.id });
    expect(await sessionStatus(first.id)).toBe('revoked');
    // The user is still signed in at the relying party: nothing is sent yet.
    expect(await queuedLogouts([before.id])).toEqual([]);

    const after = await expiredFamily(accountId, second.id);
    await signIn.endSession(environment, second.hash);
    expect(await queuedLogouts([before.id, after.id, otherBrowser.id])).toEqual(
      [before.id, after.id].sort()
    );
    expect(await familyRow(otherBrowser.id)).toEqual({ status: 'active', session: elsewhere.id });
  });

  it('keeps a replaced session that still backs the web app or an organization grant', async () => {
    const accountId = await insertAccount(owner);
    const web = await issuerSession(accountId, randomBytes(32));
    const webFamily = await expiredFamily(accountId, web.id);
    const next = await signInOver(accountId, web);
    expect(await sessionStatus(web.id)).toBe('active');
    expect(await familyRow(webFamily.id)).toEqual({ status: 'active', session: next.id });

    const proof = await issuerSession(accountId);
    const { clientId, consentId } = await expiredFamily(accountId, proof.id);
    await owner.query(
      `INSERT INTO uts.third_party_grant_families (account_id, client_id, consent_id, scopes,
         org_id, auth_time, amr, expires_at, selected_sso_browser_session_id,
         selected_sso_connection, selected_sso_organization)
       VALUES ($1, $2, $3, $4::text[], $5, now(), '{sso}', now() + interval '30 days', $6,
         'conn_1', 'org_1')`,
      [accountId, clientId, consentId, [SCOPE], randomUUID(), proof.id]
    );
    await signInOver(accountId, proof);
    expect(await sessionStatus(proof.id)).toBe('active');
  });

  it('notifies the moved relying parties when the user signs out of the web app', async () => {
    const accountId = await insertAccount(owner);
    const handleHash = randomBytes(32);
    const web = await issuerSession(accountId, handleHash);
    const first = await expiredFamily(accountId, web.id);
    const second = await signInOver(accountId, web);
    const afterSecond = await expiredFamily(accountId, second.id);
    // The session in between ends here; the web session follows to the newest one.
    const third = await signInOver(accountId, second);

    const ended = await endWeb(handleHash);
    expect(ended.outcome).toBe('ended');
    expect(await queuedLogouts([first.id, afterSecond.id])).toEqual(
      [first.id, afterSecond.id].sort()
    );
    expect(await sessionStatus(web.id)).toBe('revoked');
    expect(await sessionStatus(third.id)).toBe('revoked');
    // A retry republishes the feed entries of both sessions.
    const retry = await endWeb(handleHash);
    if (retry.outcome !== 'already_ended') throw new Error(retry.outcome);
    expect(retry.feedEntries.map(entry => entry.id).sort()).toEqual([web.id, third.id].sort());
  });

  it('ends both sets of relying parties after two replacements of the same handle-backed session', async () => {
    const accountId = await insertAccount(owner);
    const handleHash = randomBytes(32);
    const web = await issuerSession(accountId, handleHash);
    const before = await expiredFamily(accountId, web.id);
    const first = await signInOver(accountId, web);
    const during = await expiredFamily(accountId, first.id);
    const second = await signInOver(accountId, web);
    expect(await sessionStatus(first.id)).toBe('revoked');
    expect((await endWeb(handleHash)).outcome).toBe('ended');
    expect(await sessionStatus(second.id)).toBe('revoked');
    for (const { id } of [before, during]) {
      expect(await familyRow(id)).toEqual({ status: 'revoked', session: second.id });
    }
    expect(await queuedLogouts([before.id, during.id])).toEqual([before.id, during.id].sort());
  });

  it('leaves a newer web session alone when the one it replaced signs out', async () => {
    const accountId = await insertAccount(owner);
    const handleHash = randomBytes(32);
    const web = await issuerSession(accountId, handleHash);
    const family = await expiredFamily(accountId, web.id);
    const next = await signInOver(accountId, web);
    await owner.query(
      `UPDATE uts.browser_sessions SET handle_hash = $2, handle_issued_at = now(),
         handle_auth_time = now(), handle_amr = '{passkey}' WHERE id = $1`,
      [next.id, randomBytes(32)]
    );
    expect((await endWeb(handleHash)).outcome).toBe('ended');
    expect(await sessionStatus(next.id)).toBe('active');
    expect(await familyRow(family.id)).toEqual({ status: 'active', session: next.id });
    expect(await queuedLogouts([family.id])).toEqual([]);
  });

  it('ends the moved families when signing out everywhere races a repeated sign-in', async () => {
    const accountId = await insertAccount(owner);
    const handleHash = randomBytes(32);
    const web = await issuerSession(accountId, handleHash);
    const family = await expiredFamily(accountId, web.id);
    const signingIn = await db.connect('uts_app_a');
    const { rows } = await signingIn.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    const locked = Promise.withResolvers<void>();
    const proceed = Promise.withResolvers<void>();
    const signedIn = new IdentityStore(signingIn).transaction(async tx => {
      await lockReplacedSession(tx, web.hash, { checkedAccountId: accountId });
      locked.resolve();
      await proceed.promise;
      return openBrowserSession(
        tx,
        {
          environment,
          network,
          sessionTokenHash: randomBytes(32),
          replacedSessionTokenHash: web.hash,
        },
        accountId,
        'passkey',
        {}
      );
    });
    await Promise.race([locked.promise, signedIn]);
    const endedAll = new IdentityStore(app).transaction(tx =>
      endAllWebSessions(tx, {
        environment,
        handleHash,
        assertion: {
          jkt: randomBytes(32),
          jti: randomUUID(),
          expiresAt: new Date(Date.now() + 60_000),
        },
      })
    );
    try {
      await waitForLockWaiters(owner, rows[0].pid, 1);
    } finally {
      proceed.resolve();
      await Promise.allSettled([signedIn, endedAll]);
    }
    const next = await signedIn;
    expect((await endedAll).outcome).toBe('ended');
    expect(await sessionStatus(next.id)).toBe('revoked');
    expect(await familyRow(family.id)).toEqual({ status: 'revoked', session: next.id });
    expect(await queuedLogouts([family.id])).toEqual([family.id]);
  });

  it("ends another account's replaced session with its Logout Tokens", async () => {
    const previous = await insertAccount(owner);
    const next = await insertAccount(owner);
    const replaced = await issuerSession(previous);
    const family = await expiredFamily(previous, replaced.id);
    const signedIn = await signInOver(next, replaced);
    expect(await sessionStatus(replaced.id)).toBe('revoked');
    expect(await sessionStatus(signedIn.id)).toBe('active');
    expect(await familyRow(family.id)).toEqual({ status: 'revoked', session: replaced.id });
    expect(await queuedLogouts([family.id])).toEqual([family.id]);
  });

  it('signs in over a cookie that names no live session', async () => {
    const accountId = await insertAccount(owner);
    const ended = await issuerSession(accountId);
    await signIn.endSession(environment, ended.hash);
    for (const replaced of [ended, { hash: randomBytes(32) }]) {
      expect(await sessionStatus((await signInOver(accountId, replaced)).id)).toBe('active');
    }
  });
});
