import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE } from '@kilocode/uts-contracts';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { identityStoreAttestations, type AttestationStore } from '../../src/attest/store';
import { IdentityStore } from '../../src/db/client';
import type {
  DeviceContext,
  ExchangeCodeInput,
  FirstPartyRefreshInput,
  GrantStore,
} from '../../src/grants/store';
import { identityStoreGrants } from '../../src/grants/store';
import { TestDatabase, insertAccount } from './harness';
import { mirrorAuthorityPorts } from './sso-stub';

/**
 * The mobile app's organization-bound grant (UTR-5F-1): `kilo-mobile` names one organization and
 * a set of narrow scopes, exchanges its code, and refreshes while its membership is active — and
 * stops when the membership ends or the organization's SSO policy needs a sign-in method the grant
 * does not carry. The selected-organization pending-interactions read stays a browser sign-in's
 * grant: the native flow has no browser session to prove the selected SSO.
 */

const MOBILE_REDIRECT = 'com.kilocode.kiloapp:/oauth/callback';
const SCOPES = [
  'kilo-api:cloud-agent.sessions.read',
  'kilo-api:cloud-agent.sessions.write',
  'kilo-api:organizations.read',
  'kilo-api:profile.read',
];
const environment = 'development';

let db: TestDatabase;
let owner: pg.Client;
let app: pg.Client;
let grants: GrantStore;
let attestations: AttestationStore;

beforeAll(async () => {
  db = await TestDatabase.create();
  owner = await db.connectAsOwner();
  app = await db.connect('uts_app_a');
  grants = identityStoreGrants(new IdentityStore(app), mirrorAuthorityPorts(owner));
  attestations = identityStoreAttestations(new IdentityStore(app));
});
afterAll(() => db.drop());

const sha256 = (value: string) => createHash('sha256').update(value).digest();
const token = () => randomBytes(32).toString('base64url');
const proofOf = (jkt: Buffer) => ({ jkt, jti: randomUUID() });
const device: DeviceContext = {
  label: 'Kilo',
  platform: 'ios',
  clientIp: '192.0.2.10',
  asn: 64500,
  country: 'DE',
  city: 'Berlin',
};

async function issueCode(
  accountId: string,
  orgId: string | null,
  scopes: readonly string[] = SCOPES
): Promise<{ code: string; challenge: string; jkt: Buffer; scopes: readonly string[] }> {
  const code = token();
  const verifier = token();
  const challenge = sha256(verifier).toString('base64url');
  const jkt = randomBytes(32);
  const result = await grants.issueCode({
    environment,
    codeHash: sha256(code),
    client: { kind: 'first_party', clientId: 'kilo-mobile', dpopJkt: jkt },
    accountId,
    browserSessionId: null,
    redirectUri: MOBILE_REDIRECT,
    audiences: [...new Set(scopes.map(scope => scope.split(':')[0]))],
    scopes,
    orgId,
    codeChallenge: challenge,
    authTime: new Date(),
    amr: ['oauth'],
  });
  expect(result).toMatchObject({ outcome: 'issued' });
  // Development without attestation config marks the code exempt, as the Worker does (Q67).
  await attestations.exempt({ environment, codeHash: sha256(code) });
  return { code, challenge, jkt, scopes };
}

function exchange(
  source: { code: string; challenge: string; jkt: Buffer; scopes: readonly string[] },
  overrides: Partial<ExchangeCodeInput> = {}
) {
  const refreshToken = `kilo_rt_${token()}`;
  const input: FirstPartyRefreshInput = {
    environment,
    tokenHash: sha256(refreshToken),
    grantId: randomUUID(),
    clientId: 'kilo-mobile',
    proof: proofOf(source.jkt),
    scopes: null,
    resources: null,
  };
  const code: ExchangeCodeInput = {
    environment,
    codeHash: sha256(source.code),
    clientId: 'kilo-mobile',
    redirectUri: MOBILE_REDIRECT,
    codeChallenge: source.challenge,
    binding: {
      kind: 'first_party',
      proof: proofOf(source.jkt),
      clientClass: 'mobile',
      device,
    },
    grantId: input.grantId,
    refreshTokenHash: input.tokenHash,
    scopes: null,
    resources: null,
    ...overrides,
  };
  return { code, refresh: input };
}

describe('mobile organization-bound grant', () => {
  it('issues, exchanges and refreshes with the organization and its narrow scopes', async () => {
    const accountId = await insertAccount(owner);
    const orgId = randomUUID();
    await owner.query(
      `INSERT INTO uts.org_memberships (org_id, account_id, role, event_version)
       VALUES ($1, $2, 'member', 1)`,
      [orgId, accountId]
    );
    const fixture = await issueCode(accountId, orgId);
    const { code, refresh } = exchange(fixture);

    const exchanged = await grants.exchangeCode(code);
    expect(exchanged).toMatchObject({ outcome: 'issued', orgId, subjectId: accountId });
    expect(exchanged).toMatchObject({ scopes: expect.arrayContaining([...SCOPES]) });

    const refreshed = await grants.refreshFirstParty({
      ...refresh,
      scopes: ['kilo-api:organizations.read', 'kilo-api:profile.read'],
    });
    expect(refreshed).toMatchObject({
      outcome: 'issued',
      orgId,
      orgRole: 'member',
      scopes: ['kilo-api:organizations.read', 'kilo-api:profile.read'],
    });
  });

  it('stops when the membership ends', async () => {
    const accountId = await insertAccount(owner);
    const orgId = randomUUID();
    await owner.query(
      `INSERT INTO uts.org_memberships (org_id, account_id, role, event_version)
       VALUES ($1, $2, 'member', 1)`,
      [orgId, accountId]
    );
    const { code, refresh } = exchange(await issueCode(accountId, orgId));
    await grants.exchangeCode(code);
    await owner.query(
      `UPDATE uts.org_memberships SET status = 'removed', removed_at = now() WHERE org_id = $1`,
      [orgId]
    );
    expect(await grants.refreshFirstParty(refresh)).toEqual({ outcome: 'invalid_grant' });
  });

  it('stops when the organization requires SSO the grant did not use', async () => {
    const accountId = await insertAccount(owner);
    const orgId = randomUUID();
    await owner.query(
      `INSERT INTO uts.org_memberships (org_id, account_id, role, event_version)
       VALUES ($1, $2, 'member', 1)`,
      [orgId, accountId]
    );
    const { code, refresh } = exchange(await issueCode(accountId, orgId));
    await grants.exchangeCode(code);
    await owner.query(
      `INSERT INTO uts.org_sso_policies (org_id, enforcement, event_version)
       VALUES ($1, 'required', 1)`,
      [orgId]
    );
    expect(await grants.refreshFirstParty(refresh)).toEqual({ outcome: 'invalid_grant' });
  });

  it('keeps the selected-organization pending read a browser sign-in grant', async () => {
    const accountId = await insertAccount(owner);
    const orgId = randomUUID();
    await owner.query(
      `INSERT INTO uts.org_memberships (org_id, account_id, role, event_version)
       VALUES ($1, $2, 'member', 1)`,
      [orgId, accountId]
    );
    const scopes = [KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE];
    const code = token();
    const result = await grants.issueCode({
      environment,
      codeHash: sha256(code),
      client: { kind: 'first_party', clientId: 'kilo-mobile', dpopJkt: randomBytes(32) },
      accountId,
      browserSessionId: null,
      redirectUri: MOBILE_REDIRECT,
      audiences: ['kilo-api'],
      scopes,
      orgId,
      codeChallenge: sha256(token()).toString('base64url'),
      authTime: new Date(),
      amr: ['oauth'],
    });
    expect(result).toEqual({ outcome: 'access_denied' });
  });
});
