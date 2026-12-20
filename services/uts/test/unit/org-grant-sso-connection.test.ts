import { getTableName, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IdentityStore, UtsDb } from '../../src/db/client';
import { exchangeCode, issueCode } from '../../src/grants/codes';
import { resolvePersonalGrantSso } from '../../src/grants/personal-sso';
import {
  identityStoreGrants,
  type ExchangeCodeInput,
  type IssueCodeInput,
} from '../../src/grants/store';
import type { OrgAuthority, OrgAuthorityAnswer } from '../../src/sso-authority/ports';
import { issueGrantTicket } from '../../src/tickets/issue';
import type { IssueTicketInput } from '../../src/tickets/store';

vi.mock('../../src/grants/limits', () => ({
  codeIssuanceAllowed: vi.fn(async () => true),
  grantIssuanceAllowed: vi.fn(async () => true),
}));

vi.mock('../../src/notices/sign-in', () => ({
  recordDeviceSignIn: vi.fn(async () => undefined),
}));

const ACCOUNT_ID = '11111111-1111-4111-8111-111111111111';
const ORG_ID = '22222222-2222-4222-8222-222222222222';
const BROWSER_ID = '33333333-3333-4333-8333-333333333333';
const SESSION_ID = '44444444-4444-4444-8444-444444444444';
const GRANT_ID = '66666666-6666-4666-8666-666666666666';
const CONNECTION = 'conn_acme';
const WORKOS_ORG = 'org_acme';
const ACTIVATION = '77777777-7777-4777-8777-777777777777';
const REDIRECT_URI = 'http://127.0.0.1:4100/callback';
const CLIENT_ID = 'kilo-cli';
const CHALLENGE = 'code-challenge';
const AUTH_TIME = new Date('2026-01-01T00:00:00.000Z');
const JKT = Buffer.alloc(32, 7);

const dialect = new PgDialect();

type State = {
  browserRow: Record<string, unknown> | null;
  codeRow: Record<string, unknown> | null;
  grantRow: Record<string, unknown> | null;
  executed: { text: string; params: readonly unknown[] }[];
};

const state: State = {
  browserRow: null,
  codeRow: null,
  grantRow: null,
  executed: [],
};

function selectBuilder() {
  const tables: string[] = [];
  const builder = {
    from(source: unknown) {
      tables.push(String(getTableName(source as never)));
      return builder;
    },
    innerJoin(source: unknown) {
      tables.push(String(getTableName(source as never)));
      return builder;
    },
    leftJoin(source: unknown) {
      tables.push(String(getTableName(source as never)));
      return builder;
    },
    where() {
      return builder;
    },
    limit() {
      return builder;
    },
    orderBy() {
      return builder;
    },
    for() {
      return builder;
    },
    then(onFulfilled?: (value: unknown[]) => unknown, onRejected?: (reason: unknown) => unknown) {
      let rows: unknown[] = [];
      if (tables.includes('browser_sessions')) {
        rows = state.browserRow === null ? [] : [state.browserRow];
      } else if (tables.includes('authorization_codes')) {
        const code = state.codeRow;
        rows =
          code === null
            ? []
            : [
                {
                  accountId: code.accountId,
                  authTime: code.authTime,
                  orgId: code.orgId,
                  code,
                  fresh: true,
                },
              ];
      } else if (tables.includes('refresh_grants')) {
        rows = state.grantRow === null ? [] : [{ grant: state.grantRow }];
      } else if (tables.includes('accounts')) {
        rows = [{ id: ACCOUNT_ID, status: 'active' }];
      }
      return Promise.resolve(rows).then(onFulfilled, onRejected);
    },
  };
  return builder;
}

function fakeTx(): UtsDb {
  const tx = {
    select() {
      return selectBuilder();
    },
    execute: async (query: SQL) => {
      const compiled = dialect.sqlToQuery(query);
      state.executed.push({ text: compiled.sql, params: compiled.params });
      if (compiled.sql.includes('device_sessions') && compiled.sql.includes('RETURNING id'))
        return { rows: [{ id: SESSION_ID }] };
      if (
        compiled.sql.includes('refresh_grants') &&
        compiled.sql.includes('RETURNING idle_expires_at::text AS deadline')
      )
        return { rows: [{ deadline: '2027-01-01T00:00:00.000Z' }] };
      const lower = compiled.sql.toLowerCase();
      if (lower.includes('pg_try_advisory_xact_lock_shared')) return { rows: [{ locked: true }] };
      if (lower.includes('as fenced')) return { rows: [{ fenced: false }] };
      if (lower.includes('insert into') && lower.includes('tickets'))
        return { rows: [{ expires_at: '2027-01-01T00:00:00.000Z' }] };
      return { rows: [] };
    },
    update() {
      return {
        set() {
          return { where: async () => ({ rowCount: 1 }) };
        },
      };
    },
    insert() {
      return {
        values() {
          return {
            onConflictDoNothing() {
              return { returning: async () => [{ jti: 'jti' }] };
            },
          };
        },
      };
    },
  };
  return tx as unknown as UtsDb;
}

function optionalAuthority(): OrgAuthorityAnswer {
  return {
    kind: 'member',
    organization: {
      id: ORG_ID,
      name: 'Acme',
      role: 'member',
      ssoEnforcement: 'optional',
    },
    sso: { kind: 'not_checked' },
  };
}

function sessionAuthority(kind: 'ok' | 'absent' | 'unavailable' = 'ok'): OrgAuthority {
  if (kind === 'absent') return { kind: 'absent' };
  if (kind === 'unavailable') return { kind: 'unavailable' };
  return {
    kind: 'ok',
    appOrganizationId: ORG_ID,
    orgName: 'Acme',
    workosOrganizationId: WORKOS_ORG,
    workosConnectionIds: [CONNECTION],
    workosConnectionId: CONNECTION,
    verifiedDomains: ['acme.example'],
    enforcement: 'optional',
  };
}

function browserRow(): Record<string, unknown> {
  return {
    id: BROWSER_ID,
    authTimeMatches: true,
    amr: ['passkey', 'sso'],
    connection: CONNECTION,
    organization: WORKOS_ORG,
    ssoConnectionId: CONNECTION,
    ssoOrganizationId: WORKOS_ORG,
    selectedSsoActivation: ACTIVATION,
    providerIssuer: 'https://idp.example.com',
    providerClientId: 'idp-client',
    providerSid: 'sid-1',
  };
}

function codeRow(): Record<string, unknown> {
  return {
    accountId: ACCOUNT_ID,
    authTime: AUTH_TIME.toISOString(),
    orgId: ORG_ID,
    status: 'issued',
    redirectUri: REDIRECT_URI,
    clientId: CLIENT_ID,
    codeChallenge: CHALLENGE,
    clientKind: 'first_party',
    dpopJkt: Buffer.from(JKT),
    grantId: null,
    scopes: ['kilo-gateway:inference'],
    browserSessionId: BROWSER_ID,
    selectedSsoConnection: CONNECTION,
    selectedSsoOrganization: WORKOS_ORG,
    selectedSsoActivation: ACTIVATION,
    consentId: null,
    serviceAccountId: null,
    nonce: null,
    authorizationDetails: null,
    amr: ['passkey', 'sso'],
  };
}

function requiredAuthority(): OrgAuthorityAnswer {
  return {
    kind: 'member',
    organization: {
      id: ORG_ID,
      name: 'Acme',
      role: 'member',
      ssoEnforcement: 'required',
    },
    sso: sessionAuthority(),
  };
}

function grantRow(): Record<string, unknown> {
  return {
    id: GRANT_ID,
    accountId: ACCOUNT_ID,
    clientId: CLIENT_ID,
    orgId: ORG_ID,
    status: 'active',
    dpopJkt: Buffer.from(JKT),
    allowedScopes: ['gateway:models.read'],
    selectedSsoConnection: CONNECTION,
    selectedSsoOrganization: WORKOS_ORG,
    selectedSsoActivation: ACTIVATION,
  };
}

function ticketInput(): IssueTicketInput {
  return {
    environment: 'development',
    tokenHash: new Uint8Array(32).fill(5),
    grantId: GRANT_ID,
    clientId: CLIENT_ID,
    proof: { jkt: JKT, jti: 'ticket-jti', iat: 1700000000 },
    ticketHash: new Uint8Array(32).fill(6),
    purpose: 'stream',
    audience: 'gateway',
    resource: null,
  };
}

function ssoOkResponse() {
  return {
    outcome: 'ok' as const,
    appOrganizationId: ORG_ID,
    orgName: 'Acme',
    workosOrganizationId: WORKOS_ORG,
    workosConnectionIds: [CONNECTION],
    workosConnectionId: CONNECTION,
    verifiedDomains: ['acme.example'],
    enforcement: 'optional' as const,
  };
}

function issueInput(): IssueCodeInput {
  return {
    environment: 'development',
    codeHash: new Uint8Array(32).fill(1),
    client: { kind: 'first_party', clientId: CLIENT_ID, dpopJkt: new Uint8Array(32).fill(2) },
    accountId: ACCOUNT_ID,
    browserSessionId: BROWSER_ID,
    redirectUri: REDIRECT_URI,
    audiences: ['kilo-gateway'],
    scopes: ['kilo-gateway:inference'],
    orgId: ORG_ID,
    codeChallenge: CHALLENGE,
    authTime: AUTH_TIME,
    amr: ['passkey', 'sso'],
  };
}

function exchangeInput(): ExchangeCodeInput {
  return {
    environment: 'development',
    codeHash: new Uint8Array(32).fill(3),
    clientId: CLIENT_ID,
    redirectUri: REDIRECT_URI,
    codeChallenge: CHALLENGE,
    binding: {
      kind: 'first_party',
      proof: { jkt: JKT, jti: 'jti', iat: 1700000000 },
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
    grantId: GRANT_ID,
    refreshTokenHash: new Uint8Array(32).fill(4),
    scopes: null,
    resources: null,
  };
}

beforeEach(() => {
  state.browserRow = browserRow();
  state.codeRow = null;
  state.grantRow = null;
  state.executed = [];
});

describe('organization grants carry the approving SSO connection', () => {
  it('stores the browser session SSO proof on an optional-SSO organization code', async () => {
    const result = await issueCode(fakeTx(), issueInput(), optionalAuthority(), sessionAuthority());

    expect(result).toEqual({ outcome: 'issued', orgRole: 'member' });
    const insert = state.executed.find(entry => {
      const text = entry.text.toLowerCase();
      return text.includes('insert into') && text.includes('authorization_codes');
    });
    expect(insert).toBeDefined();
    expect(insert!.params).toContain(CONNECTION);
    expect(insert!.params).toContain(WORKOS_ORG);
    expect(insert!.params).toContain(ACTIVATION);
  });

  it('refuses an optional-SSO organization code once its approving connection is no longer live', async () => {
    state.codeRow = codeRow();

    const result = await exchangeCode(fakeTx(), exchangeInput(), optionalAuthority(), {
      mode: 'observe',
      sessionSso: sessionAuthority('absent'),
      domainSso: null,
    });

    expect(result).toEqual({ outcome: 'invalid_grant', feedEntries: [] });
  });

  it('fails retryably when the approving connection authority is temporarily unavailable', async () => {
    state.codeRow = codeRow();

    await expect(
      exchangeCode(fakeTx(), exchangeInput(), optionalAuthority(), {
        mode: 'observe',
        sessionSso: sessionAuthority('unavailable'),
        domainSso: null,
      })
    ).rejects.toMatchObject({ failure: 'retryable' });
  });

  it('exchanges an optional-SSO organization code while its approving connection is live', async () => {
    state.codeRow = codeRow();

    const result = await exchangeCode(fakeTx(), exchangeInput(), optionalAuthority(), {
      mode: 'observe',
      sessionSso: sessionAuthority(),
      domainSso: null,
    });

    expect(result).toMatchObject({ outcome: 'issued', orgId: ORG_ID });
  });

  it('prefetches the approving connection for an optional-SSO organization code in the grant store', async () => {
    const sso = vi.fn(async () => ssoOkResponse());
    const orgs = vi.fn(async () => ({
      outcome: 'ok' as const,
      organizations: [
        { id: ORG_ID, name: 'Acme', role: 'member' as const, ssoEnforcement: 'optional' as const },
      ],
    }));
    const tx = fakeTx();
    const store = {
      drizzle: async (work: (db: UtsDb) => Promise<unknown>) => work(tx),
      transaction: async (work: (tx: UtsDb) => Promise<unknown>) => work(tx),
    } as unknown as IdentityStore;
    const grants = identityStoreGrants(store, { orgs, sso });

    const result = await grants.issueCode(issueInput());

    expect(result).toEqual({ outcome: 'issued', orgRole: 'member' });
    expect(sso).toHaveBeenCalledWith({ kind: 'connection', workosConnectionId: CONNECTION });
    const insert = state.executed.find(entry => {
      const text = entry.text.toLowerCase();
      return text.includes('insert into') && text.includes('authorization_codes');
    });
    expect(insert!.params).toContain(CONNECTION);
    expect(insert!.params).toContain(WORKOS_ORG);
    expect(insert!.params).toContain(ACTIVATION);
  });
});

describe('organization grant SSO resolution', () => {
  it('resolves an organization-bound grant original connection without a domain lookup', async () => {
    const sso = vi.fn(async () => ssoOkResponse());

    const result = await resolvePersonalGrantSso(
      { sso },
      {
        accountId: ACCOUNT_ID,
        orgId: ORG_ID,
        ssoConnectionId: CONNECTION,
        primaryEmail: 'member@acme.example',
      },
      'observe'
    );

    expect(sso).toHaveBeenCalledTimes(1);
    expect(sso).toHaveBeenCalledWith({ kind: 'connection', workosConnectionId: CONNECTION });
    expect(result).toMatchObject({
      mode: 'observe',
      sessionSso: { kind: 'ok', workosConnectionId: CONNECTION },
      domainSso: null,
    });
  });

  it('resolves no connection authority for an organization-bound grant without an SSO proof', async () => {
    const sso = vi.fn(async () => ssoOkResponse());

    const result = await resolvePersonalGrantSso(
      { sso },
      { accountId: ACCOUNT_ID, orgId: ORG_ID, ssoConnectionId: null, primaryEmail: null },
      'observe'
    );

    expect(sso).not.toHaveBeenCalled();
    expect(result).toEqual({ mode: 'observe', sessionSso: null, domainSso: null });
  });
});

describe('organization ticket issuance enforces the approving connection', () => {
  beforeEach(() => {
    state.grantRow = grantRow();
  });

  it('issues an unscoped ticket while an optional-SSO organization connection is live', async () => {
    const result = await issueGrantTicket(fakeTx(), ticketInput(), optionalAuthority(), {
      mode: 'observe',
      sessionSso: sessionAuthority(),
      domainSso: null,
    });

    expect(result).toMatchObject({ outcome: 'issued' });
  });

  it('refuses an optional-SSO organization ticket once its approving connection is no longer live', async () => {
    const result = await issueGrantTicket(fakeTx(), ticketInput(), optionalAuthority(), {
      mode: 'observe',
      sessionSso: sessionAuthority('absent'),
      domainSso: null,
    });

    expect(result).toEqual({ outcome: 'invalid_grant' });
  });

  it('fails retryably when the approving connection authority is temporarily unavailable', async () => {
    await expect(
      issueGrantTicket(fakeTx(), ticketInput(), optionalAuthority(), {
        mode: 'observe',
        sessionSso: sessionAuthority('unavailable'),
        domainSso: null,
      })
    ).rejects.toMatchObject({ failure: 'retryable' });
  });

  it('keeps required-SSO organization grants refused for unscoped tickets', async () => {
    const result = await issueGrantTicket(fakeTx(), ticketInput(), requiredAuthority(), {
      mode: 'observe',
      sessionSso: sessionAuthority(),
      domainSso: null,
    });

    expect(result).toEqual({ outcome: 'invalid_grant' });
  });

  it('keeps pending-interactions grants refused for unscoped tickets', async () => {
    state.grantRow = {
      ...grantRow(),
      allowedScopes: ['kilo-api:cloud-agent.pending-interactions.read'],
    };

    const result = await issueGrantTicket(fakeTx(), ticketInput(), optionalAuthority(), {
      mode: 'observe',
      sessionSso: sessionAuthority(),
      domainSso: null,
    });

    expect(result).toEqual({ outcome: 'invalid_grant' });
  });

  it('refuses pending-interactions unscoped tickets while the organization authority is unavailable', async () => {
    state.grantRow = {
      ...grantRow(),
      allowedScopes: ['kilo-api:cloud-agent.pending-interactions.read'],
    };

    const result = await issueGrantTicket(
      fakeTx(),
      ticketInput(),
      { kind: 'unavailable' },
      {
        mode: 'observe',
        sessionSso: sessionAuthority(),
        domainSso: null,
      }
    );

    expect(result).toEqual({ outcome: 'invalid_grant' });
  });
});
