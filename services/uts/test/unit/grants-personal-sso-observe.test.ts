import type { UtsSsoResolveResponse } from '@kilocode/uts-contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UtsDb, WaitUntil } from '../../src/db/client';
import {
  observePersonalDomainSso,
  personalGrantRefOf,
  personalGrantSsoAllows,
  resetObservePersonalDomainSsoCache,
  resolveObservePersonalDomainSso,
  resolvePersonalGrantSso,
  type PersonalGrantSso,
} from '../../src/grants/personal-sso';
import {
  identityStoreGrants,
  type DelegatedExchangeInput,
  type ExchangeCodeInput,
  type FirstPartyRefreshInput,
  type GrantStore,
  type GrantStoreConnection,
  type HomeWidgetExchangeInput,
  type IntrospectInput,
  type ThirdPartyRefreshInput,
} from '../../src/grants/store';
import type { DpopProof } from '../../src/oauth/dpop';
import type { AuthorityPorts, SsoAuthority } from '../../src/sso-authority/ports';
import { fakeDatabase as database } from '../fake-database-support';

const statements = vi.hoisted(() => ({
  exchangeCode: vi.fn(),
  refreshFirstParty: vi.fn(),
  refreshThirdParty: vi.fn(),
  introspectRefresh: vi.fn(),
  exchangeDelegated: vi.fn(),
  exchangeWidget: vi.fn(),
}));

vi.mock('../../src/grants/codes', () => ({
  issueCode: vi.fn(),
  exchangeCode: statements.exchangeCode,
}));

vi.mock('../../src/grants/first-party-refresh', () => ({
  refreshFirstParty: statements.refreshFirstParty,
  introspectRefresh: statements.introspectRefresh,
}));

vi.mock('../../src/grants/third-party-refresh', () => ({
  refreshThirdParty: statements.refreshThirdParty,
  revokeRefresh: vi.fn(),
}));

vi.mock('../../src/token/delegated-store', () => ({
  exchangeDelegated: statements.exchangeDelegated,
}));

vi.mock('../../src/grants/widget', () => ({
  exchangeWidget: statements.exchangeWidget,
}));

// Synthetic identifiers only; the domain is a reserved example domain.
const ACCOUNT_ID = '00000000-0000-4000-8000-000000000001';
const GRANT_ID = '00000000-0000-4000-8000-000000000002';
const WIDGET_GRANT_ID = '00000000-0000-4000-8000-000000000003';
const ORG_ID = '00000000-0000-4000-8000-000000000004';
const CONNECTION = 'conn-test-original';
const OTHER_CONNECTION = 'conn-test-domain';
const WORKOS_ORG = 'workos-org-test';
const OTHER_WORKOS_ORG = 'workos-org-domain';
const EMAIL = 'user@example.test';

const PROOF: DpopProof = {
  jkt: new Uint8Array(32).fill(7),
  jti: 'proof-jti-1',
  iat: 1_800_000_000,
};

const connectionAuthority = (): Extract<UtsSsoResolveResponse, { outcome: 'ok' }> => ({
  outcome: 'ok',
  appOrganizationId: ORG_ID,
  orgName: 'Example',
  workosOrganizationId: WORKOS_ORG,
  workosConnectionIds: [CONNECTION],
  workosConnectionId: CONNECTION,
  verifiedDomains: ['example.test'],
  enforcement: 'required',
});

const domainAuthority = (): Extract<UtsSsoResolveResponse, { outcome: 'ok' }> => ({
  ...connectionAuthority(),
  workosOrganizationId: OTHER_WORKOS_ORG,
  workosConnectionIds: [OTHER_CONNECTION],
  workosConnectionId: OTHER_CONNECTION,
});

type Case = {
  method: string;
  flow:
    | 'authorization_code'
    | 'first_party_refresh'
    | 'third_party_refresh'
    | 'introspection'
    | 'delegated_exchange'
    | 'home_widget';
  clientKind: 'first_party' | 'third_party';
  successOutcome: 'issued' | 'active';
  failureOutcome: 'invalid_grant' | 'inactive';
  run: (grants: GrantStore) => Promise<unknown>;
};

function exchangeCodeInput(): ExchangeCodeInput {
  return {
    environment: 'development',
    codeHash: new Uint8Array(32).fill(1),
    clientId: 'kilo-cli',
    redirectUri: 'http://127.0.0.1:4100/callback',
    codeChallenge: 'code-challenge',
    binding: {
      kind: 'first_party',
      proof: PROOF,
      clientClass: 'desktop',
      device: {
        label: 'Kilo CLI',
        platform: 'linux',
        clientIp: null,
        asn: null,
        country: null,
        city: null,
      },
    },
    grantId: GRANT_ID,
    refreshTokenHash: new Uint8Array(32).fill(2),
    scopes: null,
    resources: null,
  };
}

function firstPartyRefreshInput(): FirstPartyRefreshInput {
  return {
    environment: 'development',
    tokenHash: new Uint8Array(32).fill(1),
    grantId: GRANT_ID,
    clientId: 'kilo-cli',
    proof: PROOF,
    requestedOrgId: null,
    scopes: null,
    resources: null,
  };
}

function thirdPartyRefreshInput(): ThirdPartyRefreshInput {
  return {
    environment: 'development',
    tokenHash: new Uint8Array(32).fill(1),
    clientId: 'third-party-client',
    newTokenHash: new Uint8Array(32).fill(2),
    scopes: null,
    resources: null,
  };
}

function introspectInput(): IntrospectInput {
  return {
    tokenHash: new Uint8Array(32).fill(1),
    clientId: 'kilo-cli',
    proof: PROOF,
  };
}

function delegatedExchangeInput(): DelegatedExchangeInput {
  return {
    environment: 'development',
    clientKind: 'third_party',
    accountId: ACCOUNT_ID,
    clientId: 'third-party-client',
    grantId: GRANT_ID,
    orgId: null,
    subjectScope: 'kilo-api:profile.read',
    subjectIssuedAt: new Date('2026-12-20T00:00:00.000Z'),
    subjectTokenId: 'token-id-1',
    subjectKid: 'kid-1',
    scope: 'kilo-api:profile.read',
    actor: 'test-actor',
    lifetimeSeconds: 60,
  };
}

function homeWidgetInput(): HomeWidgetExchangeInput {
  return {
    environment: 'development',
    parentTokenHash: new Uint8Array(32).fill(1),
    parentGrantId: GRANT_ID,
    clientId: 'kilo-mobile',
    proof: PROOF,
    widgetGrantId: WIDGET_GRANT_ID,
    widgetTokenHash: new Uint8Array(32).fill(2),
    scope: 'kilo-api:home-widget.use',
    orgId: null,
  };
}

const CASES: Case[] = [
  {
    method: 'exchangeCode',
    flow: 'authorization_code',
    clientKind: 'first_party',
    successOutcome: 'issued',
    failureOutcome: 'invalid_grant',
    run: grants => grants.exchangeCode(exchangeCodeInput()),
  },
  {
    method: 'refreshFirstParty',
    flow: 'first_party_refresh',
    clientKind: 'first_party',
    successOutcome: 'issued',
    failureOutcome: 'invalid_grant',
    run: grants => grants.refreshFirstParty(firstPartyRefreshInput()),
  },
  {
    method: 'refreshThirdParty',
    flow: 'third_party_refresh',
    clientKind: 'third_party',
    successOutcome: 'issued',
    failureOutcome: 'invalid_grant',
    run: grants => grants.refreshThirdParty(thirdPartyRefreshInput()),
  },
  {
    method: 'introspect',
    flow: 'introspection',
    clientKind: 'first_party',
    successOutcome: 'active',
    failureOutcome: 'inactive',
    run: grants => grants.introspect(introspectInput()),
  },
  {
    method: 'exchangeDelegated',
    flow: 'delegated_exchange',
    clientKind: 'third_party',
    successOutcome: 'issued',
    failureOutcome: 'invalid_grant',
    run: grants => grants.exchangeDelegated(delegatedExchangeInput()),
  },
  {
    method: 'exchangeHomeWidget',
    flow: 'home_widget',
    clientKind: 'first_party',
    successOutcome: 'issued',
    failureOutcome: 'invalid_grant',
    run: grants => grants.exchangeHomeWidget(homeWidgetInput()),
  },
];

let bindingConnection: string | null;
let outcomeMode: 'success' | 'failure';
let capturedPersonal: PersonalGrantSso | undefined;

const minted = () => ({
  outcome: 'issued' as const,
  refreshExpiresAt: null,
  subjectId: ACCOUNT_ID,
  orgId: null,
  orgRole: null,
  authTime: new Date('2026-12-20T00:00:00.000Z'),
  amr: [],
  tokenIds: [],
  scopes: [],
});

function successFor(method: string): unknown {
  if (method === 'introspect') {
    return {
      outcome: 'active',
      kind: 'first_party',
      grantId: GRANT_ID,
      subjectId: ACCOUNT_ID,
      scopes: [],
      issuedAt: new Date('2026-12-20T00:00:00.000Z'),
      expiresAt: new Date('2026-12-21T00:00:00.000Z'),
    };
  }
  if (method === 'refreshThirdParty') return { ...minted(), familyId: GRANT_ID };
  if (method === 'exchangeDelegated') return { outcome: 'issued', tokenId: 'token-test-1' };
  if (method === 'exchangeHomeWidget') return { ...minted(), feedEntries: [] };
  return minted();
}

function failureFor(method: string): unknown {
  if (method === 'introspect') return { outcome: 'inactive' };
  if (method === 'refreshFirstParty' || method === 'exchangeDelegated')
    return { outcome: 'invalid_grant' };
  return { outcome: 'invalid_grant', feedEntries: [] };
}

function capturePersonal(method: string, args: unknown[]): void {
  const personal = method === 'exchangeCode' ? args[3] : args[4];
  capturedPersonal = personal as PersonalGrantSso;
}

function installStatements(): void {
  const entries: Array<[string, ReturnType<typeof vi.fn>]> = [
    ['exchangeCode', statements.exchangeCode],
    ['refreshFirstParty', statements.refreshFirstParty],
    ['refreshThirdParty', statements.refreshThirdParty],
    ['introspect', statements.introspectRefresh],
    ['exchangeDelegated', statements.exchangeDelegated],
    ['exchangeHomeWidget', statements.exchangeWidget],
  ];
  for (const [method, mock] of entries) {
    mock.mockImplementation(async (...args: unknown[]) => {
      capturePersonal(method, args);
      return outcomeMode === 'success' ? successFor(method) : failureFor(method);
    });
  }
}

function bindingRows(text: string): unknown[][] {
  const normalized = text.toLowerCase();
  if (normalized.includes('"authorization_codes"') && normalized.includes('"accounts"')) {
    return [[ACCOUNT_ID, null, [], bindingConnection, EMAIL, null, WORKOS_ORG, GRANT_ID]];
  }
  if (normalized.includes('"third_party_refresh_tokens"')) {
    return [[ACCOUNT_ID, null, [], bindingConnection, EMAIL, null, WORKOS_ORG, GRANT_ID]];
  }
  if (normalized.includes('"third_party_grant_families"') && normalized.includes('"accounts"')) {
    return [[ACCOUNT_ID, null, [], bindingConnection, EMAIL, WORKOS_ORG, GRANT_ID]];
  }
  if (normalized.includes('"refresh_grants"') && normalized.includes('"accounts"')) {
    return [[ACCOUNT_ID, null, [], bindingConnection, EMAIL, WORKOS_ORG, GRANT_ID]];
  }
  return [];
}

function storeHarness(order: string[]) {
  const { db } = database(query => bindingRows(query.text));
  const store: GrantStoreConnection = {
    drizzle: <Result>(work: (inner: UtsDb) => PromiseLike<Result>) => Promise.resolve(work(db)),
    transaction: async <Result>(work: (inner: UtsDb) => PromiseLike<Result>) => {
      order.push('transaction');
      return await work(db);
    },
  };
  const release = vi.fn(() => {
    order.push('release');
  });
  return { store, release };
}

function collector(): { waitUntil: WaitUntil; promises: Promise<unknown>[] } {
  const promises: Promise<unknown>[] = [];
  return { waitUntil: { waitUntil: promise => void promises.push(promise) }, promises };
}

function ssoStub(order: string[]) {
  const sso = vi.fn<SsoAuthority>(async request => {
    order.push(request.kind === 'domain' ? 'sso-domain' : 'sso-connection');
    return request.kind === 'domain' ? domainAuthority() : connectionAuthority();
  });
  const orgs = vi.fn(async () => {
    throw new Error('personal grants must not read the orgs directory');
  });
  return { sso, orgs, ports: { orgs, sso } satisfies AuthorityPorts };
}

beforeEach(() => {
  vi.clearAllMocks();
  resetObservePersonalDomainSsoCache();
  bindingConnection = CONNECTION;
  outcomeMode = 'success';
  capturedPersonal = undefined;
  installStatements();
});

afterEach(() => {
  resetObservePersonalDomainSsoCache();
  vi.useRealTimers();
});

describe('grant store observe-mode personal domain SSO deferral', () => {
  it.each(CASES)(
    '$method defers the observe-mode domain lookup to waitUntil after commit',
    async entry => {
      const order: string[] = [];
      const { waitUntil, promises } = collector();
      const { ports } = ssoStub(order);
      const { store, release } = storeHarness(order);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        const grants = identityStoreGrants(
          store,
          ports,
          { personalDomainSsoMode: 'observe', waitUntil },
          release
        );

        const result = await entry.run(grants);

        expect(result).toMatchObject({ outcome: entry.successOutcome });
        expect(capturedPersonal?.mode).toBe('observe');
        expect(capturedPersonal?.domainSso).toBeUndefined();
        expect(order.filter(item => item === 'sso-connection')).toHaveLength(1);
        expect(order.indexOf('sso-connection')).toBeLessThan(order.indexOf('transaction'));
        expect(order.indexOf('transaction')).toBeLessThan(order.lastIndexOf('release'));
        expect(order.lastIndexOf('release')).toBeLessThan(order.indexOf('sso-domain'));
        expect(promises).toHaveLength(1);

        await promises[0];

        expect(warn).toHaveBeenCalledTimes(1);
        expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toEqual({
          event: 'uts.grant.personal_domain_sso_mismatch',
          flow: entry.flow,
          mode: 'observe',
          hasProof: true,
          clientKind: entry.clientKind,
          orgId: ORG_ID,
          grantRef: personalGrantRefOf(GRANT_ID),
        });
      } finally {
        warn.mockRestore();
      }
    }
  );

  it('awaits the observe-mode probe after releasing the client when waitUntil is absent', async () => {
    const order: string[] = [];
    const { ports } = ssoStub(order);
    const { store, release } = storeHarness(order);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const grants = identityStoreGrants(
        store,
        ports,
        { personalDomainSsoMode: 'observe' },
        release
      );

      const result = await grants.exchangeCode(exchangeCodeInput());

      expect(result).toMatchObject({ outcome: 'issued' });
      expect(capturedPersonal?.domainSso).toBeUndefined();
      expect(order.indexOf('transaction')).toBeLessThan(order.lastIndexOf('release'));
      expect(order.lastIndexOf('release')).toBeLessThan(order.indexOf('sso-domain'));
      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toMatchObject({
        event: 'uts.grant.personal_domain_sso_mismatch',
        flow: 'authorization_code',
        mode: 'observe',
        grantRef: personalGrantRefOf(GRANT_ID),
      });
    } finally {
      warn.mockRestore();
    }
  });

  it('does not read connection or domain SSO before a connectionless personal transaction', async () => {
    const order: string[] = [];
    bindingConnection = null;
    const { waitUntil, promises } = collector();
    const sso = vi.fn<SsoAuthority>(async request => {
      order.push(request.kind === 'domain' ? 'sso-domain' : 'sso-connection');
      return domainAuthority();
    });
    const { store, release } = storeHarness(order);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const grants = identityStoreGrants(
        store,
        { orgs: vi.fn(), sso } as unknown as AuthorityPorts,
        { personalDomainSsoMode: 'observe', waitUntil },
        release
      );

      const result = await grants.refreshFirstParty(firstPartyRefreshInput());

      expect(result).toMatchObject({ outcome: 'issued' });
      expect(capturedPersonal).toMatchObject({ mode: 'observe', sessionSso: null });
      expect(capturedPersonal?.domainSso).toBeUndefined();
      expect(order).not.toContain('sso-connection');
      expect(order.indexOf('transaction')).toBeLessThan(order.indexOf('release'));
      expect(order.indexOf('release')).toBeLessThan(order.indexOf('sso-domain'));
      await promises[0];
    } finally {
      warn.mockRestore();
    }
  });

  it.each(CASES)(
    '$method keeps enforce-mode connection and domain lookups synchronous before the transaction',
    async entry => {
      const order: string[] = [];
      const { waitUntil, promises } = collector();
      const sso = vi.fn<SsoAuthority>(async request => {
        order.push(request.kind === 'domain' ? 'sso-domain' : 'sso-connection');
        return connectionAuthority();
      });
      const { store, release } = storeHarness(order);
      const grants = identityStoreGrants(
        store,
        { orgs: vi.fn(), sso } as unknown as AuthorityPorts,
        { personalDomainSsoMode: 'enforce', waitUntil },
        release
      );

      const result = await entry.run(grants);

      expect(result).toMatchObject({ outcome: entry.successOutcome });
      expect(capturedPersonal?.mode).toBe('enforce');
      expect(capturedPersonal?.domainSso).toMatchObject({ kind: 'ok' });
      expect(order.filter(item => item === 'sso-connection')).toHaveLength(1);
      expect(order.filter(item => item === 'sso-domain')).toHaveLength(1);
      expect(order.indexOf('sso-connection')).toBeLessThan(order.indexOf('transaction'));
      expect(order.indexOf('sso-domain')).toBeLessThan(order.indexOf('transaction'));
      expect(promises).toHaveLength(0);
    }
  );

  it.each(CASES)(
    '$method schedules no domain probe on a rejected or inactive outcome',
    async entry => {
      const order: string[] = [];
      outcomeMode = 'failure';
      const { waitUntil, promises } = collector();
      const { ports } = ssoStub(order);
      const { store, release } = storeHarness(order);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        const grants = identityStoreGrants(
          store,
          ports,
          { personalDomainSsoMode: 'observe', waitUntil },
          release
        );

        const result = await entry.run(grants);

        expect(result).toMatchObject({ outcome: entry.failureOutcome });
        expect(capturedPersonal?.domainSso).toBeUndefined();
        expect(order).not.toContain('sso-domain');
        expect(order).toContain('transaction');
        expect(promises).toHaveLength(0);
        expect(warn).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
    }
  );
});

function observeInput(primaryEmail: string, timeoutMs = 500) {
  return {
    primaryEmail,
    sessionSso: null,
    proof: { connection: null, organization: null },
    meta: { flow: 'browser_token' as const, clientKind: 'first_party' as const },
    timeoutMs,
  };
}

describe('observe-mode personal domain SSO probe caching', () => {
  it('reuses a definitive domain answer across sequential probes until its TTL expires', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const sso = vi.fn<SsoAuthority>(async () => domainAuthority());
    try {
      await observePersonalDomainSso({ sso }, observeInput('alice@cache.example'));
      await observePersonalDomainSso({ sso }, observeInput('bob@cache.example'));
      expect(sso).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(60_001);
      await observePersonalDomainSso({ sso }, observeInput('alice@cache.example'));
      expect(sso).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
    }
  });

  it('coalesces concurrent probes for the same domain onto one upstream lookup', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const started = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<UtsSsoResolveResponse>();
    const sso = vi.fn<SsoAuthority>(() => {
      started.resolve();
      return gate.promise;
    });
    try {
      const first = observePersonalDomainSso({ sso }, observeInput('alice@coalesce.example'));
      await started.promise;
      const second = observePersonalDomainSso({ sso }, observeInput('bob@coalesce.example'));
      await Promise.resolve();
      expect(sso).toHaveBeenCalledTimes(1);

      gate.resolve(domainAuthority());
      await Promise.all([first, second]);
      expect(sso).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  it('backs off a timed-out domain probe and recovers after the backoff expires', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const stalled = Promise.withResolvers<UtsSsoResolveResponse>();
    const sso = vi.fn<SsoAuthority>(() => stalled.promise);
    try {
      const first = observePersonalDomainSso({ sso }, observeInput('alice@timeout.example', 10));
      await vi.advanceTimersByTimeAsync(10);
      await first;
      expect(sso).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledTimes(1);

      await observePersonalDomainSso({ sso }, observeInput('alice@timeout.example', 10));
      expect(sso).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(10_001);
      const recovery = observePersonalDomainSso({ sso }, observeInput('alice@timeout.example', 10));
      await vi.advanceTimersByTimeAsync(10);
      await recovery;
      expect(sso).toHaveBeenCalledTimes(2);
      expect(warn).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
      stalled.resolve(domainAuthority());
      await Promise.resolve();
    }
  });

  it('backs off an unavailable domain answer and recovers after the backoff expires', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let response: UtsSsoResolveResponse = { outcome: 'retry' };
    const sso = vi.fn<SsoAuthority>(async () => response);
    try {
      await observePersonalDomainSso({ sso }, observeInput('alice@unavailable.example'));
      expect(sso).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toMatchObject({
        event: 'uts.grant.personal_domain_sso_unavailable',
        flow: 'browser_token',
        mode: 'observe',
      });

      await observePersonalDomainSso({ sso }, observeInput('alice@unavailable.example'));
      expect(sso).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(10_001);
      response = domainAuthority();
      await observePersonalDomainSso({ sso }, observeInput('alice@unavailable.example'));
      expect(sso).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
    }
  });

  it('does not poison shared backoff when one caller is aborted or out of budget', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const sso = vi.fn<SsoAuthority>(async () => domainAuthority());
    try {
      const aborted = new AbortController();
      aborted.abort();
      await expect(
        resolveObservePersonalDomainSso(sso, 'caller-local.example', {
          signal: aborted.signal,
        })
      ).resolves.toEqual({ kind: 'timeout', fromBackoff: false });
      await expect(
        resolveObservePersonalDomainSso(sso, 'caller-local.example', { timeoutMs: 0 })
      ).resolves.toEqual({ kind: 'timeout', fromBackoff: false });
      expect(sso).not.toHaveBeenCalled();

      await observePersonalDomainSso({ sso }, observeInput('alice@caller-local.example'));
      expect(sso).toHaveBeenCalledTimes(1);

      await observePersonalDomainSso({ sso }, observeInput('alice@caller-local.example'));
      expect(sso).toHaveBeenCalledTimes(1);
      expect(warn).not.toHaveBeenCalledWith(
        expect.stringContaining('uts.grant.personal_domain_sso_timeout')
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('does not poison shared backoff when a caller aborts mid-flight', async () => {
    const started = Promise.withResolvers<void>();
    const stalled = Promise.withResolvers<UtsSsoResolveResponse>();
    const sso = vi.fn<SsoAuthority>(() => {
      started.resolve();
      return stalled.promise;
    });
    const controller = new AbortController();
    const pending = resolveObservePersonalDomainSso(sso, 'midflight.example', {
      signal: controller.signal,
      timeoutMs: 5_000,
    });
    await started.promise;
    expect(sso).toHaveBeenCalledTimes(1);
    controller.abort();
    await expect(pending).resolves.toEqual({ kind: 'timeout', fromBackoff: false });

    const live = vi.fn<SsoAuthority>(async () => domainAuthority());
    await expect(
      resolveObservePersonalDomainSso(live, 'midflight.example', { timeoutMs: 5_000 })
    ).resolves.toMatchObject({ kind: 'authority' });
    expect(live).toHaveBeenCalledTimes(1);
    stalled.resolve(domainAuthority());
    await Promise.resolve();
  });

  it('keeps enforce-mode and original-connection checks live and refuses unauthorized grants', async () => {
    const sso = vi.fn<SsoAuthority>(async () => domainAuthority());
    await observePersonalDomainSso({ sso }, observeInput('alice@enforce.example'));
    expect(sso).toHaveBeenCalledTimes(1);

    const personal = await resolvePersonalGrantSso(
      { sso },
      {
        accountId: ACCOUNT_ID,
        orgId: null,
        ssoConnectionId: null,
        primaryEmail: 'alice@enforce.example',
      },
      'enforce'
    );
    expect(sso).toHaveBeenCalledTimes(2);
    expect(personal).toMatchObject({ mode: 'enforce', sessionSso: null });
    expect(
      personalGrantSsoAllows(
        personal,
        { connection: null, organization: null },
        { flow: 'authorization_code', clientKind: 'first_party' }
      )
    ).toBe(false);
    expect(
      personalGrantSsoAllows(
        { mode: 'enforce', sessionSso: { kind: 'absent' }, domainSso: null },
        { connection: CONNECTION, organization: WORKOS_ORG },
        { flow: 'authorization_code', clientKind: 'first_party' }
      )
    ).toBe(false);
  });
});
