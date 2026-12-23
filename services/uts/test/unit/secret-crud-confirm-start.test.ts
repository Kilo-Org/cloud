import { randomBytes } from 'node:crypto';
import type { SecretCrudChallengeLookupResult } from '@kilocode/sts-contracts';
import { UTS_ENDPOINTS } from '@kilocode/uts-contracts';
import pg from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { IdentityStore } from '../../src/db/client';
import type { UtsConfig } from '../../src/env';
import { handleSecretCrudConfirmStart } from '../../src/signin/secret-crud-confirm';
import type { SignInDeps } from '../../src/signin/deps';
import type { SignInMethods } from '../../src/signin/flows';
import { readSignInConfig } from '../../src/signin/providers/config';
import { identityStoreSignIn, type SignInStore } from '../../src/signin/store';
import { signInInput } from '../secrets-support';

const ORIGIN = new URL(UTS_ENDPOINTS.development.issuer).origin;
const COOKIE = 'C'.repeat(43);
const REQUEST_ID = '11111111-1111-4111-8111-111111111111';
const NONCE = 'n'.repeat(43);
const ACCOUNT_ID = 'oauth/secret-crud-user';
const SESSION_ID = '22222222-2222-4222-8222-222222222222';
const CONNECTION_ID = 'conn_secret_crud';
const ORGANIZATION_ID = 'org_secret_crud';

const config: UtsConfig = {
  environment: 'development',
  endpoints: UTS_ENDPOINTS.development,
  jurisdiction: 'none',
  relyingParty: { rpId: 'app.example.test', origins: [ORIGIN] },
  managerBaseUrl: null,
  loginRotation: { status: 'off' },
};

const CANONICAL: Exclude<SecretCrudChallengeLookupResult, null> = {
  decision: 'approve',
  operation: 'update',
  environment: 'production',
  folder: '/workloads/web',
  key: 'APP_SECRET',
  approverSub: ACCOUNT_ID,
};

const SSO_AUTHORITY = {
  outcome: 'ok' as const,
  appOrganizationId: ORGANIZATION_ID,
  orgName: 'Org',
  workosOrganizationId: ORGANIZATION_ID,
  workosConnectionIds: [CONNECTION_ID],
  workosConnectionId: CONNECTION_ID,
  verifiedDomains: [],
  enforcement: 'off' as const,
};

type FakeState = {
  queries: string[];
  live: {
    id: string;
    accountId: string;
    authTime: string;
    amr: string[];
    email: string | null;
    importedAt: string | null;
    ssoConnectionId: string | null;
    ssoOrganizationId: string | null;
    selectedSsoActivation: string | null;
    recent: boolean;
    refresh: boolean;
    hasHandle: boolean;
  };
  passkeys: unknown[][];
};

function state(overrides: Partial<FakeState['live']> = {}, passkeys: unknown[][] = []): FakeState {
  return {
    queries: [],
    live: {
      id: SESSION_ID,
      accountId: ACCOUNT_ID,
      authTime: new Date(Date.now() - 60_000).toISOString(),
      amr: ['sso'],
      email: 'user@example.test',
      importedAt: null,
      ssoConnectionId: CONNECTION_ID,
      ssoOrganizationId: ORGANIZATION_ID,
      selectedSsoActivation: null,
      recent: false,
      refresh: false,
      hasHandle: true,
      ...overrides,
    },
    passkeys,
  };
}

function passkeyRow(backupEligible: boolean): unknown[] {
  return [randomBytes(32), ['internal'], backupEligible, config.relyingParty.rpId, randomBytes(32)];
}

function isSessionTargetRead(text: string): boolean {
  return (
    text.includes('"browser_sessions"') &&
    text.includes('"sso_connection_id"') &&
    !/inner join/i.test(text) &&
    /^\s*select/i.test(text)
  );
}

function isLiveSessionRead(text: string): boolean {
  return (
    text.includes('"browser_sessions"') && text.includes('"accounts"') && /inner join/i.test(text)
  );
}

function mockPg(current: FakeState): void {
  vi.spyOn(pg.Client.prototype, 'query').mockImplementation(async function (
    this: pg.Client,
    arg: unknown
  ) {
    const text = (typeof arg === 'string' ? arg : ((arg as { text?: string }).text ?? '')).trim();
    current.queries.push(text);
    if (text === 'COMMIT') {
      return { command: 'COMMIT', rowCount: 0, rows: [], fields: [] };
    }
    if (/^\s*BEGIN\b/i.test(text) || text === 'ROLLBACK') {
      return { command: 'BEGIN', rowCount: 0, rows: [], fields: [] };
    }
    let rows: unknown[] = [];
    if (isSessionTargetRead(text)) {
      rows = [[ACCOUNT_ID, CONNECTION_ID]];
    } else if (isLiveSessionRead(text)) {
      const l = current.live;
      rows = [
        [
          l.id,
          l.accountId,
          l.authTime,
          null,
          l.amr,
          l.email,
          l.importedAt,
          l.ssoConnectionId,
          l.ssoOrganizationId,
          l.selectedSsoActivation,
          l.recent,
          false,
          l.refresh,
          l.hasHandle,
        ],
      ];
    } else if (text.includes('from "uts"."passkey_credentials"')) {
      rows = current.passkeys;
    } else if (text.includes('for no key update')) {
      rows = [[SESSION_ID]];
    }
    return { command: 'SELECT', rowCount: rows.length, rows, fields: [] };
  } as never);
}

afterEach(() => {
  vi.restoreAllMocks();
});

function depsFor(
  current: FakeState,
  options: { stepUpRequireHardwarePasskey?: boolean } = {}
): {
  deps: SignInDeps;
  ssoCalls: () => number;
} {
  const database = new IdentityStore(new pg.Client({ connectionString: 'unused' }));
  let ssoCalls = 0;
  const freshSso = async () => {
    ssoCalls++;
    return SSO_AUTHORITY;
  };
  const real = identityStoreSignIn(database, freshSso as never);
  const session = {
    sessionId: SESSION_ID,
    accountId: ACCOUNT_ID,
    authTime: new Date(Date.now() - 60_000),
    amr: ['sso' as const],
    hasHandle: true,
  };
  const store: SignInStore = {
    ...real,
    readSession: async () => session,
  };
  const testConfig: UtsConfig =
    options.stepUpRequireHardwarePasskey === true
      ? { ...config, stepUpRequireHardwarePasskey: true as const }
      : config;
  const methods: SignInMethods = {
    config: testConfig,
    settings: readSignInConfig(signInInput({}), testConfig),
    store: async () => {
      throw new Error('unexpected sign-in method store call');
    },
    email: { status: 'off' },
  };
  return {
    deps: {
      config: testConfig,
      signIn: work => work(store),
      methods,
      secretCrudChallenge: async () => CANONICAL,
    },
    ssoCalls: () => ssoCalls,
  };
}

function startRequest(): Request {
  return new Request(`${ORIGIN}/confirm/secret-crud/start`, {
    method: 'POST',
    headers: {
      Cookie: `__Host-uts_session=${COOKIE}`,
      Origin: ORIGIN,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ requestId: REQUEST_ID, nonce: NONCE }),
  });
}

describe('secret-CRUD confirmation start store work', () => {
  it('creates the confirmation and step-up challenge in one transaction, session read, and SSO resolution', async () => {
    const current = state({}, [passkeyRow(false)]);
    mockPg(current);
    const { deps, ssoCalls } = depsFor(current);
    const response = await handleSecretCrudConfirmStart(startRequest(), deps);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { options: { challenge: string } };
    expect(typeof body.options.challenge).toBe('string');

    expect(current.queries.filter(text => /^\s*BEGIN\b/i.test(text))).toHaveLength(1);
    expect(current.queries.filter(isSessionTargetRead)).toHaveLength(1);
    expect(current.queries.filter(isLiveSessionRead)).toHaveLength(1);
    expect(ssoCalls()).toBe(1);
    expect(
      current.queries.filter(text => text.startsWith('insert into "uts"."webauthn_challenges"'))
    ).toHaveLength(1);
    expect(
      current.queries.filter(text =>
        text.startsWith('insert into "uts"."secret_crud_confirmations"')
      )
    ).toHaveLength(1);
  });

  it('refuses a handle-less session before touching it, reading passkeys, superseding challenges, or inserting a confirmation', async () => {
    const current = state({ hasHandle: false, refresh: true });
    mockPg(current);
    const { deps } = depsFor(current);
    const response = await handleSecretCrudConfirmStart(startRequest(), deps);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'no_session' });

    expect(current.queries.some(text => text.startsWith('update "uts"."browser_sessions"'))).toBe(
      false
    );
    expect(current.queries.some(text => text.includes('from "uts"."passkey_credentials"'))).toBe(
      false
    );
    expect(
      current.queries.some(
        text =>
          text.includes('"webauthn_challenges"') &&
          (text.startsWith('update ') || text.startsWith('insert '))
      )
    ).toBe(false);
    expect(
      current.queries.some(text => text.startsWith('insert into "uts"."secret_crud_confirmations"'))
    ).toBe(false);
  });

  it('refuses no_passkey without issuing a challenge or confirmation', async () => {
    const current = state({}, []);
    mockPg(current);
    const { deps } = depsFor(current);
    const response = await handleSecretCrudConfirmStart(startRequest(), deps);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'no_passkey' });

    expect(
      current.queries.some(
        text =>
          text.includes('"webauthn_challenges"') &&
          (text.startsWith('update ') || text.startsWith('insert '))
      )
    ).toBe(false);
    expect(
      current.queries.some(text => text.startsWith('insert into "uts"."secret_crud_confirmations"'))
    ).toBe(false);
  });

  it('refuses hardware_passkey_required without superseding challenges or inserting rows', async () => {
    const current = state({}, [passkeyRow(true)]);
    mockPg(current);
    const { deps } = depsFor(current, { stepUpRequireHardwarePasskey: true });
    const response = await handleSecretCrudConfirmStart(startRequest(), deps);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'hardware_passkey_required' });

    expect(
      current.queries.some(
        text =>
          text.includes('"webauthn_challenges"') &&
          (text.startsWith('update ') || text.startsWith('insert '))
      )
    ).toBe(false);
    expect(
      current.queries.some(text => text.startsWith('insert into "uts"."secret_crud_confirmations"'))
    ).toBe(false);
  });
});
