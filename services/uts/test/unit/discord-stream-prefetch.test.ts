import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  botRuntimeDelegations,
  discordRunStreams,
  discordRunStreamTickets,
  workflowGrants,
} from '../../src/db/schema';
import type { OrgsDirectory, SsoAuthority } from '../../src/sso-authority/ports';
import type { ServiceTokenVerifier } from '../../src/subjects/service-tokens';
import type * as PgModule from 'pg';
import type * as DrizzleNodePostgresModule from 'drizzle-orm/node-postgres';
import type { DISCORD_RUN_STREAM_PATHS } from '@kilocode/uts-contracts';

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const RUN_ID = '22222222-2222-4222-8222-222222222222';
const REF = '33333333-3333-4333-8333-333333333333';
const GRANT_ID = '44444444-4444-4444-8444-444444444444';
const TICKET = 'ds1.' + 'A'.repeat(43);

type QueryRecord = {
  from: string;
  joins: string[];
  conditionNames: string[];
};

const mocks = vi.hoisted(() => ({
  clients: 0,
  activeClients: 0,
  transactions: 0,
  activeTransactions: 0,
  queries: [] as QueryRecord[],
  rows: [] as unknown[],
  registerDiscordStreamRun: vi.fn(),
  readDiscordStreamLink: vi.fn(),
  issueDiscordStreamTicket: vi.fn(),
  redeemDiscordStreamTicket: vi.fn(),
}));

vi.mock('pg', async importOriginal => {
  const actual = await importOriginal<typeof PgModule>();
  class FakeClient {
    connected = false;
    constructor() {
      mocks.clients++;
    }
    on() {}
    async connect() {
      this.connected = true;
      mocks.activeClients++;
    }
    async end() {
      if (this.connected) mocks.activeClients--;
      this.connected = false;
    }
    async query(input: string | { text?: string }) {
      const text = typeof input === 'string' ? input : (input.text ?? '');
      if (/^\s*BEGIN/i.test(text)) {
        mocks.transactions++;
        mocks.activeTransactions++;
        return { command: 'BEGIN', rowCount: 0, rows: [] };
      }
      if (/^\s*COMMIT/i.test(text)) {
        mocks.activeTransactions--;
        return { command: 'COMMIT', rowCount: 0, rows: [] };
      }
      if (/^\s*ROLLBACK/i.test(text)) {
        mocks.activeTransactions--;
        return { command: 'ROLLBACK', rowCount: 0, rows: [] };
      }
      return { command: 'SELECT', rowCount: 0, rows: [] };
    }
  }
  return {
    ...actual,
    default: { ...actual.default, Client: FakeClient },
    Client: FakeClient,
  };
});

function tableName(table: unknown): string {
  if (table === botRuntimeDelegations) return 'bot_runtime_delegations';
  if (table === workflowGrants) return 'workflow_grants';
  if (table === discordRunStreams) return 'discord_run_streams';
  if (table === discordRunStreamTickets) return 'discord_run_stream_tickets';
  throw new Error('unexpected table');
}

function collectNames(value: unknown, seen = new WeakSet<object>()): string[] {
  if (value === null || typeof value !== 'object') return [];
  if (seen.has(value)) return [];
  seen.add(value);
  const names: string[] = [];
  if ('name' in value && typeof (value as { name: unknown }).name === 'string')
    names.push((value as { name: string }).name);
  for (const key of Object.keys(value)) {
    names.push(...collectNames((value as Record<string, unknown>)[key], seen));
  }
  return names;
}

function fakeDb() {
  return {
    select() {
      const record: QueryRecord = { from: '', joins: [], conditionNames: [] };
      const query = {
        from(table: unknown) {
          record.from = tableName(table);
          return query;
        },
        innerJoin(table: unknown) {
          record.joins.push(`inner:${tableName(table)}`);
          return query;
        },
        leftJoin(table: unknown) {
          record.joins.push(`left:${tableName(table)}`);
          return query;
        },
        where(condition: unknown) {
          record.conditionNames = collectNames(condition);
          mocks.queries.push(record);
          return Promise.resolve(mocks.rows);
        },
      };
      return query;
    },
  };
}

vi.mock('drizzle-orm/node-postgres', async importOriginal => {
  const actual = await importOriginal<typeof DrizzleNodePostgresModule>();
  return {
    ...actual,
    drizzle: () => fakeDb(),
  };
});

vi.mock('../../src/tickets/discord-stream-store', () => ({
  registerDiscordStreamRun: mocks.registerDiscordStreamRun,
  readDiscordStreamLink: mocks.readDiscordStreamLink,
  issueDiscordStreamTicket: mocks.issueDiscordStreamTicket,
  redeemDiscordStreamTicket: mocks.redeemDiscordStreamTicket,
}));

import { handleDiscordStream } from '../../src/tickets/discord-stream';

const LINK = {
  grantId: GRANT_ID,
  subject: 'acc-1',
  purpose: 'discord-bot',
  target: 'installation:55555555-5555-4555-8555-555555555555',
  organizationId: ORG_ID,
};

function request(path: keyof typeof DISCORD_RUN_STREAM_PATHS, body: unknown) {
  return new Request(`https://uts.example${path}`, {
    method: 'POST',
    headers: { Authorization: 'Bearer test', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function validBody(path: string): unknown {
  if (path === '/internal/discord-stream/register')
    return {
      runId: RUN_ID,
      kiloSessionId: 'session-1',
      subject: 'acc-1',
      organizationId: ORG_ID,
      payerId: 'acc-1',
      payerOrganizationId: ORG_ID,
      rootId: GRANT_ID,
      deadline: 2000000000,
    };
  if (path === '/internal/discord-stream/issue') return { reference: REF };
  return { runId: RUN_ID, ticket: TICKET };
}

function deps(options: { username?: string; verifyStatus?: 'verified' | 'unavailable' } = {}) {
  const events: string[] = [];
  const orgs = vi.fn<OrgsDirectory>(async () => {
    events.push('orgs');
    expect(mocks.activeTransactions).toBe(0);
    expect(mocks.activeClients).toBe(0);
    return {
      outcome: 'ok',
      organizations: [{ id: ORG_ID, name: 'Acme', role: 'member', ssoEnforcement: 'optional' }],
    };
  });
  const sso = vi.fn<SsoAuthority>();
  const validateLink = vi.fn(async () => {
    events.push('validate');
    expect(mocks.activeTransactions).toBe(0);
    expect(mocks.activeClients).toBe(0);
    return 'valid' as const;
  });
  const verify = vi.fn<ServiceTokenVerifier>(async () => {
    if (options.verifyStatus === 'unavailable')
      return { status: 'unavailable', retryAfterSeconds: 1 };
    const expected = options.username ?? 'cloud-agent-next';
    return { status: 'verified', workload: expected };
  });
  return {
    events,
    orgs,
    sso,
    validateLink,
    verify,
    config: { environment: 'development' } as never,
    connection: 'postgres://test',
    ctx: { waitUntil: () => undefined } as never,
    ports: { orgs, sso },
  };
}

async function call(path: string, body: unknown, options?: Parameters<typeof deps>[0]) {
  const workload = path === '/internal/discord-stream/issue' ? 'web' : 'cloud-agent-next';
  const d = deps({ username: workload, ...options });
  const response = await handleDiscordStream(
    request(path as never, body),
    path as never,
    d.config,
    d.connection,
    d.ctx,
    d.verify,
    d.validateLink,
    d.ports
  );
  return { response, ...d, workload };
}

beforeEach(() => {
  mocks.clients = 0;
  mocks.activeClients = 0;
  mocks.transactions = 0;
  mocks.activeTransactions = 0;
  mocks.queries = [];
  mocks.rows = [];
  mocks.registerDiscordStreamRun.mockReset().mockResolvedValue(REF);
  mocks.readDiscordStreamLink.mockReset().mockResolvedValue(LINK);
  mocks.issueDiscordStreamTicket.mockReset().mockResolvedValue(true);
  mocks.redeemDiscordStreamTicket.mockReset().mockResolvedValue({
    runId: RUN_ID,
    kiloSessionId: 'session-1',
    subject: 'acc-1',
    organizationId: ORG_ID,
  });
});

describe('discord stream request prefetch', () => {
  it('reuses one Postgres client across /register prefetch and transaction', async () => {
    mocks.rows = [{ accountId: 'acc-1', orgId: ORG_ID }];
    const d = deps();
    d.verify.mockResolvedValue({ status: 'verified', workload: 'cloud-agent-next' });

    const response = await handleDiscordStream(
      request('/internal/discord-stream/register', validBody('/internal/discord-stream/register')),
      '/internal/discord-stream/register',
      d.config,
      d.connection,
      d.ctx,
      d.verify,
      d.validateLink,
      d.ports
    );

    expect(response.status).toBe(200);
    expect(mocks.clients).toBe(2);
    expect(mocks.activeClients).toBe(0);
    expect(mocks.transactions).toBe(1);
    expect(mocks.queries).toEqual([
      {
        from: 'bot_runtime_delegations',
        joins: ['inner:workflow_grants'],
        conditionNames: expect.any(Array),
      },
    ]);
    expect(d.orgs).toHaveBeenCalledTimes(1);
    expect(mocks.registerDiscordStreamRun).toHaveBeenCalledTimes(1);
  });

  it('refuses /register without a run binding before authority or transaction', async () => {
    mocks.rows = [];
    const d = deps();
    d.verify.mockResolvedValue({ status: 'verified', workload: 'cloud-agent-next' });

    const response = await handleDiscordStream(
      request('/internal/discord-stream/register', validBody('/internal/discord-stream/register')),
      '/internal/discord-stream/register',
      d.config,
      d.connection,
      d.ctx,
      d.verify,
      d.validateLink,
      d.ports
    );

    expect(response.status).toBe(403);
    expect(mocks.clients).toBe(1);
    expect(mocks.transactions).toBe(0);
    expect(d.orgs).not.toHaveBeenCalled();
    expect(mocks.registerDiscordStreamRun).not.toHaveBeenCalled();
  });

  it('prefetches /issue with one joined query and reuses one Postgres client', async () => {
    mocks.rows = [{ runId: RUN_ID, accountId: 'acc-1', orgId: ORG_ID }];
    const d = deps();
    d.verify.mockResolvedValue({ status: 'verified', workload: 'web' });

    const response = await handleDiscordStream(
      request('/internal/discord-stream/issue', validBody('/internal/discord-stream/issue')),
      '/internal/discord-stream/issue',
      d.config,
      d.connection,
      d.ctx,
      d.verify,
      d.validateLink,
      d.ports
    );

    expect(response.status).toBe(200);
    expect(mocks.clients).toBe(3);
    expect(mocks.activeClients).toBe(0);
    expect(mocks.queries).toEqual([
      {
        from: 'discord_run_streams',
        joins: ['inner:bot_runtime_delegations', 'inner:workflow_grants'],
        conditionNames: expect.any(Array),
      },
    ]);
    expect(mocks.transactions).toBe(2);
    expect(d.orgs).toHaveBeenCalledTimes(1);
    expect(d.validateLink).toHaveBeenCalledTimes(1);
    expect(mocks.issueDiscordStreamTicket).toHaveBeenCalledTimes(1);
    expect(mocks.readDiscordStreamLink).toHaveBeenCalledWith(
      expect.anything(),
      'development',
      { runId: RUN_ID },
      expect.anything()
    );
    expect(mocks.issueDiscordStreamTicket).toHaveBeenCalledWith(
      expect.anything(),
      'development',
      { runId: RUN_ID, reference: REF },
      expect.any(Buffer),
      GRANT_ID,
      expect.anything()
    );
  });

  it('refuses /issue without a run binding before authority, lookup or transaction', async () => {
    mocks.rows = [];
    const d = deps();
    d.verify.mockResolvedValue({ status: 'verified', workload: 'web' });

    const response = await handleDiscordStream(
      request('/internal/discord-stream/issue', validBody('/internal/discord-stream/issue')),
      '/internal/discord-stream/issue',
      d.config,
      d.connection,
      d.ctx,
      d.verify,
      d.validateLink,
      d.ports
    );

    expect(response.status).toBe(403);
    expect(mocks.clients).toBe(1);
    expect(mocks.queries).toHaveLength(1);
    expect(mocks.transactions).toBe(0);
    expect(d.orgs).not.toHaveBeenCalled();
    expect(d.validateLink).not.toHaveBeenCalled();
    expect(mocks.readDiscordStreamLink).not.toHaveBeenCalled();
  });

  it('prefetches /redeem with one joined live query and one Postgres client', async () => {
    mocks.rows = [{ runId: RUN_ID, accountId: 'acc-1', orgId: ORG_ID }];
    const d = deps();
    d.verify.mockResolvedValue({ status: 'verified', workload: 'cloud-agent-next' });

    const response = await handleDiscordStream(
      request('/internal/discord-stream/redeem', validBody('/internal/discord-stream/redeem')),
      '/internal/discord-stream/redeem',
      d.config,
      d.connection,
      d.ctx,
      d.verify,
      d.validateLink,
      d.ports
    );

    expect(response.status).toBe(200);
    expect(mocks.clients).toBe(3);
    expect(mocks.activeClients).toBe(0);
    expect(mocks.queries).toHaveLength(1);
    expect(mocks.queries[0]).toMatchObject({
      from: 'discord_run_stream_tickets',
      joins: ['inner:bot_runtime_delegations', 'inner:workflow_grants'],
    });
    expect(mocks.queries[0]?.conditionNames).toEqual(
      expect.arrayContaining(['consumed_at', 'superseded_at', 'expires_at'])
    );
    expect(mocks.transactions).toBe(2);
    expect(d.orgs).toHaveBeenCalledTimes(1);
    expect(d.validateLink).toHaveBeenCalledTimes(1);
    expect(mocks.redeemDiscordStreamTicket).toHaveBeenCalledTimes(1);
    expect(mocks.readDiscordStreamLink).toHaveBeenCalledWith(
      expect.anything(),
      'development',
      { runId: RUN_ID },
      expect.anything()
    );
    expect(mocks.redeemDiscordStreamTicket).toHaveBeenCalledWith(
      expect.anything(),
      'development',
      expect.any(Buffer),
      RUN_ID,
      GRANT_ID,
      expect.anything()
    );
  });

  it('refuses /redeem for non-live tickets before authority or transaction', async () => {
    mocks.rows = [];
    const d = deps();
    d.verify.mockResolvedValue({ status: 'verified', workload: 'cloud-agent-next' });

    const response = await handleDiscordStream(
      request('/internal/discord-stream/redeem', validBody('/internal/discord-stream/redeem')),
      '/internal/discord-stream/redeem',
      d.config,
      d.connection,
      d.ctx,
      d.verify,
      d.validateLink,
      d.ports
    );

    expect(response.status).toBe(403);
    expect(mocks.clients).toBe(1);
    expect(mocks.queries).toHaveLength(1);
    expect(mocks.transactions).toBe(0);
    expect(d.orgs).not.toHaveBeenCalled();
    expect(d.sso).not.toHaveBeenCalled();
    expect(d.validateLink).not.toHaveBeenCalled();
    expect(mocks.readDiscordStreamLink).not.toHaveBeenCalled();
    expect(mocks.redeemDiscordStreamTicket).not.toHaveBeenCalled();
  });

  it('opens zero Postgres clients for invalid, unauthorized or unavailable requests', async () => {
    for (const path of [
      '/internal/discord-stream/register',
      '/internal/discord-stream/issue',
      '/internal/discord-stream/redeem',
    ] as const) {
      mocks.clients = 0;
      mocks.queries = [];
      const bad = await call(path, {});
      expect(bad.response.status).toBe(400);

      const unauthorized = await call(path, validBody(path), { username: 'wrong-workload' });
      expect(unauthorized.response.status).toBe(401);

      const unavailable = await call(path, validBody(path), { verifyStatus: 'unavailable' });
      expect(unavailable.response.status).toBe(503);
      expect(mocks.clients).toBe(0);
      expect(mocks.queries).toHaveLength(0);
    }
    const get = await handleDiscordStream(
      new Request('https://uts.example/internal/discord-stream/issue', { method: 'GET' }),
      '/internal/discord-stream/issue',
      deps().config,
      'postgres://test',
      { waitUntil: () => undefined } as never,
      vi.fn() as never,
      vi.fn() as never,
      { orgs: vi.fn(), sso: vi.fn() } as never
    );
    expect(get.status).toBe(405);
    expect(mocks.clients).toBe(0);
  });
});
