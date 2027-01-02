import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { AuditEventSchema, OCSF_CLASS } from '@kilocode/sts-contracts';
import {
  KILO_API_AUDIENCE,
  KILO_API_HOME_WIDGET_SCOPE,
  KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE,
  KILO_API_PROFILE_READ_SCOPE,
  KILO_API_UTS_SCOPES,
  KILO_MOBILE_CLIENT_ID,
  KILO_MOBILE_REDIRECT_URI,
  KILO_EXTENSION_ORG_AGENT_LEGACY_SCOPES,
  KILO_EXTENSION_ORG_AGENT_SCOPES,
  KILO_MCP_AUDIENCE,
  KILO_MCP_CATALOG_READ_SCOPE,
  TokenResponseSchema,
  UTS_ENDPOINTS,
  type UtsOrgsListResponse,
  type UtsSsoResolveResponse,
  utsScopeEntry,
} from '@kilocode/uts-contracts';
import {
  type GenerateKeyPairResult,
  SignJWT,
  calculateJwkThumbprint,
  exportJWK,
  generateKeyPair,
  jwtVerify,
} from 'jose';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { identityStoreAttestations } from '../../src/attest/store';
import { IdentityStore } from '../../src/db/client';
import { maintainRows } from '../../src/audit/outbox';
import {
  type DeviceContext,
  type ExchangeCodeInput,
  type ExchangeResult,
  type FirstPartyRefreshInput,
  type GrantStore,
  type IssueCodeInput,
  identityStoreGrants,
} from '../../src/grants/store';
import { handleAuthorize, type PendingAuthorization } from '../../src/oauth/authorize';
import { tokenRefusalAccess } from '../../src/oauth/refusals';
import type { AuthorityPorts } from '../../src/sso-authority/ports';
import { handleToken, type TokenDeps } from '../../src/oauth/token-endpoint';
import { firstPartyRefreshToken } from '../../src/token/credentials';
import {
  TestDatabase,
  insertAccount,
  insertBrowserSession,
  insertGatePass,
  proofOf,
  sqlStateOf,
  waitForLockWaiters,
} from './harness';
import { AuthorityFixture } from './sso-stub';

/** The in-memory organization authority each store in this file reads. */
const authorityFixture = new AuthorityFixture();

/**
 * The OAuth grant functions (migration 0004) through the Worker's own statements
 * (`src/grants/store.ts`), run as the app login against the migrated schema. Fixtures that the
 * sign-in and consent slices will write (accounts, memberships, clients, consents) are inserted as
 * the owner.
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
const reference = (value: string) => sha256(value).toString('base64url').slice(0, 8);
/** The feed entry a revoking statement returns for a revoked grant or family. */
const feedEntry = (kind: 'grant' | 'third_party_family', id: string) =>
  expect.objectContaining({ kind, id, revokedBefore: null });
const token = () => randomBytes(32).toString('base64url');
const device: DeviceContext = {
  label: 'Kilo CLI',
  platform: 'linux',
  clientIp: '192.0.2.10',
  asn: 64500,
  country: 'DE',
  city: 'Berlin',
};

const AuditRowSchema = z.object({
  event_type: z.string(),
  account_id: z.string(),
  event: z.unknown(),
});

/** The audit rows of one account, oldest first, each checked against the audit event contract. */
async function auditRows(accountId: string) {
  const result = await owner.query(
    'SELECT event_type, account_id, event FROM uts.audit_events WHERE account_id = $1 ORDER BY id',
    [accountId]
  );
  return result.rows.map(row => {
    const parsed = AuditRowSchema.parse(row);
    return { type: parsed.event_type, event: AuditEventSchema.parse(parsed.event) };
  });
}

async function eventsText(accountId: string): Promise<string> {
  const result = await owner.query<{ text: string }>(
    `SELECT coalesce(string_agg(event::text, ' '), '') AS text FROM uts.audit_events WHERE account_id = $1`,
    [accountId]
  );
  return result.rows[0].text;
}

type CodeFixture = { code: string; verifier: string; challenge: string; jkt: Buffer };
/** What a refresh needs from a first-party grant. */
type GrantFixture = { refreshToken: string; grantId: string; jkt: Buffer };

async function issueFirstPartyCode(
  accountId: string,
  overrides: Partial<IssueCodeInput> = {},
  scopes = ['gateway:models.read', 'kilo-chat:messages.read']
): Promise<CodeFixture> {
  const code = token();
  const verifier = token();
  const challenge = sha256(verifier).toString('base64url');
  const jkt = randomBytes(32);
  const outcome = await grants.issueCode({
    environment,
    codeHash: sha256(code),
    client: { kind: 'first_party', clientId: 'kilo-cli', dpopJkt: jkt },
    accountId,
    browserSessionId: null,
    redirectUri: 'http://127.0.0.1:4100/callback',
    audiences: [...new Set(scopes.map(scope => scope.split(':')[0]))],
    scopes,
    orgId: null,
    codeChallenge: challenge,
    authTime: new Date(),
    amr: ['passkey'],
    ...overrides,
  });
  expect(outcome).toMatchObject({ outcome: 'issued' });
  return { code, verifier, challenge, jkt };
}

function exchangeInput(
  fixture: CodeFixture,
  overrides: Partial<ExchangeCodeInput> = {}
): ExchangeCodeInput & { refreshToken: string } {
  const refreshToken = `kilo_rt_${token()}`;
  return {
    environment,
    codeHash: sha256(fixture.code),
    clientId: 'kilo-cli',
    redirectUri: 'http://127.0.0.1:4100/callback',
    codeChallenge: fixture.challenge,
    binding: { kind: 'first_party', proof: proofOf(fixture.jkt), clientClass: 'desktop', device },
    grantId: randomUUID(),
    refreshTokenHash: sha256(refreshToken),
    scopes: null,
    resources: null,
    refreshToken,
    ...overrides,
  };
}

/** A first-party grant created through a code exchange. */
async function firstPartyGrant(accountId: string, clientClass: 'desktop' | 'mobile' = 'desktop') {
  const fixture = await issueFirstPartyCode(accountId);
  const input = exchangeInput(fixture, {
    binding: { kind: 'first_party', proof: proofOf(fixture.jkt), clientClass, device },
  });
  const result = await grants.exchangeCode(input);
  expect(result.outcome).toBe('issued');
  return { ...input, jkt: fixture.jkt, codeHash: input.codeHash };
}

async function thirdPartyConsent(accountId: string, scopes = '{mcp:tools.read}') {
  const clientId = `https://client.example.com/${randomUUID()}`;
  await owner.query(
    `INSERT INTO uts.third_party_clients
       (client_id, client_name, redirect_uris, document, fetched_at, cache_expires_at)
     VALUES ($1, 'Example', '{https://client.example.com/callback}', '{}', now(), now() + interval '1 hour')`,
    [clientId]
  );
  const consent = await owner.query<{ id: string }>(
    `INSERT INTO uts.third_party_consents (account_id, client_id, scopes, gate_pass_id)
     VALUES ($1, $2, $3, $4) RETURNING id`,
    [accountId, clientId, scopes, await insertGatePass(owner, accountId, 'third_party_approve')]
  );
  return { clientId, consentId: consent.rows[0].id };
}

async function issueThirdPartyCode(accountId: string) {
  const { clientId, consentId } = await thirdPartyConsent(accountId);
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
      audiences: ['mcp'],
      scopes: ['mcp:tools.read'],
      orgId: null,
      codeChallenge: challenge,
      authTime: new Date(),
      amr: ['oauth'],
    })
  ).toEqual({ outcome: 'issued', orgRole: null });
  const refreshToken = token();
  const familyId = randomUUID();
  const exchange: ExchangeCodeInput = {
    environment,
    codeHash: sha256(code),
    clientId,
    redirectUri: 'https://client.example.com/callback',
    codeChallenge: challenge,
    binding: { kind: 'third_party' },
    grantId: familyId,
    refreshTokenHash: sha256(refreshToken),
    scopes: null,
    resources: null,
  };
  return { clientId, consentId, familyId, refreshToken, exchange };
}

async function thirdPartyFamily(accountId: string) {
  const fixture = await issueThirdPartyCode(accountId);
  expect((await grants.exchangeCode(fixture.exchange)).outcome).toBe('issued');
  return fixture;
}

function refreshThirdParty(clientId: string, presented: string, next = token()) {
  return {
    next,
    result: grants.refreshThirdParty({
      environment,
      tokenHash: sha256(presented),
      clientId,
      newTokenHash: sha256(next),
      scopes: null,
      resources: null,
    }),
  };
}

describe('authorization codes', () => {
  it('counts redeemed codes against the recent account and client allowance', async () => {
    const accountId = await insertAccount(owner);
    for (let count = 0; count < 10; count++) {
      const fixture = await issueFirstPartyCode(accountId);
      expect((await grants.exchangeCode(exchangeInput(fixture))).outcome).toBe('issued');
    }
    const issue: Omit<IssueCodeInput, 'client'> = {
      environment,
      accountId,
      browserSessionId: null,
      redirectUri: 'http://127.0.0.1:4100/callback',
      codeHash: sha256(token()),
      codeChallenge: token(),
      audiences: ['gateway'],
      scopes: ['gateway:models.read'],
      orgId: null,
      authTime: new Date(),
      amr: ['passkey'],
    };
    const cli: IssueCodeInput['client'] = {
      kind: 'first_party',
      clientId: 'kilo-cli',
      dpopJkt: randomBytes(32),
    };
    await expect(grants.issueCode({ ...issue, client: cli })).resolves.toEqual({
      outcome: 'rate_limited',
    });
    await expect(
      grants.issueCode({
        ...issue,
        client: { ...cli, clientId: 'kilo-mobile' },
        redirectUri: 'com.kilocode.kiloapp:/oauth/callback',
        audiences: ['kilo-api'],
        scopes: [KILO_API_PROFILE_READ_SCOPE],
      })
    ).resolves.toMatchObject({ outcome: 'issued' });
  });

  it('issues, exchanges and refreshes an open-organization extension grant without SSO', async () => {
    const accountId = await insertAccount(owner);
    const orgId = randomUUID();
    authorityFixture.member(accountId, orgId, 'member');
    const jkt = randomBytes(32);
    const redirectUri = `https://${'a'.repeat(32)}.chromiumapp.org/kilo-account`;
    const code = token();
    const verifier = token();
    const challenge = sha256(verifier).toString('base64url');

    expect(
      await grants.issueCode({
        environment,
        codeHash: sha256(code),
        client: { kind: 'first_party', clientId: 'kilo-extension', dpopJkt: jkt },
        accountId,
        browserSessionId: null,
        redirectUri,
        extensionRedirectUris: [redirectUri],
        audiences: ['kilo-api'],
        scopes: [...KILO_EXTENSION_ORG_AGENT_SCOPES],
        orgId,
        codeChallenge: challenge,
        authTime: new Date(),
        amr: ['passkey'],
      })
    ).toMatchObject({ outcome: 'issued', orgRole: 'member' });

    const refreshToken = `kilo_rt_${token()}`;
    const grantId = randomUUID();
    expect(
      await grants.exchangeCode({
        environment,
        codeHash: sha256(code),
        clientId: 'kilo-extension',
        redirectUri,
        codeChallenge: challenge,
        binding: { kind: 'first_party', proof: proofOf(jkt), clientClass: 'desktop', device },
        grantId,
        refreshTokenHash: sha256(refreshToken),
        scopes: null,
        resources: null,
      })
    ).toMatchObject({ outcome: 'issued' });

    expect(
      await grants.refreshFirstParty({
        environment,
        tokenHash: sha256(refreshToken),
        grantId,
        clientId: 'kilo-extension',
        proof: proofOf(jkt),
        scopes: null,
        resources: null,
      })
    ).toMatchObject({ outcome: 'issued' });
  });

  const invalidExtensionIssuances: {
    reason: string;
    scopes: readonly string[];
    audiences: readonly string[];
  }[] = [
    {
      reason: 'reordered scopes',
      scopes: [...KILO_EXTENSION_ORG_AGENT_SCOPES].reverse(),
      audiences: [KILO_API_AUDIENCE],
    },
    {
      reason: 'a missing scope',
      scopes: [KILO_EXTENSION_ORG_AGENT_SCOPES[0]],
      audiences: [KILO_API_AUDIENCE],
    },
    {
      reason: 'an extra scope',
      scopes: [...KILO_EXTENSION_ORG_AGENT_SCOPES, KILO_API_PROFILE_READ_SCOPE],
      audiences: [KILO_API_AUDIENCE],
    },
    {
      reason: 'a different audience',
      scopes: [...KILO_EXTENSION_ORG_AGENT_SCOPES],
      audiences: [KILO_MCP_AUDIENCE],
    },
  ];

  it.each(invalidExtensionIssuances)(
    'refuses an extension organization code with $reason',
    async ({ scopes, audiences }) => {
      const accountId = await insertAccount(owner);
      const orgId = randomUUID();
      authorityFixture.member(accountId, orgId, 'member');
      await expect(
        grants.issueCode({
          environment,
          codeHash: sha256(token()),
          client: { kind: 'first_party', clientId: 'kilo-extension', dpopJkt: randomBytes(32) },
          accountId,
          browserSessionId: null,
          redirectUri: `https://${'a'.repeat(32)}.chromiumapp.org/kilo-account`,
          extensionRedirectUris: [`https://${'a'.repeat(32)}.chromiumapp.org/kilo-account`],
          audiences,
          scopes,
          orgId,
          codeChallenge: sha256(token()).toString('base64url'),
          authTime: new Date(),
          amr: ['passkey'],
        })
      ).resolves.toEqual({ outcome: 'invalid_scope' });
    }
  );

  it('accepts the previous extension organization scope set during rollout', async () => {
    const accountId = await insertAccount(owner);
    const orgId = randomUUID();
    authorityFixture.member(accountId, orgId, 'member');
    await expect(
      grants.issueCode({
        environment,
        codeHash: sha256(token()),
        client: { kind: 'first_party', clientId: 'kilo-extension', dpopJkt: randomBytes(32) },
        accountId,
        browserSessionId: null,
        redirectUri: `https://${'a'.repeat(32)}.chromiumapp.org/kilo-account`,
        extensionRedirectUris: [`https://${'a'.repeat(32)}.chromiumapp.org/kilo-account`],
        audiences: [KILO_API_AUDIENCE],
        scopes: [...KILO_EXTENSION_ORG_AGENT_LEGACY_SCOPES],
        orgId,
        codeChallenge: sha256(token()).toString('base64url'),
        authTime: new Date(),
        amr: ['passkey'],
      })
    ).resolves.toMatchObject({ outcome: 'issued', orgRole: 'member' });
  });

  it('stores a first-party code with its DPoP key and writes one audit row without the code', async () => {
    const accountId = await insertAccount(owner);
    const fixture = await issueFirstPartyCode(accountId);
    const stored = await owner.query(
      'SELECT client_kind, dpop_jkt, scopes, resources, status FROM uts.authorization_codes WHERE code_hash = $1',
      [sha256(fixture.code)]
    );
    expect(stored.rows).toEqual([
      {
        client_kind: 'first_party',
        dpop_jkt: fixture.jkt,
        scopes: ['gateway:models.read', 'kilo-chat:messages.read'],
        resources: '{gateway,kilo-chat}',
        status: 'issued',
      },
    ]);
    const [row, ...rest] = await auditRows(accountId);
    expect(rest).toEqual([]);
    expect(row.type).toBe('ai.kilo.uts.authorization_code.issued');
    expect(row.event.data).toMatchObject({
      classUid: OCSF_CLASS.apiActivity,
      outcome: 'success',
      actor: { kind: 'user', id: accountId },
      attributes: {
        clientId: 'kilo-cli',
        codeRef: reference(fixture.code),
        scopes: ['gateway:models.read', 'kilo-chat:messages.read'],
        audiences: ['gateway', 'kilo-chat'],
      },
    });
    expect(await eventsText(accountId)).not.toContain(fixture.code);
  });

  it('refuses a blocked account and an unmet org requirement', async () => {
    const blocked = await insertAccount(owner);
    await owner.query(
      `UPDATE uts.accounts SET status = 'blocked', blocked_at = now() WHERE id = $1`,
      [blocked]
    );
    const base = {
      environment,
      codeHash: sha256(token()),
      client: { kind: 'first_party', clientId: 'kilo-cli', dpopJkt: randomBytes(32) },
      browserSessionId: null,
      redirectUri: 'http://127.0.0.1:4100/callback',
      audiences: ['gateway'],
      scopes: ['gateway:models.read'],
      codeChallenge: sha256(token()).toString('base64url'),
      authTime: new Date(),
      amr: ['passkey'],
    } satisfies Partial<IssueCodeInput>;
    expect(await grants.issueCode({ ...base, accountId: blocked, orgId: null })).toEqual({
      outcome: 'access_denied',
    });

    const member = await insertAccount(owner);
    const orgId = randomUUID();
    expect(await grants.issueCode({ ...base, accountId: member, orgId })).toEqual({
      outcome: 'access_denied',
    });
    authorityFixture.member(member, orgId, 'member');
    authorityFixture.policy(orgId, 'required');
    expect(await grants.issueCode({ ...base, accountId: member, orgId })).toEqual({
      outcome: 'access_denied',
    });
    expect(
      await grants.issueCode({
        ...base,
        codeHash: sha256(token()),
        accountId: member,
        orgId,
        amr: ['sso'],
      })
    ).toEqual({ outcome: 'access_denied' });
  });

  it('needs an active consent that covers the scopes for a third-party client', async () => {
    const accountId = await insertAccount(owner);
    const { clientId, consentId } = await thirdPartyConsent(accountId);
    const issue = (scopes: string[], consent: string) =>
      grants.issueCode({
        environment,
        codeHash: sha256(token()),
        client: { kind: 'third_party', clientId, consentId: consent },
        accountId,
        browserSessionId: null,
        redirectUri: 'https://client.example.com/callback',
        audiences: ['mcp'],
        scopes,
        orgId: null,
        codeChallenge: sha256(token()).toString('base64url'),
        authTime: new Date(),
        amr: ['oauth'],
      });
    expect(await issue(['mcp:tools.write'], consentId)).toEqual({ outcome: 'consent_required' });
    expect(await issue(['mcp:tools.read'], randomUUID())).toEqual({ outcome: 'consent_required' });
    expect(await issue(['mcp:tools.read'], consentId)).toEqual({
      outcome: 'issued',
      orgRole: null,
    });
  });

  it('caps codes at the grant limit for a public client but not for the web client', async () => {
    const accountId = await insertAccount(owner);
    const existing = await firstPartyGrant(accountId);
    await owner.query(
      `INSERT INTO uts.refresh_grants (
         account_id, device_session_id, client_id, client_class, token_hash, dpop_jkt,
         allowed_scopes, idle_expires_at, expires_at
       )
       SELECT account_id, device_session_id, client_id, client_class,
              sha256(uuid_send(gen_random_uuid())), dpop_jkt, allowed_scopes,
              idle_expires_at, expires_at
       FROM uts.refresh_grants CROSS JOIN generate_series(1, 29)
       WHERE id = $1`,
      [existing.grantId]
    );
    const input = {
      environment,
      accountId,
      browserSessionId: null,
      audiences: ['gateway'],
      scopes: ['gateway:models.read'],
      orgId: null,
      codeChallenge: sha256(token()).toString('base64url'),
      authTime: new Date(),
      amr: ['passkey'],
    } satisfies Omit<IssueCodeInput, 'codeHash' | 'client' | 'redirectUri'>;
    expect(
      await grants.issueCode({
        ...input,
        codeHash: sha256(token()),
        client: { kind: 'first_party', clientId: 'kilo-cli', dpopJkt: randomBytes(32) },
        redirectUri: 'http://127.0.0.1:4100/callback',
      })
    ).toEqual({ outcome: 'grant_limit' });
    expect(
      await grants.issueCode({
        ...input,
        codeHash: sha256(token()),
        client: { kind: 'confidential_web', clientId: 'kilo-web' },
        browserSessionId: await insertBrowserSession(owner, accountId),
        redirectUri: 'http://localhost:3000/api/auth/uts/callback',
      })
    ).toEqual({ outcome: 'issued', orgRole: null });
  });
});

describe('code exchange', () => {
  it('B3-C1: caps grants counting just-revoked ones until their feed row expires, then frees the slot', async () => {
    const accountId = await insertAccount(owner);
    const existing = await firstPartyGrant(accountId);
    const fixture = await issueFirstPartyCode(accountId);
    const input = exchangeInput(fixture);
    await owner.query(
      `INSERT INTO uts.refresh_grants (
         account_id, device_session_id, client_id, client_class, token_hash, dpop_jkt,
         allowed_scopes, idle_expires_at, expires_at
       )
       SELECT account_id, device_session_id, client_id, client_class,
              sha256(uuid_send(gen_random_uuid())), dpop_jkt, allowed_scopes,
              idle_expires_at, expires_at
       FROM uts.refresh_grants CROSS JOIN generate_series(1, 29)
       WHERE id = $1`,
      [existing.grantId]
    );
    expect(await grants.exchangeCode(input)).toEqual({ outcome: 'grant_limit', feedEntries: [] });
    const revoked = await grants.revoke({
      environment,
      tokenHash: existing.refreshTokenHash,
      clientId: input.clientId,
    });
    expect(revoked.feedEntries).toEqual([feedEntry('grant', existing.grantId)]);
    // The revoked grant's feed row lives 20 minutes, so its cap slot is held until then:
    // revoking cannot free slots for a create-and-revoke cycle that overflows the feed.
    expect(
      (await grants.exchangeCode(exchangeInput(fixture, { grantId: input.grantId }))).outcome
    ).toBe('grant_limit');
    await owner.query(
      `UPDATE uts.refresh_grants SET revoked_at = now() - interval '21 minutes' WHERE id = $1`,
      [existing.grantId]
    );
    expect(
      (await grants.exchangeCode(exchangeInput(fixture, { grantId: input.grantId }))).outcome
    ).toBe('issued');
  });

  it('B3-C5: refuses a fresh code whose issuing browser session ended before redemption', async () => {
    const accountId = await insertAccount(owner);
    const browserSessionId = await insertBrowserSession(owner, accountId);
    const fixture = await issueFirstPartyCode(accountId, { browserSessionId });
    await owner.query(
      `UPDATE uts.browser_sessions SET status = 'revoked', revoked_at = now(), revoke_reason = 'sign_out' WHERE id = $1`,
      [browserSessionId]
    );
    expect(await grants.exchangeCode(exchangeInput(fixture))).toEqual({
      outcome: 'invalid_grant',
      feedEntries: [],
    });
  });

  it('creates a device session and a DPoP-bound desktop grant, and lists every jti in one audit row', async () => {
    const accountId = await insertAccount(owner);
    const fixture = await issueFirstPartyCode(accountId);
    const input = exchangeInput(fixture);
    const result = await grants.exchangeCode(input);
    if (result.outcome !== 'issued') throw new Error(result.outcome);
    expect(result.subjectId).toBe(accountId);
    expect(result.amr).toEqual(['passkey']);
    expect(result.scopes).toEqual(['gateway:models.read', 'kilo-chat:messages.read']);
    expect(result.tokenIds).toHaveLength(2);

    const grant = await owner.query(
      `SELECT grant_row.dpop_jkt, grant_row.client_class, grant_row.allowed_scopes,
              grant_row.idle_expires_at - grant_row.created_at AS idle,
              grant_row.expires_at - grant_row.created_at AS lifetime,
              session.device_label, session.platform, host(session.client_ip) AS ip, session.country
       FROM uts.refresh_grants AS grant_row
       JOIN uts.device_sessions AS session ON session.id = grant_row.device_session_id
       WHERE grant_row.id = $1`,
      [input.grantId]
    );
    expect(grant.rows).toEqual([
      expect.objectContaining({
        dpop_jkt: fixture.jkt,
        client_class: 'desktop',
        allowed_scopes: ['gateway:models.read', 'kilo-chat:messages.read'],
        idle: { days: 30 },
        lifetime: { days: 180 },
        device_label: 'Kilo CLI',
        platform: 'linux',
        ip: '192.0.2.10',
        country: 'DE',
      }),
    ]);
    const code = await owner.query(
      'SELECT status, grant_id FROM uts.authorization_codes WHERE code_hash = $1',
      [input.codeHash]
    );
    expect(code.rows).toEqual([{ status: 'consumed', grant_id: input.grantId }]);

    const rows = await auditRows(accountId);
    expect(rows.map(row => row.type)).toEqual([
      'ai.kilo.uts.authorization_code.issued',
      'ai.kilo.uts.grant.created',
    ]);
    expect(rows[1].event.data).toMatchObject({
      classUid: OCSF_CLASS.authentication,
      activityId: 1,
      attributes: {
        grantType: 'authorization_code',
        grantId: input.grantId,
        tokenRefs: result.tokenIds,
        scopes: result.scopes,
        audiences: ['gateway', 'kilo-chat'],
        refreshRef: reference(input.refreshToken),
        tokenLifetimeSeconds: ['600', '600'],
      },
    });
    const text = await eventsText(accountId);
    expect(text).not.toContain(input.refreshToken);
    expect(text).not.toContain(fixture.code);
  });

  it('gives a mobile grant 60 days idle and 1 year in total', async () => {
    const accountId = await insertAccount(owner);
    const grant = await firstPartyGrant(accountId, 'mobile');
    const stored = await owner.query(
      `SELECT idle_expires_at - created_at AS idle, expires_at - created_at AS lifetime
       FROM uts.refresh_grants WHERE id = $1`,
      [grant.grantId]
    );
    expect(stored.rows).toEqual([{ idle: { days: 60 }, lifetime: { days: 365 } }]);
  });

  it.each([
    [
      'another verifier',
      (input: ExchangeCodeInput) => ({
        ...input,
        codeChallenge: sha256(token()).toString('base64url'),
      }),
    ],
    [
      'another redirect URI',
      (input: ExchangeCodeInput) => ({ ...input, redirectUri: 'http://127.0.0.1:4200/callback' }),
    ],
    ['another client', (input: ExchangeCodeInput) => ({ ...input, clientId: 'kilo-other' })],
    [
      'another DPoP key',
      (input: ExchangeCodeInput) => ({
        ...input,
        binding: {
          kind: 'first_party' as const,
          proof: proofOf(randomBytes(32)),
          clientClass: 'desktop' as const,
          device,
        },
      }),
    ],
    [
      'a third-party binding',
      (input: ExchangeCodeInput) => ({ ...input, binding: { kind: 'third_party' as const } }),
    ],
    ['an unknown code', (input: ExchangeCodeInput) => ({ ...input, codeHash: sha256(token()) })],
  ])('refuses %s and leaves the code unused', async (_name, change) => {
    const accountId = await insertAccount(owner);
    const fixture = await issueFirstPartyCode(accountId);
    const input = exchangeInput(fixture);
    expect(await grants.exchangeCode(change(input))).toEqual({
      outcome: 'invalid_grant',
      feedEntries: [],
    });
    expect((await grants.exchangeCode(input)).outcome).toBe('issued');
  });

  it('refuses an expired code', async () => {
    const accountId = await insertAccount(owner);
    const fixture = await issueFirstPartyCode(accountId);
    await owner.query(
      `UPDATE uts.authorization_codes
       SET created_at = now() - interval '2 minutes', expires_at = now() - interval '1 minute'
       WHERE code_hash = $1`,
      [sha256(fixture.code)]
    );
    expect(await grants.exchangeCode(exchangeInput(fixture))).toEqual({
      outcome: 'invalid_grant',
      feedEntries: [],
    });
  });

  it.each(['first_party', 'third_party'])(
    'does not create a %s grant when the code expires during exchange',
    async kind => {
      const accountId = await insertAccount(owner);
      const input =
        kind === 'first_party'
          ? exchangeInput(await issueFirstPartyCode(accountId))
          : (await issueThirdPartyCode(accountId)).exchange;

      const { rows } = await owner.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      let redeem: Promise<{ outcome: string }> | undefined;
      await owner.query('BEGIN');
      try {
        await owner.query(
          'SELECT code_hash FROM uts.authorization_codes WHERE code_hash = $1 FOR UPDATE',
          [input.codeHash]
        );
        redeem = grants.exchangeCode(input);
        await waitForLockWaiters(owner, rows[0].pid, 1);
        await owner.query(
          'UPDATE uts.authorization_codes SET expires_at = clock_timestamp() WHERE code_hash = $1',
          [input.codeHash]
        );
        await owner.query('COMMIT');
      } catch (error) {
        await owner.query('ROLLBACK');
        await redeem?.catch(() => undefined);
        throw error;
      }

      await expect(redeem).resolves.toEqual({ outcome: 'invalid_grant', feedEntries: [] });
      const state = await owner.query(
        `SELECT status, grant_id FROM uts.authorization_codes WHERE code_hash = $1`,
        [input.codeHash]
      );
      expect(state.rows).toEqual([{ status: 'issued', grant_id: null }]);
      const created = await owner.query(
        `SELECT id FROM uts.refresh_grants WHERE id = $1
         UNION ALL SELECT id FROM uts.third_party_grant_families WHERE id = $1`,
        [input.grantId]
      );
      expect(created.rows).toEqual([]);
    }
  );

  it('selects the requested scopes and refuses a scope or resource outside the code', async () => {
    const accountId = await insertAccount(owner);
    const fixture = await issueFirstPartyCode(accountId);
    expect(
      await grants.exchangeCode(exchangeInput(fixture, { scopes: ['gateway:chat.write'] }))
    ).toEqual({ outcome: 'invalid_scope', feedEntries: [] });
    expect(await grants.exchangeCode(exchangeInput(fixture, { resources: ['mcp'] }))).toEqual({
      outcome: 'invalid_target',
      feedEntries: [],
    });
    const result = await grants.exchangeCode(exchangeInput(fixture, { resources: ['kilo-chat'] }));
    expect(result).toMatchObject({ outcome: 'issued', scopes: ['kilo-chat:messages.read'] });
  });

  it('records the proof jti under the proof key, so each proof works once', async () => {
    const accountId = await insertAccount(owner);
    const fixture = await issueFirstPartyCode(accountId);
    const input = exchangeInput(fixture);
    // A refused scope still uses the proof up.
    expect(await grants.exchangeCode({ ...input, scopes: ['gateway:chat.write'] })).toEqual({
      outcome: 'invalid_scope',
      feedEntries: [],
    });
    expect(await grants.exchangeCode(input)).toEqual({ outcome: 'dpop_replay', feedEntries: [] });
    const fresh = await grants.exchangeCode({
      ...input,
      binding: { kind: 'first_party', proof: proofOf(fixture.jkt), clientClass: 'desktop', device },
    });
    expect(fresh.outcome).toBe('issued');
    const stored = await owner.query(
      'SELECT count(*)::int AS proofs FROM uts.dpop_proofs WHERE jkt = $1',
      [fixture.jkt]
    );
    expect(stored.rows).toEqual([{ proofs: 2 }]);
  });

  it('revokes the grant a code created when the code is used again', async () => {
    const accountId = await insertAccount(owner);
    const grant = await firstPartyGrant(accountId);
    // Replaying the already-spent DPoP proof returns dpop_replay without revoking the grant.
    expect(await grants.exchangeCode({ ...grant, grantId: randomUUID() })).toEqual({
      outcome: 'dpop_replay',
      feedEntries: [],
    });
    const freshBinding =
      grant.binding.kind === 'first_party'
        ? { ...grant.binding, proof: proofOf(grant.binding.proof.jkt) }
        : grant.binding;
    expect(
      await grants.exchangeCode({ ...grant, grantId: randomUUID(), binding: freshBinding })
    ).toEqual({
      outcome: 'invalid_grant',
      feedEntries: [feedEntry('grant', grant.grantId)],
      deniedAudited: true,
    });
    const stored = await owner.query(
      `SELECT grant_row.status, grant_row.revoke_reason, session.status AS session_status
       FROM uts.refresh_grants AS grant_row
       JOIN uts.device_sessions AS session ON session.id = grant_row.device_session_id
       WHERE grant_row.id = $1`,
      [grant.grantId]
    );
    expect(stored.rows).toEqual([
      { status: 'revoked', revoke_reason: 'reuse_detected', session_status: 'revoked' },
    ]);
    const feed = await owner.query(
      `SELECT kind, feed_expires_at - revoked_at AS kept FROM uts.revocations WHERE subject_id = $1`,
      [grant.grantId]
    );
    expect(feed.rows).toEqual([{ kind: 'grant', kept: { minutes: 20 } }]);
    const rows = await auditRows(accountId);
    expect(rows.at(-1)).toMatchObject({
      type: 'ai.kilo.uts.authorization_code.reused',
      event: { data: { outcome: 'denied', attributes: { grantId: grant.grantId } } },
    });
  });

  it('enforces strict single-use on first-party authorization codes and revokes the grant on replay', async () => {
    const accountId = await insertAccount(owner);
    const first = await firstPartyGrant(accountId);
    // RFC 6749 section 4.1.2 / OAuth 2.1 section 4.1.3: a second use of a consumed first-party
    // code with matching binding immediately refuses and revokes the grant.
    const retried = await grants.exchangeCode({
      ...first,
      binding: { kind: 'first_party', proof: proofOf(first.jkt), clientClass: 'desktop', device },
    });
    expect(retried).toEqual({
      outcome: 'invalid_grant',
      feedEntries: [feedEntry('grant', first.grantId)],
      deniedAudited: true,
    });

    const stored = await owner.query(
      `SELECT grant_row.id, grant_row.status, grant_row.revoke_reason
       FROM uts.refresh_grants AS grant_row WHERE grant_row.account_id = $1`,
      [accountId]
    );
    expect(stored.rows).toEqual([
      { id: first.grantId, status: 'revoked', revoke_reason: 'reuse_detected' },
    ]);
    expect(
      (
        await grants.refreshFirstParty({
          environment,
          tokenHash: sha256(first.refreshToken),
          grantId: first.grantId,
          clientId: 'kilo-cli',
          proof: proofOf(first.jkt),
          scopes: null,
          resources: null,
        })
      ).outcome
    ).toBe('invalid_grant');

    const rows = await auditRows(accountId);
    expect(rows.at(-1)).toMatchObject({
      type: 'ai.kilo.uts.authorization_code.reused',
      event: { data: { outcome: 'denied', attributes: { grantId: first.grantId } } },
    });
  });

  it('allows omitting redirectUri at exchangeCode only for a single-URI CIMD third-party client', async () => {
    const accountId = await insertAccount(owner);
    const { clientId: singleClientId, consentId } = await thirdPartyConsent(
      accountId,
      '{gateway:models.read}'
    );
    const soleRedirect = 'https://client.example.com/callback';
    const verifier = token();
    const challenge = sha256(verifier).toString('base64url');
    const code = token();
    expect(
      await grants.issueCode({
        environment,
        codeHash: sha256(code),
        client: { kind: 'third_party', clientId: singleClientId, consentId },
        accountId,
        browserSessionId: null,
        redirectUri: soleRedirect,
        audiences: ['gateway'],
        scopes: ['gateway:models.read'],
        orgId: null,
        codeChallenge: challenge,
        authTime: new Date(),
        amr: ['oauth'],
      })
    ).toEqual({ outcome: 'issued', orgRole: null });
    expect(
      (
        await grants.exchangeCode({
          environment,
          codeHash: sha256(code),
          clientId: singleClientId,
          redirectUri: null,
          codeChallenge: challenge,
          binding: { kind: 'third_party' },
          grantId: randomUUID(),
          refreshTokenHash: sha256(token()),
          scopes: null,
          resources: null,
        })
      ).outcome
    ).toBe('issued');

    // A multi-URI client must still send redirect_uri at /token.
    const multiClientId = `https://multi-${randomUUID()}.example.test/client.json`;
    const multiRedirect = 'https://multi.example.test/cb1';
    await owner.query(
      `INSERT INTO uts.third_party_clients
         (client_id, client_name, redirect_uris, document, fetched_at, cache_expires_at)
       VALUES ($1, 'Multi', $2::text[], '{}', now(), now() + interval '1 hour')`,
      [multiClientId, [multiRedirect, 'https://multi.example.test/cb2']]
    );
    const multiConsent = await owner.query<{ id: string }>(
      `INSERT INTO uts.third_party_consents (account_id, client_id, scopes, gate_pass_id)
       VALUES ($1, $2, '{gateway:models.read}', $3) RETURNING id`,
      [accountId, multiClientId, await insertGatePass(owner, accountId, 'third_party_approve')]
    );
    const multiCode = token();
    await grants.issueCode({
      environment,
      codeHash: sha256(multiCode),
      client: { kind: 'third_party', clientId: multiClientId, consentId: multiConsent.rows[0].id },
      accountId,
      browserSessionId: null,
      redirectUri: multiRedirect,
      audiences: ['gateway'],
      scopes: ['gateway:models.read'],
      orgId: null,
      codeChallenge: challenge,
      authTime: new Date(),
      amr: ['oauth'],
    });
    expect(
      await grants.exchangeCode({
        environment,
        codeHash: sha256(multiCode),
        clientId: multiClientId,
        redirectUri: null,
        codeChallenge: challenge,
        binding: { kind: 'third_party' },
        grantId: randomUUID(),
        refreshTokenHash: sha256(token()),
        scopes: null,
        resources: null,
      })
    ).toEqual({ outcome: 'invalid_grant', feedEntries: [] });
  });

  it.each([
    [
      'another verifier',
      (input: ExchangeCodeInput) => ({
        ...input,
        codeChallenge: sha256(token()).toString('base64url'),
      }),
    ],
    [
      'another DPoP key',
      (input: ExchangeCodeInput) => ({
        ...input,
        binding: {
          kind: 'first_party' as const,
          proof: proofOf(randomBytes(32)),
          clientClass: 'desktop' as const,
          device,
        },
      }),
    ],
    ['another client', (input: ExchangeCodeInput) => ({ ...input, clientId: 'kilo-other' })],
    [
      'another redirect',
      (input: ExchangeCodeInput) => ({
        ...input,
        redirectUri: 'https://another.example.test/callback',
      }),
    ],
  ])('refuses a retry that comes with %s and leaves the grant active', async (_name, change) => {
    // A mismatched binding proves the caller never held the verifier or key the code was
    // issued to: whoever learned only the code string (a redirect URL in a log or a history)
    // must not revoke the victim's grant by replaying it wrong.
    const accountId = await insertAccount(owner);
    const first = await firstPartyGrant(accountId);
    const rowsBefore = (await auditRows(accountId)).length;
    const retry = change({
      ...first,
      binding: { kind: 'first_party', proof: proofOf(first.jkt), clientClass: 'desktop', device },
      refreshTokenHash: sha256(token()),
    });
    expect(await grants.exchangeCode(retry)).toEqual({
      outcome: 'invalid_grant',
      feedEntries: [],
    });
    const stored = await owner.query(
      'SELECT status, revoke_reason, token_hash FROM uts.refresh_grants WHERE id = $1',
      [first.grantId]
    );
    expect(stored.rows).toEqual([
      { status: 'active', revoke_reason: null, token_hash: first.refreshTokenHash },
    ]);
    const rows = await auditRows(accountId);
    expect(rows).toHaveLength(rowsBefore);
    expect(rows.map(row => row.type)).not.toContain('ai.kilo.uts.authorization_code.reused');
  });

  it('revokes the grant when the same request comes again after the code lifetime', async () => {
    const accountId = await insertAccount(owner);
    const first = await firstPartyGrant(accountId);
    await owner.query(
      `UPDATE uts.authorization_codes
       SET created_at = now() - interval '2 minutes', expires_at = now() - interval '1 minute',
           consumed_at = now() - interval '90 seconds'
       WHERE code_hash = $1`,
      [first.codeHash]
    );
    const retry = {
      ...first,
      binding: {
        kind: 'first_party' as const,
        proof: proofOf(first.jkt),
        clientClass: 'desktop' as const,
        device,
      },
      refreshTokenHash: sha256(token()),
    };
    expect(await grants.exchangeCode(retry)).toEqual({
      outcome: 'invalid_grant',
      feedEntries: [feedEntry('grant', first.grantId)],
      deniedAudited: true,
    });
    const stored = await owner.query('SELECT status FROM uts.refresh_grants WHERE id = $1', [
      first.grantId,
    ]);
    expect(stored.rows).toEqual([{ status: 'revoked' }]);
  });

  it('revokes a third-party family when the same exchange comes again', async () => {
    const accountId = await insertAccount(owner);
    const family = await thirdPartyFamily(accountId);
    // Same client, redirect URI and verifier inside the code lifetime: a third-party client has no
    // DPoP key, so the verifier alone does not show the same client instance.
    expect(
      await grants.exchangeCode({ ...family.exchange, refreshTokenHash: sha256(token()) })
    ).toEqual({
      outcome: 'invalid_grant',
      feedEntries: [feedEntry('third_party_family', family.familyId)],
      deniedAudited: true,
    });
    const stored = await owner.query(
      'SELECT status, revoke_reason FROM uts.third_party_grant_families WHERE id = $1',
      [family.familyId]
    );
    expect(stored.rows).toEqual([{ status: 'revoked', revoke_reason: 'reuse_detected' }]);
    const tokens = await owner.query(
      'SELECT token_hash FROM uts.third_party_refresh_tokens WHERE family_id = $1',
      [family.familyId]
    );
    expect(tokens.rows).toEqual([{ token_hash: sha256(family.refreshToken) }]);
    const rows = await auditRows(accountId);
    expect(rows.at(-1)).toMatchObject({
      type: 'ai.kilo.uts.authorization_code.reused',
      event: { data: { outcome: 'denied', attributes: { grantId: family.familyId } } },
    });
    expect(rows.map(row => row.event.data.attributes.rotation)).not.toContain('code_retry');
    expect(await refreshThirdParty(family.clientId, family.refreshToken).result).toEqual({
      outcome: 'invalid_grant',
      feedEntries: [],
    });
  });

  it('detects a reused org code and ends its grant even after the authority changed (B3-17)', async () => {
    const accountId = await insertAccount(owner);
    const orgId = randomUUID();
    authorityFixture.member(accountId, orgId, 'member');
    const jkt = randomBytes(32);
    const redirectUri = `https://${'b'.repeat(32)}.chromiumapp.org/kilo-account`;
    const code = token();
    const challenge = sha256(token()).toString('base64url');
    expect(
      await grants.issueCode({
        environment,
        codeHash: sha256(code),
        client: { kind: 'first_party', clientId: 'kilo-extension', dpopJkt: jkt },
        accountId,
        browserSessionId: null,
        redirectUri,
        extensionRedirectUris: [redirectUri],
        audiences: ['kilo-api'],
        scopes: [...KILO_EXTENSION_ORG_AGENT_SCOPES],
        orgId,
        codeChallenge: challenge,
        authTime: new Date(),
        amr: ['passkey'],
      })
    ).toMatchObject({ outcome: 'issued' });
    const exchange = (grantId: string) =>
      grants.exchangeCode({
        environment,
        codeHash: sha256(code),
        clientId: 'kilo-extension',
        redirectUri,
        codeChallenge: challenge,
        binding: { kind: 'first_party', proof: proofOf(jkt), clientClass: 'desktop', device },
        grantId,
        refreshTokenHash: sha256(token()),
        scopes: null,
        resources: null,
      });
    const grantId = randomUUID();
    expect(await exchange(grantId)).toMatchObject({ outcome: 'issued' });
    authorityFixture.removeMember(accountId, orgId);
    expect(await exchange(randomUUID())).toEqual({
      outcome: 'invalid_grant',
      feedEntries: [feedEntry('grant', grantId)],
      deniedAudited: true,
    });
    expect(
      (await owner.query('SELECT status FROM uts.refresh_grants WHERE id = $1', [grantId])).rows
    ).toEqual([{ status: 'revoked' }]);
    expect((await auditRows(accountId)).at(-1)?.type).toBe('ai.kilo.uts.authorization_code.reused');
  });

  it('creates no family under a client whose block commits during the exchange (B3-06)', async () => {
    const accountId = await insertAccount(owner);
    const fixture = await issueThirdPartyCode(accountId);
    const blocker = await db.connectAsOwner();
    const {
      rows: [{ pid }],
    } = await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    await blocker.query('BEGIN');
    await blocker.query(
      `UPDATE uts.third_party_clients SET status = 'blocked' WHERE client_id = $1`,
      [fixture.clientId]
    );
    let exchanged;
    try {
      exchanged = grants.exchangeCode(fixture.exchange);
      // The exchange's FOR SHARE on the client waits for the uncommitted block.
      await waitForLockWaiters(owner, pid, 1);
      await blocker.query('COMMIT');
    } finally {
      await blocker.end();
    }
    expect(await exchanged).toMatchObject({ outcome: 'invalid_grant' });
    expect(
      (
        await owner.query(
          `SELECT 1 FROM uts.third_party_grant_families WHERE client_id = $1 AND status = 'active'`,
          [fixture.clientId]
        )
      ).rowCount
    ).toBe(0);
  });

  it('carries the SSO organization of the approving browser session onto a third-party exchange (B3-32)', async () => {
    const accountId = await insertAccount(owner);
    const { clientId, consentId } = await thirdPartyConsent(accountId);
    const ssoOrganization = `org_${randomUUID()}`;
    const connection = `conn_${randomUUID()}`;
    const ssoAppOrganization = randomUUID();
    authorityFixture.connection(ssoAppOrganization, {
      workosConnectionId: connection,
      workosOrganizationId: ssoOrganization,
    });
    authorityFixture.domain(ssoAppOrganization, `${ssoAppOrganization.slice(0, 8)}.example.test`);
    const authTime = new Date();
    const session = await owner.query<{ id: string }>(
      `INSERT INTO uts.browser_sessions
         (account_id, token_hash, auth_time, amr, idle_expires_at, expires_at, sso_connection_id, sso_organization_id)
       VALUES ($1, $2, $3, '{sso}', now() + interval '1 day', now() + interval '2 days', $4, $5)
       RETURNING id`,
      [accountId, sha256(token()), authTime, connection, ssoOrganization]
    );
    const code = token();
    const challenge = sha256(token()).toString('base64url');
    expect(
      await grants.issueCode({
        environment,
        codeHash: sha256(code),
        client: { kind: 'third_party', clientId, consentId },
        accountId,
        browserSessionId: session.rows[0].id,
        redirectUri: 'https://client.example.com/callback',
        audiences: ['mcp'],
        scopes: ['mcp:tools.read'],
        orgId: null,
        codeChallenge: challenge,
        authTime,
        amr: ['sso'],
      })
    ).toEqual({ outcome: 'issued', orgRole: null });
    const familyId = randomUUID();
    const refreshToken = token();
    expect(
      await grants.exchangeCode({
        environment,
        codeHash: sha256(code),
        clientId,
        redirectUri: 'https://client.example.com/callback',
        codeChallenge: challenge,
        binding: { kind: 'third_party' },
        grantId: familyId,
        refreshTokenHash: sha256(refreshToken),
        scopes: null,
        resources: null,
      })
    ).toMatchObject({ outcome: 'issued', ssoOrganizationId: ssoOrganization });
    const stored = await owner.query<{ sso_organization_id: string | null }>(
      'SELECT sso_organization_id FROM uts.third_party_grant_families WHERE id = $1',
      [familyId]
    );
    expect(stored.rows).toEqual([{ sso_organization_id: ssoOrganization }]);
    // The browser session moving on does not move the family: rotation reads what approval stored.
    await owner.query('UPDATE uts.browser_sessions SET sso_organization_id = $2 WHERE id = $1', [
      session.rows[0].id,
      `org_${randomUUID()}`,
    ]);
    const rotated = refreshThirdParty(clientId, refreshToken);
    expect(await rotated.result).toMatchObject({
      outcome: 'issued',
      familyId,
      ssoOrganizationId: ssoOrganization,
    });
    expect(
      await sqlStateOf(() =>
        app.query(
          `UPDATE uts.third_party_grant_families SET sso_organization_id = 'org_other' WHERE id = $1`,
          [familyId]
        )
      )
    ).toBe('42501');
  });

  it('B3-32: binds an org-bound third-party family sso_organization_id to the code selected proof even if the browser session switches SSO org before exchange', async () => {
    const accountId = await insertAccount(owner);
    const orgId = randomUUID();
    const connectionId = `conn_${randomUUID()}`;
    const ssoOrganization = `org_${randomUUID()}`;
    const switchedOrg = `org_${randomUUID()}`;
    authorityFixture.member(accountId, orgId, 'member');
    authorityFixture.policy(orgId, 'required');
    authorityFixture.connection(orgId, {
      workosConnectionId: connectionId,
      workosOrganizationId: ssoOrganization,
    });
    const proof = authorityFixture.connectionOf(orgId);
    const { clientId, consentId } = await thirdPartyConsent(accountId, '{kilo-api:profile.read}');
    await owner.query('UPDATE uts.third_party_consents SET org_id = $2 WHERE id = $1', [
      consentId,
      orgId,
    ]);
    const authTime = new Date();
    const session = await owner.query<{ id: string }>(
      `INSERT INTO uts.browser_sessions
         (account_id, token_hash, auth_time, amr, idle_expires_at, expires_at, sso_connection_id, sso_organization_id, selected_sso_activation)
       VALUES ($1, $2, $3, '{sso}', now() + interval '1 day', now() + interval '2 days', $4, $5, $6)
       RETURNING id`,
      [
        accountId,
        sha256(token()),
        authTime,
        proof.workosConnectionId,
        proof.workosOrganizationId,
        proof.selectedSsoActivation,
      ]
    );
    const code = token();
    const challenge = sha256(token()).toString('base64url');
    expect(
      await grants.issueCode({
        environment,
        codeHash: sha256(code),
        client: { kind: 'third_party', clientId, consentId },
        accountId,
        browserSessionId: session.rows[0].id,
        redirectUri: 'https://client.example.com/callback',
        audiences: ['kilo-api'],
        scopes: ['kilo-api:profile.read'],
        orgId,
        codeChallenge: challenge,
        authTime,
        amr: ['sso'],
      })
    ).toEqual({ outcome: 'issued', orgRole: 'member' });
    // Browser session switches to another SSO org before the code is exchanged.
    await owner.query('UPDATE uts.browser_sessions SET sso_organization_id = $2 WHERE id = $1', [
      session.rows[0].id,
      switchedOrg,
    ]);
    const familyId = randomUUID();
    const refreshToken = token();
    const exchanged = await grants.exchangeCode({
      environment,
      codeHash: sha256(code),
      clientId,
      redirectUri: 'https://client.example.com/callback',
      codeChallenge: challenge,
      binding: { kind: 'third_party' },
      grantId: familyId,
      refreshTokenHash: sha256(refreshToken),
      scopes: null,
      resources: null,
    });
    expect(exchanged).toMatchObject({ outcome: 'issued', ssoOrganizationId: ssoOrganization });
    const stored = await owner.query<{ sso_organization_id: string | null }>(
      'SELECT sso_organization_id FROM uts.third_party_grant_families WHERE id = $1',
      [familyId]
    );
    expect(stored.rows).toEqual([{ sso_organization_id: ssoOrganization }]);
  });

  it('B3-C6: binds a cross-organization family to the browser session SSO organization without a selected proof', async () => {
    const accountId = await insertAccount(owner);
    const orgId = randomUUID();
    const ssoOrganization = `org_${randomUUID()}`;
    const connection = `conn_${randomUUID()}`;
    const ssoAppOrganization = randomUUID();
    authorityFixture.member(accountId, orgId, 'member');
    authorityFixture.policy(orgId, 'off');
    authorityFixture.connection(ssoAppOrganization, {
      workosConnectionId: connection,
      workosOrganizationId: ssoOrganization,
    });
    authorityFixture.domain(ssoAppOrganization, `${ssoAppOrganization.slice(0, 8)}.example.test`);
    const { clientId, consentId } = await thirdPartyConsent(accountId, '{kilo-api:profile.read}');
    await owner.query('UPDATE uts.third_party_consents SET org_id = $2 WHERE id = $1', [
      consentId,
      orgId,
    ]);
    const authTime = new Date();
    const session = await owner.query<{ id: string }>(
      `INSERT INTO uts.browser_sessions
         (account_id, token_hash, auth_time, amr, idle_expires_at, expires_at, sso_connection_id, sso_organization_id)
       VALUES ($1, $2, $3, '{sso}', now() + interval '1 day', now() + interval '2 days', $4, $5)
       RETURNING id`,
      [accountId, sha256(token()), authTime, connection, ssoOrganization]
    );
    const code = token();
    const challenge = sha256(token()).toString('base64url');
    expect(
      await grants.issueCode({
        environment,
        codeHash: sha256(code),
        client: { kind: 'third_party', clientId, consentId },
        accountId,
        browserSessionId: session.rows[0].id,
        redirectUri: 'https://client.example.com/callback',
        audiences: ['kilo-api'],
        scopes: ['kilo-api:profile.read'],
        orgId,
        codeChallenge: challenge,
        authTime,
        amr: ['sso'],
      })
    ).toEqual({ outcome: 'issued', orgRole: 'member' });
    // Legacy codes carry no selected proof; the exchange still stamps the browser session's
    // SSO organization onto the family.
    await owner.query(
      `UPDATE uts.authorization_codes
          SET selected_sso_connection = NULL, selected_sso_organization = NULL,
              selected_sso_activation = NULL
        WHERE code_hash = $1`,
      [sha256(code)]
    );
    const familyId = randomUUID();
    const exchanged = await grants.exchangeCode({
      environment,
      codeHash: sha256(code),
      clientId,
      redirectUri: 'https://client.example.com/callback',
      codeChallenge: challenge,
      binding: { kind: 'third_party' },
      grantId: familyId,
      refreshTokenHash: sha256(token()),
      scopes: null,
      resources: null,
    });
    expect(exchanged).toMatchObject({
      outcome: 'issued',
      orgId,
      ssoOrganizationId: ssoOrganization,
    });
    expect(
      (
        await owner.query<{ sso_organization_id: string | null }>(
          'SELECT sso_organization_id FROM uts.third_party_grant_families WHERE id = $1',
          [familyId]
        )
      ).rows
    ).toEqual([{ sso_organization_id: ssoOrganization }]);
  });

  it('B3-32: keeps a family without a stored SSO organization at null through rotation', async () => {
    const accountId = await insertAccount(owner);
    const { clientId, familyId, refreshToken } = await thirdPartyFamily(accountId);
    const stored = await owner.query<{ sso_organization_id: string | null }>(
      'SELECT sso_organization_id FROM uts.third_party_grant_families WHERE id = $1',
      [familyId]
    );
    expect(stored.rows).toEqual([{ sso_organization_id: null }]);
    const rotated = refreshThirdParty(clientId, refreshToken);
    const result = await rotated.result;
    expect(result).toMatchObject({ outcome: 'issued', familyId, ssoOrganizationId: null });
  });

  it('creates a third-party family whose id is the grant id, with its first token', async () => {
    const accountId = await insertAccount(owner);
    const { familyId, refreshToken } = await thirdPartyFamily(accountId);
    const stored = await owner.query(
      `SELECT family.expires_at - family.created_at AS lifetime,
              token.idle_expires_at - token.issued_at AS idle
       FROM uts.third_party_grant_families AS family
       JOIN uts.third_party_refresh_tokens AS token ON token.family_id = family.id
       WHERE family.id = $1 AND token.token_hash = $2`,
      [familyId, sha256(refreshToken)]
    );
    expect(stored.rows).toEqual([{ lifetime: { days: 90 }, idle: { days: 30 } }]);
  });
});

describe('first-party refresh', () => {
  const refresh = (grant: GrantFixture, overrides: Partial<FirstPartyRefreshInput> = {}) =>
    grants.refreshFirstParty({
      environment,
      tokenHash: sha256(grant.refreshToken),
      grantId: grant.grantId,
      clientId: 'kilo-cli',
      proof: proofOf(grant.jkt),
      scopes: null,
      resources: null,
      ...overrides,
    });

  it('refuses an unknown refresh token as invalid_grant', async () => {
    await insertAccount(owner);
    expect(
      await grants.refreshFirstParty({
        environment,
        tokenHash: sha256(token()),
        grantId: randomUUID(),
        clientId: 'kilo-cli',
        proof: proofOf(randomBytes(32)),
        scopes: null,
        resources: null,
      })
    ).toEqual({ outcome: 'invalid_grant' });
  });

  it('requires current target SSO for CLI organization permission-policy codes and grants', async () => {
    const accountId = await insertAccount(owner);
    const orgId = randomUUID();
    const connection = `conn_${randomUUID()}`;
    const workosOrg = `org_${randomUUID()}`;
    const browserSessionId = randomUUID();
    const authTime = new Date();
    const scopes = [KILO_API_UTS_SCOPES.permissionPolicyRead];
    const amr = ['sso'] as const;
    authorityFixture.member(accountId, orgId, 'member');
    authorityFixture.policy(orgId, 'required');
    authorityFixture.connection(orgId, {
      workosConnectionId: connection,
      workosOrganizationId: workosOrg,
    });
    authorityFixture.domain(orgId, `${randomUUID()}.example.org`);
    await owner.query(
      `INSERT INTO uts.browser_sessions (id, account_id, token_hash, auth_time, amr, idle_expires_at, expires_at) VALUES ($1, $2, $3, $4, '{sso}', now() + interval '1 day', now() + interval '2 days')`,
      [browserSessionId, accountId, randomBytes(32), authTime]
    );
    expect(
      await grants.issueCode({
        environment,
        codeHash: randomBytes(32),
        client: { kind: 'first_party', clientId: 'kilo-cli', dpopJkt: randomBytes(32) },
        accountId,
        browserSessionId,
        redirectUri: 'http://127.0.0.1:4100/callback',
        audiences: ['kilo-api'],
        scopes,
        orgId,
        codeChallenge: token(),
        authTime,
        amr,
      })
    ).toEqual({ outcome: 'access_denied' });
    const proof = authorityFixture.connectionOf(orgId);
    await owner.query(
      `UPDATE uts.browser_sessions SET sso_connection_id = $2, sso_organization_id = $3,
         selected_sso_activation = $4 WHERE id = $1`,
      [
        browserSessionId,
        proof.workosConnectionId,
        proof.workosOrganizationId,
        proof.selectedSsoActivation,
      ]
    );
    const issue = () =>
      issueFirstPartyCode(accountId, { browserSessionId, orgId, authTime, amr }, scopes);
    const code = await issue();
    const pending = await issue();
    const exchanged = exchangeInput(code);
    expect(await grants.exchangeCode(exchanged)).toMatchObject({ outcome: 'issued', orgId });
    const grant = {
      grantId: exchanged.grantId,
      jkt: code.jkt,
      refreshToken: exchanged.refreshToken,
    };
    expect(await refresh(grant)).toMatchObject({ outcome: 'issued', orgId, scopes });
    authorityFixture.organizationAuthority(orgId, `org_${randomUUID()}`);
    expect(await grants.exchangeCode(exchangeInput(pending))).toMatchObject({
      outcome: 'invalid_grant',
    });
    expect(await refresh(grant)).toEqual({ outcome: 'invalid_grant' });
  });

  it('refuses a CLI permission-policy grant once the organization serves a second connection', async () => {
    const accountId = await insertAccount(owner);
    const orgId = randomUUID();
    const connection = `conn_${randomUUID()}`;
    const workosOrg = `org_${randomUUID()}`;
    const domain = `${randomUUID().slice(0, 8)}.example.org`;
    const browserSessionId = randomUUID();
    const authTime = new Date();
    const scopes = [KILO_API_UTS_SCOPES.permissionPolicyRead];
    authorityFixture.member(accountId, orgId, 'member');
    authorityFixture.connection(orgId, {
      workosConnectionId: connection,
      workosOrganizationId: workosOrg,
    });
    // The issue path reads the same required policy through the mirror port, so the code records
    // the browser session's proof; the exchange then re-checks it against the live authority.
    authorityFixture.policy(orgId, 'required');
    authorityFixture.domain(orgId, domain);
    await owner.query(
      `INSERT INTO uts.browser_sessions (id, account_id, token_hash, auth_time, amr, idle_expires_at, expires_at)
       VALUES ($1, $2, $3, $4, '{sso}', now() + interval '1 day', now() + interval '2 days')`,
      [browserSessionId, accountId, randomBytes(32), authTime]
    );
    const secondProof = authorityFixture.connectionOf(orgId);
    await owner.query(
      `UPDATE uts.browser_sessions SET sso_connection_id = $2,
         sso_organization_id = $3, selected_sso_activation = $4
       WHERE id = $1`,
      [
        browserSessionId,
        secondProof.workosConnectionId,
        secondProof.workosOrganizationId,
        secondProof.selectedSsoActivation,
      ]
    );
    // The live authority an organization with two connections answers: both serve its policy.
    const connections = [connection];
    const ports: AuthorityPorts = {
      orgs: async () =>
        ({
          outcome: 'ok',
          organizations: [{ id: orgId, name: 'Acme', role: 'member', ssoEnforcement: 'required' }],
        }) satisfies UtsOrgsListResponse,
      sso: async () =>
        ({
          outcome: 'ok',
          appOrganizationId: orgId,
          orgName: 'Acme',
          workosOrganizationId: workosOrg,
          workosConnectionIds: connections,
          workosConnectionId: connections[0],
          verifiedDomains: [domain],
          enforcement: 'required',
        }) satisfies UtsSsoResolveResponse,
    };
    const cliGrants = identityStoreGrants(new IdentityStore(app), ports);
    const code = await issueFirstPartyCode(
      accountId,
      { browserSessionId, orgId, authTime, amr: ['sso'] },
      scopes
    );
    const exchanged = exchangeInput(code);
    expect(await cliGrants.exchangeCode(exchanged)).toMatchObject({ outcome: 'issued', orgId });
    const grant = {
      grantId: exchanged.grantId,
      jkt: code.jkt,
      refreshToken: exchanged.refreshToken,
    };
    const refresh = () =>
      cliGrants.refreshFirstParty({
        environment,
        tokenHash: sha256(grant.refreshToken),
        grantId: grant.grantId,
        clientId: 'kilo-cli',
        proof: proofOf(grant.jkt),
        scopes: null,
        resources: null,
      });
    expect(await refresh()).toMatchObject({ outcome: 'issued', orgId });
    connections.push(`conn_${randomUUID()}`);
    // The grant was issued for one connection; a second one makes the authority ambiguous, so the
    // stored proof that still names a live connection is not enough.
    expect(await refresh()).toEqual({ outcome: 'invalid_grant' });
    expect(
      await cliGrants.introspect({
        tokenHash: sha256(grant.refreshToken),
        clientId: 'kilo-cli',
        proof: proofOf(grant.jkt),
      })
    ).toEqual({ outcome: 'inactive' });
  });

  it('fences an organization-bound refresh on a prepared credential-removal hold', async () => {
    const accountId = await insertAccount(owner);
    const orgId = randomUUID();
    const connection = `conn_${randomUUID()}`;
    const workosOrg = `org_${randomUUID()}`;
    const domain = `${randomUUID().slice(0, 8)}.example.org`;
    authorityFixture.member(accountId, orgId, 'member');
    authorityFixture.connection(orgId, {
      workosConnectionId: connection,
      workosOrganizationId: workosOrg,
    });
    authorityFixture.domain(orgId, domain);
    authorityFixture.policy(orgId, 'required');
    const device = await owner.query<{ id: string }>(
      `INSERT INTO uts.device_sessions (account_id, client_class, device_label, platform, auth_time, amr)
       VALUES ($1, 'desktop', 'hold fence', 'linux', now(), '{passkey}') RETURNING id`,
      [accountId]
    );
    const grantId = randomUUID();
    const refreshToken = randomBytes(32);
    const jkt = randomBytes(32);
    await owner.query(
      `INSERT INTO uts.refresh_grants (id, account_id, device_session_id, client_id, client_class,
         token_hash, dpop_jkt, allowed_scopes, org_id, idle_expires_at, expires_at,
         selected_sso_connection, selected_sso_organization, selected_sso_activation)
       VALUES ($1, $2, $3, 'kilo-cli', 'desktop', $4, $5, array['kilo-api:profile.read']::text[], $6,
         now() + interval '1 hour', now() + interval '30 days', $7, $8, gen_random_uuid())`,
      [grantId, accountId, device.rows[0].id, refreshToken, jkt, orgId, connection, workosOrg]
    );
    const refresh = () =>
      grants.refreshFirstParty({
        environment,
        tokenHash: refreshToken,
        grantId,
        clientId: 'kilo-cli',
        proof: proofOf(jkt),
        scopes: null,
        resources: null,
      });
    expect(await refresh()).toMatchObject({ outcome: 'issued', orgId });
    // A prepared credential removal holds the subject's user stream: nothing it holds is current.
    await owner.query(
      `INSERT INTO uts.authority_holds (intent_id, subject, predecessor_version, last_version,
         batch_digest, state)
       VALUES ($1, $2, 0, 1, decode(repeat('02', 32), 'hex'), 'prepared')`,
      [randomUUID(), accountId]
    );
    expect(await refresh()).toEqual({ outcome: 'invalid_grant' });
  });

  it('answers a retryable 503 while a prepared hold masks an active account, and refuses once blocked', async () => {
    const accountId = await insertAccount(owner);
    const device = await owner.query<{ id: string }>(
      `INSERT INTO uts.device_sessions (account_id, client_class, device_label, platform, auth_time, amr)
       VALUES ($1, 'desktop', 'hold retry', 'linux', now(), '{passkey}') RETURNING id`,
      [accountId]
    );
    const grantId = randomUUID();
    const refreshToken = randomBytes(32);
    const jkt = randomBytes(32);
    await owner.query(
      `INSERT INTO uts.refresh_grants (id, account_id, device_session_id, client_id, client_class,
         token_hash, dpop_jkt, allowed_scopes, idle_expires_at, expires_at)
       VALUES ($1, $2, $3, 'kilo-cli', 'desktop', $4, $5, array['kilo-api:profile.read']::text[],
         now() + interval '1 hour', now() + interval '30 days')`,
      [grantId, accountId, device.rows[0].id, refreshToken, jkt]
    );
    const refresh = () =>
      grants.refreshFirstParty({
        environment,
        tokenHash: refreshToken,
        grantId,
        clientId: 'kilo-cli',
        proof: proofOf(jkt),
        scopes: null,
        resources: null,
      });
    const introspect = () =>
      grants.introspect({ tokenHash: refreshToken, clientId: 'kilo-cli', proof: proofOf(jkt) });
    expect(await refresh()).toMatchObject({ outcome: 'issued' });
    // A prepared removal masks an otherwise active account for the length of the hold.
    await owner.query(
      `UPDATE uts.accounts SET status = 'blocked', blocked_at = now() WHERE id = $1`,
      [accountId]
    );
    await owner.query(
      `INSERT INTO uts.authority_holds (intent_id, subject, predecessor_version, last_version,
         batch_digest, state, saved_status)
       VALUES ($1, $2, 0, 1, decode(repeat('02', 32), 'hex'), 'prepared', 'active')`,
      [randomUUID(), accountId]
    );
    expect(await refresh()).toEqual({ outcome: 'temporarily_unavailable' });
    expect(await introspect()).toEqual({ outcome: 'temporarily_unavailable' });
    // A hold that began on an account blocked already keeps the terminal answer.
    await owner.query(
      `UPDATE uts.authority_holds SET saved_status = 'blocked' WHERE subject = $1`,
      [accountId]
    );
    expect(await refresh()).toEqual({ outcome: 'invalid_grant' });
    expect(await introspect()).toEqual({ outcome: 'inactive' });
  });

  it('keeps a revoked grant and a wrong proof terminal under a prepared hold, and a live one retryable', async () => {
    const accountId = await insertAccount(owner);
    const grant = await firstPartyGrant(accountId);
    // The hold masks an otherwise active account for the length of a credential removal.
    await owner.query(
      `UPDATE uts.accounts SET status = 'blocked', blocked_at = now() WHERE id = $1`,
      [accountId]
    );
    await owner.query(
      `INSERT INTO uts.authority_holds (intent_id, subject, predecessor_version, last_version,
         batch_digest, state, saved_status)
       VALUES ($1, $2, 0, 1, decode(repeat('02', 32), 'hex'), 'prepared', 'active')`,
      [randomUUID(), accountId]
    );
    const refresh = (overrides: Partial<FirstPartyRefreshInput> = {}) =>
      grants.refreshFirstParty({
        environment,
        tokenHash: sha256(grant.refreshToken),
        grantId: grant.grantId,
        clientId: 'kilo-cli',
        proof: proofOf(grant.jkt),
        scopes: null,
        resources: null,
        ...overrides,
      });
    const introspect = (proof = proofOf(grant.jkt)) =>
      grants.introspect({ tokenHash: sha256(grant.refreshToken), clientId: 'kilo-cli', proof });
    // A live grant behind the same snapshot is retryable, never terminal.
    expect(await refresh()).toEqual({ outcome: 'temporarily_unavailable' });
    expect(await introspect()).toEqual({ outcome: 'temporarily_unavailable' });
    // A wrong key is a denial, not a hold answer, and is still audited.
    expect(await refresh({ proof: proofOf(randomBytes(32)) })).toEqual({
      outcome: 'dpop_mismatch',
    });
    expect(await introspect(proofOf(randomBytes(32)))).toEqual({ outcome: 'inactive' });
    const denied = (await auditRows(accountId)).filter(
      row => row.type === 'ai.kilo.uts.token.denied'
    );
    expect(denied.at(-1)).toMatchObject({
      event: { data: { outcome: 'denied', outcomeDetail: 'dpop key mismatch' } },
    });
    // A revoked grant stays terminal despite the same hold: the hold never revives it.
    // `refresh_grants_status_shape` requires both columns with the revoked status.
    await owner.query(
      `UPDATE uts.refresh_grants
         SET status = 'revoked', revoked_at = now(), revoke_reason = 'user_revoke'
       WHERE id = $1`,
      [grant.grantId]
    );
    expect(await refresh()).toEqual({ outcome: 'invalid_grant' });
    expect(await introspect()).toEqual({ outcome: 'inactive' });
  });

  it('answers retryable while a hold transaction holds the subject lock, and issues once it commits', async () => {
    const accountId = await insertAccount(owner);
    const grant = await firstPartyGrant(accountId);
    const blocker = await db.connectAsOwner();
    const refresh = () =>
      grants.refreshFirstParty({
        environment,
        tokenHash: sha256(grant.refreshToken),
        grantId: grant.grantId,
        clientId: 'kilo-cli',
        proof: proofOf(grant.jkt),
        scopes: null,
        resources: null,
      });
    // A credential removal holds the subject's user stream for its whole transaction; the
    // non-blocking shared lock is what tells a refresh the hold is still open.
    await blocker.query('BEGIN');
    try {
      await blocker.query(
        `SELECT pg_advisory_xact_lock(hashtextextended('uts.subject:' || $1::text, 0))`,
        [accountId]
      );
      expect(await refresh()).toEqual({ outcome: 'temporarily_unavailable' });
      await blocker.query('COMMIT');
    } finally {
      await blocker.end();
    }
    // The same token answers issued once the hold transaction ends.
    expect(await refresh()).toMatchObject({ outcome: 'issued' });
  });

  it('reads a personal grant under its row lock, so a concurrent revocation cannot be outrun', async () => {
    const accountId = await insertAccount(owner);
    const grant = await firstPartyGrant(accountId);
    const refresh = () =>
      grants.refreshFirstParty({
        environment,
        tokenHash: sha256(grant.refreshToken),
        grantId: grant.grantId,
        clientId: 'kilo-cli',
        proof: proofOf(grant.jkt),
        scopes: null,
        resources: null,
      });
    const blocker = await db.connectAsOwner();
    await blocker.query('BEGIN');
    try {
      // A revocation in flight holds the grant row; a personal refresh (no organization
      // authority) must meet that lock, not mint from the pre-revocation snapshot.
      await blocker.query(
        `UPDATE uts.refresh_grants SET status = 'revoked', revoked_at = now(), revoke_reason = 'admin_revoke' WHERE id = $1`,
        [grant.grantId]
      );
      await expect(refresh()).rejects.toMatchObject({
        failure: 'retryable',
        sqlState: '55P03',
      });
      await blocker.query('COMMIT');
    } finally {
      await blocker.end();
    }
    // Once the revocation commits, the same token is terminally refused.
    expect(await refresh()).toEqual({ outcome: 'invalid_grant' });
  });

  it('locks the grant on a code retry, so a revocation committing first refuses the retry', async () => {
    const accountId = await insertAccount(owner);
    const first = await firstPartyGrant(accountId);
    const blocker = await db.connectAsOwner();
    const {
      rows: [{ pid }],
    } = await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    await blocker.query('BEGIN');
    let retried: Promise<ExchangeResult> | undefined;
    try {
      await blocker.query(
        `UPDATE uts.refresh_grants SET status = 'revoked', revoked_at = now(), revoke_reason = 'admin_revoke' WHERE id = $1`,
        [first.grantId]
      );
      retried = grants.exchangeCode({
        ...first,
        binding: {
          kind: 'first_party',
          proof: proofOf(first.jkt),
          clientClass: 'desktop',
          device,
        },
      });
      // The retry's grant lock waits for the uncommitted revocation.
      await waitForLockWaiters(owner, pid, 1);
      await blocker.query('COMMIT');
    } finally {
      await blocker.end();
    }
    if (retried === undefined) throw new Error('the retry never started');
    expect(await retried).toEqual({ outcome: 'invalid_grant', feedEntries: [] });
  });

  it.each([true, false])('drops retired refresh scopes (profile: %s)', async keepProfile => {
    const accountId = await insertAccount(owner);
    const grantId = randomUUID();
    const refreshToken = firstPartyRefreshToken(grantId, token());
    const key = await generateKeyPair('EdDSA', { extractable: true });
    const jwk = await exportJWK(key.publicKey);
    const jkt = Buffer.from(await calculateJwkThumbprint(jwk), 'base64url');
    const scopes = keepProfile
      ? [KILO_API_PROFILE_READ_SCOPE, 'uts:probe.read']
      : ['uts:probe.read'];
    const code = await issueFirstPartyCode(
      accountId,
      { client: { kind: 'first_party', clientId: 'kilo-cli', dpopJkt: jkt } },
      scopes
    );
    const seeded = await grants.exchangeCode(
      exchangeInput({ ...code, jkt }, { grantId, refreshTokenHash: sha256(refreshToken) })
    );
    expect(seeded).toMatchObject({ outcome: 'issued', scopes });

    const endpoint = `${UTS_ENDPOINTS.development.issuer}/token`;
    const proof = await new SignJWT({ jti: randomUUID(), htm: 'POST', htu: endpoint })
      .setIssuedAt()
      .setProtectedHeader({ alg: 'EdDSA', typ: 'dpop+jwt', jwk })
      .sign(key.privateKey);
    const signingKey = await generateKeyPair('EdDSA');
    const deps: TokenDeps = {
      config: {
        environment,
        endpoints: UTS_ENDPOINTS.development,
        jurisdiction: 'none',
        relyingParty: { rpId: 'localhost', origins: ['http://localhost'] },
        managerBaseUrl: null,
        loginRotation: { status: 'off' },
      },
      grants: work => work(grants),
      refusals: {
        write: async () => undefined,
        background: () => undefined,
        windows: new Map(),
        now: Date.now,
      },
      scopes: utsScopeEntry,
      sign: async (_grant, claims) => ({
        status: 'signed',
        tokens: await Promise.all(
          claims.map(claim =>
            new SignJWT(claim)
              .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt' })
              .sign(signingKey.privateKey)
          )
        ),
      }),
      publish: async () => 'published',
      deviceCodeGrant: async () => ({ status: 'off' }),
      webClient: async () => null,
      exchange: null,
      homeWidgetGrant: async () => {
        throw new Error('unexpected home-widget exchange');
      },
      attestation: async () => ({ kind: 'unavailable' }),
    };
    const response = await handleToken(
      new Request(endpoint, {
        method: 'POST',
        headers: { DPoP: proof },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: refreshToken,
          client_id: 'kilo-cli',
        }),
      }),
      deps
    );
    if (!keepProfile) {
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: 'invalid_scope' });
      return;
    }
    expect(response.status).toBe(200);
    const body = TokenResponseSchema.parse(await response.json());
    expect(body.scope).toBe(KILO_API_PROFILE_READ_SCOPE);
    expect(body.issued_tokens.map(issued => issued.scope)).toEqual([KILO_API_PROFILE_READ_SCOPE]);
    const { payload } = await jwtVerify(body.access_token, signingKey.publicKey, {
      audience: 'kilo-api',
    });
    expect(payload).toMatchObject({
      scope: KILO_API_PROFILE_READ_SCOPE,
      sub: accountId,
      sid: grantId,
    });
    const audit = z.object({ scopes: z.array(z.string()), tokenRefs: z.array(z.string()) });
    const issued = audit.parse((await auditRows(accountId)).at(-1)?.event.data.attributes);
    expect(payload.jti).toBe(issued.tokenRefs[issued.scopes.indexOf(KILO_API_PROFILE_READ_SCOPE)]);
  });

  it('records the proof jti under the proof key and refuses it a second time', async () => {
    const accountId = await insertAccount(owner);
    const grant = await firstPartyGrant(accountId);
    const time = await owner.query<{ iat: number }>(
      'SELECT floor(extract(epoch FROM now()))::int + 45 AS iat'
    );
    const proof = { ...proofOf(grant.jkt), iat: time.rows[0].iat };
    expect((await refresh(grant, { proof })).outcome).toBe('issued');
    const before = (await auditRows(accountId)).length;
    expect(await refresh(grant, { proof })).toEqual({ outcome: 'dpop_replay' });
    expect(await auditRows(accountId)).toHaveLength(before);
    const stored = await owner.query<{ expiry: number }>(
      `SELECT extract(epoch FROM expires_at)::int AS expiry FROM uts.dpop_proofs
       WHERE jkt = $1 AND jti = $2`,
      [grant.jkt, proof.jti]
    );
    expect(stored.rows).toEqual([{ expiry: proof.iat + 121 }]);
    // The same jti under another key is another proof.
    const other = await firstPartyGrant(accountId);
    const sameJti = await refresh(other, { proof: { ...proof, jkt: other.jkt } });
    expect(sameJti.outcome).toBe('issued');
  });

  it('refuses a proof accepted for one grant of a device key at another grant of that key', async () => {
    const accountId = await insertAccount(owner);
    const first = await firstPartyGrant(accountId);
    // A second sign-in on the same device: its code and grant bind the same key.
    const fixture = await issueFirstPartyCode(accountId, {
      client: { kind: 'first_party', clientId: 'kilo-cli', dpopJkt: first.jkt },
    });
    const second = exchangeInput({ ...fixture, jkt: first.jkt });
    expect((await grants.exchangeCode(second)).outcome).toBe('issued');
    const proof = proofOf(first.jkt);
    expect((await refresh(first, { proof })).outcome).toBe('issued');
    expect(await refresh({ ...second, jkt: first.jkt }, { proof })).toEqual({
      outcome: 'dpop_replay',
    });
    expect((await refresh({ ...second, jkt: first.jkt })).outcome).toBe('issued');
  });

  it('records no jti for a proof of another key', async () => {
    const accountId = await insertAccount(owner);
    const grant = await firstPartyGrant(accountId);
    const stolen = proofOf(randomBytes(32));
    expect(await refresh(grant, { proof: stolen })).toEqual({ outcome: 'dpop_mismatch' });
    const stored = await owner.query('SELECT 1 FROM uts.dpop_proofs WHERE jti = $1', [stolen.jti]);
    expect(stored.rows).toEqual([]);
  });

  it('mints one token per granted scope and audits each jti', async () => {
    const accountId = await insertAccount(owner);
    const grant = await firstPartyGrant(accountId);
    const result = await refresh(grant, { scopes: ['gateway:models.read'] });
    if (result.outcome !== 'issued') throw new Error(result.outcome);
    expect(result.scopes).toEqual(['gateway:models.read']);
    const rows = await auditRows(accountId);
    expect(rows.at(-1)).toMatchObject({
      type: 'ai.kilo.uts.token.issued',
      event: {
        data: {
          classUid: OCSF_CLASS.apiActivity,
          attributes: {
            grantType: 'refresh_token',
            grantId: grant.grantId,
            tokenRefs: result.tokenIds,
          },
        },
      },
    });
    expect(await eventsText(accountId)).not.toContain(grant.refreshToken);
  });

  it('moves last use and the idle window at most once per hour', async () => {
    const accountId = await insertAccount(owner);
    const grant = await firstPartyGrant(accountId);
    const lastUse = async () =>
      (
        await owner.query<{ last_used_at: Date }>(
          'SELECT last_used_at FROM uts.refresh_grants WHERE id = $1',
          [grant.grantId]
        )
      ).rows[0].last_used_at.getTime();
    const created = await lastUse();
    await refresh(grant);
    expect(await lastUse()).toBe(created);

    await owner.query(
      `UPDATE uts.refresh_grants
       SET last_used_at = now() - interval '2 hours', idle_expires_at = now() + interval '29 days'
       WHERE id = $1`,
      [grant.grantId]
    );
    const before = await lastUse();
    await refresh(grant);
    const moved = await lastUse();
    expect(moved).toBeGreaterThan(before);
    await refresh(grant);
    expect(await lastUse()).toBe(moved);
  });

  it('refuses another DPoP key and writes at most one denied audit row per grant per minute', async () => {
    const accountId = await insertAccount(owner);
    const grant = await firstPartyGrant(accountId);
    const stolen = () => refresh(grant, { proof: proofOf(randomBytes(32)) });
    const deniedRows = async () =>
      (await auditRows(accountId)).filter(row => row.type === 'ai.kilo.uts.token.denied');
    expect(await stolen()).toEqual({ outcome: 'dpop_mismatch' });
    expect((await deniedRows()).at(-1)).toMatchObject({
      event: { data: { outcome: 'denied', outcomeDetail: 'dpop key mismatch' } },
    });
    expect(await stolen()).toEqual({ outcome: 'dpop_mismatch' });
    expect(await stolen()).toEqual({ outcome: 'dpop_mismatch' });
    expect(await deniedRows()).toHaveLength(1);
    await owner.query(
      `UPDATE uts.refresh_grants SET denied_audited_at = now() - interval '61 seconds' WHERE id = $1`,
      [grant.grantId]
    );
    expect(await stolen()).toEqual({ outcome: 'dpop_mismatch' });
    expect(await deniedRows()).toHaveLength(2);
  });

  it.each([
    ['another grant id', { grantId: randomUUID() }],
    ['another client', { clientId: 'kilo-other' }],
    ['a scope outside the grant', { scopes: ['gateway:chat.write'] }],
  ])('refuses %s', async (_name, overrides) => {
    const accountId = await insertAccount(owner);
    const grant = await firstPartyGrant(accountId);
    const result = await refresh(grant, overrides);
    expect(['invalid_grant', 'invalid_scope']).toContain(result.outcome);
  });

  it('refuses a revoked grant, a blocked account, an idle-expired grant and a lost membership', async () => {
    const revoked = await firstPartyGrant(await insertAccount(owner));
    await owner.query(
      `UPDATE uts.refresh_grants SET status = 'revoked', revoked_at = now(), revoke_reason = 'admin_revoke' WHERE id = $1`,
      [revoked.grantId]
    );
    expect(await refresh(revoked)).toEqual({ outcome: 'invalid_grant' });

    const blockedAccount = await insertAccount(owner);
    const blocked = await firstPartyGrant(blockedAccount);
    await owner.query(
      `UPDATE uts.accounts SET status = 'blocked', blocked_at = now() WHERE id = $1`,
      [blockedAccount]
    );
    expect(await refresh(blocked)).toEqual({ outcome: 'invalid_grant' });

    const idle = await firstPartyGrant(await insertAccount(owner));
    await owner.query(
      `UPDATE uts.refresh_grants SET idle_expires_at = now() - interval '1 second' WHERE id = $1`,
      [idle.grantId]
    );
    expect(await refresh(idle)).toEqual({ outcome: 'invalid_grant' });

    const memberId = await insertAccount(owner);
    const orgId = randomUUID();
    authorityFixture.member(memberId, orgId, 'member');
    const fixture = await issueFirstPartyCode(memberId, { orgId });
    const input = exchangeInput(fixture);
    const exchanged = await grants.exchangeCode(input);
    expect(exchanged).toMatchObject({ outcome: 'issued', orgId });
    const orgGrant = { ...input, jkt: fixture.jkt };
    expect((await refresh(orgGrant)).outcome).toBe('issued');
    authorityFixture.removeOrganizationMembers(orgId);
    expect(await refresh(orgGrant)).toEqual({ outcome: 'invalid_grant' });
  });

  it('mints a bounded subset and retains the full authorized grant for later refresh', async () => {
    const accountId = await insertAccount(owner);
    // A code names at most 8 audiences, so the 9 scopes share one.
    const scopes = Array.from({ length: 9 }, (_, index) => `gateway:permission${index}`);
    const fixture = await issueFirstPartyCode(accountId, {}, scopes);
    expect(await grants.exchangeCode(exchangeInput(fixture))).toEqual({
      outcome: 'invalid_scope',
      feedEntries: [],
    });
    const input = exchangeInput(fixture, { scopes: scopes.slice(0, 8) });
    const result = await grants.exchangeCode(input);
    expect(result).toMatchObject({ outcome: 'issued', scopes: scopes.slice(0, 8) });
    const grant = { ...input, jkt: fixture.jkt };
    expect(await refresh(grant)).toEqual({ outcome: 'invalid_scope' });
    expect(await refresh(grant, { scopes: scopes.slice(8) })).toMatchObject({
      outcome: 'issued',
      scopes: scopes.slice(8),
    });
    expect(await refresh(grant, { scopes: ['gateway:not-authorized'] })).toEqual({
      outcome: 'invalid_scope',
    });
  });
});

describe('third-party refresh rotation', () => {
  it('replaces the token, keeps a tombstone of the old one until the family ends, and audits the rotation', async () => {
    const accountId = await insertAccount(owner);
    const family = await thirdPartyFamily(accountId);
    const first = refreshThirdParty(family.clientId, family.refreshToken);
    const rotated = await first.result;
    expect(rotated).toMatchObject({ outcome: 'issued', familyId: family.familyId });
    const tokens = await owner.query(
      'SELECT token_hash FROM uts.third_party_refresh_tokens WHERE family_id = $1',
      [family.familyId]
    );
    expect(tokens.rows).toEqual([{ token_hash: sha256(first.next) }]);
    const tombstones = await owner.query(
      `SELECT rotated.token_key = encode(substring($2::bytea FROM 1 FOR 16), 'hex')::uuid AS same_key,
              rotated.family_expires_at = family.expires_at AS until_family_end
       FROM uts.third_party_rotated_tokens AS rotated
       JOIN uts.third_party_grant_families AS family ON family.id = rotated.family_id
       WHERE rotated.family_id = $1`,
      [family.familyId, sha256(family.refreshToken)]
    );
    expect(tombstones.rows).toEqual([{ same_key: true, until_family_end: true }]);
    expect((await auditRows(accountId)).at(-1)).toMatchObject({
      type: 'ai.kilo.uts.token.issued',
      event: {
        data: {
          attributes: {
            rotation: 'rotated',
            previousRefreshRef: reference(family.refreshToken),
            refreshRef: reference(first.next),
          },
        },
      },
    });
    expect(await eventsText(accountId)).not.toContain(first.next);
    // A second rotation waits out the 30-second floor; past it, the new token rotates again.
    await owner.query(
      `UPDATE uts.third_party_refresh_tokens
       SET issued_at = issued_at - interval '31 seconds',
           idle_expires_at = idle_expires_at - interval '31 seconds'
       WHERE family_id = $1`,
      [family.familyId]
    );
    expect((await refreshThirdParty(family.clientId, first.next).result).outcome).toBe('issued');
  });

  it('refuses a second rotation within 30 seconds without revoking the family (B3-28)', async () => {
    const accountId = await insertAccount(owner);
    const family = await thirdPartyFamily(accountId);
    const first = refreshThirdParty(family.clientId, family.refreshToken);
    expect((await first.result).outcome).toBe('issued');
    const rotatedBefore = await owner.query(
      'SELECT 1 FROM uts.third_party_rotated_tokens WHERE family_id = $1',
      [family.familyId]
    );
    const quick = refreshThirdParty(family.clientId, first.next);
    const answer = await quick.result;
    expect(answer).toMatchObject({ outcome: 'slow_down' });
    if (answer.outcome === 'slow_down') {
      expect(answer.retryAfterSeconds).toBeGreaterThan(0);
      expect(answer.retryAfterSeconds).toBeLessThanOrEqual(30);
    }
    // Nothing rotated and the family lives: the same token still holds, and no new tombstone.
    expect(
      (
        await owner.query('SELECT 1 FROM uts.third_party_rotated_tokens WHERE family_id = $1', [
          family.familyId,
        ])
      ).rowCount
    ).toBe(rotatedBefore.rowCount);
    const stored = await owner.query(
      `SELECT family.status, token.token_hash FROM uts.third_party_grant_families AS family
       JOIN uts.third_party_refresh_tokens AS token ON token.family_id = family.id
       WHERE family.id = $1`,
      [family.familyId]
    );
    expect(stored.rows).toEqual([{ status: 'active', token_hash: sha256(first.next) }]);
  });

  it('revokes the whole family and writes a feed entry when a replaced token comes back at once', async () => {
    const accountId = await insertAccount(owner);
    const family = await thirdPartyFamily(accountId);
    const first = refreshThirdParty(family.clientId, family.refreshToken);
    expect((await first.result).outcome).toBe('issued');

    // A second holder of the just-replaced token (a copy, or a client that lost the response)
    // gets no token: there is no grace.
    expect(await refreshThirdParty(family.clientId, family.refreshToken).result).toEqual({
      outcome: 'reuse_detected',
      feedEntries: [feedEntry('third_party_family', family.familyId)],
    });
    const stored = await owner.query(
      `SELECT family.status, family.revoke_reason, token.token_hash
       FROM uts.third_party_grant_families AS family
       JOIN uts.third_party_refresh_tokens AS token ON token.family_id = family.id
       WHERE family.id = $1`,
      [family.familyId]
    );
    // The current token keeps its row; the family's status refuses it.
    expect(stored.rows).toEqual([
      { status: 'revoked', revoke_reason: 'reuse_detected', token_hash: sha256(first.next) },
    ]);
    const feed = await owner.query('SELECT kind FROM uts.revocations WHERE subject_id = $1', [
      family.familyId,
    ]);
    expect(feed.rows).toEqual([{ kind: 'third_party_family' }]);
    expect((await auditRows(accountId)).at(-1)).toMatchObject({
      type: 'ai.kilo.uts.refresh_token.reuse_detected',
      event: { data: { outcome: 'denied', outcomeDetail: 'family revoked' } },
    });
    // The newest token died with the family, and a second reuse writes nothing more.
    expect(await refreshThirdParty(family.clientId, first.next).result).toEqual({
      outcome: 'invalid_grant',
      feedEntries: [],
    });
    const rowsAfter = (await auditRows(accountId)).length;
    expect(await refreshThirdParty(family.clientId, family.refreshToken).result).toEqual({
      outcome: 'invalid_grant',
      feedEntries: [],
    });
    expect(await auditRows(accountId)).toHaveLength(rowsAfter);
  });

  it('refuses another client and an unknown token', async () => {
    const accountId = await insertAccount(owner);
    const family = await thirdPartyFamily(accountId);
    expect(
      await refreshThirdParty('https://client.example.com/other', family.refreshToken).result
    ).toEqual({ outcome: 'invalid_grant', feedEntries: [] });
    expect(await refreshThirdParty(family.clientId, token()).result).toEqual({
      outcome: 'invalid_grant',
      feedEntries: [],
    });
  });
});

describe('revocation', () => {
  it('revokes an old expired grant without recording a feed entry', async () => {
    const accountId = await insertAccount(owner);
    const grant = await firstPartyGrant(accountId);
    await owner.query(
      `UPDATE uts.refresh_grants SET idle_expires_at = now() - interval '21 minutes' WHERE id = $1`,
      [grant.grantId]
    );
    expect(
      await grants.revoke({
        environment,
        tokenHash: grant.refreshTokenHash,
        clientId: grant.clientId,
      })
    ).toEqual({ outcome: 'revoked', feedEntries: [] });
    const stored = await owner.query('SELECT status FROM uts.refresh_grants WHERE id = $1', [
      grant.grantId,
    ]);
    expect(stored.rows).toEqual([{ status: 'revoked' }]);
  });

  it('revokes a first-party grant and its device session once, with a feed entry and an audit row', async () => {
    const accountId = await insertAccount(owner);
    const grant = await firstPartyGrant(accountId);
    const revoke = async (clientId = 'kilo-cli') =>
      await grants.revoke({ environment, tokenHash: sha256(grant.refreshToken), clientId });
    const noEntries = (outcome: string) => ({ outcome, feedEntries: [] });
    expect(await revoke('kilo-other')).toEqual(noEntries('client_mismatch'));
    expect(await revoke('kilo-other')).toEqual(noEntries('client_mismatch'));
    // Caller input that the audit row's credential check would refuse is written as a hash only.
    await owner.query(
      `UPDATE uts.refresh_grants SET denied_audited_at = now() - interval '61 seconds' WHERE id = $1`,
      [grant.grantId]
    );
    expect(await revoke(`https://evil.example/kilo_rt_${token()}`)).toEqual(
      noEntries('client_mismatch')
    );
    expect(await revoke()).toEqual({
      outcome: 'revoked',
      feedEntries: [feedEntry('grant', grant.grantId)],
    });
    // A retry, as after a 503 that no feed object confirmed, gets the live entry to publish again;
    // another client still learns nothing.
    expect(await revoke()).toEqual({
      outcome: 'already_revoked',
      feedEntries: [feedEntry('grant', grant.grantId)],
    });
    expect(await revoke('kilo-other')).toEqual(noEntries('client_mismatch'));
    expect(
      await grants.revoke({ environment, tokenHash: sha256(token()), clientId: 'kilo-cli' })
    ).toEqual(noEntries('unknown'));
    const stored = await owner.query(
      `SELECT grant_row.status, grant_row.revoke_reason, session.status AS session_status
       FROM uts.refresh_grants AS grant_row
       JOIN uts.device_sessions AS session ON session.id = grant_row.device_session_id
       WHERE grant_row.id = $1`,
      [grant.grantId]
    );
    expect(stored.rows).toEqual([
      { status: 'revoked', revoke_reason: 'sign_out', session_status: 'revoked' },
    ]);
    const feed = await owner.query('SELECT kind FROM uts.revocations WHERE subject_id = $1', [
      grant.grantId,
    ]);
    expect(feed.rows).toEqual([{ kind: 'grant' }]);
    const revokedRows = (await auditRows(accountId)).filter(
      row => row.type === 'ai.kilo.uts.grant.revoked'
    );
    expect(revokedRows.map(row => row.event.data.outcome)).toEqual(['denied', 'denied', 'success']);
    expect(revokedRows[0].event.data).toMatchObject({
      outcomeDetail: 'client mismatch',
      attributes: {
        clientId: 'kilo-cli',
        requestingClientRef: `sha256:${sha256('kilo-other').toString('base64url')}`,
        grantId: grant.grantId,
      },
    });
    expect(revokedRows[2].event.data).toMatchObject({
      classUid: OCSF_CLASS.authentication,
      activityId: 2,
      attributes: { grantId: grant.grantId, reason: 'sign_out' },
    });
  });

  it('revokes a third-party family from any of its tokens', async () => {
    const accountId = await insertAccount(owner);
    const family = await thirdPartyFamily(accountId);
    const first = refreshThirdParty(family.clientId, family.refreshToken);
    expect((await first.result).outcome).toBe('issued');
    expect(
      await grants.revoke({
        environment,
        tokenHash: sha256(family.refreshToken),
        clientId: family.clientId,
      })
    ).toEqual({
      outcome: 'revoked',
      feedEntries: [feedEntry('third_party_family', family.familyId)],
    });
    expect(await refreshThirdParty(family.clientId, first.next).result).toEqual({
      outcome: 'invalid_grant',
      feedEntries: [],
    });
  });

  it('revokes a family by writing its family row only, and refuses each of its tokens after', async () => {
    const accountId = await insertAccount(owner);
    const family = await thirdPartyFamily(accountId);
    const child = refreshThirdParty(family.clientId, family.refreshToken);
    expect((await child.result).outcome).toBe('issued');
    await owner.query(
      `UPDATE uts.third_party_refresh_tokens
       SET issued_at = issued_at - interval '31 seconds',
           idle_expires_at = idle_expires_at - interval '31 seconds'
       WHERE family_id = $1`,
      [family.familyId]
    );
    const current = refreshThirdParty(family.clientId, child.next);
    expect((await current.result).outcome).toBe('issued');
    const versions = async (table: string, column: string) =>
      (
        await owner.query<{ version: string }>(
          `SELECT xmin::text || ':' || ctid::text AS version FROM uts.${table}
           WHERE ${column} = $1 ORDER BY 1`,
          [family.familyId]
        )
      ).rows.map(row => row.version);
    const tokensBefore = await versions('third_party_refresh_tokens', 'family_id');
    const tombstonesBefore = await versions('third_party_rotated_tokens', 'family_id');
    const familyBefore = await versions('third_party_grant_families', 'id');
    expect(tokensBefore).toHaveLength(1);
    expect(tombstonesBefore).toHaveLength(2);

    const revoke = (presented: string) =>
      grants.revoke({ environment, tokenHash: sha256(presented), clientId: family.clientId });
    expect((await revoke(current.next)).outcome).toBe('revoked');
    expect(await versions('third_party_refresh_tokens', 'family_id')).toEqual(tokensBefore);
    expect(await versions('third_party_rotated_tokens', 'family_id')).toEqual(tombstonesBefore);
    expect(await versions('third_party_grant_families', 'id')).not.toEqual(familyBefore);

    const auditCount = (await auditRows(accountId)).length;
    for (const presented of [family.refreshToken, child.next, current.next]) {
      expect(await refreshThirdParty(family.clientId, presented).result).toEqual({
        outcome: 'invalid_grant',
        feedEntries: [],
      });
      expect(await revoke(presented)).toEqual({
        outcome: 'already_revoked',
        feedEntries: [feedEntry('third_party_family', family.familyId)],
      });
    }
    // A refused token of a revoked family revokes nothing more and writes no row.
    expect(await auditRows(accountId)).toHaveLength(auditCount);
    expect(await versions('third_party_refresh_tokens', 'family_id')).toEqual(tokensBefore);
    expect(await versions('third_party_rotated_tokens', 'family_id')).toEqual(tombstonesBefore);
  });

  it('returns the feed entry the statement wrote, with the times its row holds, and only that one', async () => {
    const accountId = await insertAccount(owner);
    const grant = await firstPartyGrant(accountId);
    const other = await firstPartyGrant(accountId);
    await grants.revoke({
      environment,
      tokenHash: sha256(other.refreshToken),
      clientId: 'kilo-cli',
    });
    const result = await grants.revoke({
      environment,
      tokenHash: sha256(grant.refreshToken),
      clientId: 'kilo-cli',
    });
    const row = await owner.query<{ revoked_at: Date; feed_expires_at: Date }>(
      `SELECT revoked_at, feed_expires_at FROM uts.revocations
       WHERE kind = 'grant' AND subject_id = $1`,
      [grant.grantId]
    );
    const stored = row.rows[0];
    expect(result.feedEntries).toEqual([
      {
        kind: 'grant',
        id: grant.grantId,
        revokedBefore: null,
        revokedAt: Math.floor(stored.revoked_at.getTime()),
        expiresAt: Math.floor(stored.feed_expires_at.getTime()),
      },
    ]);
    expect(result.feedEntries[0].expiresAt - result.feedEntries[0].revokedAt).toBe(20 * 60_000);
  });

  it('reads no entry outside a revoking statement', async () => {
    const entries = await app.query<{ entries: unknown }>(
      'SELECT uts.feed_entries_of_statement() AS entries'
    );
    expect(entries.rows).toEqual([{ entries: [] }]);
  });
});

describe('introspection', () => {
  it('answers for an active first-party grant only with its own DPoP key', async () => {
    const accountId = await insertAccount(owner);
    const grant = await firstPartyGrant(accountId);
    const introspect = (jkt: Buffer, clientId = 'kilo-cli') =>
      grants.introspect({
        tokenHash: sha256(grant.refreshToken),
        clientId,
        proof: proofOf(jkt),
      });
    expect(await introspect(grant.jkt)).toMatchObject({
      outcome: 'active',
      kind: 'first_party',
      grantId: grant.grantId,
      subjectId: accountId,
      scopes: ['gateway:models.read', 'kilo-chat:messages.read'],
    });
    expect(await introspect(randomBytes(32))).toEqual({ outcome: 'inactive' });
    expect(await introspect(grant.jkt, 'kilo-other')).toEqual({ outcome: 'inactive' });
    await grants.revoke({
      environment,
      tokenHash: sha256(grant.refreshToken),
      clientId: 'kilo-cli',
    });
    expect(await introspect(grant.jkt)).toEqual({ outcome: 'inactive' });
  });

  it('rechecks a first-party organization grant against its membership before answering', async () => {
    const accountId = await insertAccount(owner);
    const orgId = randomUUID();
    authorityFixture.member(accountId, orgId, 'member');
    const jkt = randomBytes(32);
    const redirectUri = `https://${'a'.repeat(32)}.chromiumapp.org/kilo-account`;
    const code = token();
    const challenge = sha256(token()).toString('base64url');
    expect(
      await grants.issueCode({
        environment,
        codeHash: sha256(code),
        client: { kind: 'first_party', clientId: 'kilo-extension', dpopJkt: jkt },
        accountId,
        browserSessionId: null,
        redirectUri,
        extensionRedirectUris: [redirectUri],
        audiences: ['kilo-api'],
        scopes: [...KILO_EXTENSION_ORG_AGENT_SCOPES],
        orgId,
        codeChallenge: challenge,
        authTime: new Date(),
        amr: ['passkey'],
      })
    ).toMatchObject({ outcome: 'issued' });
    const refreshToken = `kilo_rt_${token()}`;
    const grantId = randomUUID();
    expect(
      await grants.exchangeCode({
        environment,
        codeHash: sha256(code),
        clientId: 'kilo-extension',
        redirectUri,
        codeChallenge: challenge,
        binding: { kind: 'first_party', proof: proofOf(jkt), clientClass: 'desktop', device },
        grantId,
        refreshTokenHash: sha256(refreshToken),
        scopes: null,
        resources: null,
      })
    ).toMatchObject({ outcome: 'issued' });
    const introspect = () =>
      grants.introspect({
        tokenHash: sha256(refreshToken),
        clientId: 'kilo-extension',
        proof: proofOf(jkt),
      });
    await expect(introspect()).resolves.toMatchObject({
      outcome: 'active',
      kind: 'first_party',
      grantId,
    });
    authorityFixture.removeMember(accountId, orgId);
    await expect(introspect()).resolves.toEqual({ outcome: 'inactive' });
    authorityFixture.member(accountId, orgId, 'member');
    await expect(introspect()).resolves.toMatchObject({ outcome: 'active', grantId });
  });

  it('answers inactive during a prepared credential-removal hold, like refresh', async () => {
    const accountId = await insertAccount(owner);
    const grant = await firstPartyGrant(accountId);
    const introspect = () =>
      grants.introspect({
        tokenHash: sha256(grant.refreshToken),
        clientId: 'kilo-cli',
        proof: proofOf(grant.jkt),
      });
    await expect(introspect()).resolves.toMatchObject({ outcome: 'active' });
    await owner.query(
      `INSERT INTO uts.authority_holds
       (intent_id, subject, predecessor_version, last_version, batch_digest, state)
       VALUES ($1, $2, 1, 2, $3, 'prepared')`,
      [randomUUID(), accountId, randomBytes(32)]
    );
    await expect(introspect()).resolves.toEqual({ outcome: 'inactive' });
    await expect(
      grants.refreshFirstParty({
        environment,
        tokenHash: sha256(grant.refreshToken),
        clientId: 'kilo-cli',
        grantId: grant.grantId,
        proof: proofOf(grant.jkt),
        scopes: null,
        resources: null,
      })
    ).resolves.toEqual({ outcome: 'invalid_grant' });
    await owner.query(
      "UPDATE uts.authority_holds SET state = 'aborted', resolved_at = now() WHERE subject = $1",
      [accountId]
    );
    await expect(introspect()).resolves.toMatchObject({ outcome: 'active' });
  });

  it('writes no audit row, records the first-party proof jti and refuses it again', async () => {
    const accountId = await insertAccount(owner);
    const grant = await firstPartyGrant(accountId);
    const before = (await auditRows(accountId)).length;
    const input = {
      tokenHash: sha256(grant.refreshToken),
      clientId: 'kilo-cli',
      proof: proofOf(grant.jkt),
    };
    expect(await grants.introspect(input)).toMatchObject({ outcome: 'active' });
    expect(await grants.introspect(input)).toEqual({ outcome: 'dpop_replay' });
    expect(await auditRows(accountId)).toHaveLength(before);
  });
});

describe('a blocked third-party client', () => {
  it('refuses refresh, introspection and code exchange at once, then ends every family over successive maintenance calls', async () => {
    const accountId = await insertAccount(owner);
    const family = await thirdPartyFamily(accountId);
    const other = await thirdPartyFamily(accountId);
    // A code of the same client, issued before the block and not yet exchanged.
    const code = token();
    const challenge = sha256(token()).toString('base64url');
    expect(
      await grants.issueCode({
        environment,
        codeHash: sha256(code),
        client: { kind: 'third_party', clientId: family.clientId, consentId: family.consentId },
        accountId,
        browserSessionId: null,
        redirectUri: 'https://client.example.com/callback',
        audiences: ['mcp'],
        scopes: ['mcp:tools.read'],
        orgId: null,
        codeChallenge: challenge,
        authTime: new Date(),
        amr: ['oauth'],
      })
    ).toEqual({ outcome: 'issued', orgRole: null });
    // More live families of the client than one maintenance batch (5,000).
    await owner.query(
      `INSERT INTO uts.third_party_grant_families
         (account_id, client_id, consent_id, scopes, auth_time, amr, expires_at)
       SELECT $1, $2, $3, '{mcp:tools.read}', now(), '{oauth}', now() + interval '90 days'
       FROM generate_series(1, 5000)`,
      [accountId, family.clientId, family.consentId]
    );

    // The block is the status change alone: no family changes in that statement. Only an operator
    // changes a client's status (migration 0021 takes the app login's DML away).
    await owner.query(
      `UPDATE uts.third_party_clients SET status = 'blocked' WHERE client_id = $1`,
      [family.clientId]
    );
    const live = async () =>
      (
        await owner.query<{ live: number }>(
          `SELECT count(*)::int AS live FROM uts.third_party_grant_families
           WHERE client_id = $1 AND status = 'active'`,
          [family.clientId]
        )
      ).rows[0].live;
    expect(await live()).toBe(5001);

    // Every path refuses the blocked client at once.
    expect(await refreshThirdParty(family.clientId, family.refreshToken).result).toEqual({
      outcome: 'invalid_grant',
      feedEntries: [],
    });
    expect(
      await grants.exchangeCode({
        ...family.exchange,
        codeHash: sha256(code),
        codeChallenge: challenge,
        grantId: randomUUID(),
        refreshTokenHash: sha256(token()),
      })
    ).toEqual({ outcome: 'invalid_grant', feedEntries: [] });

    // An unblock is refused, retryably, while any family of the client is still active.
    const OBJECT_IN_USE = '55006';
    const unblock = () =>
      owner.query(`UPDATE uts.third_party_clients SET status = 'active' WHERE client_id = $1`, [
        family.clientId,
      ]);
    expect(await sqlStateOf(unblock)).toBe(OBJECT_IN_USE);

    // Maintenance ends the families one batch per call, each with its feed entry.
    const ended = async () =>
      (await maintainRows(new IdentityStore(app), 'oauth_rows')).find(
        row => row.kind === 'blocked_client_families'
      )?.deleted;
    expect(await ended()).toBe(5000);
    expect(await live()).toBe(1);
    expect(await sqlStateOf(unblock)).toBe(OBJECT_IN_USE);
    expect(await ended()).toBe(1);
    expect(await ended()).toBe(0);
    expect(await live()).toBe(0);
    const feed = await owner.query<{ entries: number; reasons: string[] }>(
      `SELECT count(entry.id)::int AS entries, array_agg(DISTINCT family.revoke_reason::text) AS reasons
       FROM uts.third_party_grant_families AS family
       LEFT JOIN uts.revocations AS entry
         ON entry.kind = 'third_party_family' AND entry.subject_id = family.id::text
       WHERE family.client_id = $1`,
      [family.clientId]
    );
    expect(feed.rows).toEqual([{ entries: 5001, reasons: ['client_blocked'] }]);

    // Once the batches finish, the unblock succeeds and brings no family back; another client's
    // family is untouched.
    await unblock();
    expect(await refreshThirdParty(family.clientId, family.refreshToken).result).toEqual({
      outcome: 'invalid_grant',
      feedEntries: [],
    });
    expect((await refreshThirdParty(other.clientId, other.refreshToken).result).outcome).toBe(
      'issued'
    );
  });
});

describe('third-party reuse detection', () => {
  it('revokes the chain a thief keeps going when the client comes back weeks later', async () => {
    const accountId = await insertAccount(owner);
    const family = await thirdPartyFamily(accountId);
    // A thief copies the client's current token, uses it first, and keeps its own chain going.
    const stolen = refreshThirdParty(family.clientId, family.refreshToken);
    expect((await stolen.result).outcome).toBe('issued');
    await owner.query(
      `UPDATE uts.third_party_refresh_tokens
       SET issued_at = issued_at - interval '31 seconds',
           idle_expires_at = idle_expires_at - interval '31 seconds'
       WHERE family_id = $1`,
      [family.familyId]
    );
    const thiefNext = refreshThirdParty(family.clientId, stolen.next);
    expect((await thiefNext.result).outcome).toBe('issued');
    await owner.query(
      `UPDATE uts.third_party_grant_families
       SET created_at = now() - interval '60 days', expires_at = now() + interval '30 days'
       WHERE id = $1`,
      [family.familyId]
    );
    await owner.query(
      `UPDATE uts.third_party_rotated_tokens SET family_expires_at = now() + interval '30 days'
       WHERE family_id = $1`,
      [family.familyId]
    );
    await maintainRows(new IdentityStore(app), 'oauth_rows');

    expect(await refreshThirdParty(family.clientId, family.refreshToken).result).toEqual({
      outcome: 'reuse_detected',
      feedEntries: [feedEntry('third_party_family', family.familyId)],
    });
    expect(await refreshThirdParty(family.clientId, thiefNext.next).result).toEqual({
      outcome: 'invalid_grant',
      feedEntries: [],
    });
    const stored = await owner.query(
      'SELECT status, revoke_reason FROM uts.third_party_grant_families WHERE id = $1',
      [family.familyId]
    );
    expect(stored.rows).toEqual([{ status: 'revoked', revoke_reason: 'reuse_detected' }]);
  });

  it('answers a replaced token sent by another client like an unknown one and revokes nothing', async () => {
    const accountId = await insertAccount(owner);
    const family = await thirdPartyFamily(accountId);
    const next = refreshThirdParty(family.clientId, family.refreshToken);
    expect((await next.result).outcome).toBe('issued');
    expect(
      await refreshThirdParty('https://client.example.com/other', family.refreshToken).result
    ).toEqual({ outcome: 'invalid_grant', feedEntries: [] });
    await owner.query(
      `UPDATE uts.third_party_refresh_tokens
       SET issued_at = issued_at - interval '31 seconds',
           idle_expires_at = idle_expires_at - interval '31 seconds'
       WHERE family_id = $1`,
      [family.familyId]
    );
    expect((await refreshThirdParty(family.clientId, next.next).result).outcome).toBe('issued');
  });
});

describe('OAuth row maintenance', () => {
  const counts = async () => {
    const rows = await maintainRows(new IdentityStore(app), 'oauth_rows');
    return Object.fromEntries(rows.map(row => [row.kind, row.deleted]));
  };
  const exists = async (sql: string, values: unknown[]) =>
    (await owner.query<{ found: boolean }>(`SELECT EXISTS (${sql}) AS found`, values)).rows[0]
      .found;

  it('deletes stale codes, tokens and tombstones of ended families, old feed entries and proofs, nothing live', async () => {
    const accountId = await insertAccount(owner);
    const liveCode = await issueFirstPartyCode(accountId);
    const grant = await firstPartyGrant(accountId);
    const live = await thirdPartyFamily(accountId);
    expect((await refreshThirdParty(live.clientId, live.refreshToken).result).outcome).toBe(
      'issued'
    );

    // A family past its 90-day end, with a replaced token.
    const expired = await thirdPartyFamily(accountId);
    expect((await refreshThirdParty(expired.clientId, expired.refreshToken).result).outcome).toBe(
      'issued'
    );
    await owner.query(
      `UPDATE uts.third_party_grant_families
       SET created_at = now() - interval '91 days', expires_at = now() - interval '1 day'
       WHERE id = $1`,
      [expired.familyId]
    );
    await owner.query(
      `UPDATE uts.third_party_rotated_tokens SET family_expires_at = now() - interval '1 day'
       WHERE family_id = $1`,
      [expired.familyId]
    );

    const staleCode = await issueFirstPartyCode(accountId);
    await owner.query(
      `UPDATE uts.authorization_codes
       SET created_at = now() - interval '2 hours', expires_at = now() - interval '119 minutes'
       WHERE code_hash = $1`,
      [sha256(staleCode.code)]
    );
    // A revoked family: its current token goes, its tombstone stays until the family's end.
    const ended = await thirdPartyFamily(accountId);
    await refreshThirdParty(ended.clientId, ended.refreshToken).result;
    expect(
      await grants.revoke({
        environment,
        tokenHash: sha256(ended.refreshToken),
        clientId: ended.clientId,
      })
    ).toMatchObject({ outcome: 'revoked' });
    const staleFeed = randomUUID();
    // A row written an hour ago: the stamp trigger dates every write now, so the owner turns it
    // off for this one insert.
    await owner.query('ALTER TABLE uts.revocations DISABLE TRIGGER revocations_stamp');
    await owner.query(
      `INSERT INTO uts.revocations (kind, subject_id, revoked_at, feed_expires_at)
       VALUES ('grant', $1, now() - interval '1 hour', now() - interval '40 minutes')`,
      [staleFeed]
    );
    await owner.query('ALTER TABLE uts.revocations ENABLE TRIGGER revocations_stamp');
    const staleJti = randomUUID();
    await owner.query(
      `INSERT INTO uts.dpop_proofs (jkt, jti, expires_at) VALUES ($1, $2, now() - interval '1 second')`,
      [grant.jkt, staleJti]
    );
    const staleParHash = sha256(`stale-par-${randomUUID()}`);
    const liveParHash = sha256(`live-par-${randomUUID()}`);
    await owner.query(
      `INSERT INTO uts.pushed_authorization_requests (request_hash, client_id, params, expires_at)
       VALUES ($1, 'kilo-cli', 'client_id=kilo-cli', now() - interval '1 second'),
              ($2, 'kilo-cli', 'client_id=kilo-cli', now() + interval '1 minute')`,
      [staleParHash, liveParHash]
    );

    const first = await counts();
    expect(Object.keys(first).sort()).toEqual([
      'authorization_codes',
      'backchannel_logout_tokens',
      'blocked_client_families',
      'dpop_proofs',
      'pushed_authorization_requests',
      'revocations',
      'third_party_refresh_tokens',
      'third_party_rotated_tokens',
    ]);
    expect(first.authorization_codes).toBeGreaterThanOrEqual(1);
    expect(first.third_party_refresh_tokens).toBeGreaterThanOrEqual(2);
    expect(first.third_party_rotated_tokens).toBeGreaterThanOrEqual(1);
    expect(first.revocations).toBeGreaterThanOrEqual(1);
    expect(first.dpop_proofs).toBeGreaterThanOrEqual(1);
    expect(first.pushed_authorization_requests).toBeGreaterThanOrEqual(1);
    expect(await counts()).toEqual({
      authorization_codes: 0,
      backchannel_logout_tokens: 0,
      blocked_client_families: 0,
      dpop_proofs: 0,
      pushed_authorization_requests: 0,
      revocations: 0,
      third_party_refresh_tokens: 0,
      third_party_rotated_tokens: 0,
    });
    const parQuery = 'SELECT 1 FROM uts.pushed_authorization_requests WHERE request_hash = $1';
    expect(await exists(parQuery, [staleParHash])).toBe(false);
    expect(await exists(parQuery, [liveParHash])).toBe(true);

    const code = 'SELECT 1 FROM uts.authorization_codes WHERE code_hash = $1';
    expect(await exists(code, [sha256(staleCode.code)])).toBe(false);
    expect(await exists(code, [sha256(liveCode.code)])).toBe(true);
    expect(await exists(code, [grant.codeHash])).toBe(true);
    const tokens = 'SELECT 1 FROM uts.third_party_refresh_tokens WHERE family_id = $1';
    expect(await exists(tokens, [ended.familyId])).toBe(false);
    expect(await exists(tokens, [expired.familyId])).toBe(false);
    expect(await exists(tokens, [live.familyId])).toBe(true);
    const tombstones = 'SELECT 1 FROM uts.third_party_rotated_tokens WHERE family_id = $1';
    expect(await exists(tombstones, [expired.familyId])).toBe(false);
    expect(await exists(tombstones, [ended.familyId])).toBe(true);
    expect(await exists(tombstones, [live.familyId])).toBe(true);
    const family = 'SELECT 1 FROM uts.third_party_grant_families WHERE id = $1';
    expect(await exists(family, [ended.familyId])).toBe(true);
    const feed = 'SELECT 1 FROM uts.revocations WHERE subject_id = $1';
    expect(await exists(feed, [staleFeed])).toBe(false);
    expect(await exists(feed, [ended.familyId])).toBe(true);
    const proof = 'SELECT 1 FROM uts.dpop_proofs WHERE jkt = $1 AND jti = $2';
    expect(await exists(proof, [grant.jkt, staleJti])).toBe(false);
    if (grant.binding.kind !== 'first_party') throw new Error('first-party binding expected');
    expect(await exists(proof, [grant.jkt, grant.binding.proof.jti])).toBe(true);
    expect(
      (
        await grants.refreshFirstParty({
          environment,
          tokenHash: sha256(grant.refreshToken),
          grantId: grant.grantId,
          clientId: 'kilo-cli',
          proof: proofOf(grant.jkt),
          scopes: null,
          resources: null,
        })
      ).outcome
    ).toBe('issued');
    // The live family's replaced token still revokes it.
    expect(await refreshThirdParty(live.clientId, live.refreshToken).result).toEqual({
      outcome: 'reuse_detected',
      feedEntries: [feedEntry('third_party_family', live.familyId)],
    });
  });
});

describe('refused grants', () => {
  it('writes one token.denied row with no account and only the hash of a third-party client', async () => {
    const clientId = 'https://client.example.com/oauth/metadata.json';
    const closing: Promise<unknown>[] = [];
    try {
      await tokenRefusalAccess(db.url('uts_app_a'), {
        waitUntil: promise => {
          closing.push(promise);
        },
      })(environment, {
        grantType: 'refresh_token',
        clientKind: 'third_party',
        reason: 'dpop_replay',
        clientId,
      });
    } finally {
      await Promise.all(closing);
    }
    const result = await owner.query<{
      event_type: string;
      account_id: string | null;
      event: unknown;
    }>(
      `SELECT event_type, account_id, event FROM uts.audit_events
       WHERE event_type = 'ai.kilo.uts.token.denied' AND account_id IS NULL
       ORDER BY id DESC LIMIT 1`
    );
    const [row] = result.rows;
    expect(row.event_type).toBe('ai.kilo.uts.token.denied');
    expect(row.account_id).toBeNull();
    const event = AuditEventSchema.parse(row.event);
    expect(event.data).toMatchObject({
      classUid: 6003,
      activityId: 1,
      outcome: 'denied',
      outcomeDetail: 'dpop_replay',
      actor: { kind: 'system', id: 'uts' },
      attributes: {
        grantType: 'refresh_token',
        clientKind: 'third_party',
        reason: 'dpop_replay',
        clientId: expect.stringMatching(/^sha256:[A-Za-z0-9_-]+$/),
      },
    });
    // The row never carries the client id the request named.
    expect(JSON.stringify(event)).not.toContain(clientId);
  });
});

describe('kilo-cli silent org mint on refreshFirstParty', () => {
  const { cloudAgentSessionsRead, cloudAgentSessionsWrite } = KILO_API_UTS_SCOPES;

  it.each([
    ['consented read', true, cloudAgentSessionsRead, 'open', 'issued'],
    ['old grant', false, cloudAgentSessionsRead, 'open', 'invalid_scope'],
    ['non-member', true, cloudAgentSessionsRead, 'other', 'org_denied'],
    ['enforced SSO', true, cloudAgentSessionsRead, 'sso', 'interaction_required'],
    ['consented write', true, cloudAgentSessionsWrite, 'open', 'invalid_scope'],
  ] as const)('Cloud Agent sessions: %s', async (_label, consented, scope, org, outcome) => {
    const accountId = await insertAccount(owner);
    const orgId = randomUUID();
    authorityFixture.organization(orgId).policy(orgId, org === 'sso' ? 'required' : 'off');
    if (org !== 'other') authorityFixture.member(accountId, orgId, 'member');
    if (org === 'sso') {
      authorityFixture.domain(orgId, 'sso.example.test', 'verified').connection(orgId, {
        workosConnectionId: `conn_${randomUUID().slice(0, 8)}`,
        workosOrganizationId: `org_${randomUUID().slice(0, 8)}`,
      });
    }
    const code = await issueFirstPartyCode(accountId, {}, [
      ...(consented ? [cloudAgentSessionsRead] : []),
      ...(scope === cloudAgentSessionsWrite ? [scope] : []),
      KILO_API_PROFILE_READ_SCOPE,
      'kilo-gateway:inference',
    ]);
    const exchanged = exchangeInput(code);
    expect(await grants.exchangeCode(exchanged)).toMatchObject({ outcome: 'issued' });

    const refreshed = await grants.refreshFirstParty({
      environment,
      tokenHash: sha256(exchanged.refreshToken),
      grantId: exchanged.grantId,
      clientId: 'kilo-cli',
      proof: proofOf(code.jkt),
      requestedOrgId: orgId.toUpperCase(),
      scopes: [scope],
      resources: ['kilo-api'],
    });
    if (outcome === 'issued') {
      expect(refreshed).toMatchObject({
        outcome,
        orgId,
        orgRole: 'member',
        ssoOrganizationId: null,
        scopes: [scope],
      });
    } else {
      expect(refreshed).toEqual({ outcome });
    }
  });

  it('mints org-scoped permission-policy and session-sync tokens for non-SSO orgs, and requires SSO for enforced orgs', async () => {
    const accountId = await insertAccount(owner);
    const openOrg = randomUUID();
    const ssoOrg = randomUUID();
    const otherOrg = randomUUID();
    authorityFixture
      .organization(openOrg)
      .policy(openOrg, 'off')
      .member(accountId, openOrg, 'member')
      .organization(ssoOrg)
      .policy(ssoOrg, 'required')
      .domain(ssoOrg, 'sso.example.test', 'verified')
      .member(accountId, ssoOrg, 'member');
    authorityFixture.connection(ssoOrg, {
      workosConnectionId: `conn_${randomUUID().slice(0, 8)}`,
      workosOrganizationId: `org_${randomUUID().slice(0, 8)}`,
    });
    authorityFixture.organization(otherOrg).policy(otherOrg, 'off');

    const brokenSsoOrg = randomUUID();
    authorityFixture
      .organization(brokenSsoOrg)
      .policy(brokenSsoOrg, 'required')
      .member(accountId, brokenSsoOrg, 'member');

    const baseCode = await issueFirstPartyCode(accountId, {}, [
      KILO_API_PROFILE_READ_SCOPE,
      'kilo-gateway:inference',
    ]);
    const baseExchanged = exchangeInput(baseCode);
    expect((await grants.exchangeCode(baseExchanged)).outcome).toBe('issued');

    // Non-SSO org: silent mint succeeds for read-only permission-policy.read with canonical org UUID.
    const policyMint = await grants.refreshFirstParty({
      environment,
      tokenHash: sha256(baseExchanged.refreshToken),
      grantId: baseExchanged.grantId,
      clientId: 'kilo-cli',
      proof: proofOf(baseCode.jkt),
      requestedOrgId: openOrg.toUpperCase(),
      scopes: [KILO_API_UTS_SCOPES.permissionPolicyRead],
      resources: ['kilo-api'],
    });
    expect(policyMint).toMatchObject({
      outcome: 'issued',
      orgId: openOrg,
      orgRole: 'member',
      ssoOrganizationId: null,
      scopes: [KILO_API_UTS_SCOPES.permissionPolicyRead],
    });

    // Grant without session-sync:grants.exchange cannot widen scope to mint it silently.
    const widenedSync = await grants.refreshFirstParty({
      environment,
      tokenHash: sha256(baseExchanged.refreshToken),
      grantId: baseExchanged.grantId,
      clientId: 'kilo-cli',
      proof: proofOf(baseCode.jkt),
      requestedOrgId: openOrg,
      scopes: ['session-sync:grants.exchange'],
      resources: ['session-sync'],
    });
    expect(widenedSync).toEqual({ outcome: 'invalid_scope' });

    // Grant that DOES hold session-sync:grants.exchange can mint org-scoped session-sync silently.
    const code = await issueFirstPartyCode(accountId, {}, [
      KILO_API_PROFILE_READ_SCOPE,
      'kilo-gateway:inference',
      'session-sync:grants.exchange',
    ]);
    const exchanged = exchangeInput(code);
    expect((await grants.exchangeCode(exchanged)).outcome).toBe('issued');

    const syncMint = await grants.refreshFirstParty({
      environment,
      tokenHash: sha256(exchanged.refreshToken),
      grantId: exchanged.grantId,
      clientId: 'kilo-cli',
      proof: proofOf(code.jkt),
      requestedOrgId: openOrg,
      scopes: ['session-sync:grants.exchange'],
      resources: ['session-sync'],
    });
    expect(syncMint).toMatchObject({
      outcome: 'issued',
      orgId: openOrg,
      orgRole: 'member',
      scopes: ['session-sync:grants.exchange'],
    });

    // Misconfigured SSO org returns non-terminal interaction_required, never invalid_grant.
    const brokenSso = await grants.refreshFirstParty({
      environment,
      tokenHash: sha256(exchanged.refreshToken),
      grantId: exchanged.grantId,
      clientId: 'kilo-cli',
      proof: proofOf(code.jkt),
      requestedOrgId: brokenSsoOrg,
      scopes: [KILO_API_UTS_SCOPES.permissionPolicyRead],
      resources: ['kilo-api'],
    });
    expect(brokenSso).toEqual({ outcome: 'interaction_required' });

    // SSO-enforced org: refuses silently with interaction_required so SSO proof is never bypassed.
    const ssoRefused = await grants.refreshFirstParty({
      environment,
      tokenHash: sha256(exchanged.refreshToken),
      grantId: exchanged.grantId,
      clientId: 'kilo-cli',
      proof: proofOf(code.jkt),
      requestedOrgId: ssoOrg,
      scopes: [KILO_API_UTS_SCOPES.permissionPolicyRead],
      resources: ['kilo-api'],
    });
    expect(ssoRefused).toEqual({ outcome: 'interaction_required' });

    // Non-member org: refuses with org_denied.
    const nonMember = await grants.refreshFirstParty({
      environment,
      tokenHash: sha256(exchanged.refreshToken),
      grantId: exchanged.grantId,
      clientId: 'kilo-cli',
      proof: proofOf(code.jkt),
      requestedOrgId: otherOrg,
      scopes: [KILO_API_UTS_SCOPES.permissionPolicyRead],
      resources: ['kilo-api'],
    });
    expect(nonMember).toEqual({ outcome: 'org_denied' });

    // Non-SSO org: silent mint succeeds for org-scoped profile.read (already held by primary grant).
    const profileMint = await grants.refreshFirstParty({
      environment,
      tokenHash: sha256(exchanged.refreshToken),
      grantId: exchanged.grantId,
      clientId: 'kilo-cli',
      proof: proofOf(code.jkt),
      requestedOrgId: openOrg.toUpperCase(),
      scopes: [KILO_API_PROFILE_READ_SCOPE],
      resources: ['kilo-api'],
    });
    expect(profileMint).toMatchObject({
      outcome: 'issued',
      orgId: openOrg,
      orgRole: 'member',
      ssoOrganizationId: null,
      scopes: [KILO_API_PROFILE_READ_SCOPE],
    });

    // SSO-enforced org: silent org-scoped profile.read still refuses with interaction_required.
    const ssoProfileRefused = await grants.refreshFirstParty({
      environment,
      tokenHash: sha256(exchanged.refreshToken),
      grantId: exchanged.grantId,
      clientId: 'kilo-cli',
      proof: proofOf(code.jkt),
      requestedOrgId: ssoOrg,
      scopes: [KILO_API_PROFILE_READ_SCOPE],
      resources: ['kilo-api'],
    });
    expect(ssoProfileRefused).toEqual({ outcome: 'interaction_required' });

    // Disallowed scope on silent org mint: refuses with invalid_scope.
    const disallowedScope = await grants.refreshFirstParty({
      environment,
      tokenHash: sha256(exchanged.refreshToken),
      grantId: exchanged.grantId,
      clientId: 'kilo-cli',
      proof: proofOf(code.jkt),
      requestedOrgId: openOrg,
      scopes: ['kilo-gateway:inference'],
      resources: ['kilo-gateway'],
    });
    expect(disallowedScope).toEqual({ outcome: 'invalid_scope' });

    // Org-bound grant repeating its own org refreshes normally; a different org gets invalid_request.
    const boundSessionId = randomUUID();
    const boundAuthTime = new Date();
    await owner.query(
      `INSERT INTO uts.browser_sessions (id, account_id, token_hash, auth_time, amr, idle_expires_at, expires_at) VALUES ($1, $2, $3, $4, '{passkey}', now() + interval '1 day', now() + interval '2 days')`,
      [boundSessionId, accountId, randomBytes(32), boundAuthTime]
    );
    const boundCode = await issueFirstPartyCode(
      accountId,
      { orgId: openOrg, browserSessionId: boundSessionId, authTime: boundAuthTime },
      [KILO_API_UTS_SCOPES.permissionPolicyRead]
    );
    const boundExchanged = exchangeInput(boundCode);
    expect((await grants.exchangeCode(boundExchanged)).outcome).toBe('issued');

    const sameOrgRefresh = await grants.refreshFirstParty({
      environment,
      tokenHash: sha256(boundExchanged.refreshToken),
      grantId: boundExchanged.grantId,
      clientId: 'kilo-cli',
      proof: proofOf(boundCode.jkt),
      requestedOrgId: openOrg,
      scopes: [KILO_API_UTS_SCOPES.permissionPolicyRead],
      resources: ['kilo-api'],
    });
    expect(sameOrgRefresh).toMatchObject({
      outcome: 'issued',
      orgId: openOrg,
      scopes: [KILO_API_UTS_SCOPES.permissionPolicyRead],
    });

    const otherOrgRefresh = await grants.refreshFirstParty({
      environment,
      tokenHash: sha256(boundExchanged.refreshToken),
      grantId: boundExchanged.grantId,
      clientId: 'kilo-cli',
      proof: proofOf(boundCode.jkt),
      requestedOrgId: ssoOrg,
      scopes: [KILO_API_UTS_SCOPES.permissionPolicyRead],
      resources: ['kilo-api'],
    });
    expect(otherOrgRefresh).toEqual({ outcome: 'invalid_request' });
  });

  it('reuses matching WorkOS SSO proof on a personal grant for silent SSO-enforced org mint, and refuses mismatches or revoked connections', async () => {
    const accountId = await insertAccount(owner);
    const ssoOrg = randomUUID();
    const otherSsoOrg = randomUUID();
    const workosConnectionId = `conn_${randomUUID().slice(0, 8)}`;
    const workosOrganizationId = `org_${randomUUID().slice(0, 8)}`;
    authorityFixture
      .organization(ssoOrg)
      .policy(ssoOrg, 'required')
      .domain(ssoOrg, 'matching-sso.example.test', 'verified')
      .member(accountId, ssoOrg, 'member')
      .connection(ssoOrg, { workosConnectionId, workosOrganizationId });
    authorityFixture
      .organization(otherSsoOrg)
      .policy(otherSsoOrg, 'required')
      .domain(otherSsoOrg, 'other-sso.example.test', 'verified')
      .member(accountId, otherSsoOrg, 'member')
      .connection(otherSsoOrg, {
        workosConnectionId: `conn_${randomUUID().slice(0, 8)}`,
        workosOrganizationId: `org_${randomUUID().slice(0, 8)}`,
      });

    const ssoSessionId = randomUUID();
    const ssoAuthTime = new Date();
    await owner.query(
      `INSERT INTO uts.browser_sessions (id, account_id, token_hash, auth_time, amr,
         idle_expires_at, expires_at, sso_connection_id, sso_organization_id)
       VALUES ($1, $2, $3, $4, '{sso}', now() + interval '1 day', now() + interval '2 days', $5, $6)`,
      [
        ssoSessionId,
        accountId,
        randomBytes(32),
        ssoAuthTime,
        workosConnectionId,
        workosOrganizationId,
      ]
    );

    const ssoCode = await issueFirstPartyCode(
      accountId,
      { browserSessionId: ssoSessionId, authTime: ssoAuthTime, amr: ['sso'] },
      [
        cloudAgentSessionsRead,
        KILO_API_PROFILE_READ_SCOPE,
        'kilo-gateway:inference',
        'session-sync:grants.exchange',
      ]
    );
    const ssoExchanged = exchangeInput(ssoCode);
    expect((await grants.exchangeCode(ssoExchanged)).outcome).toBe('issued');

    // Matching single-connection WorkOS SSO proof: silent org mint succeeds without a 2nd flow.
    const policyMint = await grants.refreshFirstParty({
      environment,
      tokenHash: sha256(ssoExchanged.refreshToken),
      grantId: ssoExchanged.grantId,
      clientId: 'kilo-cli',
      proof: proofOf(ssoCode.jkt),
      requestedOrgId: ssoOrg.toUpperCase(),
      scopes: [KILO_API_UTS_SCOPES.permissionPolicyRead],
      resources: ['kilo-api'],
    });
    expect(policyMint).toMatchObject({
      outcome: 'issued',
      orgId: ssoOrg,
      orgRole: 'member',
      ssoOrganizationId: workosOrganizationId,
      scopes: [KILO_API_UTS_SCOPES.permissionPolicyRead],
    });

    // Another SSO-enforced organization whose WorkOS connection differs still requires interaction.
    const mismatchedOrg = await grants.refreshFirstParty({
      environment,
      tokenHash: sha256(ssoExchanged.refreshToken),
      grantId: ssoExchanged.grantId,
      clientId: 'kilo-cli',
      proof: proofOf(ssoCode.jkt),
      requestedOrgId: otherSsoOrg,
      scopes: [KILO_API_UTS_SCOPES.permissionPolicyRead],
      resources: ['kilo-api'],
    });
    expect(mismatchedOrg).toEqual({ outcome: 'interaction_required' });

    // A grant missing 'sso' AMR must still be refused even if columns carry matching connection ids.
    await owner.query(
      `UPDATE uts.device_sessions SET amr = '{passkey}'
       WHERE id = (SELECT device_session_id FROM uts.refresh_grants WHERE id = $1)`,
      [ssoExchanged.grantId]
    );
    const nonSsoAmr = await grants.refreshFirstParty({
      environment,
      tokenHash: sha256(ssoExchanged.refreshToken),
      grantId: ssoExchanged.grantId,
      clientId: 'kilo-cli',
      proof: proofOf(ssoCode.jkt),
      requestedOrgId: ssoOrg,
      scopes: [KILO_API_UTS_SCOPES.permissionPolicyRead],
      resources: ['kilo-api'],
    });
    expect(nonSsoAmr).toEqual({ outcome: 'interaction_required' });
    await owner.query(
      `UPDATE uts.device_sessions SET amr = '{sso}'
       WHERE id = (SELECT device_session_id FROM uts.refresh_grants WHERE id = $1)`,
      [ssoExchanged.grantId]
    );

    // A separate misconfigured SSO org (no verified domain) stays non-terminal interaction_required
    // while the personal grant's own original WorkOS connection remains healthy.
    const brokenSsoOrg = randomUUID();
    authorityFixture
      .organization(brokenSsoOrg)
      .policy(brokenSsoOrg, 'required')
      .member(accountId, brokenSsoOrg, 'member')
      .connection(brokenSsoOrg, {
        workosConnectionId: `conn_${randomUUID().slice(0, 8)}`,
        workosOrganizationId: `org_${randomUUID().slice(0, 8)}`,
      });
    const brokenOrg = await grants.refreshFirstParty({
      environment,
      tokenHash: sha256(ssoExchanged.refreshToken),
      grantId: ssoExchanged.grantId,
      clientId: 'kilo-cli',
      proof: proofOf(ssoCode.jkt),
      requestedOrgId: brokenSsoOrg,
      scopes: [KILO_API_UTS_SCOPES.permissionPolicyRead],
      resources: ['kilo-api'],
    });
    expect(brokenOrg).toEqual({ outcome: 'interaction_required' });

    // Adding a second WorkOS connection on the personal grant's own original org invalidates its
    // original-connection authority -> fails closed terminally with invalid_grant.
    const secondConn = `conn_${randomUUID().slice(0, 8)}`;
    authorityFixture.connection(ssoOrg, {
      workosConnectionId: secondConn,
      workosOrganizationId,
    });
    const multiConn = await grants.refreshFirstParty({
      environment,
      tokenHash: sha256(ssoExchanged.refreshToken),
      grantId: ssoExchanged.grantId,
      clientId: 'kilo-cli',
      proof: proofOf(ssoCode.jkt),
      requestedOrgId: ssoOrg,
      scopes: [KILO_API_UTS_SCOPES.permissionPolicyRead],
      resources: ['kilo-api'],
    });
    expect(multiConn).toEqual({ outcome: 'invalid_grant' });
    authorityFixture.connectionStatus(secondConn, 'inactive');

    // Disabling the original WorkOS connection fails closed terminally via originalConnectionLive.
    authorityFixture.connectionStatus(workosConnectionId, 'inactive');
    const disabledConn = await grants.refreshFirstParty({
      environment,
      tokenHash: sha256(ssoExchanged.refreshToken),
      grantId: ssoExchanged.grantId,
      clientId: 'kilo-cli',
      proof: proofOf(ssoCode.jkt),
      requestedOrgId: ssoOrg,
      scopes: [KILO_API_UTS_SCOPES.permissionPolicyRead],
      resources: ['kilo-api'],
    });
    expect(disabledConn).toEqual({ outcome: 'invalid_grant' });
  });
});

describe('kilo-mobile silent org mint on refreshFirstParty', () => {
  const {
    autoRoutingRead,
    autoRoutingWrite,
    cloudAgentSessionsRead,
    cloudAgentOrgSessionHistoryHydrate,
    codeReviewsWrite,
    cloudAgentSessionsWrite,
  } = KILO_API_UTS_SCOPES;

  async function issueMobileGrant(
    accountId: string,
    scopes: string[],
    overrides: Partial<IssueCodeInput> = {}
  ) {
    const sortedScopes = [...new Set(scopes)].sort();
    const jkt = randomBytes(32);
    const code = token();
    const verifier = token();
    const challenge = sha256(verifier).toString('base64url');
    const issued = await grants.issueCode({
      environment,
      codeHash: sha256(code),
      client: { kind: 'first_party', clientId: KILO_MOBILE_CLIENT_ID, dpopJkt: jkt },
      accountId,
      browserSessionId: null,
      redirectUri: KILO_MOBILE_REDIRECT_URI,
      audiences: [...new Set(sortedScopes.map(scope => scope.split(':')[0]))],
      scopes: sortedScopes,
      orgId: null,
      codeChallenge: challenge,
      authTime: new Date(),
      amr: ['passkey'],
      ...overrides,
    });
    expect(issued).toMatchObject({ outcome: 'issued' });
    await identityStoreAttestations(new IdentityStore(app)).exempt({
      environment,
      codeHash: sha256(code),
    });
    const exchanged = exchangeInput(
      { code, verifier, challenge, jkt },
      {
        clientId: KILO_MOBILE_CLIENT_ID,
        redirectUri: KILO_MOBILE_REDIRECT_URI,
        binding: {
          kind: 'first_party',
          proof: proofOf(jkt),
          clientClass: 'mobile',
          device: { ...device, platform: 'ios' },
        },
      }
    );
    expect(await grants.exchangeCode(exchanged)).toMatchObject({ outcome: 'issued' });
    return { jkt, exchanged };
  }

  it.each([
    ['consented sessions.read', true, cloudAgentSessionsRead, 'open', 'issued'],
    [
      'consented org-session-history.hydrate',
      true,
      cloudAgentOrgSessionHistoryHydrate,
      'open',
      'issued',
    ],
    ['consented code-reviews.write', true, codeReviewsWrite, 'open', 'issued'],
    ['old grant missing scope', false, cloudAgentOrgSessionHistoryHydrate, 'open', 'invalid_scope'],
    ['consented sessions.write', true, cloudAgentSessionsWrite, 'open', 'issued'],
    ['consented auto-routing.read', true, autoRoutingRead, 'open', 'issued'],
    ['consented auto-routing.write', true, autoRoutingWrite, 'open', 'issued'],
    ['unheld sessions.write', false, cloudAgentSessionsWrite, 'open', 'invalid_scope'],
    ['unheld auto-routing.read', false, autoRoutingRead, 'open', 'invalid_scope'],
    ['unheld auto-routing.write', false, autoRoutingWrite, 'open', 'invalid_scope'],
    ['SSO sessions.write', true, cloudAgentSessionsWrite, 'sso', 'interaction_required'],
    ['SSO auto-routing.read', true, autoRoutingRead, 'sso', 'interaction_required'],
    ['SSO auto-routing.write', true, autoRoutingWrite, 'sso', 'interaction_required'],
    [
      'non-allowlisted pending-interactions.read',
      true,
      KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE,
      'open',
      'invalid_scope',
    ],
    ['non-member org', true, cloudAgentSessionsRead, 'other', 'org_denied'],
    ['enforced SSO without SSO proof', true, codeReviewsWrite, 'sso', 'interaction_required'],
    ['misconfigured SSO org', true, cloudAgentSessionsRead, 'broken_sso', 'interaction_required'],
  ] as const)('mobile silent org mint: %s', async (_label, consented, scope, orgKind, outcome) => {
    const accountId = await insertAccount(owner);
    const orgId = randomUUID();
    authorityFixture
      .organization(orgId)
      .policy(orgId, orgKind === 'sso' || orgKind === 'broken_sso' ? 'required' : 'off');
    if (orgKind !== 'other') authorityFixture.member(accountId, orgId, 'member');
    if (orgKind === 'sso') {
      authorityFixture.domain(orgId, 'mobile-sso.example.test', 'verified').connection(orgId, {
        workosConnectionId: `conn_${randomUUID().slice(0, 8)}`,
        workosOrganizationId: `org_${randomUUID().slice(0, 8)}`,
      });
    }
    const grantedScopes = [KILO_API_PROFILE_READ_SCOPE, ...(consented ? [scope] : [])];
    const { jkt, exchanged } = await issueMobileGrant(accountId, grantedScopes);

    const refreshed = await grants.refreshFirstParty({
      environment,
      tokenHash: sha256(exchanged.refreshToken),
      grantId: exchanged.grantId,
      clientId: KILO_MOBILE_CLIENT_ID,
      proof: proofOf(jkt),
      requestedOrgId: orgId.toUpperCase(),
      scopes: [scope],
      resources: ['kilo-api'],
    });
    if (outcome === 'issued') {
      expect(refreshed).toMatchObject({
        outcome: 'issued',
        orgId,
        orgRole: 'member',
        ssoOrganizationId: null,
        scopes: [scope],
      });
    } else {
      expect(refreshed).toEqual({ outcome });
      // Non-terminal org refusals keep the primary personal grant live.
      const personal = await grants.refreshFirstParty({
        environment,
        tokenHash: sha256(exchanged.refreshToken),
        grantId: exchanged.grantId,
        clientId: KILO_MOBILE_CLIENT_ID,
        proof: proofOf(jkt),
        scopes: [KILO_API_PROFILE_READ_SCOPE],
        resources: ['kilo-api'],
      });
      expect(personal).toMatchObject({
        outcome: 'issued',
        orgId: null,
        scopes: [KILO_API_PROFILE_READ_SCOPE],
      });
    }
  });

  it('reuses matching WorkOS SSO proof on a mobile personal grant for SSO-enforced orgs and refuses other orgs or widget child grants', async () => {
    const accountId = await insertAccount(owner);
    const ssoOrg = randomUUID();
    const otherSsoOrg = randomUUID();
    const openOrg = randomUUID();
    const workosConnectionId = `conn_${randomUUID().slice(0, 8)}`;
    const workosOrganizationId = `org_${randomUUID().slice(0, 8)}`;
    authorityFixture
      .organization(ssoOrg)
      .policy(ssoOrg, 'required')
      .domain(ssoOrg, 'mobile-match.example.test', 'verified')
      .member(accountId, ssoOrg, 'owner')
      .connection(ssoOrg, { workosConnectionId, workosOrganizationId });
    authorityFixture
      .organization(otherSsoOrg)
      .policy(otherSsoOrg, 'required')
      .domain(otherSsoOrg, 'mobile-other.example.test', 'verified')
      .member(accountId, otherSsoOrg, 'member')
      .connection(otherSsoOrg, {
        workosConnectionId: `conn_${randomUUID().slice(0, 8)}`,
        workosOrganizationId: `org_${randomUUID().slice(0, 8)}`,
      });
    authorityFixture
      .organization(openOrg)
      .policy(openOrg, 'off')
      .member(accountId, openOrg, 'member');

    const ssoSessionId = randomUUID();
    const ssoAuthTime = new Date();
    await owner.query(
      `INSERT INTO uts.browser_sessions (id, account_id, token_hash, auth_time, amr,
         idle_expires_at, expires_at, sso_connection_id, sso_organization_id)
       VALUES ($1, $2, $3, $4, '{sso}', now() + interval '1 day', now() + interval '2 days', $5, $6)`,
      [
        ssoSessionId,
        accountId,
        randomBytes(32),
        ssoAuthTime,
        workosConnectionId,
        workosOrganizationId,
      ]
    );

    const { jkt, exchanged } = await issueMobileGrant(
      accountId,
      [
        KILO_API_PROFILE_READ_SCOPE,
        KILO_API_HOME_WIDGET_SCOPE,
        cloudAgentSessionsRead,
        cloudAgentOrgSessionHistoryHydrate,
        codeReviewsWrite,
      ],
      { browserSessionId: ssoSessionId, authTime: ssoAuthTime, amr: ['sso'] }
    );

    const matched = await grants.refreshFirstParty({
      environment,
      tokenHash: sha256(exchanged.refreshToken),
      grantId: exchanged.grantId,
      clientId: KILO_MOBILE_CLIENT_ID,
      proof: proofOf(jkt),
      requestedOrgId: ssoOrg,
      scopes: [cloudAgentOrgSessionHistoryHydrate],
      resources: ['kilo-api'],
    });
    expect(matched).toMatchObject({
      outcome: 'issued',
      orgId: ssoOrg,
      orgRole: 'owner',
      ssoOrganizationId: workosOrganizationId,
      scopes: [cloudAgentOrgSessionHistoryHydrate],
    });

    const wrongSsoOrg = await grants.refreshFirstParty({
      environment,
      tokenHash: sha256(exchanged.refreshToken),
      grantId: exchanged.grantId,
      clientId: KILO_MOBILE_CLIENT_ID,
      proof: proofOf(jkt),
      requestedOrgId: otherSsoOrg,
      scopes: [cloudAgentSessionsRead],
      resources: ['kilo-api'],
    });
    expect(wrongSsoOrg).toEqual({ outcome: 'interaction_required' });

    // An SSO-bearing mobile grant against a misconfigured SSO-required org (no live WorkOS
    // connection) exercises selectedOrgAuthorityIsCurrent past the AMR check and answers
    // non-terminal interaction_required.
    const brokenSsoOrg = randomUUID();
    authorityFixture
      .organization(brokenSsoOrg)
      .policy(brokenSsoOrg, 'required')
      .member(accountId, brokenSsoOrg, 'member');
    const brokenSsoWithAmr = await grants.refreshFirstParty({
      environment,
      tokenHash: sha256(exchanged.refreshToken),
      grantId: exchanged.grantId,
      clientId: KILO_MOBILE_CLIENT_ID,
      proof: proofOf(jkt),
      requestedOrgId: brokenSsoOrg,
      scopes: [cloudAgentSessionsRead],
      resources: ['kilo-api'],
    });
    expect(brokenSsoWithAmr).toEqual({ outcome: 'interaction_required' });

    // A home-widget child grant must never silent-mint for an organization.
    const widgetGrantId = randomUUID();
    const widgetToken = `kilo_rt_${token()}`;
    const widget = await grants.exchangeHomeWidget({
      environment,
      parentTokenHash: sha256(exchanged.refreshToken),
      parentGrantId: exchanged.grantId,
      clientId: KILO_MOBILE_CLIENT_ID,
      proof: proofOf(jkt),
      scope: KILO_API_HOME_WIDGET_SCOPE,
      orgId: null,
      widgetGrantId,
      widgetTokenHash: sha256(widgetToken),
    });
    expect(widget).toMatchObject({ outcome: 'issued' });

    const childSilentOrg = await grants.refreshFirstParty({
      environment,
      tokenHash: sha256(widgetToken),
      grantId: widgetGrantId,
      clientId: KILO_MOBILE_CLIENT_ID,
      proof: proofOf(jkt),
      requestedOrgId: openOrg,
      scopes: [cloudAgentSessionsRead],
      resources: ['kilo-api'],
    });
    expect(childSilentOrg).toEqual({ outcome: 'invalid_request' });
  });
});

describe('kilo-cli optional-SSO delegated exchange', () => {
  it('refuses optional-SSO delegated exchange once the grant original WorkOS connection becomes inactive', async () => {
    const accountId = await insertAccount(owner);
    const org = randomUUID();
    const connectionId = `conn_${randomUUID()}`;
    const workosOrg = `org_${randomUUID()}`;
    authorityFixture.member(accountId, org, 'member');
    authorityFixture.policy(org, 'optional');
    authorityFixture.domain(org, `${org}.example`);
    const seeded = authorityFixture.connection(org, {
      workosConnectionId: connectionId,
      workosOrganizationId: workosOrg,
    });
    const code = await issueFirstPartyCode(accountId, { orgId: org }, [
      'kilo-api:cloud-agent.sessions.write',
    ]);
    const exchanged = exchangeInput(code);
    expect((await grants.exchangeCode(exchanged)).outcome).toBe('issued');
    await owner.query(
      'UPDATE uts.refresh_grants SET selected_sso_connection = $2, selected_sso_organization = $3, selected_sso_activation = $4 WHERE id = $1',
      [exchanged.grantId, connectionId, workosOrg, seeded.selectedSsoActivation]
    );
    const attempt = () =>
      grants.exchangeDelegated({
        environment,
        actor: 'cloud-agent-next',
        accountId,
        clientKind: 'first_party',
        clientId: 'kilo-cli',
        grantId: exchanged.grantId,
        orgId: org,
        subjectScope: 'kilo-api:cloud-agent.sessions.write',
        scope: 'kilo-gateway:inference',
        lifetimeSeconds: 60,
        subjectIssuedAt: new Date(),
        subjectTokenId: randomUUID(),
        subjectKid: 'uts-test-kid-1',
      });
    expect((await attempt()).outcome).toBe('issued');
    authorityFixture.connectionStatus(connectionId, 'inactive');
    expect((await attempt()).outcome).toBe('invalid_grant');
  });
});

describe('single-use jti ledger', () => {
  it('accepts an id once per namespace and keeps it until its expiry', async () => {
    const jkt = sha256(`ledger-${randomUUID()}`);
    const jti = token();
    const expiresAt = new Date(Date.now() + 90_000);
    expect(await grants.consumeJti({ jkt, jti, expiresAt })).toBe(true);
    expect(await grants.consumeJti({ jkt, jti, expiresAt })).toBe(false);
    // Another namespace (a key thumbprint, or the pushed request namespace) has its own ids.
    expect(await grants.consumeJti({ jkt: sha256(`other-${randomUUID()}`), jti, expiresAt })).toBe(
      true
    );
    const stored = await owner.query<{ expires_at: Date }>(
      'SELECT expires_at FROM uts.dpop_proofs WHERE jkt = $1 AND jti = $2',
      [jkt, jti]
    );
    expect(stored.rows.map(row => row.expires_at.getTime())).toEqual([expiresAt.getTime()]);
  });
});

describe('RFC 9396 authorization details from /authorize to /token', () => {
  const issuer = UTS_ENDPOINTS.development.issuer;
  const redirect = 'https://client.example.com/callback';
  const details = [
    {
      type: 'kilo_mcp_tool',
      server: 'github',
      actions: ['read_file', 'search_code'],
      repo: 'Kilo-Org/cloud',
      max_usd: 5,
    },
  ];
  const config: TokenDeps['config'] = {
    environment,
    endpoints: UTS_ENDPOINTS.development,
    jurisdiction: 'none',
    relyingParty: { rpId: 'localhost', origins: ['http://localhost'] },
    managerBaseUrl: null,
    loginRotation: { status: 'off' },
  };
  let signingKey: GenerateKeyPairResult;
  beforeAll(async () => {
    signingKey = await generateKeyPair('EdDSA');
  });
  const tokenDeps: TokenDeps = {
    config,
    grants: work => work(grants),
    refusals: {
      write: async () => undefined,
      background: () => undefined,
      windows: new Map(),
      now: Date.now,
    },
    scopes: utsScopeEntry,
    sign: async (_grant, claims) => ({
      status: 'signed',
      tokens: await Promise.all(
        claims.map(claim =>
          new SignJWT(claim)
            .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt' })
            .sign(signingKey.privateKey)
        )
      ),
    }),
    publish: async () => 'published',
    deviceCodeGrant: async () => ({ status: 'off' }),
    webClient: async () => null,
    exchange: null,
    homeWidgetGrant: async () => {
      throw new Error('unexpected home-widget exchange');
    },
    attestation: async () => ({ kind: 'unavailable' }),
  };
  const tokenRequest = (fields: Record<string, string>) =>
    handleToken(
      new Request(`${issuer}/token`, { method: 'POST', body: new URLSearchParams(fields) }),
      tokenDeps
    );

  /** Authorizes through `/authorize` with an approving hand-off, then redeems the code. */
  async function authorizeAndRedeem(authorizationDetails?: string) {
    const accountId = await insertAccount(owner);
    const { clientId, consentId } = await thirdPartyConsent(
      accountId,
      `{${KILO_MCP_CATALOG_READ_SCOPE}}`
    );
    const verifier = token();
    const url = new URL(`${issuer}/authorize`);
    for (const [name, value] of Object.entries({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: redirect,
      scope: KILO_MCP_CATALOG_READ_SCOPE,
      code_challenge: sha256(verifier).toString('base64url'),
      code_challenge_method: 'S256',
      ...(authorizationDetails === undefined
        ? {}
        : { authorization_details: authorizationDetails }),
    })) {
      url.searchParams.set(name, value);
    }
    const handedOff: PendingAuthorization[] = [];
    const authorized = await handleAuthorize(new Request(url), {
      config,
      grants: work => work(grants),
      scopes: utsScopeEntry,
      handoff: async (_request, pending) => {
        handedOff.push(pending);
        return {
          status: 'approved',
          approval: {
            clientKind: 'third_party',
            consentId,
            accountId,
            browserSessionId: null,
            authTime: new Date(),
            amr: ['passkey'],
            orgId: null,
          },
        };
      },
      clients: async () => ({
        kind: 'client',
        client: {
          clientId,
          name: 'Example',
          redirectUris: [redirect],
          authorizationCode: true,
          deviceGrant: false,
        },
      }),
      web: { keys: async () => ({ status: 'unconfigured' as const }) },
      attestation: { kind: 'refused' as const, problems: [] },
    });
    if (authorized.status !== 302) {
      return { authorized, handedOff, clientId, accountId, exchanged: null };
    }
    const code = new URL(authorized.headers.get('Location') ?? '').searchParams.get('code') ?? '';
    const exchanged = await tokenRequest({
      grant_type: 'authorization_code',
      client_id: clientId,
      code,
      code_verifier: verifier,
      redirect_uri: redirect,
    });
    return { authorized, handedOff, clientId, accountId, exchanged };
  }

  it('binds the details to the code, the token response, every token and every refresh', async () => {
    const { handedOff, clientId, exchanged } = await authorizeAndRedeem(JSON.stringify(details));
    expect(handedOff.map(pending => pending.authorizationDetails)).toEqual([details]);
    if (exchanged === null) throw new Error('expected a code');
    expect(exchanged.status).toBe(200);
    const body = TokenResponseSchema.parse(await exchanged.json());
    expect(body.authorization_details).toEqual(details);
    const { payload } = await jwtVerify(body.access_token, signingKey.publicKey, {
      audience: 'kilo-mcp',
    });
    expect(payload.authorization_details).toEqual(details);

    const refreshed = await tokenRequest({
      grant_type: 'refresh_token',
      client_id: clientId,
      refresh_token: body.refresh_token ?? '',
    });
    expect(refreshed.status).toBe(200);
    const renewed = TokenResponseSchema.parse(await refreshed.json());
    expect(renewed.authorization_details).toEqual(details);
    const { payload: renewedPayload } = await jwtVerify(
      renewed.access_token,
      signingKey.publicKey,
      {
        audience: 'kilo-mcp',
      }
    );
    expect(renewedPayload.authorization_details).toEqual(details);

    // Storage keeps only a bounded JSON array, whatever writes the row.
    for (const table of ['authorization_codes', 'third_party_grant_families']) {
      expect(
        await sqlStateOf(() =>
          owner.query(
            `UPDATE uts.${table} SET authorization_details = '{"type":"kilo_mcp_tool"}'::jsonb
             WHERE client_id = $1`,
            [clientId]
          )
        )
      ).toBe('23514');
    }
  });

  it('keeps a scope-only grant free of the member and the claim', async () => {
    const { handedOff, exchanged } = await authorizeAndRedeem();
    expect(handedOff[0]).not.toHaveProperty('authorizationDetails');
    if (exchanged === null) throw new Error('expected a code');
    const body = TokenResponseSchema.parse(await exchanged.json());
    expect(body).not.toHaveProperty('authorization_details');
    const { payload } = await jwtVerify(body.access_token, signingKey.publicKey, {
      audience: 'kilo-mcp',
    });
    expect(payload).not.toHaveProperty('authorization_details');
  });

  it('answers invalid_authorization_details before the hand-off and stores no code', async () => {
    for (const value of [
      '[{"type":"payment_initiation"}]',
      '{"type":"kilo_mcp_tool"}',
      '[{"type":"kilo_mcp_tool"',
    ]) {
      const { authorized, handedOff, accountId } = await authorizeAndRedeem(value);
      expect(authorized.status).toBe(400);
      expect(await authorized.json()).toMatchObject({ error: 'invalid_authorization_details' });
      expect(handedOff).toEqual([]);
      const { rows } = await owner.query(
        'SELECT 1 FROM uts.authorization_codes WHERE account_id = $1',
        [accountId]
      );
      expect(rows).toEqual([]);
    }
  });

  it('stores, consumes once, enforces client_id/expiry, atomically consumes DPoP jti, and guards UPDATE/DELETE on pushed_authorization_requests', async () => {
    const hash = randomBytes(32);
    const jkt = randomBytes(32);
    const jti = `par-db-${randomUUID()}`;
    const future = new Date(Date.now() + 90_000);

    expect(
      await grants.storePushedRequest({
        requestHash: hash,
        clientId: 'kilo-cli',
        params: 'scope=kilo-gateway%3Ainference',
        expiresAt: future,
        dpopProof: { jkt, jti, expiresAt: future },
      })
    ).toBe('stored');

    // Replaying the same DPoP jti fails atomically without storing a new row.
    const secondHash = randomBytes(32);
    expect(
      await grants.storePushedRequest({
        requestHash: secondHash,
        clientId: 'kilo-cli',
        params: 'scope=kilo-gateway%3Ainference',
        expiresAt: future,
        dpopProof: { jkt, jti, expiresAt: future },
      })
    ).toBe('dpop_replayed');
    expect(
      await grants.consumePushedRequest({ requestHash: secondHash, clientId: 'kilo-cli' })
    ).toBeNull();

    // Duplicate requestHash with a fresh DPoP proof returns collision AND rolls back the proof
    // jti so a retry with a fresh requestHash and the same DPoP proof succeeds.
    const collisionJti = `par-coll-${randomUUID()}`;
    expect(
      await grants.storePushedRequest({
        requestHash: hash,
        clientId: 'kilo-cli',
        params: 'scope=kilo-gateway%3Ainference',
        expiresAt: future,
        dpopProof: { jkt, jti: collisionJti, expiresAt: future },
      })
    ).toBe('collision');
    const retryHash = randomBytes(32);
    expect(
      await grants.storePushedRequest({
        requestHash: retryHash,
        clientId: 'kilo-cli',
        params: 'scope=kilo-gateway%3Ainference',
        expiresAt: future,
        dpopProof: { jkt, jti: collisionJti, expiresAt: future },
      })
    ).toBe('stored');

    // Wrong client_id returns null and leaves the row consumable for the owning client.
    expect(
      await grants.consumePushedRequest({ requestHash: hash, clientId: 'kilo-web' })
    ).toBeNull();

    // App role cannot mutate params (column-level privilege) or delete an unexpired row (trigger).
    expect(
      await sqlStateOf(() =>
        app.query(
          `UPDATE uts.pushed_authorization_requests SET params = 'tampered' WHERE request_hash = $1`,
          [hash]
        )
      )
    ).toBe('42501');
    expect(
      await sqlStateOf(() =>
        app.query(`DELETE FROM uts.pushed_authorization_requests WHERE request_hash = $1`, [hash])
      )
    ).toBe('23514');

    // Owning client consumes once; second consume returns null and consumed_at cannot be reset.
    expect(await grants.consumePushedRequest({ requestHash: hash, clientId: 'kilo-cli' })).toBe(
      'scope=kilo-gateway%3Ainference'
    );
    expect(
      await grants.consumePushedRequest({ requestHash: hash, clientId: 'kilo-cli' })
    ).toBeNull();
    expect(
      await sqlStateOf(() =>
        app.query(
          `UPDATE uts.pushed_authorization_requests SET consumed_at = NULL WHERE request_hash = $1`,
          [hash]
        )
      )
    ).toBe('23514');

    // Expired rows are never consumed.
    const expiredHash = randomBytes(32);
    expect(
      await grants.storePushedRequest({
        requestHash: expiredHash,
        clientId: 'kilo-cli',
        params: 'scope=kilo-gateway%3Ainference',
        expiresAt: new Date(Date.now() - 5_000),
      })
    ).toBe('stored');
    expect(
      await grants.consumePushedRequest({ requestHash: expiredHash, clientId: 'kilo-cli' })
    ).toBeNull();
  });
});
