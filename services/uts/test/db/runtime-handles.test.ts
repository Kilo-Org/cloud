import { randomUUID } from 'node:crypto';
import type { RuntimeHandleBinding } from '@kilocode/uts-contracts';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { IdentityStore } from '../../src/db/client';
import {
  issueRuntimeHandle,
  readRuntimeHandleForVerify,
  recheckRuntimeHandle,
  runtimeHandleAuthorityAllowed,
  runtimeHandleClaims,
} from '../../src/local-credentials/runtime-handle-store';
import { identityStoreSandboxGrants } from '../../src/sandbox/store';
import { resolveOrgAuthorityOrNull, type AuthorityPorts } from '../../src/sso-authority/ports';
import { insertAccount, randomHash, TestDatabase } from './harness';
import { AuthorityFixture } from './sso-stub';

/** The in-memory organization authority each store in this file reads. */
const authorityFixture = new AuthorityFixture();

let db: TestDatabase;
let owner: pg.Client;
let app: pg.Client;

beforeAll(async () => {
  db = await TestDatabase.create();
  owner = await db.connectAsOwner();
  app = await db.connect('uts_app_a');
});
afterAll(async () => db?.drop());

async function grant() {
  const accountId = await insertAccount(owner);
  const iat = Math.floor(Date.now() / 1000);
  const sessionId = `agent_${randomUUID()}`;
  // The C5 launch reserves the grant under `<session>:<generation>`; the handle keeps the session.
  const binding = {
    sessionId,
    sandboxSessionKey: `${sessionId}:0`,
    kiloSessionId: `ses_${randomUUID()}`,
    grantId: randomUUID(),
    authorizationId: randomUUID(),
    allocationId: randomUUID(),
    fence: {
      plane: 'control',
      connectionId: randomUUID(),
      connectionOrdinal: 1,
      providerInstanceId: randomUUID(),
      wrapperInstanceId: randomUUID(),
    },
    mode: 'contained',
    nonce: randomHash().toString('base64url'),
    iat,
    exp: iat + 3_600,
  } satisfies RuntimeHandleBinding;
  const issued = await identityStoreSandboxGrants(
    new IdentityStore(app),
    authorityFixture.ports,
    'development'
  ).issue({
    accountId,
    orgId: null,
    sessionId: binding.sandboxSessionKey,
    authorizationId: binding.authorizationId,
    allocationId: binding.allocationId,
    scopes: ['kilo-api:profile.read'],
    ttlSeconds: 1800,
    requestedAt: new Date(),
  });
  if (issued.outcome !== 'issued' && issued.outcome !== 'existing')
    throw new Error(`sandbox grant refused: ${issued.outcome}`);
  return { accountId, binding, sandboxGrantId: issued.grantId };
}

async function verifyWith(
  store: IdentityStore,
  ports: AuthorityPorts,
  hash: Buffer,
  expiryOnly = false
) {
  const row = await store.drizzle(db => readRuntimeHandleForVerify(db, hash, expiryOnly));
  if (row === null) return null;
  if (expiryOnly || row.orgId === null)
    return runtimeHandleClaims(row.binding, row.accountId, row.orgId);
  const authority = await resolveOrgAuthorityOrNull(ports, row.accountId, row.orgId);
  if (!runtimeHandleAuthorityAllowed(authority)) return null;
  return await store.drizzle(db => recheckRuntimeHandle(db, hash, row, authority));
}

describe('UTS runtime handles', () => {
  async function issue(
    binding: RuntimeHandleBinding,
    hash: Buffer,
    previous: Buffer | null = null
  ) {
    const row = await new IdentityStore(app).transaction(tx =>
      issueRuntimeHandle(tx, 'development', hash, previous, binding, null)
    );
    return { rows: row === null ? [] : [row] };
  }

  async function verify(hash: Buffer, expiryOnly = false) {
    return verifyWith(new IdentityStore(app), authorityFixture.ports, hash, expiryOnly);
  }

  it('binds the live grant and does not extend the deadline or replay a retired connection', async () => {
    const { binding, accountId } = await grant();
    const firstHash = randomHash();
    const denied = await issue({ ...binding, allocationId: randomUUID() }, firstHash);
    expect(denied.rows).toEqual([]);
    const { sandboxSessionKey: _key, ...unkeyed } = binding;
    expect((await issue(unkeyed, firstHash)).rows).toEqual([]);
    const bareSession = await issue(
      { ...binding, sandboxSessionKey: binding.sessionId },
      firstHash
    );
    expect(bareSession.rows).toEqual([]);
    const accepted = await issue(binding, firstHash);
    const first = accepted.rows[0].claims;
    expect(first).toMatchObject({
      userId: accountId,
      sessionId: binding.sessionId,
      sandboxSessionKey: binding.sandboxSessionKey,
      fence: binding.fence,
    });
    expect(first.exp).toBeLessThan(binding.exp);
    expect(await verify(firstHash)).toEqual(first);

    const ignoredHash = randomHash();
    const reissue = await issue(binding, ignoredHash, firstHash);
    expect(reissue.rows).toEqual([{ claims: first, reused: true }]);
    expect(await verify(ignoredHash)).toBeNull();

    const nextBinding = {
      ...binding,
      exp: binding.exp + 1_000,
      fence: { ...binding.fence, connectionId: randomUUID(), connectionOrdinal: 2 },
    };
    const nextHash = randomHash();
    const next = await issue(nextBinding, nextHash);
    expect(next.rows[0]).toEqual({
      reused: false,
      claims: { ...first, fence: nextBinding.fence },
    });
    expect(await verify(firstHash)).toBeNull();
    expect((await issue(binding, randomHash(), firstHash)).rows).toEqual([]);

    await identityStoreSandboxGrants(
      new IdentityStore(app),
      authorityFixture.ports,
      'development'
    ).end({
      environment: 'development',
      sessionId: binding.sandboxSessionKey,
      authorizationId: binding.authorizationId,
      allocationId: binding.allocationId,
    });
    expect(await verify(nextHash)).toBeNull();
    expect((await issue(nextBinding, randomHash(), nextHash)).rows).toEqual([]);
    const audit = await owner.query<{ activity: number }>(
      `
      SELECT (event #>> '{data,activityId}')::integer AS activity FROM uts.audit_events
      WHERE account_id = $1 AND event_type = 'ai.kilo.uts.runtime_handle.issued'
      ORDER BY activity
    `,
      [accountId]
    );
    expect(audit.rows).toEqual([{ activity: 1 }, { activity: 2 }, { activity: 2 }]);
  });

  it('refuses a valid reserved key that belongs to another routing session', async () => {
    const { binding } = await grant();
    const otherSession = `agent_${randomUUID()}`;
    expect((await issue({ ...binding, sessionId: otherSession }, randomHash())).rows).toEqual([]);
    const prefixOnly = await issue(
      { ...binding, sessionId: binding.sessionId.slice(0, -1) },
      randomHash()
    );
    expect(prefixOnly.rows).toEqual([]);
    expect((await issue(binding, randomHash())).rows).toHaveLength(1);
  });

  it('refuses issue or use after the deadline while allowing expiry diagnosis', async () => {
    const { binding, sandboxGrantId } = await grant();
    const hash = randomHash();
    const issued = await issue(binding, hash);
    await owner.query(
      "UPDATE uts.runtime_handles SET expires_at = now() - interval '1 second' WHERE sandbox_grant_id = $1",
      [sandboxGrantId]
    );
    expect(await verify(hash)).toBeNull();
    expect(await verify(hash, true)).toEqual(issued.rows[0].claims);
    expect((await issue(binding, randomHash(), hash)).rows).toEqual([]);
  });

  it('rejects a handle revoked while the live authority read was in flight', async () => {
    const accountId = await insertAccount(owner);
    const orgId = randomUUID();
    authorityFixture.member(accountId, orgId, 'member');
    const iat = Math.floor(Date.now() / 1000);
    const sessionId = `agent_${randomUUID()}`;
    const binding = {
      sessionId,
      sandboxSessionKey: `${sessionId}:0`,
      kiloSessionId: `ses_${randomUUID()}`,
      grantId: randomUUID(),
      authorizationId: randomUUID(),
      allocationId: randomUUID(),
      fence: {
        plane: 'control',
        connectionId: randomUUID(),
        connectionOrdinal: 1,
        providerInstanceId: randomUUID(),
        wrapperInstanceId: randomUUID(),
      },
      mode: 'contained',
      nonce: randomHash().toString('base64url'),
      iat,
      exp: iat + 3_600,
    } satisfies RuntimeHandleBinding;
    const issuedGrant = await identityStoreSandboxGrants(
      new IdentityStore(app),
      authorityFixture.ports,
      'development'
    ).issue({
      accountId,
      orgId,
      sessionId: binding.sandboxSessionKey,
      authorizationId: binding.authorizationId,
      allocationId: binding.allocationId,
      scopes: ['kilo-api:profile.read'],
      ttlSeconds: 1800,
      requestedAt: new Date(),
    });
    if (issuedGrant.outcome !== 'issued' && issuedGrant.outcome !== 'existing')
      throw new Error(`sandbox grant refused: ${issuedGrant.outcome}`);
    const hash = randomHash();
    const store = new IdentityStore(app);
    expect(
      await store.transaction(tx =>
        issueRuntimeHandle(tx, 'development', hash, null, binding, {
          kind: 'member',
          organization: {
            id: orgId,
            name: 'test-org',
            role: 'member',
            ssoEnforcement: 'off',
          },
          sso: { kind: 'not_checked' },
        })
      )
    ).not.toBeNull();
    const base = authorityFixture.ports;
    const ports: AuthorityPorts = {
      // after it, so the handle cannot verify on an answer read before the revocation.
      orgs: async input => {
        await owner.query(
          "UPDATE uts.runtime_handles SET expires_at = now() - interval '1 second' WHERE credential_hash = $1",
          [hash]
        );
        return base.orgs(input);
      },
      sso: base.sso,
    };
    expect(await verifyWith(store, ports, hash)).toBeNull();
  });

  it('refuses issue and verify when the organization requires SSO (FIX-02)', async () => {
    const accountId = await insertAccount(owner);
    const orgId = randomUUID();
    authorityFixture.member(accountId, orgId, 'member');
    const iat = Math.floor(Date.now() / 1000);
    const sessionId = `agent_${randomUUID()}`;
    const binding = {
      sessionId,
      sandboxSessionKey: `${sessionId}:0`,
      kiloSessionId: `ses_${randomUUID()}`,
      grantId: randomUUID(),
      authorizationId: randomUUID(),
      allocationId: randomUUID(),
      fence: {
        plane: 'control',
        connectionId: randomUUID(),
        connectionOrdinal: 1,
        providerInstanceId: randomUUID(),
        wrapperInstanceId: randomUUID(),
      },
      mode: 'contained',
      nonce: randomHash().toString('base64url'),
      iat,
      exp: iat + 3_600,
    } satisfies RuntimeHandleBinding;
    const issuedGrant = await identityStoreSandboxGrants(
      new IdentityStore(app),
      authorityFixture.ports,
      'development'
    ).issue({
      accountId,
      orgId,
      sessionId: binding.sandboxSessionKey,
      authorizationId: binding.authorizationId,
      allocationId: binding.allocationId,
      scopes: ['kilo-api:profile.read'],
      ttlSeconds: 1800,
      requestedAt: new Date(),
    });
    if (issuedGrant.outcome !== 'issued' && issuedGrant.outcome !== 'existing')
      throw new Error(`sandbox grant refused: ${issuedGrant.outcome}`);
    const store = new IdentityStore(app);
    const required = {
      kind: 'member',
      organization: { id: orgId, name: 'test-org', role: 'member', ssoEnforcement: 'required' },
      sso: { kind: 'not_checked' },
    } as const;
    const hash = randomHash();
    // Issuing under a required-enforcement authority refuses, writing nothing.
    expect(
      await store.transaction(tx =>
        issueRuntimeHandle(tx, 'development', hash, null, binding, required)
      )
    ).toBeNull();
    // Issued while the policy was off, the same handle stops verifying once the
    // organization requires SSO and the session carries no SSO proof for it.
    const open = {
      kind: 'member',
      organization: { id: orgId, name: 'test-org', role: 'member', ssoEnforcement: 'off' },
      sso: { kind: 'not_checked' },
    } as const;
    expect(
      await store.transaction(tx =>
        issueRuntimeHandle(tx, 'development', hash, null, binding, open)
      )
    ).not.toBeNull();
    expect(await verifyWith(store, authorityFixture.ports, hash)).not.toBeNull();
    authorityFixture.policy(orgId, 'required');
    expect(await verifyWith(store, authorityFixture.ports, hash)).toBeNull();
  });
});

it('refuses direct rebinding to another runtime or a backward fence without invalidating the current handle', async () => {
  const { binding, sandboxGrantId } = await grant();
  const store = new IdentityStore(app);
  const hash = randomHash();
  const issued = await store.transaction(tx =>
    issueRuntimeHandle(tx, 'development', hash, null, binding, null)
  );
  expect(issued?.claims.fence).toEqual(binding.fence);
  for (const [changed, constraint] of [
    [{ ...binding, kiloSessionId: `ses_${randomUUID()}` }, 'runtime_handle_rebinding_identity'],
    [
      {
        ...binding,
        fence: { ...binding.fence, connectionId: randomUUID(), connectionOrdinal: 0 },
      },
      'runtime_handle_rebinding_fence',
    ],
  ] as const) {
    await expect(
      app.query(
        `UPDATE uts.runtime_handles
       SET credential_hash = $2, binding = jsonb_set($3::jsonb, '{exp}', binding -> 'exp')
       WHERE sandbox_grant_id = $1`,
        [sandboxGrantId, randomHash(), changed]
      )
    ).rejects.toMatchObject({ code: '23514', constraint });
  }
  expect(await verifyWith(store, authorityFixture.ports, hash)).toEqual(issued?.claims);
});
