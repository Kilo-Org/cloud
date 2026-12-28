import { UTS_ENDPOINTS, UTS_OPENID_EMAIL_SCOPE, UTS_OPENID_SCOPE } from '@kilocode/uts-contracts';
import { getTableName, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as SessionAudit from '../../src/bff/session-audit';
import {
  endIssuerBrowserSessionWithBackchannelLogouts,
  revokeBackchannelOidcFamiliesForSessions,
} from '../../src/bff/session-end';
import type { UtsDb } from '../../src/db/client';
import type * as GrantsEnd from '../../src/grants/end';
import { MAX_BACKCHANNEL_LOGOUT_TARGETS } from '../../src/oauth/backchannel-logout-dispatch';
import type {
  BackchannelLogoutOutboxAccess,
  ClaimBackchannelLogoutsOptions,
} from '../../src/oauth/backchannel-logout-outbox';
import type { FeedEntry } from '../../src/revocation/entries';
import type * as RevocationStore from '../../src/revocation/store';
import type { SignInDeps } from '../../src/signin/deps';
import { approvalSession } from '../../src/signin/device/continuation';
import { handleDeviceSignOut } from '../../src/signin/device/verification';
import { SESSION_COOKIE } from '../../src/signin/session';
import type { SignInStore } from '../../src/signin/store';
import { handleSwitchAccount } from '../../src/signin/switch-account';
import { randomCredential, sha256 } from '../../src/token/credentials';

const mocks = vi.hoisted(() => ({
  revokeThirdPartyFamilies: vi.fn(),
  flushThirdPartyFamilyFeedEntries: vi.fn(),
  writeSessionAudit: vi.fn(),
  liveFeedEntries: vi.fn(),
}));

vi.mock('../../src/grants/end', async importOriginal => ({
  ...(await importOriginal<typeof GrantsEnd>()),
  revokeThirdPartyFamilies: mocks.revokeThirdPartyFamilies,
  flushThirdPartyFamilyFeedEntries: mocks.flushThirdPartyFamilyFeedEntries,
}));

vi.mock('../../src/bff/session-audit', async importOriginal => ({
  ...(await importOriginal<typeof SessionAudit>()),
  writeSessionAudit: mocks.writeSessionAudit,
}));

vi.mock('../../src/revocation/store', async importOriginal => ({
  ...(await importOriginal<typeof RevocationStore>()),
  liveFeedEntries: mocks.liveFeedEntries,
}));

const ACCOUNT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SESSION_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const dialect = new PgDialect();

type FixtureClient = {
  clientId: string;
  status: 'active' | 'blocked';
  document: Record<string, unknown>;
};

type FixtureFamily = {
  sid: string;
  clientId: string;
  withinGrace: boolean;
};

type QueryRecord = {
  kind: 'select' | 'selectDistinct';
  from: string;
  joined: string[];
  whereSql: string;
  params: unknown[];
};

function makeFakeSessionEndTx(clients: FixtureClient[], families: FixtureFamily[]) {
  const clientById = new Map(clients.map(client => [client.clientId, client]));
  const queries: QueryRecord[] = [];
  let lastSubqueryClientFilter: string[] | null = null;
  let lastSubqueryExpiredOnly = false;

  const execute = async () => ({ rows: [{ account_id: ACCOUNT_ID }], rowCount: 1 }) as never;

  const makeSelect = (kind: 'select' | 'selectDistinct') => {
    let from = '';
    const joined: string[] = [];
    let whereSql = '';
    let params: unknown[] = [];

    const resolveRows = () => {
      queries.push({ kind, from, joined: [...joined], whereSql, params: [...params] });

      if (from === 'browser_sessions') {
        return [
          {
            id: SESSION_ID,
            accountId: ACCOUNT_ID,
            status: 'active',
            revokedAt: null,
          },
        ];
      }

      if (kind === 'selectDistinct' && from === 'third_party_grant_families') {
        const requiresBclKey = whereSql.includes("? 'backchannel_logout_uri'");
        const seen = new Set<string>();
        const rows: Array<{ clientId: string; document: unknown }> = [];
        for (const family of families) {
          if (seen.has(family.clientId)) continue;
          const client = clientById.get(family.clientId);
          if (client === undefined || client.status !== 'active') continue;
          if (requiresBclKey && !Object.hasOwn(client.document, 'backchannel_logout_uri')) continue;
          seen.add(family.clientId);
          rows.push({ clientId: client.clientId, document: client.document });
        }
        return rows;
      }

      if (from === 'third_party_grant_families') {
        const clientIdParam = params.find(
          (value): value is string[] =>
            Array.isArray(value) &&
            value.every(item => typeof item === 'string' && item.startsWith('https://'))
        );
        const onlyWithinGrace = whereSql.includes('"expires_at" >');
        return families
          .filter(family => {
            if (onlyWithinGrace && !family.withinGrace) return false;
            if (clientIdParam !== undefined && !clientIdParam.includes(family.clientId))
              return false;
            return true;
          })
          .map(family => ({ sid: family.sid, clientId: family.clientId }));
      }

      if (from === 'subquery') {
        return families
          .filter(family => {
            if (lastSubqueryExpiredOnly && family.withinGrace) return false;
            if (
              lastSubqueryClientFilter !== null &&
              !lastSubqueryClientFilter.includes(family.clientId)
            ) {
              return false;
            }
            return true;
          })
          .slice(0, MAX_BACKCHANNEL_LOGOUT_TARGETS)
          .map(family => ({ sid: family.sid, clientId: family.clientId }));
      }

      return [];
    };

    const builder = {
      from(table: unknown) {
        if (typeof table === 'object' && table !== null && 'subquery' in table) {
          from = 'subquery';
        } else {
          from = String(getTableName(table as never));
        }
        return builder;
      },
      innerJoin(table: unknown) {
        joined.push(String(getTableName(table as never)));
        return builder;
      },
      where(condition: SQL) {
        const compiled = dialect.sqlToQuery(condition);
        whereSql = compiled.sql;
        params = compiled.params;
        return builder;
      },
      orderBy() {
        return builder;
      },
      for() {
        return builder;
      },
      as() {
        const clientIdParam = params.find(
          (value): value is string[] =>
            Array.isArray(value) &&
            value.every(item => typeof item === 'string' && item.startsWith('https://'))
        );
        lastSubqueryClientFilter = clientIdParam ?? null;
        lastSubqueryExpiredOnly = whereSql.includes('"expires_at" <=');
        return {
          subquery: true,
          sid: 'sid',
          clientId: 'client_id',
          createdAt: 'created_at',
          withinGrace: 'within_grace',
          rank: 'rank',
        };
      },
      then<Result = unknown>(
        onFulfilled?: (value: unknown) => Result,
        onRejected?: (reason: unknown) => unknown
      ) {
        return Promise.resolve(resolveRows()).then(onFulfilled, onRejected);
      },
    };
    return builder;
  };

  const update = () => {
    const builder = {
      set() {
        return builder;
      },
      where() {
        return builder;
      },
      returning() {
        return builder;
      },
      then<Result = unknown>(
        onFulfilled?: (value: unknown) => Result,
        onRejected?: (reason: unknown) => unknown
      ) {
        return Promise.resolve([{ id: SESSION_ID, accountId: ACCOUNT_ID }]).then(
          onFulfilled,
          onRejected
        );
      },
    };
    return builder;
  };

  const tx = {
    execute,
    select: () => makeSelect('select'),
    selectDistinct: () => makeSelect('selectDistinct'),
    update,
  } as unknown as UtsDb;

  return { tx, queries };
}

function feedEntryFor(kind: 'session' | 'third_party_family', id: string): FeedEntry {
  const now = 1_800_000_000_000;
  return {
    kind,
    id,
    revokedBefore: null,
    revokedAt: now,
    expiresAt: now + 1_200_000,
  };
}

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.writeSessionAudit.mockResolvedValue(undefined);
  mocks.flushThirdPartyFamilyFeedEntries.mockResolvedValue(undefined);
  mocks.revokeThirdPartyFamilies.mockImplementation(async (_tx: UtsDb, matches: SQL) => {
    const compiled = dialect.sqlToQuery(matches);
    const ids = (compiled.params[0] as string[]) ?? [];
    return ids.map(id => ({ id, accountId: ACCOUNT_ID, amr: ['passkey'] }));
  });
  mocks.liveFeedEntries.mockImplementation(
    async (_tx: UtsDb, kind: 'session' | 'third_party_family', ids: string | readonly string[]) => {
      const list = typeof ids === 'string' ? [ids] : ids;
      return list.map(id => feedEntryFor(kind, id));
    }
  );
});

describe('session-end OIDC grant revocation decoupled from backchannel_logout_uri', () => {
  it('revokes live OIDC families with absent or invalid backchannel_logout_uri without creating logout targets', async () => {
    const noUriClient = 'https://no-bcl.example.com/client.json';
    const invalidHttpClient = 'https://http-bcl.example.com/client.json';
    const invalidLoopbackClient = 'https://loopback-bcl.example.com/client.json';
    const noUriSid = '11111111-1111-4111-8111-111111111111';
    const invalidHttpSid = '22222222-2222-4222-8222-222222222222';
    const invalidLoopbackSid = '33333333-3333-4333-8333-333333333333';

    const clients: FixtureClient[] = [
      { clientId: noUriClient, status: 'active', document: { client_id: noUriClient } },
      {
        clientId: invalidHttpClient,
        status: 'active',
        document: {
          client_id: invalidHttpClient,
          backchannel_logout_uri: 'http://evil.example/logout',
        },
      },
      {
        clientId: invalidLoopbackClient,
        status: 'active',
        document: {
          client_id: invalidLoopbackClient,
          backchannel_logout_uri: 'https://127.0.0.1/logout',
        },
      },
    ];
    const families: FixtureFamily[] = [
      { sid: noUriSid, clientId: noUriClient, withinGrace: true },
      { sid: invalidHttpSid, clientId: invalidHttpClient, withinGrace: true },
      { sid: invalidLoopbackSid, clientId: invalidLoopbackClient, withinGrace: true },
    ];

    const { tx, queries } = makeFakeSessionEndTx(clients, families);
    const result = await endIssuerBrowserSessionWithBackchannelLogouts(
      tx,
      'production',
      new Uint8Array(32)
    );

    const liveQuery = queries.find(
      query => query.kind === 'select' && query.from === 'third_party_grant_families'
    );
    expect(liveQuery).toBeDefined();
    expect(liveQuery?.joined).toEqual([]);
    expect(liveQuery?.whereSql).not.toContain('backchannel_logout_uri');
    expect(liveQuery?.whereSql).not.toContain('uts:openid');
    expect(liveQuery?.params).toContain(UTS_OPENID_SCOPE);
    expect(liveQuery?.params).toContain(UTS_OPENID_EMAIL_SCOPE);

    expect(mocks.revokeThirdPartyFamilies).toHaveBeenCalledTimes(1);
    const revokedMatch = dialect.sqlToQuery(
      mocks.revokeThirdPartyFamilies.mock.calls[0]?.[1] as SQL
    );
    expect(revokedMatch.params[0]).toEqual([noUriSid, invalidHttpSid, invalidLoopbackSid]);

    expect(result.targets).toEqual([]);
    expect(result.feedEntries.map(entry => `${entry.kind}:${entry.id}`)).toEqual([
      `session:${SESSION_ID}`,
      `third_party_family:${noUriSid}`,
      `third_party_family:${invalidHttpSid}`,
      `third_party_family:${invalidLoopbackSid}`,
    ]);
  });

  it('revokes every live OIDC family across BFF revokeBackchannelOidcFamiliesForSessions regardless of backchannel_logout_uri', async () => {
    const noUriClient = 'https://no-bcl-bff.example.com/client.json';
    const invalidUriClient = 'https://bad-bcl-bff.example.com/client.json';
    const validUriClient = 'https://good-bcl-bff.example.com/client.json';
    const noUriSid = '11111111-1111-4111-8111-aaaaaaaaaaaa';
    const invalidUriSid = '22222222-2222-4222-8222-aaaaaaaaaaaa';
    const validUriSid = '33333333-3333-4333-8333-aaaaaaaaaaaa';

    const { tx } = makeFakeSessionEndTx(
      [
        { clientId: noUriClient, status: 'active', document: { client_id: noUriClient } },
        {
          clientId: invalidUriClient,
          status: 'active',
          document: {
            client_id: invalidUriClient,
            backchannel_logout_uri: 'https://rp.example.com/logout#frag',
          },
        },
        {
          clientId: validUriClient,
          status: 'active',
          document: {
            client_id: validUriClient,
            backchannel_logout_uri: 'https://good-bcl-bff.example.com/logout',
          },
        },
      ],
      [
        { sid: noUriSid, clientId: noUriClient, withinGrace: true },
        { sid: invalidUriSid, clientId: invalidUriClient, withinGrace: true },
        { sid: validUriSid, clientId: validUriClient, withinGrace: true },
      ]
    );

    const revoked = await revokeBackchannelOidcFamiliesForSessions(tx, ACCOUNT_ID, [SESSION_ID]);
    expect(revoked).toEqual([noUriSid, invalidUriSid, validUriSid]);
  });

  it('revokes all live families beyond MAX_BACKCHANNEL_LOGOUT_TARGETS while capping only valid logout targets', async () => {
    const validCount = MAX_BACKCHANNEL_LOGOUT_TARGETS + 2;
    const noUriClient = 'https://no-bcl-cap.example.com/client.json';
    const invalidUriClient = 'https://bad-bcl-cap.example.com/client.json';
    const validClient = 'https://valid-bcl-cap.example.com/client.json';
    const validLogoutUri = 'https://valid-bcl-cap.example.com/oidc/logout';

    const clients: FixtureClient[] = [
      { clientId: noUriClient, status: 'active', document: { client_id: noUriClient } },
      {
        clientId: invalidUriClient,
        status: 'active',
        document: {
          client_id: invalidUriClient,
          backchannel_logout_uri: 'http://insecure.example/logout',
        },
      },
      {
        clientId: validClient,
        status: 'active',
        document: {
          client_id: validClient,
          backchannel_logout_uri: validLogoutUri,
        },
      },
    ];

    const families: FixtureFamily[] = [
      { sid: '00000000-0000-4000-8000-000000000001', clientId: noUriClient, withinGrace: true },
      {
        sid: '00000000-0000-4000-8000-000000000002',
        clientId: invalidUriClient,
        withinGrace: true,
      },
      ...Array.from({ length: validCount }, (_, index) => ({
        sid: `00000000-0000-4000-8000-${String(index + 10).padStart(12, '0')}`,
        clientId: validClient,
        withinGrace: true,
      })),
    ];

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const { tx } = makeFakeSessionEndTx(clients, families);
      const result = await endIssuerBrowserSessionWithBackchannelLogouts(
        tx,
        'production',
        new Uint8Array(32)
      );

      expect(result.feedEntries).toHaveLength(1 + families.length);
      for (const family of families) {
        expect(result.feedEntries).toContainEqual(
          expect.objectContaining({ kind: 'third_party_family', id: family.sid })
        );
      }
      expect(result.targets).toHaveLength(MAX_BACKCHANNEL_LOGOUT_TARGETS);
      expect(result.targets.every(target => target.clientId === validClient)).toBe(true);
      expect(result.targets.every(target => target.backchannelLogoutUri === validLogoutUri)).toBe(
        true
      );
      expect(warnSpy).toHaveBeenCalledTimes(1);
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe('device sign-out and switch-account feed publication and backchannel kick', () => {
  const origin = new URL(UTS_ENDPOINTS.development.issuer).origin;

  function makeSignInDeps(endSession: SignInStore['endSession']): {
    deps: SignInDeps;
    hashes: Uint8Array[];
  } {
    const hashes: Uint8Array[] = [];
    const store = {
      endSession: async (environment, hash) => {
        hashes.push(hash);
        return await endSession(environment, hash);
      },
    } as SignInStore;
    const deps: SignInDeps = {
      config: {
        environment: 'development',
        endpoints: UTS_ENDPOINTS.development,
        jurisdiction: 'none',
        relyingParty: { rpId: 'localhost', origins: ['http://localhost:3000'] },
        managerBaseUrl: null,
        loginRotation: { status: 'off' },
      },
      signIn: work => work(store),
      methods: {} as SignInDeps['methods'],
    };
    return { deps, hashes };
  }

  it.each([
    ['handleDeviceSignOut', '/device/sign-out', handleDeviceSignOut],
    ['handleSwitchAccount', '/signin/switch-account', handleSwitchAccount],
  ] as const)(
    '%s publishes all session and third_party_family feed entries and skips outbox kick when targets is empty',
    async (_, path, handler) => {
      const cookie = randomCredential();
      const sessionEntry = feedEntryFor('session', SESSION_ID);
      const noUriFamilyEntry = feedEntryFor(
        'third_party_family',
        '44444444-4444-4444-8444-444444444444'
      );
      const invalidUriFamilyEntry = feedEntryFor(
        'third_party_family',
        '55555555-5555-4555-8555-555555555555'
      );
      const { deps, hashes } = makeSignInDeps(async () => ({
        feedEntries: [sessionEntry, noUriFamilyEntry, invalidUriFamilyEntry],
        targets: [],
      }));

      const published: FeedEntry[][] = [];
      let claimCalls = 0;
      const outbox: BackchannelLogoutOutboxAccess = async work =>
        work({
          claim: async () => {
            claimCalls += 1;
            return [];
          },
          settle: async () => ({ status: 'sent' }),
          prune: async () => 0,
        });

      const response = await handler(
        new Request(`${origin}${path}`, {
          method: 'POST',
          headers: {
            Origin: origin,
            'Content-Type': 'application/x-www-form-urlencoded',
            Cookie: `${SESSION_COOKIE}=${cookie}`,
          },
          body: new URLSearchParams({
            return_to: '/authorize?client_id=kilo-cli',
            approval_session: await approvalSession(cookie),
          }).toString(),
        }),
        deps,
        async entries => {
          published.push([...entries]);
          return 'published';
        },
        {
          backchannelOutbox: outbox,
          signLogoutToken: async () => ({ status: 'signed', token: 'tok' }),
        }
      );

      expect(response.status).toBe(303);
      expect(response.headers.get('Set-Cookie')).toContain(`${SESSION_COOKIE}=;`);
      expect(hashes).toEqual([await sha256(cookie)]);
      expect(published).toEqual([[sessionEntry, noUriFamilyEntry, invalidUriFamilyEntry]]);
      expect(claimCalls).toBe(0);
    }
  );

  it.each([
    ['handleDeviceSignOut', '/device/sign-out', handleDeviceSignOut],
    ['handleSwitchAccount', '/signin/switch-account', handleSwitchAccount],
  ] as const)(
    '%s triggers immediate backchannel outbox sweep via waitUntil for valid targets and publishes all feed entries',
    async (_, path, handler) => {
      const cookie = randomCredential();
      const validSid = '66666666-6666-4666-8666-666666666666';
      const noUriSid = '77777777-7777-4777-8777-777777777777';
      const sessionEntry = feedEntryFor('session', SESSION_ID);
      const validFamilyEntry = feedEntryFor('third_party_family', validSid);
      const noUriFamilyEntry = feedEntryFor('third_party_family', noUriSid);

      const { deps } = makeSignInDeps(async () => ({
        feedEntries: [sessionEntry, validFamilyEntry, noUriFamilyEntry],
        targets: [
          {
            clientId: 'https://valid-rp.example.com/client.json',
            subject: ACCOUNT_ID,
            sid: validSid,
            backchannelLogoutUri: 'https://valid-rp.example.com/oidc/logout',
          },
        ],
      }));

      const claimedOptions: Array<ClaimBackchannelLogoutsOptions | undefined> = [];
      const outbox: BackchannelLogoutOutboxAccess = async work =>
        work({
          claim: async (_limit, _now, options) => {
            claimedOptions.push(options);
            return [];
          },
          settle: async () => ({ status: 'sent' }),
          prune: async () => 0,
        });

      const background: Promise<unknown>[] = [];
      const published: FeedEntry[][] = [];
      const response = await handler(
        new Request(`${origin}${path}`, {
          method: 'POST',
          headers: {
            Origin: origin,
            'Content-Type': 'application/x-www-form-urlencoded',
            Cookie: `${SESSION_COOKIE}=${cookie}`,
          },
          body: new URLSearchParams({
            return_to: '/authorize?client_id=kilo-cli',
            approval_session: await approvalSession(cookie),
          }).toString(),
        }),
        deps,
        async entries => {
          published.push([...entries]);
          return 'published';
        },
        {
          backchannelOutbox: outbox,
          signLogoutToken: async () => ({ status: 'signed', token: 'tok' }),
          waitUntil: work => {
            background.push(work);
          },
        }
      );

      await Promise.all(background);
      expect(response.status).toBe(303);
      expect(published).toEqual([[sessionEntry, validFamilyEntry, noUriFamilyEntry]]);
      expect(background).toHaveLength(1);
      expect(claimedOptions).toEqual([{ sids: [validSid] }]);
    }
  );

  it.each([
    ['handleDeviceSignOut', '/device/sign-out', handleDeviceSignOut],
    ['handleSwitchAccount', '/signin/switch-account', handleSwitchAccount],
  ] as const)(
    '%s returns 503 without clearing the cookie when publishing revoked OIDC family feed entries fails',
    async (_, path, handler) => {
      const cookie = randomCredential();
      const sessionEntry = feedEntryFor('session', SESSION_ID);
      const noUriFamilyEntry = feedEntryFor(
        'third_party_family',
        '88888888-8888-4888-8888-888888888888'
      );
      const { deps } = makeSignInDeps(async () => ({
        feedEntries: [sessionEntry, noUriFamilyEntry],
        targets: [],
      }));

      const response = await handler(
        new Request(`${origin}${path}`, {
          method: 'POST',
          headers: {
            Origin: origin,
            'Content-Type': 'application/x-www-form-urlencoded',
            Cookie: `${SESSION_COOKIE}=${cookie}`,
          },
          body: new URLSearchParams({
            return_to: '/authorize?client_id=kilo-cli',
            approval_session: await approvalSession(cookie),
          }).toString(),
        }),
        deps,
        async () => 'unpublished'
      );

      expect(response.status).toBe(503);
      expect(response.headers.get('Retry-After')).toBeTruthy();
      expect(response.headers.get('Set-Cookie')).toBeNull();
    }
  );
});
