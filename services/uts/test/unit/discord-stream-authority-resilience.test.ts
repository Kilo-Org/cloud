import { createHash } from 'node:crypto';
import { DISCORD_RUN_STREAM_PATHS } from '@kilocode/uts-contracts';
import { getTableName, sql, type SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as DbClientModule from '../../src/db/client';
import type { IdentityStore, IdentityStoreSession, UtsDb } from '../../src/db/client';
import type { ValidateBotRuntimeLink } from '../../src/exchange/bot-runtime';
import type { AuthorityPorts, OrgsDirectory, SsoAuthority } from '../../src/sso-authority/ports';
import type { ServiceTokenVerifier } from '../../src/subjects/service-tokens';

/**
 * Deterministic, isolated fault injection for the Discord stream authority paths. A local
 * recording database stub supplies the active-began prepared hold masking, exclusive subject
 * advisory lock contention, authority version skew, and mid-transaction hold commit races. No
 * network or live database is involved.
 */

const mocks = vi.hoisted(() => ({ session: null as unknown }));

vi.mock('../../src/db/client', async importOriginal => {
  const actual = await importOriginal<typeof DbClientModule>();
  return {
    ...actual,
    createIdentityStoreSession: () => {
      if (mocks.session === null) throw new Error('test identity-store session not configured');
      return mocks.session;
    },
  };
});

import { handleDiscordStream } from '../../src/tickets/discord-stream';

const ENVIRONMENT = 'development';
const ORG_ID = '11111111-1111-4111-8111-111111111111';
const RUN_ID = '22222222-2222-4222-8222-222222222222';
const REF = '33333333-3333-4333-8333-333333333333';
const GRANT_ID = '44444444-4444-4444-8444-444444444444';
const INSTALLATION_ID = '55555555-5555-4555-8555-555555555555';
const SUBJECT = 'account-1';
const SESSION_ID = 'kilo-session-1';
const TICKET = 'ds1.' + 'A'.repeat(43);
const TICKET_HASH = createHash('sha256').update(TICKET).digest();
const OTHER_TICKET_HASH = Buffer.alloc(32, 9);
const ISSUED_AT = '2026-01-01T00:00:00.000Z';
const DEADLINE = '2099-01-01T00:00:00.000Z';
const DEADLINE_SECONDS = Math.floor(Date.parse(DEADLINE) / 1000);
const EXPIRED = '2000-01-01T00:00:00.000Z';
const RESTORED_AT = '2026-01-02T00:00:00.000Z';
const TARGET = `installation:${INSTALLATION_ID}`;
const LAUNCH_SCOPE = 'cloud-agent-next:discord.session.launch';

type Path = keyof typeof DISCORD_RUN_STREAM_PATHS;
const PATHS = Object.keys(DISCORD_RUN_STREAM_PATHS) as Path[];

type AccountStatus = 'active' | 'blocked';
type HoldState = 'prepared' | 'committed' | 'aborted';

type HoldRow = {
  subject: string;
  state: HoldState;
  savedStatus: AccountStatus | null;
};

type TicketRow = {
  ticketHash: Buffer;
  runId: string;
  expiresAt: string;
  consumedAt: string | null;
  supersededAt: string | null;
};

type StreamRow = {
  runId: string;
  reference: string;
  kiloSessionId: string;
  payerId: string;
  payerOrg: string | null;
};

type FixtureState = {
  account: { id: string; status: AccountStatus; revokedBefore: string | null };
  holds: HoldRow[];
  subjectOperations: { target: string; sourceVersion: number }[];
  lease: {
    id: string;
    environment: string;
    grantId: string;
    launchScope: string;
    launchIssuedAt: string;
    deadline: string;
    revokedAt: string | null;
    pepperGeneration: number;
  };
  grant: {
    id: string;
    accountId: string;
    orgId: string | null;
    purpose: string;
    requestingWorkload: string;
    status: 'active' | 'revoked';
    allowedScopes: string[];
  };
  workSource: {
    grantId: string;
    environment: string;
    kind: string;
    principal: string;
    target: string;
    parentGrantId: string | null;
    ssoConnectionId: string | null;
    ssoOrganizationId: string | null;
  };
  stream: StreamRow | null;
  tickets: TicketRow[];
  authorityVersion: number;
  member: boolean;
  subjectLockContended: boolean;
  inTransaction: boolean;
  afterLeaseSelect?: (state: FixtureState) => void;
  raceCommitted: boolean;
  writes: string[];
};

const dialect = new PgDialect();

function ticketRow(ticketHash: Buffer, overrides: Partial<TicketRow> = {}): TicketRow {
  return {
    ticketHash,
    runId: RUN_ID,
    expiresAt: DEADLINE,
    consumedAt: null,
    supersededAt: null,
    ...overrides,
  };
}

function makeState(): FixtureState {
  return {
    account: { id: SUBJECT, status: 'active', revokedBefore: null },
    holds: [],
    subjectOperations: [],
    lease: {
      id: RUN_ID,
      environment: ENVIRONMENT,
      grantId: GRANT_ID,
      launchScope: LAUNCH_SCOPE,
      launchIssuedAt: ISSUED_AT,
      deadline: DEADLINE,
      revokedAt: null,
      pepperGeneration: 1,
    },
    grant: {
      id: GRANT_ID,
      accountId: SUBJECT,
      orgId: ORG_ID,
      purpose: 'discord-bot',
      requestingWorkload: 'web',
      status: 'active',
      allowedScopes: [LAUNCH_SCOPE],
    },
    workSource: {
      grantId: GRANT_ID,
      environment: ENVIRONMENT,
      kind: 'installation',
      principal: 'session',
      target: TARGET,
      parentGrantId: null,
      ssoConnectionId: null,
      ssoOrganizationId: null,
    },
    stream: {
      runId: RUN_ID,
      reference: REF,
      kiloSessionId: SESSION_ID,
      payerId: SUBJECT,
      payerOrg: ORG_ID,
    },
    tickets: [],
    authorityVersion: 7,
    member: true,
    subjectLockContended: false,
    inTransaction: false,
    raceCommitted: false,
    writes: [],
  };
}

function fixtureFor(path: Path): FixtureState {
  const state = makeState();
  if (path === '/internal/discord-stream/register') state.stream = null;
  if (path === '/internal/discord-stream/issue') state.tickets = [ticketRow(OTHER_TICKET_HASH)];
  if (path === '/internal/discord-stream/redeem') state.tickets = [ticketRow(TICKET_HASH)];
  return state;
}

function maskAccount(state: FixtureState, savedStatus: AccountStatus = 'active') {
  state.account.status = 'blocked';
  state.holds = [{ subject: SUBJECT, state: 'prepared', savedStatus }];
}

function abortHold(state: FixtureState) {
  state.account.status = 'active';
  state.holds = state.holds.map(hold =>
    hold.state === 'prepared' ? { ...hold, state: 'aborted' as const } : hold
  );
}

function commitPreparedHolds(state: FixtureState) {
  state.holds = state.holds.map(hold =>
    hold.state === 'prepared' ? { ...hold, state: 'committed' as const } : hold
  );
}

function snapshot(state: FixtureState) {
  return {
    stream: state.stream === null ? null : { ...state.stream },
    tickets: state.tickets.map(ticket => ({ ...ticket })),
    writes: [...state.writes],
  };
}

function expectNoMutation(state: FixtureState, before: ReturnType<typeof snapshot>) {
  expect(state.stream).toEqual(before.stream);
  expect(state.tickets).toEqual(before.tickets);
  expect(state.writes).toEqual(before.writes);
}

function normalized(text: string): string {
  return text.replace(/\s+/g, ' ').trim().toLowerCase();
}

function firstBytea(params: readonly unknown[]): Buffer | null {
  for (const param of params) {
    if (param instanceof Uint8Array) return Buffer.from(param);
  }
  return null;
}

function activeBeganPreparedHold(state: FixtureState): boolean {
  return state.holds.some(
    hold =>
      hold.subject === state.account.id &&
      hold.state === 'prepared' &&
      hold.savedStatus === 'active'
  );
}

function hasPreparedHold(state: FixtureState): boolean {
  return state.holds.some(hold => hold.subject === state.account.id && hold.state === 'prepared');
}

function allowsPreparedHoldMask(whereSql: string): boolean {
  return whereSql.includes('authority_holds') && whereSql.includes("saved_status = 'active'");
}

function accountMatchesWhere(state: FixtureState, whereSql: string): boolean {
  if (state.account.status === 'active') return true;
  return allowsPreparedHoldMask(whereSql) && activeBeganPreparedHold(state);
}

function leaseLive(state: FixtureState): boolean {
  return (
    state.lease.revokedAt === null &&
    Date.parse(state.lease.deadline) > Date.now() &&
    state.lease.environment === ENVIRONMENT &&
    state.grant.status === 'active' &&
    state.grant.requestingWorkload === 'web' &&
    state.grant.allowedScopes.includes(state.lease.launchScope) &&
    state.workSource.environment === ENVIRONMENT &&
    state.workSource.kind === 'installation' &&
    state.workSource.principal === 'session' &&
    state.workSource.parentGrantId === null
  );
}

function matchingStream(state: FixtureState): StreamRow | null {
  if (state.stream === null) return null;
  return state.stream.payerId === state.account.id && state.stream.payerOrg === state.grant.orgId
    ? state.stream
    : null;
}

function ticketLive(ticket: TicketRow): boolean {
  return (
    ticket.consumedAt === null &&
    ticket.supersededAt === null &&
    Date.parse(ticket.expiresAt) > Date.now()
  );
}

function liveLeaseRow(state: FixtureState, keys: readonly string[]) {
  const row: Record<string, unknown> = {
    subject: state.account.id,
    organizationId: state.grant.orgId,
    purpose: state.grant.purpose,
    target: state.workSource.target,
    ssoConnectionId: state.workSource.ssoConnectionId,
    ssoOrganizationId: state.workSource.ssoOrganizationId,
    grantId: state.lease.grantId,
    scope: state.lease.launchScope,
    issuedAt: state.lease.launchIssuedAt,
    deadline: state.lease.deadline,
    pepperGeneration: state.lease.pepperGeneration,
  };
  if (keys.includes('accountHeld')) {
    row.accountHeld = state.account.status === 'blocked' && activeBeganPreparedHold(state);
  }
  return row;
}

function createFakeTx(state: FixtureState): UtsDb {
  function rowsFor(
    tableName: string,
    keys: readonly string[],
    whereSql: string,
    params: readonly unknown[]
  ): Record<string, unknown>[] {
    if (tableName === 'bot_runtime_delegations') {
      return [
        {
          accountId: state.account.id,
          orgId: state.grant.orgId,
          ssoConnectionId: state.workSource.ssoConnectionId,
        },
      ];
    }
    if (tableName === 'lease_row') {
      if (!leaseLive(state) || !accountMatchesWhere(state, whereSql)) return [];
      const row = liveLeaseRow(state, keys);
      if (state.inTransaction) state.afterLeaseSelect?.(state);
      return [row];
    }
    if (tableName === 'discord_run_streams') {
      const stream = matchingStream(state);
      if (stream === null || !leaseLive(state) || !accountMatchesWhere(state, whereSql)) return [];
      return [
        {
          ...liveLeaseRow(state, keys),
          runId: stream.runId,
          payerId: stream.payerId,
          payerOrg: stream.payerOrg,
        },
      ];
    }
    if (tableName === 'discord_run_stream_tickets') {
      if (!leaseLive(state) || !accountMatchesWhere(state, whereSql)) return [];
      const hash = firstBytea(params);
      if (hash === null) return [];
      const ticket = state.tickets.find(row => row.ticketHash.equals(hash) && ticketLive(row));
      if (ticket === undefined) return [];
      return [{ ...liveLeaseRow(state, keys), runId: ticket.runId }];
    }
    return [];
  }

  function select(fields?: unknown) {
    let table: unknown;
    let condition: SQL | undefined;
    const keys =
      fields !== null && typeof fields === 'object'
        ? Object.keys(fields as Record<string, unknown>)
        : [];
    const builder = {
      from(source: unknown) {
        table = source;
        return builder;
      },
      innerJoin() {
        return builder;
      },
      leftJoin() {
        return builder;
      },
      where(where: SQL) {
        condition = where;
        return builder;
      },
      limit() {
        return builder;
      },
      orderBy() {
        return builder;
      },
      for(_mode: string) {
        return builder;
      },
      then<Result>(
        onFulfilled?: (value: Record<string, unknown>[]) => Result,
        onRejected?: (reason: unknown) => unknown
      ) {
        const compiled = dialect.sqlToQuery(condition ?? sql`true`);
        const tableName = table === undefined ? '' : getTableName(table as never);
        const rows = rowsFor(tableName, keys, compiled.sql, compiled.params);
        return Promise.resolve(rows).then(onFulfilled, onRejected);
      },
    };
    return builder;
  }

  const tx = {
    select,
    async execute(query: SQL) {
      const compiled = dialect.sqlToQuery(query);
      const text = normalized(compiled.sql);
      if (text.includes('pg_try_advisory_xact_lock_shared')) {
        return { rows: [{ locked: !state.subjectLockContended }], rowCount: 1 };
      }
      if (text.includes('pg_advisory_xact_lock(')) {
        return { rows: [], rowCount: 0 };
      }
      if (text.includes('as fenced')) {
        const fenced =
          hasPreparedHold(state) ||
          (text.includes('subject_operations') &&
            state.subjectOperations.some(
              operation =>
                operation.target === SUBJECT && operation.sourceVersion > state.authorityVersion
            ));
        return { rows: [{ fenced }], rowCount: 1 };
      }
      // The ticket issuance statement reads `discord_run_streams` in its CTE, so match the
      // inserted ticket table before the stream table to avoid misclassifying issuance as register.
      if (text.includes('insert into') && text.includes('discord_run_stream_tickets')) {
        state.writes.push('issue');
        const hash = firstBytea(compiled.params);
        if (hash === null) throw new Error('ticket issuance must bind the ticket hash');
        let superseded = 0;
        const at = new Date().toISOString();
        for (const ticket of state.tickets) {
          if (ticket.runId !== RUN_ID || ticket.ticketHash.equals(hash) || !ticketLive(ticket)) {
            continue;
          }
          ticket.supersededAt = at;
          superseded += 1;
        }
        state.tickets.push(ticketRow(hash));
        return { rows: [{ issued: true, superseded }], rowCount: 1 };
      }
      if (text.includes('insert into') && text.includes('discord_run_streams')) {
        state.writes.push('register');
        if (state.stream === null) {
          state.stream = {
            runId: RUN_ID,
            reference: REF,
            kiloSessionId: SESSION_ID,
            payerId: SUBJECT,
            payerOrg: ORG_ID,
          };
          return { rows: [{ reference: REF, inserted: true }], rowCount: 1 };
        }
        return { rows: [{ reference: state.stream.reference, inserted: false }], rowCount: 1 };
      }
      if (text.startsWith('update ') && text.includes('discord_run_stream_tickets')) {
        state.writes.push('redeem');
        const hash = firstBytea(compiled.params);
        if (hash === null) return { rows: [], rowCount: 0 };
        const ticket = state.tickets.find(row => row.ticketHash.equals(hash) && ticketLive(row));
        const stream = matchingStream(state);
        if (ticket === undefined || stream === null) {
          return { rows: [], rowCount: 0 };
        }
        ticket.consumedAt = new Date().toISOString();
        return {
          rows: [{ runId: RUN_ID, kiloSessionId: stream.kiloSessionId }],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 0 };
    },
  };
  return tx as unknown as UtsDb;
}

function createFakeSession(state: FixtureState): IdentityStoreSession {
  const tx = createFakeTx(state);
  const store = {
    drizzle: async <Result>(work: (db: UtsDb) => PromiseLike<Result>) => work(tx),
    transaction: async <Result>(work: (db: UtsDb) => PromiseLike<Result>) => {
      state.inTransaction = true;
      const before = snapshot(state);
      try {
        return await work(tx);
      } catch (error) {
        state.stream = before.stream;
        state.tickets = before.tickets;
        state.writes = before.writes;
        throw error;
      } finally {
        state.inTransaction = false;
      }
    },
  } as unknown as IdentityStore;
  return {
    scope: async <Result>(work: () => Promise<Result>) => work(),
    access: async <Result>(work: (store: IdentityStore) => Promise<Result>) => work(store),
    track: async <Result>(work: Promise<Result>) => work,
    release: () => undefined,
  } as unknown as IdentityStoreSession;
}

function requestFor(path: Path): Request {
  const body =
    path === '/internal/discord-stream/register'
      ? {
          runId: RUN_ID,
          kiloSessionId: SESSION_ID,
          subject: SUBJECT,
          organizationId: ORG_ID,
          payerId: SUBJECT,
          payerOrganizationId: ORG_ID,
          rootId: GRANT_ID,
          deadline: DEADLINE_SECONDS,
        }
      : path === '/internal/discord-stream/issue'
        ? { reference: REF }
        : { runId: RUN_ID, ticket: TICKET };
  return new Request(`https://uts.example${path}`, {
    method: 'POST',
    headers: { Authorization: 'Bearer test', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function callEndpoint(path: Path, state: FixtureState) {
  mocks.session = createFakeSession(state);
  const orgs = vi.fn<OrgsDirectory>(async () => {
    const organization = {
      id: ORG_ID,
      name: 'Acme',
      role: 'member' as const,
      ssoEnforcement: 'optional' as const,
    };
    return {
      outcome: 'ok' as const,
      organizations: state.member ? [organization] : [],
      authority_version: state.authorityVersion,
    };
  });
  const sso = vi.fn<SsoAuthority>();
  const validateLink = vi.fn<ValidateBotRuntimeLink>(async () => 'valid' as const);
  const verify = vi.fn<ServiceTokenVerifier>(async (_authorization, scope) => ({
    status: 'verified',
    workload:
      scope === DISCORD_RUN_STREAM_PATHS['/internal/discord-stream/issue']
        ? 'web'
        : 'cloud-agent-next',
  }));
  const response = await handleDiscordStream(
    requestFor(path),
    path,
    { environment: ENVIRONMENT } as never,
    'postgres://test',
    { waitUntil: () => undefined } as never,
    verify,
    validateLink,
    { orgs, sso } satisfies AuthorityPorts
  );
  return { response, verify, validateLink };
}

async function expectRetryable503(response: Response) {
  expect(response.status).toBe(503);
  expect(response.headers.get('Retry-After')).toBe('2');
  await expect(response.json()).resolves.toEqual({ error: 'temporarily_unavailable' });
}

async function expectTerminal403(response: Response) {
  expect(response.status).toBe(403);
  await expect(response.json()).resolves.toEqual({ error: 'invalid_grant' });
}

async function expectRecovered(path: Path, state: FixtureState, response: Response) {
  expect(response.status).toBe(200);
  if (path === '/internal/discord-stream/register') {
    await expect(response.json()).resolves.toEqual({ reference: REF });
    expect(state.stream).toEqual({
      runId: RUN_ID,
      reference: REF,
      kiloSessionId: SESSION_ID,
      payerId: SUBJECT,
      payerOrg: ORG_ID,
    });
    expect(state.writes).toEqual(['register']);
    return;
  }
  if (path === '/internal/discord-stream/issue') {
    await expect(response.json()).resolves.toEqual({
      ticket: expect.stringMatching(/^ds1\.[A-Za-z0-9_-]{43}$/),
    });
    expect(state.tickets).toHaveLength(2);
    expect(state.tickets.filter(ticketLive)).toHaveLength(1);
    expect(state.writes).toEqual(['issue']);
    return;
  }
  await expect(response.json()).resolves.toEqual({
    runId: RUN_ID,
    kiloSessionId: SESSION_ID,
    subject: SUBJECT,
    organizationId: ORG_ID,
  });
  expect(state.tickets).toHaveLength(1);
  expect(state.tickets[0]?.consumedAt).not.toBeNull();
  expect(state.writes).toEqual(['redeem']);
}

beforeEach(() => {
  mocks.session = null;
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  mocks.session = null;
});

for (const path of PATHS) {
  describe(`Discord stream ${path} authority resilience`, () => {
    it('answers retryable 503 during an active-began prepared hold, then succeeds after it aborts', async () => {
      const state = fixtureFor(path);
      maskAccount(state, 'active');
      const before = snapshot(state);

      const first = await callEndpoint(path, state);
      await expectRetryable503(first.response);
      expectNoMutation(state, before);

      abortHold(state);
      const retry = await callEndpoint(path, state);
      await expectRecovered(path, state, retry.response);
    });

    it('answers retryable 503 when a masked hold commits mid-transaction, then observes settled 403', async () => {
      const state = fixtureFor(path);
      maskAccount(state, 'active');
      state.afterLeaseSelect = current => {
        current.raceCommitted = true;
        commitPreparedHolds(current);
      };
      const before = snapshot(state);

      const first = await callEndpoint(path, state);
      await expectRetryable503(first.response);
      expect(state.raceCommitted).toBe(true);
      expectNoMutation(state, before);

      const retry = await callEndpoint(path, state);
      await expectTerminal403(retry.response);
      expectNoMutation(state, before);
    });

    it('answers retryable 503 on concurrent exclusive subject lock contention, then recovers', async () => {
      const state = fixtureFor(path);
      state.subjectLockContended = true;
      const before = snapshot(state);

      const first = await callEndpoint(path, state);
      await expectRetryable503(first.response);
      expectNoMutation(state, before);

      state.subjectLockContended = false;
      const retry = await callEndpoint(path, state);
      await expectRecovered(path, state, retry.response);
    });

    it('answers retryable 503 on authority version skew, then recovers', async () => {
      const state = fixtureFor(path);
      state.subjectOperations = [{ target: SUBJECT, sourceVersion: state.authorityVersion + 1 }];
      const before = snapshot(state);

      const first = await callEndpoint(path, state);
      await expectRetryable503(first.response);
      expectNoMutation(state, before);

      state.subjectOperations = [];
      const retry = await callEndpoint(path, state);
      await expectRecovered(path, state, retry.response);
    });

    const terminalCases: [string, (state: FixtureState) => void][] = [
      ['a prepared hold that began on a blocked account', state => maskAccount(state, 'blocked')],
      [
        'a genuinely blocked account without a hold',
        state => {
          state.account.status = 'blocked';
          state.holds = [];
        },
      ],
      [
        'a lost organization membership',
        state => {
          state.member = false;
        },
      ],
      [
        'a revoked run lease',
        state => {
          state.lease.revokedAt = RESTORED_AT;
        },
      ],
      [
        'an expired run lease',
        state => {
          state.lease.deadline = EXPIRED;
        },
      ],
    ];

    it.each(terminalCases)('keeps %s as terminal 403 without writes', async (_label, prepare) => {
      const state = fixtureFor(path);
      prepare(state);
      const before = snapshot(state);

      const response = await callEndpoint(path, state);
      await expectTerminal403(response.response);
      expectNoMutation(state, before);
    });

    if (path === '/internal/discord-stream/issue') {
      it('keeps a missing stream reference as terminal 403 without writes', async () => {
        const state = fixtureFor(path);
        state.stream = null;
        const before = snapshot(state);

        const response = await callEndpoint(path, state);
        await expectTerminal403(response.response);
        expectNoMutation(state, before);
      });
    }

    if (path === '/internal/discord-stream/redeem') {
      const ticketCases: [string, (ticket: TicketRow) => void][] = [
        ['consumed', ticket => (ticket.consumedAt = RESTORED_AT)],
        ['superseded', ticket => (ticket.supersededAt = RESTORED_AT)],
        ['expired', ticket => (ticket.expiresAt = EXPIRED)],
      ];

      it.each(ticketCases)(
        'keeps a %s ticket as terminal 403 without writes',
        async (_label, prepare) => {
          const state = fixtureFor(path);
          prepare(state.tickets[0]!);
          const before = snapshot(state);

          const response = await callEndpoint(path, state);
          await expectTerminal403(response.response);
          expectNoMutation(state, before);
        }
      );
    }
  });
}
