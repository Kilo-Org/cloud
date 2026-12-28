jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  getUserFromSessionForCredentialIssuance: jest.fn(),
}));
jest.mock('./pending', () => ({
  consumeClaudeBillingPending: jest.fn(),
  saveClaudeBillingPending: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/claude-billing/operator', () => ({
  createClaudeUserProfile: jest.fn(async () => `uprof_${crypto.randomUUID()}`),
  isClaudeOperatorConfigured: jest.fn(() => false),
}));
jest.mock('./access', () => ({
  canManageClaudeBillingOrganization: jest.fn(),
}));
jest.mock('./protocol', () => {
  class ClaudeBillingExchangeError extends Error {
    constructor(readonly oauthError: string | null) {
      super('Claude billing exchange failed');
    }
  }
  return {
    exchangeClaudeBillingCode: jest.fn(),
    pushClaudeAuthorizationRequest: jest.fn(async () => 'https://example.test/oauth/authorize'),
    ClaudeBillingExchangeError,
  };
});
import { beforeEach, describe, expect, it } from '@jest/globals';
import { NextRequest, NextResponse } from 'next/server';
import { and, eq } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  claude_billing_connection_grants,
  claude_billing_connections,
  byok_api_keys,
  organization_sso_domains,
  organizations,
  type User,
} from '@kilocode/db/schema';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { getUserFromSessionForCredentialIssuance } from '@kilocode/web-shared/lib/user/server';
import type { FailureResult } from '@kilocode/web-shared/lib/maybe-result';
import type { ClaudeBillingOwner } from '@kilocode/web-shared/lib/ai-gateway/claude-billing/store';
import { consumeClaudeBillingPending, saveClaudeBillingPending } from './pending';
import { canManageClaudeBillingOrganization } from './access';
import {
  exchangeClaudeBillingCode,
  pushClaudeAuthorizationRequest,
  ClaudeBillingExchangeError,
} from './protocol';
import { GET } from '@/app/claude/billing/callback/route';
import { GET as connect } from '@/app/claude/billing/connect/route';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import {
  clearClaudeBillingRefusal,
  getGrantedClaudeBillingConnection,
  markClaudeBillingUnavailable,
  recordClaudeBillingRefusal,
  removeClaudeBillingGrant,
  removeUserClaudeBillingGrants,
  shareClaudeBillingConnection,
} from '@kilocode/web-shared/lib/ai-gateway/claude-billing/store';

beforeEach(() => {
  jest.mocked(getUserFromSessionForCredentialIssuance).mockReset();
  jest.mocked(consumeClaudeBillingPending).mockClear();
  jest.mocked(saveClaudeBillingPending).mockClear();
  jest.mocked(pushClaudeAuthorizationRequest).mockClear();
  jest.mocked(canManageClaudeBillingOrganization).mockReset().mockResolvedValue(true);
  jest.mocked(exchangeClaudeBillingCode).mockReset().mockResolvedValue('ocon_new');
});

type Scope = 'personal' | 'organization';

type SignedInExtra = {
  webSessionId?: string;
  ssoSourceOrganizationId?: string;
  browserSessionSsoOrganization?: string;
  signedOrganizationId?: string;
  utsPersonalScopeOnly?: true;
  userBearerFamily?: 'uts';
  utsInteractiveSso?: { amr: readonly string[] | undefined; ssoOrganizationId?: string };
};

/** A session the standard authorized path accepts. */
function signedIn(user: User, extra: SignedInExtra = {}) {
  jest.mocked(getUserFromSessionForCredentialIssuance).mockResolvedValue({
    user,
    authFailedResponse: null,
    ...extra,
  });
}

/** A request with no usable session: signed out, or a revoked web session. */
function signedOut() {
  jest.mocked(getUserFromSessionForCredentialIssuance).mockResolvedValue({
    user: null,
    authFailedResponse: NextResponse.json<FailureResult<string>>(
      { success: false, error: 'Reauthentication required' },
      { status: 401 }
    ),
  });
}

/** A session the standard authorized path refuses: a blocked or blacklisted account. */
function refusedAccount() {
  jest.mocked(getUserFromSessionForCredentialIssuance).mockResolvedValue({
    user: null,
    authFailedResponse: NextResponse.json<FailureResult<string>>(
      { success: false, error: 'Access denied (R1)' },
      { status: 403 }
    ),
    authorizationRefused: true,
  });
}

async function seed(scope: Scope = 'personal') {
  const user = await insertTestUser();
  const org =
    scope === 'personal' ? null : await createTestOrganization('Claude callback', user.id, 0);
  if (scope !== 'personal' && !org) throw new Error('Missing organization fixture');
  const owner: ClaudeBillingOwner =
    scope === 'personal'
      ? { kind: 'personal', kiloUserId: user.id }
      : { kind: 'organization', organizationId: org?.id ?? '' };
  const [row] = await db
    .insert(claude_billing_connections)
    .values({
      kilo_user_id: scope === 'personal' ? user.id : null,
      organization_id: org?.id ?? null,
      user_profile_id: `uprof_${user.id}`,
      created_by: user.id,
    })
    .returning();
  if (!row) throw new Error('Missing connection fixture');
  await db.insert(byok_api_keys).values([
    {
      kilo_user_id: user.id,
      organization_id: null,
      provider_id: 'anthropic',
      created_by: user.id,
    },
    ...(org
      ? [
          {
            kilo_user_id: null,
            organization_id: org.id,
            provider_id: 'anthropic',
            created_by: user.id,
          },
        ]
      : []),
  ]);
  signedIn(user);
  jest.mocked(consumeClaudeBillingPending).mockResolvedValue({
    kiloUserId: user.id,
    owner,
    returnPath: '/byok',
    state: 'expected',
    codeVerifier: 'verifier',
    userProfileId: row.user_profile_id,
    connectionVersion: row.updated_at,
  });
  return { user, row, org, owner };
}

function callback(query = 'state=expected&code=one-use-code') {
  return GET(new NextRequest(`https://example.test/claude/billing/callback?${query}`));
}
async function state(id: string) {
  const [row] = await db
    .select()
    .from(claude_billing_connections)
    .where(eq(claude_billing_connections.id, id));
  return row;
}
async function anthropicKeys(userId: string) {
  return await db
    .select()
    .from(byok_api_keys)
    .where(and(eq(byok_api_keys.provider_id, 'anthropic'), eq(byok_api_keys.created_by, userId)));
}

async function requireSsoForOrganization(organizationId: string) {
  await db.insert(organization_sso_domains).values({
    organization_id: organizationId,
    domain: `sso-${organizationId}.example`,
  });
}

describe('Claude billing callback', () => {
  it.each(['personal', 'organization'] as const)(
    'connects the authorized %s owner and deletes only a personal pasted key',
    async scope => {
      const fixture = await seed(scope);
      const response = await callback();
      expect(response.headers.get('location')).toContain(
        scope === 'organization'
          ? 'claude_billing_organization=connected'
          : 'claude_billing=connected'
      );
      expect(await state(fixture.row.id)).toMatchObject({
        status: 'connected',
        connection_id: 'ocon_new',
      });
      const keys = await anthropicKeys(fixture.user.id);
      expect(keys.map(key => key.organization_id)).toEqual(
        scope === 'personal' ? [] : [null, fixture.org?.id]
      );
    }
  );

  it('rejects a callback carrying an Authorization header before consuming the pending cookie', async () => {
    const { row, user } = await seed();
    const response = await GET(
      new NextRequest(
        new URL('/claude/billing/callback?state=expected&code=one-use-code', APP_URL),
        {
          headers: { authorization: 'Bearer personal-token' },
        }
      )
    );

    expect(response.status).toBe(403);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(getUserFromSessionForCredentialIssuance).not.toHaveBeenCalled();
    expect(consumeClaudeBillingPending).not.toHaveBeenCalled();
    expect(exchangeClaudeBillingCode).not.toHaveBeenCalled();
    expect(await state(row.id)).toMatchObject({ status: 'pending', connection_id: null });
    expect((await anthropicKeys(user.id)).map(key => key.provider_id)).toEqual(['anthropic']);
  });

  it('fails closed when the session check is unavailable without consuming the pending cookie', async () => {
    const { row } = await seed();
    jest.mocked(getUserFromSessionForCredentialIssuance).mockResolvedValue({
      user: null,
      authFailedResponse: NextResponse.json({ success: false }, { status: 503 }),
      sessionCheckUnavailable: { retryAfterSeconds: 7 },
    } as never);

    const response = await callback();

    expect(response.status).toBe(503);
    expect(consumeClaudeBillingPending).not.toHaveBeenCalled();
    expect(exchangeClaudeBillingCode).not.toHaveBeenCalled();
    expect(await state(row.id)).toMatchObject({ status: 'pending', connection_id: null });
  });

  it('leaves the key and row unchanged when state does not match', async () => {
    const { row } = await seed();
    expect((await callback('state=wrong&code=c')).headers.get('location')).toContain(
      'claude_billing=failed'
    );
    expect(await state(row.id)).toMatchObject({ status: 'pending', connection_id: null });
    expect(exchangeClaudeBillingCode).not.toHaveBeenCalled();
  });

  it('refuses a callback completed in another Kilo session', async () => {
    await seed();
    signedIn(await insertTestUser());
    expect((await callback()).headers.get('location')).toContain('claude_billing=failed');
    expect(exchangeClaudeBillingCode).not.toHaveBeenCalled();
  });

  it('rechecks the organization role after approval', async () => {
    const { row } = await seed('organization');
    jest.mocked(canManageClaudeBillingOrganization).mockResolvedValue(false);
    expect((await callback()).headers.get('location')).toContain(
      'claude_billing_organization=forbidden'
    );
    expect(await state(row.id)).toMatchObject({ status: 'pending' });
    expect(exchangeClaudeBillingCode).not.toHaveBeenCalled();
  });

  it('refuses an SSO-enforced organization callback from a non-SSO session', async () => {
    const { row, org } = await seed('organization');
    if (!org) throw new Error('Missing organization fixture');
    await requireSsoForOrganization(org.id);

    const response = await callback();

    expect(
      new URL(response.headers.get('location') ?? '').searchParams.get(
        'claude_billing_organization'
      )
    ).toBe('forbidden');
    expect(exchangeClaudeBillingCode).not.toHaveBeenCalled();
    expect(await state(row.id)).toMatchObject({ status: 'pending', connection_id: null });
  });

  it('completes an SSO-enforced organization callback signed through its source organization', async () => {
    const { row, user, org } = await seed('organization');
    if (!org) throw new Error('Missing organization fixture');
    await requireSsoForOrganization(org.id);
    signedIn(user, { webSessionId: 'session-1', ssoSourceOrganizationId: org.id });
    const pending = await consumeClaudeBillingPending();
    if (!pending) throw new Error('Missing pending fixture');
    jest.mocked(consumeClaudeBillingPending).mockResolvedValue({
      ...pending,
      owner: { kind: 'organization', organizationId: org.id.toUpperCase() },
    });

    const response = await callback();

    expect(response.headers.get('location')).toContain('claude_billing_organization=connected');
    expect(await state(row.id)).toMatchObject({ status: 'connected', connection_id: 'ocon_new' });
  });

  it('completes an SSO-enforced organization callback from a UTS browser session attesting its WorkOS organization', async () => {
    const { row, user, org } = await seed('organization');
    if (!org) throw new Error('Missing organization fixture');
    const workosOrgId = `org_workos_${org.id}`;
    await db
      .update(organizations)
      .set({ external_org_id: workosOrgId })
      .where(eq(organizations.id, org.id));
    await requireSsoForOrganization(org.id);
    signedIn(user, { webSessionId: 'session-1', browserSessionSsoOrganization: workosOrgId });

    const response = await callback();

    expect(response.headers.get('location')).toContain('claude_billing_organization=connected');
    expect(await state(row.id)).toMatchObject({ status: 'connected', connection_id: 'ocon_new' });
  });

  it('ignores bearer SSO claims when browser SSO provenance is absent on an SSO-enforced organization callback', async () => {
    const { row, user, org } = await seed('organization');
    if (!org) throw new Error('Missing organization fixture');
    const workosOrgId = `org_workos_${org.id}`;
    await db
      .update(organizations)
      .set({ external_org_id: workosOrgId })
      .where(eq(organizations.id, org.id));
    await requireSsoForOrganization(org.id);
    signedIn(user, {
      userBearerFamily: 'uts',
      utsInteractiveSso: { amr: ['sso'], ssoOrganizationId: workosOrgId },
      signedOrganizationId: org.id,
    });

    const response = await callback();

    expect(
      new URL(response.headers.get('location') ?? '').searchParams.get(
        'claude_billing_organization'
      )
    ).toBe('forbidden');
    expect(exchangeClaudeBillingCode).not.toHaveBeenCalled();
    expect(await state(row.id)).toMatchObject({ status: 'pending', connection_id: null });
  });

  it.each(['personal', 'organization'] as const)(
    'refuses a callback whose credential tenant does not match the %s pending owner',
    async scope => {
      const { row, user } = await seed(scope);
      signedIn(
        user,
        scope === 'personal'
          ? { signedOrganizationId: '00000000-0000-4000-8000-000000000001' }
          : { utsPersonalScopeOnly: true }
      );

      const response = await callback();

      const location = new URL(response.headers.get('location') ?? '');
      expect(
        location.searchParams.get(
          scope === 'organization' ? 'claude_billing_organization' : 'claude_billing'
        )
      ).toBe('forbidden');
      expect(exchangeClaudeBillingCode).not.toHaveBeenCalled();
      expect(await state(row.id)).toMatchObject({ status: 'pending', connection_id: null });
    }
  );

  it('records the admin who links the organization again as its connector', async () => {
    const { row } = await seed('organization');
    const nextAdmin = await insertTestUser();
    const pending = await consumeClaudeBillingPending();
    if (!pending) throw new Error('Missing pending fixture');
    signedIn(nextAdmin);
    jest.mocked(consumeClaudeBillingPending).mockResolvedValue({
      ...pending,
      kiloUserId: nextAdmin.id,
    });
    expect((await callback()).headers.get('location')).toContain(
      'claude_billing_organization=connected'
    );
    expect(await state(row.id)).toMatchObject({ status: 'connected', created_by: nextAdmin.id });
  });

  it.each(['connect', 'callback'])(
    'refuses %s when the session has no authorized account',
    async flow => {
      const { row } = await seed();
      signedOut();

      const response =
        flow === 'connect'
          ? await connect(
              new NextRequest('https://example.test/claude/billing/connect?return=%2Fbyok')
            )
          : await callback();
      const location = new URL(response.headers.get('location') ?? '');
      if (flow === 'connect') {
        expect(location.pathname).toBe('/users/sign_in');
        expect(location.searchParams.get('callbackPath')).toBe('/byok');
        expect(saveClaudeBillingPending).not.toHaveBeenCalled();
      } else {
        expect(location.searchParams.get('claude_billing')).toBe('failed');
      }
      expect(exchangeClaudeBillingCode).not.toHaveBeenCalled();
      expect(await state(row.id)).toMatchObject({ status: 'pending', connection_id: null });
    }
  );

  it('does not create a profile or start an authorization push for a refused account', async () => {
    const user = await insertTestUser();
    refusedAccount();

    const response = await connect(new NextRequest('https://example.test/claude/billing/connect'));

    expect(new URL(response.headers.get('location') ?? '').searchParams.get('claude_billing')).toBe(
      'forbidden'
    );
    expect(saveClaudeBillingPending).not.toHaveBeenCalled();
    expect(pushClaudeAuthorizationRequest).not.toHaveBeenCalled();
    const rows = await db
      .select()
      .from(claude_billing_connections)
      .where(eq(claude_billing_connections.kilo_user_id, user.id));
    expect(rows).toEqual([]);
  });

  it('does not exchange the code or write the connection for a refused account', async () => {
    const { row } = await seed();
    refusedAccount();

    const response = await callback();

    expect(new URL(response.headers.get('location') ?? '').searchParams.get('claude_billing')).toBe(
      'forbidden'
    );
    expect(exchangeClaudeBillingCode).not.toHaveBeenCalled();
    expect(await state(row.id)).toMatchObject({ status: 'pending', connection_id: null });
  });

  it('reports a refused organization callback under the organization query', async () => {
    const { row } = await seed('organization');
    refusedAccount();

    const response = await callback();

    expect(
      new URL(response.headers.get('location') ?? '').searchParams.get(
        'claude_billing_organization'
      )
    ).toBe('forbidden');
    expect(exchangeClaudeBillingCode).not.toHaveBeenCalled();
    expect(await state(row.id)).toMatchObject({ status: 'pending' });
  });

  it.each(['access_denied', 'user_profile_already_linked'])(
    'does not change a connection for callback error %s',
    async error => {
      const { row } = await seed();
      const response = await callback(`state=expected&error=${error}`);
      expect(response.headers.get('location')).toContain(
        error === 'access_denied' ? 'claude_billing=declined' : 'claude_billing=already_linked'
      );
      expect(await state(row.id)).toMatchObject({ status: 'pending', connection_id: null });
      expect(exchangeClaudeBillingCode).not.toHaveBeenCalled();
    }
  );

  it('handles a collision raised during the code exchange', async () => {
    await seed();
    jest
      .mocked(exchangeClaudeBillingCode)
      .mockRejectedValue(new ClaudeBillingExchangeError('user_profile_already_linked'));
    expect((await callback()).headers.get('location')).toContain('claude_billing=already_linked');
  });

  it('does not undo a removal that happens during approval', async () => {
    const { row, user } = await seed();
    await db
      .update(claude_billing_connections)
      .set({ status: 'removed', updated_at: '2030-01-01T00:00:00Z' })
      .where(eq(claude_billing_connections.id, row.id));
    expect((await callback()).headers.get('location')).toContain('claude_billing=failed');
    expect(await state(row.id)).toMatchObject({ status: 'removed', connection_id: null });
    expect((await anthropicKeys(user.id)).map(key => key.provider_id)).toEqual(['anthropic']);
  });

  it('keeps normalized return paths on Kilo at both ends of the connection flow', async () => {
    await seed();
    const pending = await consumeClaudeBillingPending();
    if (!pending) throw new Error('Missing pending fixture');
    jest
      .mocked(consumeClaudeBillingPending)
      .mockResolvedValue({ ...pending, returnPath: '/..//external.invalid/path' });
    const end = new URL((await callback('state=wrong')).headers.get('location') ?? '');
    expect(end.origin).toBe(new URL(APP_URL).origin);
    expect(end.pathname).toBe('/byok');
    jest.mocked(canManageClaudeBillingOrganization).mockResolvedValue(false);
    const start = new URL(
      (
        await connect(
          new NextRequest(
            'https://example.test/claude/billing/connect?owner=00000000-0000-4000-8000-000000000001&return=%2F..%2F%2Fexternal.invalid%2Fpath'
          )
        )
      ).headers.get('location') ?? ''
    );
    expect(start.origin).toBe(new URL(APP_URL).origin);
    expect(start.pathname).toBe('/byok');
  });

  it('completes a reconnect while ordinary requests update refusal bookkeeping', async () => {
    const { row } = await seed();
    const connectedAt = '2026-01-01T00:00:00Z';
    const [connected] = await db
      .update(claude_billing_connections)
      .set({ status: 'connected', connected_at: connectedAt })
      .where(eq(claude_billing_connections.id, row.id))
      .returning();
    if (!connected) throw new Error('Missing connected fixture');
    const pending = await consumeClaudeBillingPending();
    if (!pending) throw new Error('Missing pending fixture');
    jest
      .mocked(consumeClaudeBillingPending)
      .mockResolvedValue({ ...pending, connectionVersion: connected.updated_at });
    await clearClaudeBillingRefusal(row.user_profile_id, connectedAt);
    await recordClaudeBillingRefusal(
      row.user_profile_id,
      'linked_organization_spend_limit_reached',
      connectedAt
    );
    await markClaudeBillingUnavailable(
      row.user_profile_id,
      'user_profile_not_billable',
      connectedAt
    );
    expect((await callback()).headers.get('location')).toContain('claude_billing=connected');
    expect(await state(row.id)).toMatchObject({
      status: 'connected',
      connection_id: 'ocon_new',
      last_refusal_code: null,
    });
  });

  it('does not undo a scope removal during approval when another scope shares the payer', async () => {
    const user = await insertTestUser();
    const org = await createTestOrganization('Claude shared concurrent remove', user.id, 0);
    const [payer] = await db
      .insert(claude_billing_connections)
      .values({
        kilo_user_id: user.id,
        user_profile_id: `uprof_${user.id}`,
        connection_id: 'ocon_shared',
        status: 'connected',
        connected_at: new Date().toISOString(),
        created_by: user.id,
      })
      .returning();
    if (!payer) throw new Error('Missing payer fixture');
    const personal: ClaudeBillingOwner = { kind: 'personal', kiloUserId: user.id };
    const organizationOwner: ClaudeBillingOwner = {
      kind: 'organization',
      organizationId: org.id,
    };
    await shareClaudeBillingConnection(personal, organizationOwner, user.id);
    signedIn(user);

    await connect(
      new NextRequest('https://example.test/claude/billing/connect?owner=personal&return=%2Fbyok')
    );
    const savedPending = jest.mocked(saveClaudeBillingPending).mock.calls[0]?.[0];
    if (!savedPending) throw new Error('Missing saved pending fixture');

    await removeClaudeBillingGrant(personal);
    jest.mocked(consumeClaudeBillingPending).mockResolvedValueOnce(savedPending);
    const response = await callback(`state=${savedPending.state}&code=one-use-code`);

    expect(response.headers.get('location')).toContain('claude_billing=failed');
    await expect(getGrantedClaudeBillingConnection(personal)).resolves.toBeNull();
    await expect(getGrantedClaudeBillingConnection(organizationOwner)).resolves.toMatchObject({
      connection: { id: payer.id, status: 'connected' },
    });
  });

  it('refuses to overwrite a payer another scope already shares', async () => {
    const user = await insertTestUser();
    const org = await createTestOrganization('Claude shared before callback', user.id, 0);
    if (!org) throw new Error('Missing organization fixture');
    const [payer] = await db
      .insert(claude_billing_connections)
      .values({
        kilo_user_id: user.id,
        user_profile_id: `uprof_${user.id}`,
        connection_id: 'ocon_shared',
        status: 'connected',
        connected_at: new Date().toISOString(),
        created_by: user.id,
      })
      .returning();
    if (!payer) throw new Error('Missing payer fixture');
    const personal: ClaudeBillingOwner = { kind: 'personal', kiloUserId: user.id };
    const organizationOwner: ClaudeBillingOwner = {
      kind: 'organization',
      organizationId: org.id,
    };
    await shareClaudeBillingConnection(personal, organizationOwner, user.id);
    signedIn(user);
    await connect(
      new NextRequest('https://example.test/claude/billing/connect?owner=personal&return=%2Fbyok')
    );
    const savedPending = jest.mocked(saveClaudeBillingPending).mock.calls[0]?.[0];
    if (!savedPending) throw new Error('Missing saved pending fixture');

    jest.mocked(consumeClaudeBillingPending).mockResolvedValueOnce(savedPending);
    const response = await callback(`state=${savedPending.state}&code=one-use-code`);

    expect(response.headers.get('location')).toContain('claude_billing=failed');
    expect(exchangeClaudeBillingCode).not.toHaveBeenCalled();
    expect(await state(payer.id)).toMatchObject({
      connection_id: 'ocon_shared',
      created_by: user.id,
      status: 'connected',
    });
  });

  it('refuses to overwrite a payer another scope starts sharing during code exchange', async () => {
    const user = await insertTestUser();
    const org = await createTestOrganization('Claude shared during callback', user.id, 0);
    if (!org) throw new Error('Missing organization fixture');
    const [payer] = await db
      .insert(claude_billing_connections)
      .values({
        kilo_user_id: user.id,
        user_profile_id: `uprof_${user.id}`,
        connection_id: 'ocon_original',
        status: 'connected',
        connected_at: new Date().toISOString(),
        created_by: user.id,
      })
      .returning();
    if (!payer) throw new Error('Missing payer fixture');
    const personal: ClaudeBillingOwner = { kind: 'personal', kiloUserId: user.id };
    const organizationOwner: ClaudeBillingOwner = {
      kind: 'organization',
      organizationId: org.id,
    };
    signedIn(user);
    await connect(
      new NextRequest('https://example.test/claude/billing/connect?owner=personal&return=%2Fbyok')
    );
    const savedPending = jest.mocked(saveClaudeBillingPending).mock.calls[0]?.[0];
    if (!savedPending) throw new Error('Missing saved pending fixture');
    jest.mocked(exchangeClaudeBillingCode).mockImplementation(async () => {
      await shareClaudeBillingConnection(personal, organizationOwner, user.id);
      return 'ocon_new';
    });

    jest.mocked(consumeClaudeBillingPending).mockResolvedValueOnce(savedPending);
    const response = await callback(`state=${savedPending.state}&code=one-use-code`);

    expect(response.headers.get('location')).toContain('claude_billing=failed');
    expect(exchangeClaudeBillingCode).toHaveBeenCalledTimes(1);
    expect(await state(payer.id)).toMatchObject({
      connection_id: 'ocon_original',
      created_by: user.id,
      status: 'connected',
      updated_at: payer.updated_at,
    });
    await expect(getGrantedClaudeBillingConnection(personal)).resolves.toMatchObject({
      connection: { id: payer.id, connection_id: 'ocon_original' },
    });
    await expect(getGrantedClaudeBillingConnection(organizationOwner)).resolves.toMatchObject({
      connection: { id: payer.id, connection_id: 'ocon_original' },
    });
  });

  it('reports failure without exchanging the code when eligibility cannot be read', async () => {
    const { row, user } = await seed();
    const selectSpy = jest.spyOn(db, 'select').mockImplementationOnce(() => {
      throw new Error('database timeout');
    });
    try {
      const response = await callback();

      expect(response.headers.get('location')).toContain('claude_billing=failed');
      expect(exchangeClaudeBillingCode).not.toHaveBeenCalled();
      expect(await state(row.id)).toMatchObject({
        status: 'pending',
        connection_id: null,
      });
      expect((await anthropicKeys(user.id)).map(key => key.provider_id)).toEqual(['anthropic']);
    } finally {
      selectSpy.mockRestore();
    }
  });

  it('refuses a removed grant even when the payer version did not change', async () => {
    const user = await insertTestUser();
    const org = await createTestOrganization('Claude revoked grant callback', user.id, 0);
    if (!org) throw new Error('Missing organization fixture');
    const [payer] = await db
      .insert(claude_billing_connections)
      .values({
        kilo_user_id: null,
        organization_id: org.id,
        user_profile_id: `uprof_${user.id}`,
        connection_id: 'ocon_org',
        status: 'connected',
        connected_at: new Date().toISOString(),
        created_by: user.id,
      })
      .returning();
    if (!payer) throw new Error('Missing payer fixture');
    await db.insert(claude_billing_connection_grants).values([
      {
        payer_connection_id: payer.id,
        kilo_user_id: null,
        organization_id: org.id,
        created_by: user.id,
      },
      {
        payer_connection_id: payer.id,
        kilo_user_id: user.id,
        organization_id: null,
        created_by: user.id,
      },
    ]);
    signedIn(user);
    jest.mocked(consumeClaudeBillingPending).mockResolvedValue({
      kiloUserId: user.id,
      owner: { kind: 'personal', kiloUserId: user.id },
      returnPath: '/byok',
      state: 'expected',
      codeVerifier: 'verifier',
      userProfileId: payer.user_profile_id,
      connectionVersion: payer.updated_at,
    });
    await removeUserClaudeBillingGrants(user.id, db);
    expect(await state(payer.id)).toMatchObject({
      updated_at: payer.updated_at,
      connection_id: 'ocon_org',
    });

    const response = await callback();

    expect(response.headers.get('location')).toContain('claude_billing=failed');
    expect(exchangeClaudeBillingCode).not.toHaveBeenCalled();
    expect(await state(payer.id)).toMatchObject({
      organization_id: org.id,
      connection_id: 'ocon_org',
      created_by: user.id,
      status: 'connected',
    });
  });

  it('allocates a fresh profile for a second Claude account after removing a shared grant, keeping cancelled attempts inactive', async () => {
    const user = await insertTestUser();
    const org = await createTestOrganization('Claude second account', user.id, 0);
    const [payer] = await db
      .insert(claude_billing_connections)
      .values({
        kilo_user_id: user.id,
        user_profile_id: `uprof_${user.id}`,
        connection_id: 'ocon_shared',
        status: 'connected',
        connected_at: new Date().toISOString(),
        created_by: user.id,
      })
      .returning();
    if (!payer) throw new Error('Missing payer fixture');
    const personal: ClaudeBillingOwner = { kind: 'personal', kiloUserId: user.id };
    const organizationOwner: ClaudeBillingOwner = {
      kind: 'organization',
      organizationId: org.id,
    };
    await shareClaudeBillingConnection(personal, organizationOwner, user.id);
    await removeClaudeBillingGrant(personal);
    signedIn(user);

    await connect(
      new NextRequest('https://example.test/claude/billing/connect?owner=personal&return=%2Fbyok')
    );
    const savedPending = jest.mocked(saveClaudeBillingPending).mock.calls[0]?.[0];
    if (!savedPending) throw new Error('Missing saved pending fixture');
    expect(savedPending.userProfileId).not.toBe(payer.user_profile_id);

    jest.mocked(consumeClaudeBillingPending).mockResolvedValueOnce(savedPending);
    const declined = await callback(`state=${savedPending.state}&error=access_denied`);
    expect(declined.headers.get('location')).toContain('claude_billing=declined');
    await expect(getGrantedClaudeBillingConnection(personal)).resolves.toMatchObject({
      connection: { status: 'pending', connection_id: null },
    });

    jest.mocked(consumeClaudeBillingPending).mockResolvedValueOnce(savedPending);
    const approved = await callback(`state=${savedPending.state}&code=one-use-code`);
    expect(approved.headers.get('location')).toContain('claude_billing=connected');
    await expect(getGrantedClaudeBillingConnection(personal)).resolves.toMatchObject({
      connection: {
        user_profile_id: savedPending.userProfileId,
        status: 'connected',
        connection_id: 'ocon_new',
      },
    });
    await expect(getGrantedClaudeBillingConnection(organizationOwner)).resolves.toMatchObject({
      connection: {
        id: payer.id,
        user_profile_id: payer.user_profile_id,
        status: 'connected',
      },
    });
  });

  it('starts an organization link for an organization owner or admin', async () => {
    const user = await insertTestUser();
    const org = await createTestOrganization('Claude connect', user.id, 0);
    signedIn(user);
    jest.mocked(consumeClaudeBillingPending).mockResolvedValue(null);

    await connect(
      new NextRequest(`https://example.test/claude/billing/connect?owner=${org.id}&return=%2Fbyok`)
    );
    const [row] = await db
      .select()
      .from(claude_billing_connections)
      .where(eq(claude_billing_connections.organization_id, org.id));
    expect(row).toMatchObject({ kilo_user_id: null, created_by: user.id, status: 'pending' });
    expect(saveClaudeBillingPending).toHaveBeenCalledWith(
      expect.objectContaining({
        owner: { kind: 'organization', organizationId: org.id },
      })
    );
  });

  it('refuses an organization link from a person who does not manage the organization', async () => {
    const user = await insertTestUser();
    const org = await createTestOrganization('Claude refused', user.id, 0);
    signedIn(user);
    jest.mocked(canManageClaudeBillingOrganization).mockResolvedValue(false);

    const response = await connect(
      new NextRequest(`https://example.test/claude/billing/connect?owner=${org.id}&return=%2Fbyok`)
    );
    expect(response.headers.get('location')).toContain('claude_billing_organization=forbidden');
    const rows = await db
      .select()
      .from(claude_billing_connections)
      .where(eq(claude_billing_connections.organization_id, org.id));
    expect(rows).toEqual([]);
  });
});
