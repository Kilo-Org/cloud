import {
  AutomationRuntimeSourceSchema,
  BotRuntimeLinkSchema,
  KILO_API_UTS_SCOPES,
  KILO_GATEWAY_INFERENCE_SCOPE,
  UTS_PREVIEW_TICKET_AUDIENCE,
  UTS_RUNTIME_DELEGATION_ACTOR,
  UTS_RUNTIME_HANDLE_ALG,
  UTS_RUNTIME_HANDLE_TYP,
  UTS_SANDBOX_WORKLOAD,
  previewTicketResource,
  type UtsOrgsListResponse,
} from '@kilocode/uts-contracts';
import { sql } from 'drizzle-orm';
import { base64url } from 'jose';
import pg from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type AccountAccess, accountAccess } from '../../src/account/store';
import { createIdentityStoreSession, type UtsDb } from '../../src/db/client';
import { handlePreviewSessionRequest } from '../../src/local-credentials/preview-sessions';
import { runtimeHandleClaims } from '../../src/local-credentials/runtime-handle-store';
import { handleRuntimeHandleRequest } from '../../src/local-credentials/runtime-handles';
import type * as CredentialWritesModule from '../../src/account/credential-writes';
import type * as AutomationAuthorityModule from '../../src/exchange/automation-runtime-authority';
import type * as BotAuthorityModule from '../../src/exchange/bot-runtime-authority';
import { botRuntimeDelegations } from '../../src/exchange/bot-runtime';
import { runtimeDelegations } from '../../src/exchange/delegations';
import { resetRequiredSsoHints, type AuthorityPorts } from '../../src/sso-authority/ports';

/**
 * Deterministic isolated fault injection for the identity-store connection lifecycle across the
 * runtime delegation, bot-runtime delegation, and account stores: a local `pg.Client` stub records
 * open backends, and local authority stubs inject seeded 429/502/timeout/crash responses and
 * concurrent outbound calls, with no network and no live database.
 */

const SECRET_STATE = vi.hoisted(() => ({
  botSource: null as Record<string, unknown> | null,
  liveLease: null as Record<string, unknown> | null,
  createPat: vi.fn(),
}));

const previewMocks = vi.hoisted(() => ({
  inspectPreviewEntry: vi.fn(),
  issuePreviewSession: vi.fn(),
  verifyPreviewSession: vi.fn(),
}));

vi.mock('../../src/local-credentials/preview-session-store', () => ({
  inspectPreviewEntry: previewMocks.inspectPreviewEntry,
  issuePreviewSession: previewMocks.issuePreviewSession,
  verifyPreviewSession: previewMocks.verifyPreviewSession,
}));

vi.mock('../../src/token/delegated-store', () => ({
  exchangeDelegated: vi.fn(async () => ({
    outcome: 'issued' as const,
    tokenId: '123e4567-e89b-12d3-a456-426614174000',
  })),
}));

vi.mock('../../src/audit/write', () => ({
  writeAuditEvent: vi.fn(async () => '123e4567-e89b-12d3-a456-426614174001'),
  auditClientId: async (clientId: string) => clientId,
}));

vi.mock('../../src/exchange/bot-runtime-authority', async importOriginal => {
  const actual = await importOriginal<typeof BotAuthorityModule>();
  return {
    ...actual,
    lockBotRuntime: vi.fn(async () => undefined),
    lockRuntimePepper: vi.fn(async () => 7),
    botRuntimeSource: vi.fn(async () => SECRET_STATE.botSource),
    liveBotRuntimeLease: vi.fn(async () => SECRET_STATE.liveLease),
  };
});

const automationPurpose = vi.hoisted(() => ({
  automationRuntimePurpose: vi.fn(async () => 'code-review'),
}));

vi.mock('../../src/exchange/automation-runtime-authority', async importOriginal => {
  const actual = await importOriginal<typeof AutomationAuthorityModule>();
  return {
    ...actual,
    automationRuntimePurpose: automationPurpose.automationRuntimePurpose,
  };
});

vi.mock('../../src/account/credential-writes', async importOriginal => {
  const actual = await importOriginal<typeof CredentialWritesModule>();
  return {
    ...actual,
    createPat: (...args: unknown[]) => SECRET_STATE.createPat(...args),
  };
});

const CONNECTION_STRING = 'postgres://unused';
const testUuid = (suffix: number) =>
  `123e4567-e89b-12d3-a456-${suffix.toString(16).padStart(12, '0')}`;
const ACCOUNT = testUuid(1);
const ORG = testUuid(2);
const GRANT_ID = testUuid(6);
const LEASE_ID = testUuid(7);
const INSTALLATION_TARGET = `installation:${testUuid(9)}`;
const SUBJECT_TOKEN_ID = testUuid(8);
const SUBJECT_SCOPE = KILO_API_UTS_SCOPES.cloudAgentSessionsWrite;
const TARGET_SCOPE = KILO_GATEWAY_INFERENCE_SCOPE;
const SUBJECT_KID = `uts-token-04-${'K'.repeat(43)}`;
const ISSUED_AT_MS = 1_800_000_000_000;
const ISSUED_AT = new Date(ISSUED_AT_MS).toISOString();
const DEADLINE_MS = ISSUED_AT_MS + 600_000;
const DEADLINE = new Date(DEADLINE_MS).toISOString();
const PEPPER = { generation: 7, tag: new Uint8Array(32).fill(3) };
const FAULT_SEED = 0x5eed_2026;

const ORG_LIST_OK: UtsOrgsListResponse = {
  outcome: 'ok',
  organizations: [{ id: ORG, name: 'Org', role: 'member', ssoEnforcement: 'off' }],
};

type QueryRecord = {
  text: string;
  values: readonly unknown[];
  rowMode?: string;
  clientId: number;
};

type ResponderResult = { rows: unknown[] };
type Responder = (query: QueryRecord) => ResponderResult | Promise<ResponderResult> | undefined;

let activeClients: Set<number>;
let endedClients: Set<number>;
let connectedIds: number[];
let useCounts: Map<number, number>;
let queries: QueryRecord[];
let nextClientId: number;
let responder: Responder;

function queryParts(arg: unknown, values?: readonly unknown[]): Omit<QueryRecord, 'clientId'> {
  if (typeof arg === 'string') return { text: arg, values: values ?? [] };
  const query = arg as { text?: string; values?: readonly unknown[]; rowMode?: string };
  return { text: query.text ?? '', values: query.values ?? values ?? [], rowMode: query.rowMode };
}

function arrayRows(query: { rowMode?: string }, values: unknown[]) {
  const rows =
    query.rowMode === 'array'
      ? [values]
      : [Object.fromEntries(values.map((value, index) => [`c${index}`, value]))];
  return { rows };
}

function emptyResult(command: string) {
  return { command, rowCount: 0, rows: [], fields: [] };
}

function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

type FaultMode = '429' | '502' | 'timeout' | 'crash';

/** Deterministic order of injected authority faults for one seeded run. */
function seededFaultOrder(seed: number, count: number): FaultMode[] {
  const random = seededRandom(seed);
  const pool: FaultMode[] = ['429', '502', 'timeout', 'crash'];
  const order: FaultMode[] = [];
  while (order.length < count) {
    const index = Math.floor(random() * pool.length);
    order.push(pool.splice(index, 1)[0]!);
    if (pool.length === 0) pool.push('429', '502', 'timeout', 'crash');
  }
  return order;
}

/** A fault that stays pending until its gate is released, so callers can observe the in-flight state. */
function delayedFault(mode: FaultMode, gates: Array<() => void>): Promise<never> {
  return new Promise<never>((_, reject) => {
    gates.push(() => {
      if (mode === 'timeout') {
        reject(Object.assign(new Error('authority timeout'), { code: 'ETIMEDOUT' }));
        return;
      }
      reject(Object.assign(new Error(`authority ${mode}`), { status: Number(mode) }));
    });
  });
}

function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>(res => {
    resolve = res;
  });
  return { promise, resolve };
}

function deferred<Value>() {
  return Promise.withResolvers<Value>();
}

async function flush(): Promise<void> {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
  await new Promise(resolve => setTimeout(resolve, 0));
}

beforeEach(() => {
  resetRequiredSsoHints();
  activeClients = new Set();
  endedClients = new Set();
  connectedIds = [];
  useCounts = new Map();
  queries = [];
  nextClientId = 0;
  responder = () => undefined;
  SECRET_STATE.botSource = null;
  SECRET_STATE.liveLease = null;
  SECRET_STATE.createPat.mockReset();
  SECRET_STATE.createPat.mockResolvedValue({
    outcome: 'created',
    id: testUuid(20),
    createdAt: new Date(ISSUED_AT_MS),
    expiresAt: new Date(DEADLINE_MS),
  });
  previewMocks.inspectPreviewEntry.mockReset().mockResolvedValue({ userId: ACCOUNT });
  previewMocks.issuePreviewSession.mockReset().mockResolvedValue(12345);
  previewMocks.verifyPreviewSession.mockReset().mockResolvedValue({
    parentSid: null,
    parentIssuedAt: null,
  });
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
    const parsed = queryParts(arg, values);
    const id = (this as unknown as { connectionId?: number }).connectionId ?? 0;
    if (endedClients.has(id)) {
      return Promise.reject(new Error('injected query on an ended Postgres client'));
    }
    const query: QueryRecord = { ...parsed, clientId: id };
    queries.push(query);
    useCounts.set(id, (useCounts.get(id) ?? 0) + 1);
    const normalized = query.text.trim().toLowerCase();
    if (normalized.startsWith('begin')) return Promise.resolve(emptyResult('BEGIN'));
    if (query.text === 'COMMIT') return Promise.resolve(emptyResult('COMMIT'));
    if (query.text === 'ROLLBACK') return Promise.resolve(emptyResult('ROLLBACK'));
    let response: ReturnType<Responder>;
    try {
      response = responder(query);
    } catch (error) {
      return Promise.reject(error);
    }
    if (response !== undefined) {
      return Promise.resolve(response).then(({ rows }) => ({
        command: normalized.startsWith('insert') ? 'INSERT' : 'SELECT',
        rowCount: rows.length,
        rows,
        fields: [],
      }));
    }
    return Promise.resolve(emptyResult('SELECT'));
  } as never);
});

afterEach(() => {
  resetRequiredSsoHints();
  vi.restoreAllMocks();
});

function portsWith(orgs: AuthorityPorts['orgs'], sso: AuthorityPorts['sso']): AuthorityPorts {
  return { orgs, sso };
}

function collector() {
  const promises: Promise<unknown>[] = [];
  return {
    context: { waitUntil: (promise: Promise<unknown>) => void promises.push(promise) },
    promises,
  };
}

describe('runtime delegation store connection release', () => {
  function delegationResponder(): Responder {
    return query => {
      const text = query.text.toLowerCase();
      if (text.includes('make_interval')) {
        return arrayRows(query, [DEADLINE]);
      }
      if (text.includes('from "uts"."refresh_grants"') && text.includes('"device_sessions"')) {
        return arrayRows(query, [DEADLINE]);
      }
      if (
        text.includes('from "uts"."refresh_grants"') &&
        text.includes('inner join "uts"."accounts"')
      ) {
        return arrayRows(query, [ACCOUNT, ORG, [SUBJECT_SCOPE], null, null]);
      }
      if (
        text.includes('from "uts"."runtime_delegations"') &&
        text.includes('left join "uts"."refresh_grants"')
      ) {
        return arrayRows(query, [ACCOUNT, ORG, [SUBJECT_SCOPE], null, null]);
      }
      if (text.includes('from "uts"."runtime_delegations"') && text.includes('for share')) {
        return arrayRows(query, [
          ACCOUNT,
          'kilo-cli',
          GRANT_ID,
          null,
          SUBJECT_SCOPE,
          ISSUED_AT,
          SUBJECT_TOKEN_ID,
          SUBJECT_KID,
          TARGET_SCOPE,
          DEADLINE,
          300,
          true,
        ]);
      }
      if (text.includes('runtime_delegation_pepper_generations')) {
        return { rows: [{ generation: PEPPER.generation, fenced: false }] };
      }
      if (text.includes('pg_advisory_xact_lock_shared')) return { rows: [] };
      return undefined;
    };
  }

  it('releases the connection before stalled authority calls and recovers from seeded faults', async () => {
    responder = delegationResponder();
    const { context } = collector();
    const order = seededFaultOrder(FAULT_SEED, 4);
    const gates: Array<() => void> = [];
    const activeAtCall: number[] = [];
    const modes: Array<FaultMode | 'ok'> = [...order, 'ok'];
    let calls = 0;
    const orgs: AuthorityPorts['orgs'] = async () => {
      const active = activeClients.size;
      activeAtCall.push(active);
      if (active !== 0) throw new Error(`connection pinned during authority call: ${active}`);
      const mode = modes[calls++];
      if (mode === undefined) throw new Error('unexpected authority call');
      if (mode === 'ok') return ORG_LIST_OK;
      return delayedFault(mode, gates);
    };
    const store = runtimeDelegations(
      CONNECTION_STRING,
      context,
      portsWith(orgs, async () => ({ outcome: 'not_found' }))
    );
    const createInput = () => ({
      environment: 'development' as const,
      clientKind: 'first_party' as const,
      accountId: ACCOUNT,
      clientId: 'kilo-cli',
      grantId: GRANT_ID,
      orgId: ORG,
      subjectScope: SUBJECT_SCOPE,
      subjectIssuedAt: new Date(ISSUED_AT_MS),
      subjectTokenId: SUBJECT_TOKEN_ID,
      subjectKid: SUBJECT_KID,
      scope: TARGET_SCOPE,
      actor: UTS_RUNTIME_DELEGATION_ACTOR,
      lifetimeSeconds: 300,
      id: LEASE_ID,
      deadline: new Date(DEADLINE_MS - 120_000),
      pepper: PEPPER,
      tokenExpiresAt: new Date(DEADLINE_MS - 180_000),
    });

    for (const _mode of order) {
      const pending = store.create(createInput()).then(
        value => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error })
      );
      await flush();
      expect(activeClients.size).toBe(0);
      for (const release of gates.splice(0)) release();
      const result = await pending;
      expect(result.ok).toBe(false);
      if (!result.ok) expect(String(result.error)).toMatch(/authority (429|502|timeout|crash)/);
      expect(activeClients.size).toBe(0);
    }

    const created = await store.create(createInput());
    expect(created).toMatchObject({ outcome: 'issued' });
    expect(activeAtCall).toEqual([0, 0, 0, 0, 0]);
    expect(activeClients.size).toBe(0);
  });

  it('releases the connection before authority reads during standalone renew', async () => {
    responder = delegationResponder();
    const { context } = collector();
    let orgsCalls = 0;
    const orgs: AuthorityPorts['orgs'] = async () => {
      orgsCalls += 1;
      expect(activeClients.size).toBe(0);
      return ORG_LIST_OK;
    };
    const store = runtimeDelegations(
      CONNECTION_STRING,
      context,
      portsWith(orgs, async () => ({ outcome: 'not_found' }))
    );

    const renewed = await store.renew({
      environment: 'development',
      actor: UTS_RUNTIME_DELEGATION_ACTOR,
      id: LEASE_ID,
      pepper: PEPPER,
      issuedAt: new Date(ISSUED_AT_MS),
      maxLifetimeSeconds: 600,
    });

    expect(renewed).toMatchObject({ outcome: 'issued' });
    expect(orgsCalls).toBe(1);
    expect(activeClients.size).toBe(0);
  });

  it('releases the shared session connection before authority reads during renew and uses a fresh connection for the write', async () => {
    const baseResponder = delegationResponder();
    const bindingSeen = signal();
    const orgSeen = signal();
    const orgGate = deferred<UtsOrgsListResponse>();
    responder = query => {
      const text = query.text.toLowerCase();
      if (
        text.includes('from "uts"."runtime_delegations"') &&
        text.includes('left join "uts"."refresh_grants"')
      ) {
        bindingSeen.resolve();
      }
      return baseResponder(query);
    };
    const { context } = collector();
    let orgsCalls = 0;
    const orgs: AuthorityPorts['orgs'] = async () => {
      orgsCalls += 1;
      orgSeen.resolve();
      return orgGate.promise;
    };
    const store = runtimeDelegations(
      CONNECTION_STRING,
      context,
      portsWith(orgs, async () => ({ outcome: 'not_found' }))
    );
    const pending = store.withStore!(shared =>
      store.renew(
        {
          environment: 'development',
          actor: UTS_RUNTIME_DELEGATION_ACTOR,
          id: LEASE_ID,
          pepper: PEPPER,
          issuedAt: new Date(ISSUED_AT_MS),
          maxLifetimeSeconds: 600,
        },
        shared
      )
    );
    await Promise.all([bindingSeen.promise, orgSeen.promise]);
    await flush();
    expect(activeClients.size).toBe(0);
    expect(connectedIds).toHaveLength(1);
    expect(endedClients.has(connectedIds[0]!)).toBe(true);
    orgGate.resolve(ORG_LIST_OK);
    const renewed = await pending;
    expect(renewed).toMatchObject({ outcome: 'issued' });
    expect(orgsCalls).toBe(1);
    expect(activeClients.size).toBe(0);
    expect(connectedIds).toHaveLength(2);
    expect(
      connectedIds[1] !== undefined &&
        queries.some(
          query =>
            query.clientId === connectedIds[1] && query.text.toLowerCase().includes('for share')
        )
    ).toBe(true);
    expect(endedClients.has(connectedIds[1]!)).toBe(true);
  });
});

describe('bot runtime delegation store connection release', () => {
  function botResponder(): Responder {
    return query => {
      const text = query.text.toLowerCase();
      if (
        text.includes('from "uts"."workflow_grants"') &&
        text.includes('left join "uts"."work_sources"')
      ) {
        return arrayRows(query, [ACCOUNT, ORG, null]);
      }
      if (text.includes('as active')) return { rows: [{ active: true }] };
      if (text.includes('as revoked')) return { rows: [{ revoked: false }] };
      if (
        text.includes('insert into') &&
        text.includes('bot_runtime_delegations') &&
        text.includes('returning id')
      ) {
        return { rows: [{ id: LEASE_ID }] };
      }
      if (text.includes('from "uts"."bot_runtime_delegations"')) {
        return arrayRows(query, [LEASE_ID]);
      }
      return undefined;
    };
  }

  it('releases the connection before stalled authority calls during register and recovers', async () => {
    responder = botResponder();
    SECRET_STATE.botSource = {
      subject: ACCOUNT,
      organizationId: ORG,
      purpose: 'slack-bot',
      target: INSTALLATION_TARGET,
      ssoConnectionId: null,
      ssoOrganizationId: null,
    };
    const { context } = collector();
    const order = seededFaultOrder(FAULT_SEED ^ 0x1, 4);
    const modes: Array<FaultMode | 'ok'> = [...order, 'ok'];
    const gates: Array<() => void> = [];
    let calls = 0;
    const orgs: AuthorityPorts['orgs'] = async () => {
      const active = activeClients.size;
      expect(active).toBe(0);
      const mode = modes[calls++];
      if (mode === 'ok') return ORG_LIST_OK;
      return delayedFault(mode!, gates);
    };
    const store = botRuntimeDelegations(
      CONNECTION_STRING,
      context,
      portsWith(orgs, async () => ({ outcome: 'not_found' }))
    );
    const input = () => ({
      environment: 'development' as const,
      id: LEASE_ID,
      link: BotRuntimeLinkSchema.parse({
        grantId: GRANT_ID,
        subject: ACCOUNT,
        organizationId: ORG,
        purpose: 'slack-bot',
        target: INSTALLATION_TARGET,
      }),
      scope: 'cloud-agent-next:slack.session.launch',
      issuedAt: new Date(ISSUED_AT_MS),
      kid: SUBJECT_KID,
      deadline: new Date(DEADLINE_MS),
      pepper: PEPPER,
      tokenIssuedAt: new Date(ISSUED_AT_MS),
    });

    for (const _mode of order) {
      const pending = store.register(input()).then(
        value => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error })
      );
      await flush();
      expect(activeClients.size).toBe(0);
      for (const release of gates.splice(0)) release();
      const result = await pending;
      expect(result.ok).toBe(false);
      if (!result.ok) expect(String(result.error)).toMatch(/authority (429|502|timeout|crash)/);
      expect(activeClients.size).toBe(0);
    }

    const registered = await store.register(input());
    expect(registered).toMatchObject({ status: 'registered' });
    expect(activeClients.size).toBe(0);
  });

  it('releases the connection before authority reads during issue', async () => {
    responder = botResponder();
    SECRET_STATE.liveLease = {
      source: null,
      grantId: GRANT_ID,
      subject: ACCOUNT,
      organizationId: ORG,
      purpose: 'slack-bot',
      pepperGeneration: PEPPER.generation,
      deadline: DEADLINE,
    };
    const { context } = collector();
    let orgsCalls = 0;
    let ssoCalls = 0;
    const sso: AuthorityPorts['sso'] = async () => {
      ssoCalls += 1;
      expect(activeClients.size).toBe(0);
      return {
        outcome: 'ok' as const,
        appOrganizationId: 'app-org-1',
        orgName: 'Org',
        workosOrganizationId: 'org-1',
        workosConnectionIds: ['conn-1'],
        workosConnectionId: 'conn-1',
        verifiedDomains: [],
        enforcement: 'required' as const,
      };
    };
    const store = botRuntimeDelegations(
      CONNECTION_STRING,
      context,
      portsWith(async () => {
        orgsCalls += 1;
        expect(activeClients.size).toBe(0);
        return {
          outcome: 'ok' as const,
          organizations: [
            { id: ORG, name: 'Org', role: 'member' as const, ssoEnforcement: 'off' as const },
          ],
        };
      }, sso)
    );

    const issued = await store.issue({
      environment: 'development',
      id: LEASE_ID,
      pepper: PEPPER,
      issuedAt: new Date(ISSUED_AT_MS),
      link: BotRuntimeLinkSchema.parse({
        grantId: GRANT_ID,
        subject: ACCOUNT,
        organizationId: ORG,
        purpose: 'slack-bot',
        target: INSTALLATION_TARGET,
      }),
    });

    expect(issued).toMatchObject({ outcome: 'issued' });
    expect(orgsCalls).toBe(1);
    expect(ssoCalls).toBe(0);
    expect(activeClients.size).toBe(0);
  });

  it('releases the shared session connection before authority reads during issue and uses a fresh connection for the transaction', async () => {
    SECRET_STATE.liveLease = {
      source: null,
      grantId: GRANT_ID,
      subject: ACCOUNT,
      organizationId: ORG,
      purpose: 'slack-bot',
      pepperGeneration: PEPPER.generation,
      deadline: DEADLINE,
    };
    const botLeaseSeen = signal();
    const bindingSeen = signal();
    responder = query => {
      const text = query.text.toLowerCase();
      if (
        text.includes('from "uts"."bot_runtime_delegations"') &&
        text.includes('"work_grant_id"') &&
        text.includes('"automation_source"')
      ) {
        botLeaseSeen.resolve();
        return arrayRows(query, [GRANT_ID, null]);
      }
      if (
        text.includes('from "uts"."workflow_grants"') &&
        text.includes('left join "uts"."work_sources"')
      ) {
        bindingSeen.resolve();
        return arrayRows(query, [ACCOUNT, ORG, null]);
      }
      if (text.includes('from "uts"."bot_runtime_delegations"')) {
        return arrayRows(query, [LEASE_ID]);
      }
      return undefined;
    };
    const { context } = collector();
    const orgSeen = signal();
    const orgGate = deferred<UtsOrgsListResponse>();
    let orgsCalls = 0;
    const orgs: AuthorityPorts['orgs'] = async () => {
      orgsCalls += 1;
      orgSeen.resolve();
      expect(activeClients.size).toBe(0);
      return orgGate.promise;
    };
    const store = botRuntimeDelegations(
      CONNECTION_STRING,
      context,
      portsWith(orgs, async () => ({ outcome: 'not_found' }))
    );
    const pending = store.withStore!(shared =>
      store.issue(
        {
          environment: 'development',
          id: LEASE_ID,
          pepper: PEPPER,
          issuedAt: new Date(ISSUED_AT_MS),
        },
        shared
      )
    );
    await Promise.all([botLeaseSeen.promise, bindingSeen.promise, orgSeen.promise]);
    await flush();
    expect(activeClients.size).toBe(0);
    expect(connectedIds).toHaveLength(1);
    expect(useCounts.get(connectedIds[0]!)).toBeGreaterThanOrEqual(2);
    expect(endedClients.has(connectedIds[0]!)).toBe(true);
    orgGate.resolve(ORG_LIST_OK);
    const issued = await pending;
    expect(issued).toMatchObject({ outcome: 'issued' });
    expect(orgsCalls).toBe(1);
    expect(activeClients.size).toBe(0);
    expect(connectedIds).toHaveLength(2);
    expect(
      queries.some(
        query =>
          query.clientId === connectedIds[1] &&
          query.text.toLowerCase().includes('from "uts"."bot_runtime_delegations"')
      )
    ).toBe(true);
    expect(endedClients.has(connectedIds[1]!)).toBe(true);
  });

  it('releases the shared session connection before automation authority reads after the binding lookup', async () => {
    const source = AutomationRuntimeSourceSchema.parse({
      scope: 'cloud-agent-next:webhook.creator.execute',
      grantId: GRANT_ID,
      subject: 'principal-account',
      organizationId: ORG,
      target: `org/${ORG}/trigger`,
      requestId: testUuid(10),
    });
    const bindingsSeen = signal();
    responder = query => {
      const text = query.text.toLowerCase();
      if (
        text.includes('from "uts"."bot_runtime_delegations"') &&
        text.includes('"work_grant_id"') &&
        text.includes('"automation_source"')
      ) {
        return arrayRows(query, [source.grantId, source]);
      }
      if (
        text.includes('from "uts"."workflow_grants"') &&
        text.includes('left join "uts"."work_sources"')
      ) {
        bindingsSeen.resolve();
        return arrayRows(query, [source.grantId, ACCOUNT, ORG, null]);
      }
      if (text.includes('"launch_issued_at"')) {
        return arrayRows(query, [source, ISSUED_AT, DEADLINE]);
      }
      if (text.includes('as revoked')) return { rows: [{ revoked: false }] };
      if (text.includes('from "uts"."bot_runtime_delegations"')) {
        return arrayRows(query, [LEASE_ID]);
      }
      return undefined;
    };
    const { context } = collector();
    const ownerSeen = signal();
    const ownerGate = deferred<UtsOrgsListResponse>();
    let orgsCalls = 0;
    const orgs: AuthorityPorts['orgs'] = async () => {
      orgsCalls += 1;
      if (orgsCalls === 1) return ORG_LIST_OK;
      ownerSeen.resolve();
      expect(activeClients.size).toBe(0);
      return ownerGate.promise;
    };
    const store = botRuntimeDelegations(
      CONNECTION_STRING,
      context,
      portsWith(orgs, async () => ({ outcome: 'not_found' }))
    );
    const pending = store.withStore!(shared =>
      store.issue(
        {
          environment: 'development',
          id: LEASE_ID,
          pepper: PEPPER,
          issuedAt: new Date(ISSUED_AT_MS),
        },
        shared
      )
    );
    await Promise.all([bindingsSeen.promise, ownerSeen.promise]);
    await flush();
    expect(activeClients.size).toBe(0);
    expect(connectedIds).toHaveLength(1);
    expect(endedClients.has(connectedIds[0]!)).toBe(true);
    ownerGate.resolve(ORG_LIST_OK);
    const issued = await pending;
    expect(issued).toMatchObject({ outcome: 'issued' });
    expect(orgsCalls).toBe(2);
    expect(activeClients.size).toBe(0);
    expect(connectedIds).toHaveLength(2);
    expect(endedClients.has(connectedIds[1]!)).toBe(true);
  });

  it('handles an early principal authority rejection while the binding lookup is in flight without unhandled rejections', async () => {
    const source = AutomationRuntimeSourceSchema.parse({
      scope: 'cloud-agent-next:webhook.creator.execute',
      grantId: GRANT_ID,
      subject: 'principal-account',
      organizationId: ORG,
      target: `org/${ORG}/trigger`,
      requestId: testUuid(11),
    });
    const bindingsSeen = signal();
    const bindingsGate = signal();
    responder = query => {
      const text = query.text.toLowerCase();
      if (
        text.includes('from "uts"."bot_runtime_delegations"') &&
        text.includes('"work_grant_id"') &&
        text.includes('"automation_source"')
      ) {
        return arrayRows(query, [source.grantId, source]);
      }
      if (
        text.includes('from "uts"."workflow_grants"') &&
        text.includes('left join "uts"."work_sources"')
      ) {
        bindingsSeen.resolve();
        return bindingsGate.promise.then(() =>
          arrayRows(query, [source.grantId, ACCOUNT, ORG, null])
        );
      }
      if (text.includes('"launch_issued_at"')) {
        return arrayRows(query, [source, ISSUED_AT, DEADLINE]);
      }
      if (text.includes('as revoked')) return { rows: [{ revoked: false }] };
      if (text.includes('from "uts"."bot_runtime_delegations"')) {
        return arrayRows(query, [LEASE_ID]);
      }
      return undefined;
    };
    const { context } = collector();
    const principalSeen = signal();
    const ownerSeen = signal();
    const ownerActive: number[] = [];
    let orgsCalls = 0;
    const orgs: AuthorityPorts['orgs'] = async () => {
      orgsCalls += 1;
      if (orgsCalls === 1) {
        principalSeen.resolve();
        return Promise.reject(Object.assign(new Error('authority 502'), { status: 502 }));
      }
      ownerActive.push(activeClients.size);
      ownerSeen.resolve();
      return ORG_LIST_OK;
    };
    const store = botRuntimeDelegations(
      CONNECTION_STRING,
      context,
      portsWith(orgs, async () => ({ outcome: 'not_found' }))
    );
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const pending = store.withStore!(shared =>
        store.issue(
          {
            environment: 'development',
            id: LEASE_ID,
            pepper: PEPPER,
            issuedAt: new Date(ISSUED_AT_MS),
          },
          shared
        )
      ).then(
        value => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error })
      );
      await Promise.all([principalSeen.promise, bindingsSeen.promise]);
      await flush();
      expect(unhandled).toEqual([]);
      expect(ownerActive).toEqual([]);
      expect(connectedIds).toHaveLength(1);
      expect(activeClients.size).toBe(1);
      bindingsGate.resolve();
      await ownerSeen.promise;
      await flush();
      const result = await pending;
      expect(result.ok).toBe(false);
      if (!result.ok) expect(String(result.error)).toMatch(/authority 502/);
      expect(ownerActive).toEqual([0]);
      expect(orgsCalls).toBe(2);
      expect(activeClients.size).toBe(0);
      expect(endedClients.has(connectedIds[0]!)).toBe(true);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

describe('account access connection release', () => {
  function accountResponder(connection: string | null): Responder {
    return query => {
      const text = query.text.toLowerCase();
      if (text.includes('as targets')) {
        return { rows: [{ connection, organization: connection === null ? null : 'org-1' }] };
      }
      if (text.includes('"personal_access_tokens"')) {
        return arrayRows(query, [connection, connection === null ? null : 'org-1', []]);
      }
      if (text.includes('"refresh_grants"') && text.includes('"browser_sessions"')) {
        return arrayRows(query, [null, 'kilo-web', null, null, connection, null, null]);
      }
      if (text.includes('"oidc_trust_policies"')) {
        return { rows: [] };
      }
      if (text.includes('pg_try_advisory_xact_lock_shared')) return { rows: [{ locked: true }] };
      if (text.includes('as fenced')) return { rows: [{ fenced: false }] };
      return undefined;
    };
  }

  function patInput(orgId: string | null) {
    return {
      accountId: ACCOUNT,
      grantId: GRANT_ID,
      kid: SUBJECT_KID,
      environment: 'development' as const,
      name: 'test',
      tokenHash: new Uint8Array(32).fill(1),
      lastFour: '1234',
      scope: 'kilo-api:profile.read',
      orgId,
      lifetimeDays: 30,
    };
  }

  function orgOperations(): Array<{
    name: string;
    run: (access: AccountAccess) => Promise<unknown>;
  }> {
    const session = { accountId: ACCOUNT, grantId: GRANT_ID, kid: SUBJECT_KID };
    const keyAction = {
      ...session,
      orgId: ORG,
      environment: 'development' as const,
      keyId: testUuid(21),
    };
    return [
      {
        name: 'createPat (org)',
        run: access => access(store => store.createPat(patInput(ORG))),
      },
      {
        name: 'createBotKey',
        run: access =>
          access(store =>
            store.createBotKey({
              ...session,
              orgId: ORG,
              environment: 'development',
              name: 'bot',
              tokenHash: new Uint8Array(32).fill(2),
              lastFour: '5678',
              scope: 'kilo-gateway:inference',
              lifetimeDays: 30,
            })
          ),
      },
      {
        name: 'listBotKeys',
        run: access => access(store => store.listBotKeys({ ...session, orgId: ORG })),
      },
      {
        name: 'revokeBotKey',
        run: access => access(store => store.revokeBotKey(keyAction)),
      },
      {
        name: 'keepBotKey',
        run: access => access(store => store.keepBotKey(keyAction)),
      },
      {
        name: 'listOidcPolicies',
        run: access => access(store => store.listOidcPolicies({ ...session, orgId: ORG })),
      },
      {
        name: 'createOidcPolicy',
        run: access =>
          access(store =>
            store.createOidcPolicy({
              ...session,
              orgId: ORG,
              environment: 'development',
              botUserId: testUuid(23),
              name: 'ci',
              issuer: 'https://issuer.example.test',
              subjectPattern: 'repo:acme/app',
            })
          ),
      },
      {
        name: 'revokeOidcPolicy',
        run: access =>
          access(store =>
            store.revokeOidcPolicy({
              ...session,
              orgId: ORG,
              environment: 'development',
              policyId: testUuid(22),
            })
          ),
      },
    ];
  }

  it('releases before session SSO reads in personal PAT creation and recovers from seeded faults', async () => {
    responder = accountResponder('conn-1');
    const { context } = collector();
    const order = seededFaultOrder(FAULT_SEED ^ 0x2, 4);
    const modes: Array<FaultMode | 'ok'> = [...order, 'ok'];
    const gates: Array<() => void> = [];
    let calls = 0;
    const sso: AuthorityPorts['sso'] = async () => {
      const active = activeClients.size;
      expect(active).toBe(0);
      const mode = modes[calls++];
      if (mode === 'ok') {
        return {
          outcome: 'ok' as const,
          appOrganizationId: 'app-org-1',
          orgName: 'Org',
          workosOrganizationId: 'org-1',
          workosConnectionIds: ['conn-1'],
          workosConnectionId: 'conn-1',
          verifiedDomains: [],
          enforcement: 'required' as const,
        };
      }
      return delayedFault(mode!, gates);
    };
    const access = accountAccess(
      CONNECTION_STRING,
      context,
      portsWith(async () => ORG_LIST_OK, sso)
    );
    const input = patInput(null);

    for (const _mode of order) {
      const pending = access(store => store.createPat(input)).then(
        value => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error })
      );
      await flush();
      expect(activeClients.size).toBe(0);
      for (const release of gates.splice(0)) release();
      const result = await pending;
      expect(result.ok).toBe(false);
      if (!result.ok) expect(String(result.error)).toMatch(/authority (429|502|timeout|crash)/);
      expect(activeClients.size).toBe(0);
    }

    await expect(access(store => store.createPat(input))).resolves.toMatchObject({
      outcome: 'created',
    });
    expect(activeClients.size).toBe(0);
  });

  it('releases before the listPats SSO authority read and accepts a live connection', async () => {
    responder = accountResponder('conn-1');
    const { context } = collector();
    let ssoCalls = 0;
    const sso: AuthorityPorts['sso'] = async () => {
      ssoCalls += 1;
      expect(activeClients.size).toBe(0);
      return {
        outcome: 'ok' as const,
        appOrganizationId: 'app-org-1',
        orgName: 'Org',
        workosOrganizationId: 'org-1',
        workosConnectionIds: ['conn-1'],
        workosConnectionId: 'conn-1',
        verifiedDomains: [],
        enforcement: 'required' as const,
      };
    };
    const access = accountAccess(
      CONNECTION_STRING,
      context,
      portsWith(async () => ORG_LIST_OK, sso)
    );

    await expect(
      access(store =>
        store.listPats({
          accountId: ACCOUNT,
          grantId: GRANT_ID,
          kid: SUBJECT_KID,
          orgId: null,
        })
      )
    ).resolves.toEqual({ outcome: 'listed', pats: [] });
    expect(ssoCalls).toBe(1);
    expect(activeClients.size).toBe(0);
  });

  it('releases the connection before stalled org-directory calls for every org-scoped account operation and recovers from seeded faults', async () => {
    const { context } = collector();
    const operations = orgOperations();
    const order = seededFaultOrder(FAULT_SEED ^ 0x3, operations.length);
    for (const [index, operation] of operations.entries()) {
      const mode = order[index]!;
      const targetSeen = signal();
      const orgSeen = signal();
      const gates: Array<() => void> = [];
      responder = query => {
        if (query.text.toLowerCase().includes('as targets')) {
          targetSeen.resolve();
          return { rows: [{ connection: null, organization: null }] };
        }
        return undefined;
      };
      const orgs: AuthorityPorts['orgs'] = async () => {
        orgSeen.resolve();
        return delayedFault(mode, gates);
      };
      const access = accountAccess(
        CONNECTION_STRING,
        context,
        portsWith(orgs, async () => {
          throw new Error('unexpected SSO read');
        })
      );
      const connectedBefore = connectedIds.length;
      const pending = operation.run(access).then(
        value => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error })
      );
      await Promise.all([targetSeen.promise, orgSeen.promise]);
      await flush();
      expect(activeClients.size, operation.name).toBe(0);
      expect(connectedIds.length, operation.name).toBeGreaterThan(connectedBefore);
      expect(endedClients.has(connectedIds[connectedBefore]!), operation.name).toBe(true);
      for (const release of gates.splice(0)) release();
      const result = await pending;
      expect(result.ok, operation.name).toBe(false);
      if (!result.ok) {
        expect(String(result.error), operation.name).toMatch(new RegExp(`authority ${mode}`));
      }
      expect(activeClients.size, operation.name).toBe(0);
      expect(
        connectedIds.slice(connectedBefore).every(id => endedClients.has(id)),
        operation.name
      ).toBe(true);
    }
  });

  it('releases the connection before stalled org admission when the session target is missing', async () => {
    const { context } = collector();
    const targetSeen = signal();
    const orgSeen = signal();
    const orgGate = deferred<UtsOrgsListResponse>();
    responder = query => {
      if (query.text.toLowerCase().includes('as targets')) {
        targetSeen.resolve();
        return { rows: [] };
      }
      return undefined;
    };
    const access = accountAccess(
      CONNECTION_STRING,
      context,
      portsWith(
        async () => {
          orgSeen.resolve();
          return orgGate.promise;
        },
        async () => {
          throw new Error('unexpected SSO read');
        }
      )
    );
    const pending = access(store => store.createPat(patInput(ORG)));
    await Promise.all([targetSeen.promise, orgSeen.promise]);
    await flush();
    expect(activeClients.size).toBe(0);
    expect(connectedIds).toHaveLength(1);
    expect(endedClients.has(connectedIds[0]!)).toBe(true);
    orgGate.resolve(ORG_LIST_OK);
    await expect(pending).resolves.toMatchObject({ outcome: 'created' });
    expect(activeClients.size).toBe(0);
  });

  it('releases the connection before stalled org admission when the session target read fails', async () => {
    const { context } = collector();
    const targetSeen = signal();
    const orgSeen = signal();
    const orgGate = deferred<UtsOrgsListResponse>();
    responder = query => {
      if (query.text.toLowerCase().includes('as targets')) {
        targetSeen.resolve();
        throw new Error('injected session target read failure');
      }
      return undefined;
    };
    const access = accountAccess(
      CONNECTION_STRING,
      context,
      portsWith(
        async () => {
          orgSeen.resolve();
          return orgGate.promise;
        },
        async () => {
          throw new Error('unexpected SSO read');
        }
      )
    );
    const pending = access(store => store.createPat(patInput(ORG)));
    await Promise.all([targetSeen.promise, orgSeen.promise]);
    await flush();
    expect(activeClients.size).toBe(0);
    expect(connectedIds).toHaveLength(1);
    expect(endedClients.has(connectedIds[0]!)).toBe(true);
    orgGate.resolve(ORG_LIST_OK);
    await expect(pending).rejects.toThrow('identity store retryable failure');
    expect(activeClients.size).toBe(0);
  });

  it('releases before org admission for a non-SSO session and reuses one connection for the subsequent reads', async () => {
    responder = accountResponder(null);
    const baseResponder = responder;
    const { context } = collector();
    const targetSeen = signal();
    const orgSeen = signal();
    const orgGate = deferred<UtsOrgsListResponse>();
    responder = query => {
      if (query.text.toLowerCase().includes('as targets')) targetSeen.resolve();
      return baseResponder(query);
    };
    const access = accountAccess(
      CONNECTION_STRING,
      context,
      portsWith(
        async () => {
          orgSeen.resolve();
          return orgGate.promise;
        },
        async () => {
          throw new Error('unexpected SSO read');
        }
      )
    );
    const pending = access(store =>
      store.listOidcPolicies({
        accountId: ACCOUNT,
        grantId: GRANT_ID,
        kid: SUBJECT_KID,
        orgId: ORG,
      })
    );
    await Promise.all([targetSeen.promise, orgSeen.promise]);
    await flush();
    expect(activeClients.size).toBe(0);
    expect(connectedIds).toHaveLength(1);
    expect(endedClients.has(connectedIds[0]!)).toBe(true);
    orgGate.resolve({
      outcome: 'ok',
      organizations: [{ id: ORG, name: 'Org', role: 'owner', ssoEnforcement: 'off' }],
    });
    await expect(pending).resolves.toEqual({ outcome: 'listed', policies: [] });
    expect(activeClients.size).toBe(0);
    expect(connectedIds).toHaveLength(2);
    expect(useCounts.get(connectedIds[1]!)).toBeGreaterThanOrEqual(2);
    expect(endedClients.has(connectedIds[1]!)).toBe(true);
  });

  it('reuses one session connection for a replay write followed by a route statement', async () => {
    const baseResponder = accountResponder(null);
    responder = query => {
      if (query.text.toLowerCase().includes('dpop_proofs')) {
        return arrayRows(query, ['test-jti-00000001']);
      }
      return baseResponder(query);
    };
    const { context } = collector();
    const session = createIdentityStoreSession(CONNECTION_STRING, context);
    const access = accountAccess(
      CONNECTION_STRING,
      context,
      portsWith(
        async () => {
          throw new Error('unexpected org read');
        },
        async () => {
          throw new Error('unexpected SSO read');
        }
      ),
      session
    );

    await session.scope(async () => {
      await expect(
        access(store =>
          store.consumeDpopProof({
            jkt: new Uint8Array(32),
            jti: 'test-jti-00000001',
            iat: 1,
          })
        )
      ).resolves.toBe(true);
      await expect(
        access(store =>
          store.listPats({
            accountId: ACCOUNT,
            grantId: GRANT_ID,
            kid: SUBJECT_KID,
            orgId: null,
          })
        )
      ).resolves.toEqual({ outcome: 'listed', pats: [] });
    });

    expect(connectedIds).toHaveLength(1);
    expect(useCounts.get(connectedIds[0]!)).toBeGreaterThanOrEqual(2);
    expect(activeClients.size).toBe(0);
  });

  it('reuses one connection for sequential database statements without an intervening HTTP call', async () => {
    responder = accountResponder(null);
    const { context } = collector();
    const access = accountAccess(
      CONNECTION_STRING,
      context,
      portsWith(
        async () => {
          throw new Error('unexpected org read');
        },
        async () => {
          throw new Error('unexpected SSO read');
        }
      )
    );

    const result = await access(store => store.createPat(patInput(null)));

    expect(result).toMatchObject({ outcome: 'created' });
    expect(connectedIds).toHaveLength(1);
    expect(useCounts.get(connectedIds[0]!)).toBeGreaterThanOrEqual(2);
    expect(activeClients.size).toBe(0);
  });
});

describe('runtime handle store connection release', () => {
  // A versioned authority answer keeps the `subject_operations` fence in the recheck query.
  const RUNTIME_ORG_LIST_OK: UtsOrgsListResponse = { ...ORG_LIST_OK, authority_version: 7 };
  const RUNTIME_BINDING = {
    grantId: testUuid(41),
    sessionId: 'agent_runtime_handle_faults',
    sandboxSessionKey: 'agent_runtime_handle_faults:0',
    authorizationId: testUuid(42),
    allocationId: 'allocation-1',
    kiloSessionId: 'ses_runtime_handle_faults',
    nonce: 'A'.repeat(43),
    mode: 'contained',
    fence: {
      plane: 'control',
      providerInstanceId: 'provider-1',
      wrapperInstanceId: 'wrapper-1',
      connectionId: 'connection-1',
      connectionOrdinal: 1,
    },
    iat: 1_800_000_000,
    exp: 1_800_003_600,
  } as const;

  function runtimeCredential(orgId: string | null) {
    const header = base64url.encode(
      JSON.stringify({ typ: UTS_RUNTIME_HANDLE_TYP, alg: UTS_RUNTIME_HANDLE_ALG })
    );
    const claims = runtimeHandleClaims(RUNTIME_BINDING, ACCOUNT, orgId);
    return `${header}.${base64url.encode(JSON.stringify(claims))}.${'b'.repeat(43)}`;
  }

  function runtimeHandleResponder(orgId: string | null): Responder {
    return query => {
      const text = query.text.toLowerCase();
      if (!text.includes('from "uts"."runtime_handles"')) return undefined;
      // The pre-read selects the grant's org; the post-authority recheck selects only the
      // binding and its version fence, regardless of whether the fence renders a subquery.
      if (text.includes('"sandbox_grants"."org_id"'))
        return arrayRows(query, [RUNTIME_BINDING, ACCOUNT, orgId]);
      return arrayRows(query, [RUNTIME_BINDING, false]);
    };
  }

  function runtimeRequest(credential: string, expiryOnly = false) {
    return new Request('https://uts.example/internal/runtime-handles/verify', {
      method: 'POST',
      headers: { Authorization: 'Bearer test', 'content-type': 'application/json' },
      body: JSON.stringify({ credential, ...(expiryOnly ? { expiryOnly } : {}) }),
    });
  }

  function runtimeDeps(
    orgs: AuthorityPorts['orgs'],
    sso: AuthorityPorts['sso'],
    context: { waitUntil(promise: Promise<unknown>): void }
  ) {
    return {
      config: { environment: 'development' },
      context,
      callers: async () => ({ status: 'verified', workload: UTS_SANDBOX_WORKLOAD }),
      connectionString: CONNECTION_STRING,
      ports: portsWith(orgs, sso),
    } as never;
  }

  it('releases the lookup connection across seeded 429/502/timeout/crash authority faults and recovers', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const order = seededFaultOrder(FAULT_SEED ^ 0x6, 4);
    const credential = runtimeCredential(ORG);
    for (const faultMode of order) {
      const { context } = collector();
      const orgSeen = signal();
      const gates: Array<() => void> = [];
      responder = runtimeHandleResponder(ORG);
      const sso = vi.fn<AuthorityPorts['sso']>(async () => {
        throw new Error('unexpected SSO read');
      });
      const orgs: AuthorityPorts['orgs'] = async () => {
        orgSeen.resolve();
        expect(activeClients.size, faultMode).toBe(0);
        return delayedFault(faultMode, gates);
      };
      const connectedBefore = connectedIds.length;
      const pending = handleRuntimeHandleRequest(
        runtimeRequest(credential),
        runtimeDeps(orgs, sso, context)
      );
      await orgSeen.promise;
      await flush();
      expect(activeClients.size, faultMode).toBe(0);
      expect(connectedIds.length, faultMode).toBe(connectedBefore + 1);
      expect(endedClients.has(connectedIds[connectedBefore]!), faultMode).toBe(true);
      for (const release of gates.splice(0)) release();
      const response = await pending;
      expect(response.status, faultMode).toBe(503);
      await expect(response.json()).resolves.toEqual({ error: 'temporarily_unavailable' });
      expect(connectedIds.length, faultMode).toBe(connectedBefore + 1);
      expect(activeClients.size, faultMode).toBe(0);
      expect(sso, faultMode).not.toHaveBeenCalled();
    }

    const { context } = collector();
    responder = runtimeHandleResponder(ORG);
    const connectedBefore = connectedIds.length;
    const response = await handleRuntimeHandleRequest(
      runtimeRequest(credential),
      runtimeDeps(
        async () => RUNTIME_ORG_LIST_OK,
        async () => {
          throw new Error('unexpected SSO read');
        },
        context
      )
    );
    expect(response.status).toBe(200);
    expect(connectedIds.length).toBe(connectedBefore + 2);
    expect(connectedIds.slice(connectedBefore).every(id => endedClients.has(id))).toBe(true);
    expect(activeClients.size).toBe(0);
    errorSpy.mockRestore();
  });

  it('returns 403 without a second connection on definitive authority refusals', async () => {
    const credential = runtimeCredential(ORG);
    const cases: Array<{
      label: string;
      orgs: AuthorityPorts['orgs'];
      sso: AuthorityPorts['sso'];
    }> = [
      {
        label: 'not_member',
        orgs: async () => ({ outcome: 'ok' as const, organizations: [] }),
        sso: async () => ({ outcome: 'not_found' as const }),
      },
      {
        label: 'required-sso',
        orgs: async () => ({
          outcome: 'ok' as const,
          organizations: [
            { id: ORG, name: 'Org', role: 'member' as const, ssoEnforcement: 'required' as const },
          ],
        }),
        sso: async () => ({ outcome: 'not_found' as const }),
      },
    ];
    for (const testCase of cases) {
      const { context } = collector();
      responder = runtimeHandleResponder(ORG);
      const connectedBefore = connectedIds.length;
      const response = await handleRuntimeHandleRequest(
        runtimeRequest(credential),
        runtimeDeps(testCase.orgs, testCase.sso, context)
      );
      expect(response.status, testCase.label).toBe(403);
      await expect(response.json()).resolves.toEqual({ error: 'access_denied' });
      expect(connectedIds.length, testCase.label).toBe(connectedBefore + 1);
      expect(endedClients.has(connectedIds[connectedBefore]!), testCase.label).toBe(true);
      expect(activeClients.size, testCase.label).toBe(0);
    }
  });

  it('reuses one connection for personal and expiryOnly handles without an authority read', async () => {
    const orgs = vi.fn<AuthorityPorts['orgs']>(async () => {
      throw new Error('unexpected org read');
    });
    const sso = vi.fn<AuthorityPorts['sso']>(async () => {
      throw new Error('unexpected SSO read');
    });
    for (const variant of [
      { label: 'personal', orgId: null, expiryOnly: false },
      { label: 'expiryOnly', orgId: ORG, expiryOnly: true },
    ]) {
      const { context } = collector();
      responder = runtimeHandleResponder(variant.orgId);
      const connectedBefore = connectedIds.length;
      const response = await handleRuntimeHandleRequest(
        runtimeRequest(runtimeCredential(variant.orgId), variant.expiryOnly),
        runtimeDeps(orgs, sso, context)
      );
      expect(response.status, variant.label).toBe(200);
      expect(connectedIds.length, variant.label).toBe(connectedBefore + 1);
      const id = connectedIds[connectedBefore]!;
      expect(useCounts.get(id), variant.label).toBe(1);
      expect(endedClients.has(id), variant.label).toBe(true);
      expect(activeClients.size, variant.label).toBe(0);
    }
    expect(orgs).not.toHaveBeenCalled();
    expect(sso).not.toHaveBeenCalled();
  });

  it('releases every verify lookup connection under concurrent stalled authority calls and recovers cleanly', async () => {
    const { context } = collector();
    responder = runtimeHandleResponder(ORG);
    const gate = deferred<UtsOrgsListResponse>();
    const allStarted = deferred<void>();
    let starts = 0;
    const orgs: AuthorityPorts['orgs'] = async () => {
      starts += 1;
      if (starts === 3) allStarted.resolve();
      return gate.promise;
    };
    const sso = vi.fn<AuthorityPorts['sso']>(async () => {
      throw new Error('unexpected SSO read');
    });
    const credential = runtimeCredential(ORG);
    const requests = Array.from({ length: 3 }, () =>
      handleRuntimeHandleRequest(runtimeRequest(credential), runtimeDeps(orgs, sso, context))
    );
    await allStarted.promise;
    await flush();
    expect(activeClients.size).toBe(0);
    expect(connectedIds).toHaveLength(3);
    expect(connectedIds.every(id => endedClients.has(id))).toBe(true);
    gate.resolve(RUNTIME_ORG_LIST_OK);
    const responses = await Promise.all(requests);
    for (const response of responses) expect(response.status).toBe(200);
    expect(connectedIds).toHaveLength(6);
    expect(connectedIds.every(id => endedClients.has(id))).toBe(true);
    expect(activeClients.size).toBe(0);
    expect(sso).not.toHaveBeenCalled();
  });
});

describe('preview-session store connection release', () => {
  type PreviewOperation = 'inspect' | 'issue' | 'verify';
  const PREVIEW_TICKET = 'a'.repeat(43);
  const PREVIEW_CREDENTIAL = 'kilo_pvs_' + 'b'.repeat(43);
  const PREVIEW_TARGET = { targetId: `workspace_${ORG}`, port: 3000 };
  const PREVIEW_RESOURCE = previewTicketResource(PREVIEW_TARGET);

  function previewConnectionAuthority(connection: string) {
    return {
      outcome: 'ok' as const,
      appOrganizationId: ORG,
      orgName: 'Org',
      workosOrganizationId: 'org_identity',
      workosConnectionIds: [connection],
      workosConnectionId: connection,
      verifiedDomains: ['acme.example'],
      enforcement: 'optional' as const,
    };
  }

  function previewTicketRow(input: {
    orgId: string | null;
    connection: string | null;
    primaryEmail?: string | null;
    status?: string;
    unexpired?: boolean;
    audience?: string;
    purpose?: string;
    resource?: string | null;
  }) {
    return [
      ACCOUNT,
      input.orgId,
      input.connection,
      input.primaryEmail ?? null,
      input.status ?? 'issued',
      input.unexpired ?? true,
      input.audience ?? UTS_PREVIEW_TICKET_AUDIENCE,
      input.purpose ?? 'preview',
      input.resource === undefined ? PREVIEW_RESOURCE : input.resource,
    ];
  }

  function previewTargetRow(input: {
    orgId: string | null;
    sessionId: string | null;
    connection: string | null;
    primaryEmail?: string | null;
  }) {
    return [ACCOUNT, input.orgId, input.sessionId, input.connection, input.primaryEmail ?? null];
  }

  function previewResponder(input: { ticket?: unknown[]; preview?: unknown[] }): Responder {
    return query => {
      const text = query.text.toLowerCase();
      if (text.includes('"preview_sessions"')) {
        return input.preview === undefined ? { rows: [] } : arrayRows(query, input.preview);
      }
      if (text.includes('"tickets"')) {
        return input.ticket === undefined ? { rows: [] } : arrayRows(query, input.ticket);
      }
      return undefined;
    };
  }

  function previewBody(mode: PreviewOperation) {
    if (mode === 'inspect') return { ticket: PREVIEW_TICKET, target: PREVIEW_TARGET };
    if (mode === 'issue') {
      return {
        ticket: PREVIEW_TICKET,
        binding: {
          ...PREVIEW_TARGET,
          host: 'acme.example',
          provider: 'provider',
          logicalSandboxId: 'sandbox',
          allocationRef: 'allocation',
        },
      };
    }
    return { credential: PREVIEW_CREDENTIAL, host: 'acme.example' };
  }

  function previewRequest(mode: PreviewOperation) {
    return new Request(
      mode === 'verify'
        ? 'https://uts.example/internal/preview-sessions/verify'
        : 'https://uts.example/internal/preview-sessions',
      {
        method: 'POST',
        headers: { Authorization: 'Bearer test', 'content-type': 'application/json' },
        body: JSON.stringify(previewBody(mode)),
      }
    );
  }

  function previewDeps(
    orgs: AuthorityPorts['orgs'],
    sso: AuthorityPorts['sso'],
    context: { waitUntil(promise: Promise<unknown>): void }
  ) {
    return {
      config: { environment: 'development' },
      context,
      callers: async () => ({ status: 'verified', workload: UTS_SANDBOX_WORKLOAD }),
      connectionString: CONNECTION_STRING,
      ports: portsWith(orgs, sso),
    } as never;
  }

  it('releases before outbound org authority calls for inspect, issue and verify and recovers from seeded faults', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const order = seededFaultOrder(FAULT_SEED ^ 0x4, 4);
    for (const mode of ['inspect', 'issue', 'verify'] as const) {
      for (const faultMode of order) {
        const { context } = collector();
        const orgSeen = signal();
        const gates: Array<() => void> = [];
        responder = previewResponder({
          ticket: previewTicketRow({ orgId: ORG, connection: 'conn_ticket' }),
          preview: previewTargetRow({
            orgId: ORG,
            sessionId: testUuid(31),
            connection: 'conn_ticket',
          }),
        });
        const orgs: AuthorityPorts['orgs'] = async () => {
          orgSeen.resolve();
          expect(activeClients.size, `${mode} ${faultMode}`).toBe(0);
          return delayedFault(faultMode, gates);
        };
        const sso: AuthorityPorts['sso'] = async () => {
          expect(activeClients.size, `${mode} ${faultMode}`).toBe(0);
          return previewConnectionAuthority('conn_ticket');
        };
        const connectedBefore = connectedIds.length;
        const pending = handlePreviewSessionRequest(
          previewRequest(mode),
          previewDeps(orgs, sso, context)
        );
        await orgSeen.promise;
        await flush();
        expect(activeClients.size, `${mode} ${faultMode}`).toBe(0);
        expect(connectedIds.length, `${mode} ${faultMode}`).toBeGreaterThan(connectedBefore);
        expect(endedClients.has(connectedIds[connectedBefore]!), `${mode} ${faultMode}`).toBe(true);
        for (const release of gates.splice(0)) release();
        const response = await pending;
        expect(response.status, `${mode} ${faultMode}`).toBe(503);
        await expect(response.json()).resolves.toEqual({ error: 'temporarily_unavailable' });
        expect(activeClients.size, `${mode} ${faultMode}`).toBe(0);
        expect(
          connectedIds.slice(connectedBefore).every(id => endedClients.has(id)),
          `${mode} ${faultMode}`
        ).toBe(true);
      }

      const { context } = collector();
      responder = previewResponder({
        ticket: previewTicketRow({ orgId: ORG, connection: 'conn_ticket' }),
        preview: previewTargetRow({
          orgId: ORG,
          sessionId: testUuid(31),
          connection: 'conn_ticket',
        }),
      });
      const connectedBefore = connectedIds.length;
      const response = await handlePreviewSessionRequest(
        previewRequest(mode),
        previewDeps(
          async () => ORG_LIST_OK,
          async () => previewConnectionAuthority('conn_ticket'),
          context
        )
      );
      expect(response.status, `${mode} recovery`).toBe(200);
      expect(connectedIds.length, `${mode} recovery`).toBeGreaterThan(connectedBefore);
      expect(
        connectedIds.slice(connectedBefore).every(id => endedClients.has(id)),
        `${mode} recovery`
      ).toBe(true);
      expect(activeClients.size, `${mode} recovery`).toBe(0);
    }
    errorSpy.mockRestore();
  });

  it('releases before personal connection and primary-email authority calls across operations', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const order = seededFaultOrder(FAULT_SEED ^ 0x5, 4);
    const variants = [
      {
        label: 'connection',
        ticket: { orgId: null, connection: 'conn_personal', primaryEmail: null },
        preview: {
          orgId: null,
          sessionId: testUuid(31),
          connection: 'conn_personal',
          primaryEmail: null,
        },
      },
      {
        label: 'primary-email',
        ticket: { orgId: null, connection: null, primaryEmail: 'preview-user@example.com' },
        preview: {
          orgId: null,
          sessionId: testUuid(31),
          connection: null,
          primaryEmail: 'preview-user@example.com',
        },
      },
    ] as const;
    let faultIndex = 0;
    for (const variant of variants) {
      for (const mode of ['inspect', 'issue', 'verify'] as const) {
        const faultMode = order[faultIndex++ % order.length]!;
        const { context } = collector();
        const ssoSeen = signal();
        const gates: Array<() => void> = [];
        responder = previewResponder({
          ticket: previewTicketRow(variant.ticket),
          preview: previewTargetRow(variant.preview),
        });
        let orgsCalled = false;
        const orgs: AuthorityPorts['orgs'] = async () => {
          orgsCalled = true;
          throw new Error('unexpected org read');
        };
        const sso: AuthorityPorts['sso'] = async () => {
          ssoSeen.resolve();
          expect(activeClients.size, `${variant.label} ${mode} ${faultMode}`).toBe(0);
          return delayedFault(faultMode, gates);
        };
        const connectedBefore = connectedIds.length;
        const pending = handlePreviewSessionRequest(
          previewRequest(mode),
          previewDeps(orgs, sso, context)
        );
        await ssoSeen.promise;
        await flush();
        expect(orgsCalled, `${variant.label} ${mode}`).toBe(false);
        expect(activeClients.size, `${variant.label} ${mode} ${faultMode}`).toBe(0);
        expect(endedClients.has(connectedIds[connectedBefore]!), `${variant.label} ${mode}`).toBe(
          true
        );
        for (const release of gates.splice(0)) release();
        const response = await pending;
        expect(response.status, `${variant.label} ${mode} ${faultMode}`).toBe(503);
        await expect(response.json()).resolves.toEqual({ error: 'temporarily_unavailable' });
        expect(activeClients.size, `${variant.label} ${mode} ${faultMode}`).toBe(0);
        expect(connectedIds.slice(connectedBefore).every(id => endedClients.has(id))).toBe(true);
      }
      const { context } = collector();
      responder = previewResponder({
        ticket: previewTicketRow(variant.ticket),
        preview: previewTargetRow(variant.preview),
      });
      const connectedBefore = connectedIds.length;
      const response = await handlePreviewSessionRequest(
        previewRequest('inspect'),
        previewDeps(
          async () => {
            throw new Error('unexpected org read');
          },
          async () => previewConnectionAuthority('conn_personal'),
          context
        )
      );
      expect(response.status, `${variant.label} recovery`).toBe(200);
      expect(connectedIds.length, `${variant.label} recovery`).toBeGreaterThan(connectedBefore);
      expect(
        connectedIds.slice(connectedBefore).every(id => endedClients.has(id)),
        `${variant.label} recovery`
      ).toBe(true);
      expect(activeClients.size, `${variant.label} recovery`).toBe(0);
    }
    errorSpy.mockRestore();
  });

  it('releases every lookup connection under concurrent stalled authority calls and recovers cleanly', async () => {
    const { context } = collector();
    responder = previewResponder({
      ticket: previewTicketRow({ orgId: ORG, connection: 'conn_ticket' }),
    });
    const gate = deferred<UtsOrgsListResponse>();
    const allStarted = deferred<void>();
    let starts = 0;
    const orgs: AuthorityPorts['orgs'] = async () => {
      starts += 1;
      if (starts === 3) allStarted.resolve();
      return gate.promise;
    };
    const sso: AuthorityPorts['sso'] = async () => {
      return previewConnectionAuthority('conn_ticket');
    };
    const requests = Array.from({ length: 3 }, () =>
      handlePreviewSessionRequest(previewRequest('inspect'), previewDeps(orgs, sso, context))
    );
    await allStarted.promise;
    await flush();
    expect(activeClients.size).toBe(0);
    expect(connectedIds).toHaveLength(3);
    expect(connectedIds.every(id => endedClients.has(id))).toBe(true);
    gate.resolve(ORG_LIST_OK);
    const responses = await Promise.all(requests);
    for (const response of responses) {
      expect(response.status).toBe(200);
    }
    expect(activeClients.size).toBe(0);

    const connectedBefore = connectedIds.length;
    responder = previewResponder({
      ticket: previewTicketRow({ orgId: ORG, connection: 'conn_ticket' }),
    });
    const recovery = await handlePreviewSessionRequest(
      previewRequest('inspect'),
      previewDeps(
        async () => ORG_LIST_OK,
        async () => previewConnectionAuthority('conn_ticket'),
        context
      )
    );
    expect(recovery.status).toBe(200);
    expect(connectedIds.length).toBeGreaterThan(connectedBefore);
    expect(connectedIds.slice(connectedBefore).every(id => endedClients.has(id))).toBe(true);
    expect(activeClients.size).toBe(0);
  });

  it('releases the lookup connection before org authority verify without a parent session', async () => {
    const { context } = collector();
    responder = previewResponder({
      preview: previewTargetRow({
        orgId: ORG,
        sessionId: null,
        connection: null,
        primaryEmail: null,
      }),
    });
    const orgSeen = deferred<void>();
    const gate = deferred<UtsOrgsListResponse>();
    const connectedBefore = connectedIds.length;
    const orgs: AuthorityPorts['orgs'] = async () => {
      orgSeen.resolve();
      expect(activeClients.size).toBe(0);
      expect(endedClients.has(connectedIds[connectedBefore]!)).toBe(true);
      return gate.promise;
    };
    const sso = vi.fn<AuthorityPorts['sso']>(async () => {
      throw new Error('unexpected SSO read');
    });
    const pending = handlePreviewSessionRequest(
      previewRequest('verify'),
      previewDeps(orgs, sso, context)
    );
    await orgSeen.promise;
    await flush();
    expect(activeClients.size).toBe(0);
    expect(endedClients.has(connectedIds[connectedBefore]!)).toBe(true);
    gate.resolve(ORG_LIST_OK);
    const response = await pending;
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({});
    expect(sso).not.toHaveBeenCalled();
    expect(connectedIds.length).toBeGreaterThan(connectedBefore);
    expect(connectedIds.slice(connectedBefore).every(id => endedClients.has(id))).toBe(true);
    expect(activeClients.size).toBe(0);
  });

  it('reuses one connection when no outbound authority call is needed', async () => {
    const { context } = collector();
    for (const mode of ['inspect', 'issue', 'verify'] as const) {
      if (mode === 'inspect') {
        previewMocks.inspectPreviewEntry.mockImplementationOnce(async (db: UtsDb) => {
          await db.execute(sql`select 1`);
          return { userId: ACCOUNT };
        });
      } else if (mode === 'issue') {
        previewMocks.issuePreviewSession.mockImplementationOnce(async (db: UtsDb) => {
          await db.execute(sql`select 1`);
          return 12345;
        });
      } else {
        previewMocks.verifyPreviewSession.mockImplementationOnce(async (db: UtsDb) => {
          await db.execute(sql`select 1`);
          return { parentSid: null, parentIssuedAt: null };
        });
      }
      responder = previewResponder({
        ticket: previewTicketRow({ orgId: null, connection: null, primaryEmail: null }),
        preview: previewTargetRow({
          orgId: null,
          sessionId: null,
          connection: null,
          primaryEmail: null,
        }),
      });
      const orgs: AuthorityPorts['orgs'] = async () => {
        throw new Error('unexpected org read');
      };
      const sso: AuthorityPorts['sso'] = async () => {
        throw new Error('unexpected SSO read');
      };
      const connectedBefore = connectedIds.length;
      const response = await handlePreviewSessionRequest(
        previewRequest(mode),
        previewDeps(orgs, sso, context)
      );
      expect(response.status, mode).toBe(200);
      expect(connectedIds.length, mode).toBe(connectedBefore + 1);
      const id = connectedIds[connectedBefore]!;
      expect(useCounts.get(id), mode).toBeGreaterThanOrEqual(2);
      expect(endedClients.has(id), mode).toBe(true);
      expect(activeClients.size, mode).toBe(0);
    }
  });

  it('closes lookup connections for missing or ineligible targets before returning 403', async () => {
    const { context } = collector();
    const orgs = vi.fn<AuthorityPorts['orgs']>(async () => {
      throw new Error('unexpected org read');
    });
    const sso = vi.fn<AuthorityPorts['sso']>(async () => {
      throw new Error('unexpected SSO read');
    });
    for (const mode of ['inspect', 'issue', 'verify'] as const) {
      responder = previewResponder({});
      const connectedBefore = connectedIds.length;
      const response = await handlePreviewSessionRequest(
        previewRequest(mode),
        previewDeps(orgs, sso, context)
      );
      expect(response.status, mode).toBe(403);
      await expect(response.json()).resolves.toEqual({ error: 'access_denied' });
      expect(connectedIds.length, mode).toBe(connectedBefore + 1);
      const id = connectedIds[connectedBefore]!;
      expect(endedClients.has(id), mode).toBe(true);
      expect(activeClients.size, mode).toBe(0);
      expect(orgs, mode).not.toHaveBeenCalled();
      expect(sso, mode).not.toHaveBeenCalled();
      expect(previewMocks.inspectPreviewEntry, mode).not.toHaveBeenCalled();
      expect(previewMocks.issuePreviewSession, mode).not.toHaveBeenCalled();
      expect(previewMocks.verifyPreviewSession, mode).not.toHaveBeenCalled();
    }
    for (const mode of ['inspect', 'issue'] as const) {
      responder = previewResponder({
        ticket: previewTicketRow({
          orgId: ORG,
          connection: 'conn_ticket',
          status: 'consumed',
        }),
      });
      const connectedBefore = connectedIds.length;
      const response = await handlePreviewSessionRequest(
        previewRequest(mode),
        previewDeps(orgs, sso, context)
      );
      expect(response.status, `${mode} consumed`).toBe(403);
      await expect(response.json()).resolves.toEqual({ error: 'access_denied' });
      expect(connectedIds.length, `${mode} consumed`).toBe(connectedBefore + 1);
      const id = connectedIds[connectedBefore]!;
      expect(endedClients.has(id), `${mode} consumed`).toBe(true);
      expect(activeClients.size, `${mode} consumed`).toBe(0);
      expect(orgs, `${mode} consumed`).not.toHaveBeenCalled();
      expect(sso, `${mode} consumed`).not.toHaveBeenCalled();
      expect(previewMocks.inspectPreviewEntry, `${mode} consumed`).not.toHaveBeenCalled();
      expect(previewMocks.issuePreviewSession, `${mode} consumed`).not.toHaveBeenCalled();
      expect(previewMocks.verifyPreviewSession, `${mode} consumed`).not.toHaveBeenCalled();
    }
  });
});
