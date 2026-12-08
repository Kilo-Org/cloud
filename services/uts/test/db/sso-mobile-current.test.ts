import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE,
  KILO_MOBILE_CLIENT_ID,
  type SelectedOrganizationMobileCurrentRequest,
  type UtsOrgsListResponse,
  type UtsSsoResolveResponse,
} from '@kilocode/uts-contracts';
import { expect, it } from 'vitest';
import { IdentityStore } from '../../src/db/client';
import { identityStoreSignIn } from '../../src/signin/store';
import type { AuthorityPorts } from '../../src/sso-authority/ports';
import { selectedOrganizationMobileCurrent } from '../../src/subjects/selected-organization';
import { TestDatabase, insertAccount, insertDeviceSession } from './harness';
import { mirrorAuthorityPorts } from './sso-stub';

/** An optional-SSO organization whose authority the scope carries anyway. */
function optionalPorts(orgId: string): AuthorityPorts {
  return {
    orgs: async () =>
      ({
        outcome: 'ok',
        organizations: [
          { id: orgId, name: 'Optional', role: 'member', ssoEnforcement: 'optional' },
        ],
      }) satisfies UtsOrgsListResponse,
    sso: async () =>
      ({
        outcome: 'ok',
        appOrganizationId: orgId,
        orgName: 'Optional',
        workosOrganizationId: 'org_optional',
        workosConnectionIds: ['conn_optional'],
        workosConnectionId: 'conn_optional',
        verifiedDomains: ['optional.example'],
        enforcement: 'optional',
      }) satisfies UtsSsoResolveResponse,
  };
}

it('matches mobile current through the store against an active, row-locked and removed membership', async () => {
  const db = await TestDatabase.create();
  const cleanup: Promise<unknown>[] = [];
  try {
    const owner = await db.connectAsOwner();
    const orgId = randomUUID();
    const subject = await insertAccount(owner);
    const device = await insertDeviceSession(owner, subject, 'mobile');
    await owner.query(
      `insert into uts.sso_connections (org_id, workos_connection_id, workos_organization_id)
       values ($1, 'conn_mobile', 'org_mobile')`,
      [orgId]
    );
    await owner.query(
      `insert into uts.org_memberships (org_id, account_id, role, event_version) values ($1, $2, 'member', 1)`,
      [orgId, subject]
    );
    const scope = KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE;
    const grantId = randomUUID();
    await owner.query(
      `insert into uts.refresh_grants (id, account_id, device_session_id, client_id, client_class,
        token_hash, dpop_jkt, allowed_scopes, org_id, idle_expires_at, expires_at,
        selected_sso_connection, selected_sso_organization, selected_sso_activation)
       select $1, $2, $3, $4, 'mobile', decode(repeat('00', 32), 'hex'), decode(repeat('01', 32), 'hex'),
         array[$5::text], $6, now()+interval '1 hour', now()+interval '1 day',
         workos_connection_id, workos_organization_id, selected_sso_activation
       from uts.sso_connections where org_id = $6`,
      [grantId, subject, device, KILO_MOBILE_CLIENT_ID, scope, orgId]
    );
    const readCurrent = selectedOrganizationMobileCurrent(
      { IDENTITY_STORE: { connectionString: db.url('uts_app_a') } },
      {
        waitUntil: promise => {
          cleanup.push(promise);
        },
      },
      mirrorAuthorityPorts(owner)
    );
    if (!readCurrent) throw new Error('Loopback identity store binding not ready');
    const request: SelectedOrganizationMobileCurrentRequest = {
      grantId,
      subject,
      clientId: KILO_MOBILE_CLIENT_ID,
      scope,
      organizationId: orgId,
    };
    expect(await readCurrent(request)).toEqual({ current: true });
    await owner.query('begin');
    await owner.query('select 1 from uts.refresh_grants where id = $1 for update', [grantId]);
    await expect(readCurrent(request)).rejects.toMatchObject({ sqlState: '55P03' });
    await owner.query('rollback');
    await owner.query(
      `update uts.org_memberships set status = 'removed', removed_at = now(), event_version = 2
       where org_id = $1 and account_id = $2`,
      [orgId, subject]
    );
    expect(await readCurrent(request)).toEqual({ current: false });
  } finally {
    await Promise.all(cleanup);
    await db.drop();
  }
});

it('refuses an optional organization’s scope that carries another organization’s proof', async () => {
  const db = await TestDatabase.create();
  const cleanup: Promise<unknown>[] = [];
  try {
    const owner = await db.connectAsOwner();
    const orgId = randomUUID();
    const subject = await insertAccount(owner);
    const device = await insertDeviceSession(owner, subject, 'mobile');
    const scope = KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE;
    const grantId = randomUUID();
    await owner.query(
      `insert into uts.refresh_grants (id, account_id, device_session_id, client_id, client_class,
        token_hash, dpop_jkt, allowed_scopes, org_id, idle_expires_at, expires_at,
        selected_sso_connection, selected_sso_organization, selected_sso_activation)
       values ($1, $2, $3, $4, 'mobile', decode(repeat('00', 32), 'hex'),
         decode(repeat('01', 32), 'hex'), array[$5::text], $6, now()+interval '1 hour',
         now()+interval '1 day', 'conn_foreign', 'org_foreign', gen_random_uuid())`,
      [grantId, subject, device, KILO_MOBILE_CLIENT_ID, scope, orgId]
    );
    const readCurrent = selectedOrganizationMobileCurrent(
      { IDENTITY_STORE: { connectionString: db.url('uts_app_a') } },
      {
        waitUntil: promise => {
          cleanup.push(promise);
        },
      },
      optionalPorts(orgId)
    );
    if (!readCurrent) throw new Error('Loopback identity store binding not ready');
    const request: SelectedOrganizationMobileCurrentRequest = {
      grantId,
      subject,
      clientId: KILO_MOBILE_CLIENT_ID,
      scope,
      organizationId: orgId,
    };
    // Optional enforcement is not an excuse: the scope always carries the selected proof.
    expect(await readCurrent(request)).toEqual({ current: false });
    await owner.query(
      `update uts.refresh_grants set selected_sso_connection = 'conn_optional',
         selected_sso_organization = 'org_optional' where id = $1`,
      [grantId]
    );
    expect(await readCurrent(request)).toEqual({ current: true });
    // A prepared credential removal fences the subject: the grant is not current at once.
    await owner.query(
      `insert into uts.authority_holds (intent_id, subject, predecessor_version, last_version,
         batch_digest, state)
       values ($1, $2, 0, 1, decode(repeat('02', 32), 'hex'), 'prepared')`,
      [randomUUID(), subject]
    );
    expect(await readCurrent(request)).toEqual({ current: false });
  } finally {
    await Promise.all(cleanup);
    await db.drop();
  }
});

it('refuses every stored proof when the checked organization has no WorkOS authority', async () => {
  const db = await TestDatabase.create();
  const cleanup: Promise<unknown>[] = [];
  try {
    const owner = await db.connectAsOwner();
    const app = await db.connect('uts_app_a');
    const orgId = randomUUID();
    const subject = await insertAccount(owner);
    // The scope asks for the organization's authority, but Web holds none: the read ran and
    // answered `not_found`, which is no authority to compare a proof against, not a skipped read.
    const ports: AuthorityPorts = {
      orgs: async () =>
        ({
          outcome: 'ok',
          organizations: [
            { id: orgId, name: 'No IdP', role: 'member', ssoEnforcement: 'optional' },
          ],
        }) satisfies UtsOrgsListResponse,
      sso: async () => ({ outcome: 'not_found' }),
    };
    // A browser session that signed in through another organization's WorkOS identity provider.
    const sessionToken = randomBytes(32);
    await owner.query(
      `INSERT INTO uts.browser_sessions (account_id, token_hash, auth_time, amr,
         sso_connection_id, sso_organization_id, selected_sso_activation,
         idle_expires_at, expires_at)
       VALUES ($1, $2, now(), '{sso}', 'conn_foreign', 'org_foreign', gen_random_uuid(),
         now() + interval '1 day', now() + interval '2 days')`,
      [subject, sessionToken]
    );
    const signIn = identityStoreSignIn(new IdentityStore(app), ports.sso, {
      freshOrgs: ports.orgs,
    });
    // Mobile and MCP selected-organization issuance names this organization: a foreign proof
    // must not stand in for the authority Web does not have.
    expect(
      await signIn.readSession(createHash('sha256').update(sessionToken).digest(), {
        organizationId: orgId,
        requireSso: true,
      })
    ).toBeNull();
    // An existing selected-organization grant is not current either, with a foreign proof or
    // even one that happens to name the ids the organization used to have.
    const device = await insertDeviceSession(owner, subject, 'mobile');
    const grantId = randomUUID();
    const scope = KILO_API_MOBILE_ORG_PENDING_INTERACTIONS_SCOPE;
    await owner.query(
      `insert into uts.refresh_grants (id, account_id, device_session_id, client_id, client_class,
        token_hash, dpop_jkt, allowed_scopes, org_id, idle_expires_at, expires_at,
        selected_sso_connection, selected_sso_organization, selected_sso_activation)
       values ($1, $2, $3, $4, 'mobile', decode(repeat('00', 32), 'hex'),
         decode(repeat('01', 32), 'hex'), array[$5::text], $6, now()+interval '1 hour',
         now()+interval '1 day', 'conn_foreign', 'org_foreign', gen_random_uuid())`,
      [grantId, subject, device, KILO_MOBILE_CLIENT_ID, scope, orgId]
    );
    const readCurrent = selectedOrganizationMobileCurrent(
      { IDENTITY_STORE: { connectionString: db.url('uts_app_a') } },
      {
        waitUntil: promise => {
          cleanup.push(promise);
        },
      },
      ports
    );
    if (!readCurrent) throw new Error('Loopback identity store binding not ready');
    expect(
      await readCurrent({
        grantId,
        subject,
        clientId: KILO_MOBILE_CLIENT_ID,
        scope,
        organizationId: orgId,
      })
    ).toEqual({ current: false });
  } finally {
    await Promise.all(cleanup);
    await db.drop();
  }
});
