import { utsScopeEntry } from '@kilocode/uts-contracts';
import { getTableName, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it, vi } from 'vitest';
import type { IdentityStore, UtsDb } from '../../src/db/client';
import { decideDeviceCode } from '../../src/signin/device/store';
import type { DeviceDecisionInput } from '../../src/signin/store';
import { identityStoreThirdParty } from '../../src/third-party/store';

vi.mock('../../src/grants/limits', () => ({
  codeIssuanceAllowed: vi.fn(async () => true),
  grantIssuanceAllowed: vi.fn(async () => true),
}));

/**
 * Third-party device approval persists the code's RFC 8707 `resources` on the consent it grants:
 * the consent lookup matches only the exact same resource set, and the inserted
 * `third_party_consents` row stores that set (together with `requires_review` when the code also
 * carries RFC 9396 `authorization_details`).
 */

const dialect = new PgDialect();
const ACCOUNT_ID = '11111111-1111-4111-8111-111111111111';
const SESSION_ID = '33333333-3333-4333-8333-333333333333';
const CODE_ID = '66666666-6666-4666-8666-666666666666';
const PASS_ID = '77777777-7777-4777-8777-777777777777';
const CLIENT_ID = 'https://client.example.com/oauth/metadata.json';
const AUTH_TIME = '2026-01-01T00:00:00.000Z';
const SCOPES = ['uts:openid'];
const RESOURCES = ['https://api.example.com'];
const OTHER_RESOURCES = ['https://other.example.com'];
const AUTHORIZATION_DETAILS = [
  { type: 'kilo_mcp_tool' as const, server: 'github', actions: ['read'] },
];

type ExistingConsent = { id: string; resources: string[] | null };

type Capture = {
  lookupResources: string[] | null | undefined;
  insertResources: string[] | null | undefined;
  insertRequiresReview: boolean | undefined;
  consentInserted: boolean;
  reusedConsentId: string | null;
};

function fakeDb(response: {
  codeResources: string[] | null;
  codeAuthorizationDetails?: typeof AUTHORIZATION_DETAILS | null;
  existingConsents?: ExistingConsent[];
}) {
  const storedConsents: Array<{ id: string; resources: string[] | null; requiresReview: boolean }> =
    [];
  const visibleConsents = (text: string, params: unknown[]) => {
    if (!text.includes('requires_review')) return storedConsents;
    const requiresReviewFilter =
      text.includes('requires_review" = false') ||
      text.includes('requires_review = false') ||
      params.includes(false);
    return requiresReviewFilter
      ? storedConsents.filter(consent => !consent.requiresReview)
      : storedConsents;
  };
  const capture: Capture = {
    lookupResources: undefined,
    insertResources: undefined,
    insertRequiresReview: undefined,
    consentInserted: false,
    reusedConsentId: null,
  };
  const session = {
    id: SESSION_ID,
    accountId: ACCOUNT_ID,
    authTime: AUTH_TIME,
    amr: ['email'],
    email: 'user@example.com',
    primaryEmail: 'user@example.com',
    importedAt: null,
    ssoConnectionId: null,
    ssoOrganizationId: null,
    selectedSsoActivation: null,
    recent: true,
    refresh: false,
    hasHandle: false,
  };
  const code = {
    id: CODE_ID,
    clientId: CLIENT_ID,
    scopes: SCOPES,
    orgId: null,
    resources: response.codeResources,
    authorizationDetails: response.codeAuthorizationDetails ?? null,
    country: null,
    city: null,
  };
  const sameResources = (a: readonly string[] | null, b: readonly string[] | null) =>
    a === null || b === null
      ? a === b
      : a.length === b.length && a.every((value, index) => value === b[index]);

  function selectBuilder(fields?: Record<string, unknown>) {
    const keys = Object.keys(fields ?? {});
    const tables: string[] = [];
    const whereConditions: SQL[] = [];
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
      where(condition?: SQL) {
        if (condition !== undefined) whereConditions.push(condition);
        return builder;
      },
      orderBy() {
        return builder;
      },
      limit() {
        return builder;
      },
      for() {
        return builder;
      },
      then(onFulfilled?: (rows: unknown[]) => unknown, onRejected?: (reason: unknown) => unknown) {
        let rows: unknown[] = [];
        if (tables.length === 1 && tables[0] === 'third_party_consents') {
          const query = whereConditions[0]
            ? dialect.sqlToQuery(whereConditions[0])
            : { sql: '', params: [] };
          rows = visibleConsents(query.sql, query.params).map(consent => ({ id: consent.id }));
        } else if (tables.includes('browser_sessions') && tables.includes('accounts')) {
          rows = [keys.includes('clientActive') ? { ...session, clientActive: true } : session];
        } else if (tables.includes('accounts')) {
          rows = keys.includes('fenced')
            ? [{ status: 'active', fenced: false }]
            : [{ id: ACCOUNT_ID, status: 'active' }];
        } else if (tables.includes('device_codes')) {
          rows = keys.includes('clientId') ? [code] : [{ id: CODE_ID }];
        } else if (tables.includes('third_party_clients')) {
          rows = [{ id: CLIENT_ID }];
        } else if (tables.includes('step_ups')) {
          rows = [];
        } else if (tables.includes('browser_sessions')) {
          rows = [{ reason: null }];
        }
        return Promise.resolve(rows).then(onFulfilled, onRejected);
      },
    };
    return builder;
  }

  const db = {
    select(fields?: Record<string, unknown>) {
      return selectBuilder(fields);
    },
    update() {
      return {
        set() {
          return {
            where() {
              return {
                returning: async () => [{ authTime: AUTH_TIME }],
                then: (
                  onFulfilled?: (rows: unknown[]) => unknown,
                  onRejected?: (reason: unknown) => unknown
                ) => Promise.resolve([]).then(onFulfilled, onRejected),
              };
            },
          };
        },
      };
    },
    execute: async (query: SQL) => {
      const { sql: text, params } = dialect.sqlToQuery(query);
      if (text.includes('account_user_code_failures')) return { rows: [{ reserved: true }] };
      if (text.includes('AS locked')) return { rows: [{ locked: true }] };
      if (text.includes('AS fenced')) return { rows: [{ fenced: false }] };
      if (text.includes('existing_consent AS MATERIALIZED')) {
        const match = /resources IS NOT DISTINCT FROM \$(\d+)::text\[\]/.exec(text);
        if (!match) throw new Error('consent lookup does not filter on resources');
        const resources = (params[Number(match[1]) - 1] ?? null) as string[] | null;
        capture.lookupResources = resources;
        const existing =
          response.existingConsents?.find(consent => sameResources(consent.resources, resources)) ??
          null;
        capture.reusedConsentId = existing?.id ?? null;
        return {
          rows: [
            {
              session_active: true,
              client_active: true,
              existing_consent_id: existing?.id ?? null,
              recent: true,
              passkey: true,
            },
          ],
        };
      }
      if (text.includes('reusable_consent_id')) {
        const visible = visibleConsents(text, params);
        return { rows: [{ reusable_consent_id: visible[0]?.id ?? null }] };
      }
      if (text.includes('INSERT INTO') && text.includes('third_party_consents')) {
        const match = /\$(\d+)::text\[\],\s*\$(\d+)::boolean/.exec(text);
        if (!match) throw new Error('consent insert does not store resources and requires_review');
        capture.consentInserted = true;
        capture.insertResources = (params[Number(match[1]) - 1] ?? null) as string[] | null;
        capture.insertRequiresReview = params[Number(match[2]) - 1] as boolean;
        storedConsents.push({
          id: PASS_ID,
          resources: capture.insertResources ?? null,
          requiresReview: capture.insertRequiresReview,
        });
        return { rows: [{ id: PASS_ID }] };
      }
      if (text.includes('insert into') && text.includes('gate_passes')) {
        return { rows: [{ id: PASS_ID }] };
      }
      return { rows: [] };
    },
  };
  return { tx: db as unknown as UtsDb, capture };
}

function approvalInput(): DeviceDecisionInput {
  const hash = (byte: number) => new Uint8Array(32).fill(byte);
  return {
    environment: 'development',
    source: 'typed',
    approve: true,
    userCodeHash: hash(1),
    sessionTokenHash: hash(2),
    clientIp: null,
    deviceCodeId: CODE_ID,
    thirdParty: { orgId: null, consent: SCOPES, scopes: utsScopeEntry },
  };
}

describe('third-party device approval consent resources', () => {
  it('forwards resources to the consent lookup and stores them on the consent', async () => {
    const { tx, capture } = fakeDb({
      codeResources: RESOURCES,
      existingConsents: [
        { id: 'consent-null', resources: null },
        { id: 'consent-other', resources: OTHER_RESOURCES },
      ],
    });

    await expect(decideDeviceCode(tx, approvalInput(), null)).resolves.toBe('approved');

    expect(capture.lookupResources).toEqual(RESOURCES);
    expect(capture.reusedConsentId).toBeNull();
    expect(capture.consentInserted).toBe(true);
    expect(capture.insertResources).toEqual(RESOURCES);
    expect(capture.insertRequiresReview).toBe(false);
  });

  it('isolates resource-scoped consents and reuses an exact resource set', async () => {
    const isolated = fakeDb({
      codeResources: RESOURCES,
      existingConsents: [
        { id: 'consent-null', resources: null },
        { id: 'consent-other', resources: OTHER_RESOURCES },
      ],
    });
    await expect(decideDeviceCode(isolated.tx, approvalInput(), null)).resolves.toBe('approved');
    expect(isolated.capture.lookupResources).toEqual(RESOURCES);
    expect(isolated.capture.reusedConsentId).toBeNull();
    expect(isolated.capture.consentInserted).toBe(true);

    const reused = fakeDb({
      codeResources: RESOURCES,
      existingConsents: [
        { id: 'consent-null', resources: null },
        { id: 'consent-exact', resources: RESOURCES },
      ],
    });
    await expect(decideDeviceCode(reused.tx, approvalInput(), null)).resolves.toBe('approved');
    expect(reused.capture.lookupResources).toEqual(RESOURCES);
    expect(reused.capture.reusedConsentId).toBe('consent-exact');
    expect(reused.capture.consentInserted).toBe(false);
  });

  it('keeps null resources as null in the consent lookup and insert', async () => {
    const { tx, capture } = fakeDb({
      codeResources: null,
      existingConsents: [{ id: 'consent-live', resources: RESOURCES }],
    });

    await expect(decideDeviceCode(tx, approvalInput(), null)).resolves.toBe('approved');

    expect(capture.lookupResources).toBeNull();
    expect(capture.reusedConsentId).toBeNull();
    expect(capture.consentInserted).toBe(true);
    expect(capture.insertResources).toBeNull();
  });

  it('persists requires_review with resources when authorization_details are present', async () => {
    const { tx, capture } = fakeDb({
      codeResources: RESOURCES,
      codeAuthorizationDetails: AUTHORIZATION_DETAILS,
    });

    await expect(decideDeviceCode(tx, approvalInput(), null)).resolves.toBe('approved');

    expect(capture.lookupResources).toEqual(RESOURCES);
    expect(capture.consentInserted).toBe(true);
    expect(capture.insertResources).toEqual(RESOURCES);
    expect(capture.insertRequiresReview).toBe(true);
  });

  it('excludes device approvals with authorization_details from reusable consent lookups', async () => {
    const withResources = fakeDb({
      codeResources: RESOURCES,
      codeAuthorizationDetails: AUTHORIZATION_DETAILS,
    });
    await expect(decideDeviceCode(withResources.tx, approvalInput(), null)).resolves.toBe(
      'approved'
    );
    const withResourcesStore = {
      drizzle: async (work: (db: UtsDb) => Promise<unknown>) => work(withResources.tx),
      transaction: async (work: (db: UtsDb) => Promise<unknown>) => work(withResources.tx),
    } as unknown as IdentityStore;
    const withResourcesThirdParty = identityStoreThirdParty(withResourcesStore, null, null);
    expect(
      await withResourcesThirdParty.findConsent({
        accountId: ACCOUNT_ID,
        clientId: CLIENT_ID,
        orgId: null,
        scopes: SCOPES,
        resources: RESOURCES,
      })
    ).toBeNull();
    expect(
      await withResourcesThirdParty.readConsentView({
        accountId: ACCOUNT_ID,
        clientId: CLIENT_ID,
        browserSessionId: SESSION_ID,
        rpId: 'localhost',
        scopes: SCOPES,
        resources: RESOURCES,
        organizations: false,
        freshGateStepUp: false,
        passkey: false,
        exactConsentedOrganizations: false,
        reusableConsent: { orgId: null },
      })
    ).toMatchObject({ reusableConsentId: null });

    const withoutResources = fakeDb({
      codeResources: null,
      codeAuthorizationDetails: AUTHORIZATION_DETAILS,
    });
    await expect(decideDeviceCode(withoutResources.tx, approvalInput(), null)).resolves.toBe(
      'approved'
    );
    expect(withoutResources.capture.insertResources).toBeNull();
    expect(withoutResources.capture.insertRequiresReview).toBe(true);
    const withoutResourcesStore = {
      drizzle: async (work: (db: UtsDb) => Promise<unknown>) => work(withoutResources.tx),
      transaction: async (work: (db: UtsDb) => Promise<unknown>) => work(withoutResources.tx),
    } as unknown as IdentityStore;
    const withoutResourcesThirdParty = identityStoreThirdParty(withoutResourcesStore, null, null);
    expect(
      await withoutResourcesThirdParty.findConsent({
        accountId: ACCOUNT_ID,
        clientId: CLIENT_ID,
        orgId: null,
        scopes: SCOPES,
      })
    ).toBeNull();
    expect(
      await withoutResourcesThirdParty.readConsentView({
        accountId: ACCOUNT_ID,
        clientId: CLIENT_ID,
        browserSessionId: SESSION_ID,
        rpId: 'localhost',
        scopes: SCOPES,
        organizations: false,
        freshGateStepUp: false,
        passkey: false,
        exactConsentedOrganizations: false,
        reusableConsent: { orgId: null },
      })
    ).toMatchObject({ reusableConsentId: null });
  });

  it('keeps plain device approvals reusable without authorization_details', async () => {
    const { tx, capture } = fakeDb({
      codeResources: null,
      codeAuthorizationDetails: null,
    });
    await expect(decideDeviceCode(tx, approvalInput(), null)).resolves.toBe('approved');
    expect(capture.insertRequiresReview).toBe(false);
    const store = {
      drizzle: async (work: (db: UtsDb) => Promise<unknown>) => work(tx),
      transaction: async (work: (db: UtsDb) => Promise<unknown>) => work(tx),
    } as unknown as IdentityStore;
    const thirdParty = identityStoreThirdParty(store, null, null);
    expect(
      await thirdParty.findConsent({
        accountId: ACCOUNT_ID,
        clientId: CLIENT_ID,
        orgId: null,
        scopes: SCOPES,
      })
    ).toBe(PASS_ID);
    expect(
      await thirdParty.readConsentView({
        accountId: ACCOUNT_ID,
        clientId: CLIENT_ID,
        browserSessionId: SESSION_ID,
        rpId: 'localhost',
        scopes: SCOPES,
        organizations: false,
        freshGateStepUp: false,
        passkey: false,
        exactConsentedOrganizations: false,
        reusableConsent: { orgId: null },
      })
    ).toMatchObject({ reusableConsentId: PASS_ID });
  });
});
