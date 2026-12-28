import { KILO_CLI_CLIENT_ID, KILO_MOBILE_CLIENT_ID } from '@kilocode/uts-contracts';
import pg from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OPERATION_DEADLINE_MS, type WaitUntil } from '../../src/db/client';
import {
  resetRequiredSsoHints,
  type AuthorityPorts,
  type OrgsDirectory,
  type SsoAuthority,
} from '../../src/sso-authority/ports';
import { issueGrantTicket, issueScopedGrantTicket } from '../../src/tickets/issue';
import {
  identityStoreTickets,
  ticketAccess,
  type IssueScopeTicketInput,
  type IssueTicketInput,
  type TicketStore,
} from '../../src/tickets/store';

/**
 * Deterministic isolated fault injection for the ticket store connection lifecycle: a local
 * `pg.Client` stub records active backends and injected authority faults (429/502, timeout,
 * crash, and concurrent requests), with no network or live database.
 */

vi.mock('../../src/tickets/issue', () => ({
  issueGrantTicket: vi.fn(async () => ({
    outcome: 'issued' as const,
    expiresAt: new Date('2026-12-20T00:01:00.000Z'),
  })),
  issueScopedGrantTicket: vi.fn(async () => ({
    outcome: 'issued' as const,
    expiresAt: new Date('2026-12-20T00:01:00.000Z'),
  })),
}));

vi.mock('../../src/tickets/redeem', () => ({
  redeemTicket: vi.fn(async () => ({
    outcome: 'redeemed' as const,
    accountId: 'oauth/test-ticket-connection',
    purpose: 'stream' as const,
    resource: null,
    orgId: null,
    grantId: 'grant-test-ticket-connection',
    clientId: 'kilo-cli',
  })),
}));

const CONNECTION_STRING = 'postgres://unused';
const ACCOUNT_ID = 'oauth/test-ticket-connection';
const ORG_ID = 'org-test-ticket-connection';
const GRANT_ID = 'grant-test-ticket-connection';
const CONNECTION_ID = 'conn_ticket';
const TEST_EMAIL = 'user@example.test';
const SCOPED_SCOPE = 'kilo-api:cloud-agent.sessions.read';

type Query = { text: string; values: readonly unknown[]; rowMode?: string };

type Presented = {
  accountId: string;
  orgId: string | null;
  keyMatches: boolean;
  ssoConnectionId: string | null;
  primaryEmail: string | null;
};

type TicketTarget = {
  accountId: string;
  orgId: string | null;
  connection: string | null;
  status: string;
  unexpired: boolean;
  audience: string;
  purpose: string;
  resource: string | null;
};

let activeClients: Set<number>;
let endedClients: Set<number>;
let connectedIds: number[];
let useCounts: Map<number, number>;
let queries: Query[];
let nextClientId: number;
let presented: Presented;
let ticketTarget: TicketTarget | null;
let commitDelay: ((query: Query) => Promise<void> | void) | undefined;

function queryParts(arg: unknown, values?: readonly unknown[]): Query {
  if (typeof arg === 'string') return { text: arg, values: values ?? [] };
  const query = arg as { text?: string; values?: readonly unknown[]; rowMode?: string };
  return { text: query.text ?? '', values: query.values ?? values ?? [], rowMode: query.rowMode };
}

function rowResult(query: Query, values: unknown[]) {
  const rows =
    values.length === 0
      ? []
      : [
          query.rowMode === 'array'
            ? values
            : Object.fromEntries(values.map((value, index) => [`c${index}`, value])),
        ];
  return { command: 'SELECT', rowCount: rows.length, rows, fields: [] };
}

function resultFor(query: Query) {
  const text = query.text;
  const normalized = text.toLowerCase();
  if (normalized.startsWith('begin')) {
    return { command: 'BEGIN', rowCount: 0, rows: [], fields: [] };
  }
  if (text === 'COMMIT') {
    return { command: 'COMMIT', rowCount: 0, rows: [], fields: [] };
  }
  if (text === 'ROLLBACK') {
    return { command: 'ROLLBACK', rowCount: 0, rows: [], fields: [] };
  }
  if (
    normalized.includes('"refresh_grants"') &&
    normalized.includes('"accounts"') &&
    normalized.includes('"device_sessions"')
  ) {
    return rowResult(query, [
      presented.accountId,
      presented.orgId,
      presented.keyMatches,
      presented.ssoConnectionId,
      presented.primaryEmail,
    ]);
  }
  if (normalized.includes('"tickets"') && normalized.includes('"ticket_hash"')) {
    if (ticketTarget === null) return rowResult(query, []);
    return rowResult(query, [
      ticketTarget.accountId,
      ticketTarget.orgId,
      ticketTarget.connection,
      null,
      ticketTarget.status,
      ticketTarget.unexpired,
      ticketTarget.audience,
      ticketTarget.purpose,
      ticketTarget.resource,
    ]);
  }
  const command = normalized.trimStart().startsWith('insert') ? 'INSERT' : 'SELECT';
  return { command, rowCount: 0, rows: [], fields: [] };
}

beforeEach(() => {
  resetRequiredSsoHints();
  activeClients = new Set();
  endedClients = new Set();
  connectedIds = [];
  useCounts = new Map();
  queries = [];
  nextClientId = 0;
  commitDelay = undefined;
  presented = {
    accountId: ACCOUNT_ID,
    orgId: ORG_ID,
    keyMatches: true,
    ssoConnectionId: null,
    primaryEmail: null,
  };
  ticketTarget = {
    accountId: ACCOUNT_ID,
    orgId: ORG_ID,
    connection: null,
    status: 'issued',
    unexpired: true,
    audience: 'gateway',
    purpose: 'stream',
    resource: null,
  };

  vi.spyOn(pg.Client.prototype, 'connect').mockImplementation(async function (this: pg.Client) {
    const id = ++nextClientId;
    (this as unknown as { connectionId: number }).connectionId = id;
    connectedIds.push(id);
    activeClients.add(id);
  });
  vi.spyOn(pg.Client.prototype, 'end').mockImplementation(async function (this: pg.Client) {
    const id = (this as unknown as { connectionId?: number }).connectionId;
    if (id !== undefined) {
      activeClients.delete(id);
      endedClients.add(id);
    }
  });
  vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (
    this: pg.Client,
    arg: unknown,
    values?: readonly unknown[]
  ) {
    const query = queryParts(arg, values);
    const id = (this as unknown as { connectionId?: number }).connectionId ?? 0;
    if (endedClients.has(id)) {
      return Promise.reject(new Error('injected query on an ended Postgres client'));
    }
    queries.push(query);
    useCounts.set(id, (useCounts.get(id) ?? 0) + 1);
    const result = resultFor(query);
    if (query.text === 'COMMIT' && commitDelay !== undefined) {
      return Promise.resolve()
        .then(() => commitDelay?.(query))
        .then(() => {
          if (endedClients.has(id)) {
            throw new Error('injected COMMIT on an ended Postgres client');
          }
          return result;
        });
    }
    return Promise.resolve(result);
  } as never);
});

afterEach(() => {
  resetRequiredSsoHints();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function collector(): { context: WaitUntil; promises: Promise<unknown>[] } {
  const promises: Promise<unknown>[] = [];
  return { context: { waitUntil: promise => void promises.push(promise) }, promises };
}

function ticketInput(overrides: Partial<IssueTicketInput> = {}): IssueTicketInput {
  return {
    environment: 'development',
    tokenHash: new Uint8Array(32).fill(1),
    grantId: GRANT_ID,
    clientId: KILO_CLI_CLIENT_ID,
    proof: { jkt: new Uint8Array(32).fill(7), jti: 'proof-jti-1', iat: 1_800_000_000 },
    ticketHash: new Uint8Array(32).fill(3),
    purpose: 'stream',
    audience: 'gateway',
    resource: null,
    ...overrides,
  };
}

function scopedInput(overrides: Partial<IssueScopeTicketInput> = {}): IssueScopeTicketInput {
  return {
    ...ticketInput({
      clientId: KILO_MOBILE_CLIENT_ID,
      audience: 'cloud-agent-stream',
      resource: 'stream:session-1',
    }),
    scope: SCOPED_SCOPE,
    orgId: null,
    ...overrides,
  };
}

const orgListOk = (ssoEnforcement: 'off' | 'optional' | 'required' = 'off') => ({
  outcome: 'ok' as const,
  organizations: [{ id: ORG_ID, name: 'Acme', role: 'member' as const, ssoEnforcement }],
});

const ssoOk = () => ({
  outcome: 'ok' as const,
  appOrganizationId: ORG_ID,
  orgName: 'Acme',
  workosOrganizationId: 'org_workos',
  workosConnectionIds: [CONNECTION_ID],
  workosConnectionId: CONNECTION_ID,
  verifiedDomains: ['example.test'],
  enforcement: 'required' as const,
});

function activeRecorder() {
  const samples: number[] = [];
  const record = () => {
    samples.push(activeClients.size);
  };
  return { samples, record };
}

describe('ticket store connection lifecycle', () => {
  it.each<{
    name: string;
    setup?: () => void;
    expectedOutcome: 'issued' | 'redeemed';
    run: (tickets: TicketStore) => Promise<{ outcome: string }>;
  }>([
    {
      name: 'issue (org-bound grant)',
      expectedOutcome: 'issued',
      run: tickets => tickets.issue(ticketInput()),
    },
    {
      name: 'issue (personal grant with SSO connection)',
      setup: () => {
        presented = { ...presented, orgId: null, ssoConnectionId: CONNECTION_ID };
      },
      expectedOutcome: 'issued',
      run: tickets => tickets.issue(ticketInput()),
    },
    {
      name: 'issue (personal grant with primary email)',
      setup: () => {
        presented = { ...presented, orgId: null, primaryEmail: TEST_EMAIL };
      },
      expectedOutcome: 'issued',
      run: tickets => tickets.issue(ticketInput()),
    },
    {
      name: 'issueForScope (requested org)',
      setup: () => {
        presented = { ...presented, orgId: null };
      },
      expectedOutcome: 'issued',
      run: tickets => tickets.issueForScope(scopedInput({ orgId: ORG_ID })),
    },
    {
      name: 'issueForScope (personal grant with primary email)',
      setup: () => {
        presented = { ...presented, orgId: null, primaryEmail: TEST_EMAIL };
      },
      expectedOutcome: 'issued',
      run: tickets => tickets.issueForScope(scopedInput({ orgId: null })),
    },
    {
      name: 'redeem (org-bound ticket)',
      setup: () => {
        ticketTarget = { ...ticketTarget!, connection: CONNECTION_ID };
      },
      expectedOutcome: 'redeemed',
      run: tickets =>
        tickets.redeem('development', new Uint8Array(32).fill(3), 'gateway', 'stream', null),
    },
    {
      name: 'redeem (personal ticket with SSO connection)',
      setup: () => {
        ticketTarget = { ...ticketTarget!, orgId: null, connection: CONNECTION_ID };
      },
      expectedOutcome: 'redeemed',
      run: tickets =>
        tickets.redeem('development', new Uint8Array(32).fill(3), 'gateway', 'stream', null),
    },
  ])(
    'releases the held Postgres client before outbound authority lookups in $name',
    async ({ setup, expectedOutcome, run }) => {
      const { samples, record } = activeRecorder();
      setup?.();
      const orgs = vi.fn<OrgsDirectory>(async () => {
        record();
        return orgListOk();
      });
      const sso = vi.fn<SsoAuthority>(async () => {
        record();
        return ssoOk();
      });
      const { context, promises } = collector();
      const access = ticketAccess(CONNECTION_STRING, context, { orgs, sso });
      const result = await access(run);
      await Promise.all(promises);

      expect(result).toMatchObject({ outcome: expectedOutcome });
      expect(samples.length).toBeGreaterThan(0);
      expect(Math.max(...samples)).toBe(0);
      expect(connectedIds).toEqual([1, 2]);
      expect(activeClients.size).toBe(0);
    }
  );

  it.each([
    {
      name: '429 rate limit',
      throws: false,
      fault: async (record: () => void) => {
        record();
        return { outcome: 'retry' as const };
      },
    },
    {
      name: '502 upstream failure',
      throws: false,
      fault: async (record: () => void) => {
        record();
        return { outcome: 'retry' as const };
      },
    },
    {
      name: 'upstream timeout',
      throws: false,
      fault: async (record: () => void) => {
        record();
        await Promise.resolve();
        return { outcome: 'retry' as const };
      },
    },
    {
      name: 'upstream crash',
      throws: true,
      fault: async (record: () => void) => {
        record();
        throw new Error('injected authority crash');
      },
    },
  ])('keeps zero Postgres clients active during an injected $name', async ({ throws, fault }) => {
    const { samples, record } = activeRecorder();
    const ports: AuthorityPorts = {
      orgs: (() => fault(record)) as unknown as OrgsDirectory,
      sso: (() => fault(record)) as unknown as SsoAuthority,
    };
    const { context, promises } = collector();
    const access = ticketAccess(CONNECTION_STRING, context, ports);
    const outcome = access(tickets => tickets.issue(ticketInput())).then(
      value => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error })
    );
    const settled = await outcome;
    await Promise.all(promises);

    expect(settled.ok).toBe(!throws);
    if (settled.ok) {
      expect(settled.value).toMatchObject({ outcome: 'issued' });
      expect(connectedIds).toEqual([1, 2]);
    } else {
      expect(settled.error).toBeInstanceOf(Error);
      expect(connectedIds).toEqual([1]);
    }
    expect(samples.length).toBeGreaterThan(0);
    expect(Math.max(...samples)).toBe(0);
    expect(activeClients.size).toBe(0);
  });

  it('keeps zero Postgres clients active for concurrent outbound authority RPCs', async () => {
    const { samples, record } = activeRecorder();
    let arrived = 0;
    let openBarrier!: () => void;
    const barrier = new Promise<void>(resolve => {
      openBarrier = resolve;
    });
    const orgs = vi.fn<OrgsDirectory>(async () => {
      arrived++;
      if (arrived === 2) openBarrier();
      await barrier;
      record();
      await Promise.resolve();
      return orgListOk();
    });
    const sso = vi.fn<SsoAuthority>(async () => {
      record();
      await Promise.resolve();
      return ssoOk();
    });
    const { context } = collector();
    const access = ticketAccess(CONNECTION_STRING, context, { orgs, sso });
    const results = await Promise.all([
      access(tickets => tickets.issue(ticketInput())),
      access(tickets => tickets.issue(ticketInput())),
    ]);

    expect(results).toEqual([
      expect.objectContaining({ outcome: 'issued' }),
      expect.objectContaining({ outcome: 'issued' }),
    ]);
    expect(samples.length).toBeGreaterThanOrEqual(2);
    expect(Math.max(...samples)).toBe(0);
    expect(connectedIds).toHaveLength(4);
    expect(activeClients.size).toBe(0);
  });

  it('keeps a committing client open when a concurrent call releases during outbound authority lookup', async () => {
    let commitEntered!: () => void;
    const committing = new Promise<void>(resolve => {
      commitEntered = resolve;
    });
    let releaseCommit!: () => void;
    const commitGate = new Promise<void>(resolve => {
      releaseCommit = resolve;
    });
    let pausedCommit = false;
    commitDelay = async () => {
      if (pausedCommit) return;
      pausedCommit = true;
      commitEntered();
      await commitGate;
    };
    let outboundLookups = 0;
    const outboundSnapshots: number[][] = [];
    let concurrentLookupEntered!: () => void;
    const concurrentLookup = new Promise<void>(resolve => {
      concurrentLookupEntered = resolve;
    });
    const orgs = vi.fn<OrgsDirectory>(async () => {
      outboundLookups++;
      if (outboundLookups === 2) {
        outboundSnapshots.push([...activeClients].sort((a, b) => a - b));
        concurrentLookupEntered();
      }
      return orgListOk();
    });
    const sso = vi.fn<SsoAuthority>();
    const { context, promises } = collector();
    const access = ticketAccess(CONNECTION_STRING, context, { orgs, sso });

    const first = access(tickets => tickets.issue(ticketInput()));
    await committing;
    expect(activeClients.size).toBe(1);
    const committingClientId = [...activeClients][0]!;

    const second = access(tickets => tickets.issue(ticketInput()));
    await concurrentLookup;

    releaseCommit();
    const settled = await Promise.allSettled([first, second]);
    expect(outboundSnapshots).toEqual([[committingClientId]]);
    for (const outcome of settled) {
      expect(outcome.status).toBe('fulfilled');
      if (outcome.status === 'fulfilled') {
        expect(outcome.value).toMatchObject({ outcome: 'issued' });
      }
    }
    await Promise.all(promises);

    expect(connectedIds).toHaveLength(4);
    expect(activeClients.size).toBe(0);
    expect(endedClients.size).toBe(4);
  });

  it('completes one-time redemption after sequential authority lookups exceed the shared operation deadline', async () => {
    vi.useFakeTimers();
    const { samples, record } = activeRecorder();
    presented = { ...presented, orgId: null };
    ticketTarget = { ...ticketTarget!, orgId: ORG_ID };
    const orgs = vi.fn<OrgsDirectory>(
      () =>
        new Promise(resolve => {
          record();
          setTimeout(() => resolve(orgListOk('required')), 8_000);
        })
    );
    const sso = vi.fn<SsoAuthority>(
      () =>
        new Promise(resolve => {
          record();
          setTimeout(() => resolve(ssoOk()), 8_000);
        })
    );
    const { context, promises } = collector();
    const access = ticketAccess(CONNECTION_STRING, context, { orgs, sso });

    const pending = access(tickets =>
      tickets.redeem('development', new Uint8Array(32).fill(3), 'gateway', 'stream', null)
    );
    const outcome = pending.then(
      value => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error })
    );

    await vi.advanceTimersByTimeAsync(8_000);
    expect(orgs).toHaveBeenCalledTimes(1);
    expect(sso).toHaveBeenCalledTimes(1);
    expect(Math.max(...samples)).toBe(0);
    await vi.advanceTimersByTimeAsync(8_000);
    await Promise.all(promises);

    expect(await outcome).toEqual({
      ok: true,
      value: expect.objectContaining({ outcome: 'redeemed' }),
    });
    expect(queries.some(query => query.text === 'COMMIT')).toBe(true);
    expect(connectedIds).toEqual([1, 2]);
    expect(activeClients.size).toBe(0);
  });

  it('gives the redemption transaction its own deadline after outbound work finishes just before the shared deadline', async () => {
    vi.useFakeTimers();
    const { samples, record } = activeRecorder();
    presented = { ...presented, orgId: null };
    ticketTarget = { ...ticketTarget!, orgId: ORG_ID };
    const orgs = vi.fn<OrgsDirectory>(
      () =>
        new Promise(resolve => {
          record();
          setTimeout(() => resolve(orgListOk('required')), 8_000);
        })
    );
    const sso = vi.fn<SsoAuthority>(
      () =>
        new Promise(resolve => {
          record();
          setTimeout(() => resolve(ssoOk()), OPERATION_DEADLINE_MS - 8_000 - 100);
        })
    );
    commitDelay = async () => {
      await new Promise<void>(resolve => setTimeout(resolve, 200));
    };
    const { context, promises } = collector();
    const access = ticketAccess(CONNECTION_STRING, context, { orgs, sso });

    const pending = access(tickets =>
      tickets.redeem('development', new Uint8Array(32).fill(3), 'gateway', 'stream', null)
    );
    const outcome = pending.then(
      value => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error })
    );

    await vi.advanceTimersByTimeAsync(8_000);
    expect(orgs).toHaveBeenCalledTimes(1);
    expect(sso).toHaveBeenCalledTimes(1);
    expect(Math.max(...samples)).toBe(0);
    await vi.advanceTimersByTimeAsync(OPERATION_DEADLINE_MS - 8_000 + 200);
    await Promise.all(promises);

    expect(await outcome).toEqual({
      ok: true,
      value: expect.objectContaining({ outcome: 'redeemed' }),
    });
    expect(queries.some(query => query.text === 'COMMIT')).toBe(true);
    expect(connectedIds).toEqual([1, 2]);
    expect(activeClients.size).toBe(0);
  });

  it.each<{
    name: string;
    setup: () => void;
    expectedOutcome: 'issued' | 'redeemed';
    run: (tickets: TicketStore) => Promise<{ outcome: string }>;
  }>([
    {
      name: 'personal grant with no org, connection, or primaryEmail',
      setup: () => {
        presented = { ...presented, orgId: null, ssoConnectionId: null, primaryEmail: null };
      },
      expectedOutcome: 'issued',
      run: tickets => tickets.issue(ticketInput()),
    },
    {
      name: 'DPoP key mismatch on org-bound grant',
      setup: () => {
        presented = { ...presented, orgId: ORG_ID, keyMatches: false };
      },
      expectedOutcome: 'issued',
      run: tickets => tickets.issue(ticketInput()),
    },
    {
      name: 'personal ticket without orgId or SSO connection',
      setup: () => {
        ticketTarget = { ...ticketTarget!, orgId: null, connection: null };
      },
      expectedOutcome: 'redeemed',
      run: tickets =>
        tickets.redeem('development', new Uint8Array(32).fill(3), 'gateway', 'stream', null),
    },
    {
      name: 'already-consumed org-bound ticket',
      setup: () => {
        ticketTarget = { ...ticketTarget!, orgId: ORG_ID, status: 'consumed' };
      },
      expectedOutcome: 'redeemed',
      run: tickets =>
        tickets.redeem('development', new Uint8Array(32).fill(3), 'gateway', 'stream', null),
    },
    {
      name: 'audience-mismatched org-bound ticket',
      setup: () => {
        ticketTarget = { ...ticketTarget!, orgId: ORG_ID, audience: 'other-audience' };
      },
      expectedOutcome: 'redeemed',
      run: tickets =>
        tickets.redeem('development', new Uint8Array(32).fill(3), 'gateway', 'stream', null),
    },
  ])(
    'reuses the held client without reconnecting for $name',
    async ({ setup, expectedOutcome, run }) => {
      setup();
      const orgs = vi.fn<OrgsDirectory>();
      const sso = vi.fn<SsoAuthority>();
      const { context, promises } = collector();
      const access = ticketAccess(CONNECTION_STRING, context, { orgs, sso });
      await expect(access(run)).resolves.toMatchObject({ outcome: expectedOutcome });
      await Promise.all(promises);

      expect(orgs).not.toHaveBeenCalled();
      expect(sso).not.toHaveBeenCalled();
      expect(connectedIds).toEqual([1]);
      expect(useCounts.get(1)).toBeGreaterThan(1);
      expect(activeClients.size).toBe(0);
    }
  );

  it('opens zero Postgres connections when issueForScope rejects an unallowed target', async () => {
    const orgs = vi.fn<OrgsDirectory>();
    const sso = vi.fn<SsoAuthority>();
    const { context } = collector();
    const access = ticketAccess(CONNECTION_STRING, context, { orgs, sso });
    const result = await access(tickets =>
      tickets.issueForScope(scopedInput({ scope: 'not-a-mapped-scope' }))
    );

    expect(result).toEqual({ outcome: 'invalid_target' });
    expect(connectedIds).toEqual([]);
    expect(orgs).not.toHaveBeenCalled();
    expect(sso).not.toHaveBeenCalled();
  });

  it.each<{
    name: string;
    run: (tickets: TicketStore) => Promise<{ outcome: string }>;
  }>([
    { name: 'issue', run: tickets => tickets.issue(ticketInput()) },
    { name: 'issueForScope', run: tickets => tickets.issueForScope(scopedInput()) },
  ])('forwards the refresh-grant lock timeout to BEGIN for $name', async ({ run }) => {
    const orgs = vi.fn<OrgsDirectory>(async () => orgListOk());
    const sso = vi.fn<SsoAuthority>();
    const { context, promises } = collector();
    const access = ticketAccess(CONNECTION_STRING, context, { orgs, sso });

    await expect(access(run)).resolves.toMatchObject({ outcome: 'issued' });
    await Promise.all(promises);

    const begin = queries.find(query => query.text.toLowerCase().startsWith('begin'));
    expect(begin?.text).toContain("SET LOCAL lock_timeout = '500ms'");
    expect(begin?.text).not.toContain("SET LOCAL lock_timeout = '1s'");
  });

  it.each<{
    name: string;
    run: (tickets: TicketStore) => Promise<{ outcome: string }>;
    issue: typeof issueGrantTicket | typeof issueScopedGrantTicket;
  }>([
    { name: 'issue', run: tickets => tickets.issue(ticketInput()), issue: issueGrantTicket },
    {
      name: 'issueForScope',
      run: tickets => tickets.issueForScope(scopedInput()),
      issue: issueScopedGrantTicket,
    },
  ])(
    'forwards enforce personal-domain SSO mode while releasing before authority lookups for $name',
    async ({ run, issue }) => {
      const { samples, record } = activeRecorder();
      presented = { ...presented, orgId: null, primaryEmail: TEST_EMAIL };
      vi.mocked(issue).mockClear();
      const orgs = vi.fn<OrgsDirectory>();
      const sso = vi.fn<SsoAuthority>(async () => {
        record();
        return ssoOk();
      });
      const { context, promises } = collector();
      const access = ticketAccess(CONNECTION_STRING, context, { orgs, sso }, 'enforce');

      await expect(access(run)).resolves.toMatchObject({ outcome: 'issued' });
      await Promise.all(promises);

      expect(sso).toHaveBeenCalled();
      expect(samples.length).toBeGreaterThan(0);
      expect(Math.max(...samples)).toBe(0);
      expect(vi.mocked(issue)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(issue).mock.calls[0]?.[3]).toMatchObject({ mode: 'enforce' });
      expect(connectedIds).toEqual([1, 2]);
      expect(activeClients.size).toBe(0);
    }
  );

  it('never releases for no-HTTP paths and accepts the optional release callback', async () => {
    const release = vi.fn();
    const row = {
      accountId: ACCOUNT_ID,
      orgId: null,
      keyMatches: true,
      ssoConnectionId: null,
      primaryEmail: null,
    };
    const presentedDb = {
      select: () => ({
        from: () => ({
          innerJoin: () => ({
            innerJoin: () => ({ where: async () => [row] }),
          }),
        }),
      }),
    };
    const store = {
      drizzle: async (work: (db: unknown) => PromiseLike<unknown>) => work(presentedDb),
      transaction: vi.fn(async () => ({
        outcome: 'issued' as const,
        expiresAt: new Date('2026-12-20T00:01:00.000Z'),
      })),
    } as never;
    const ports = { orgs: vi.fn(), sso: vi.fn() } as unknown as AuthorityPorts;
    const tickets = identityStoreTickets(store, ports, 'observe', release);
    await expect(tickets.issue(ticketInput())).resolves.toMatchObject({ outcome: 'issued' });
    expect(release).not.toHaveBeenCalled();
    expect(ports.orgs).not.toHaveBeenCalled();
    expect(ports.sso).not.toHaveBeenCalled();
  });
});
