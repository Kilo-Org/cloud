import { STS_ISSUERS, STS_SESSION_INGEST_RPC_USER_DATA_EXPORT } from '@kilocode/sts-contracts';
import { SignJWT, calculateJwkThumbprint, exportJWK, generateKeyPair } from 'jose';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class DurableObject {},
  WorkerEntrypoint: class WorkerEntrypoint {
    env: unknown;
    ctx: ExecutionContext;
    constructor(ctx: ExecutionContext, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));

const serviceMocks = vi.hoisted(() => ({
  listCliSessionsV2Page: vi.fn(),
  listSessionClosedTurnsPage: vi.fn(),
  readSessionTranscriptsPage: vi.fn(),
}));

const dbMocks = vi.hoisted(() => ({
  getWorkerDb: vi.fn(),
}));

vi.mock('./services/user-data-export', () => serviceMocks);
vi.mock('@kilocode/db/client', () => ({ getWorkerDb: dbMocks.getWorkerDb }));

import { getTableName } from 'drizzle-orm';
import type * as UserDataExportService from './services/user-data-export';
import { UserDataExportRPC } from './user-data-export-rpc';

const actualService = await vi.importActual<typeof UserDataExportService>(
  './services/user-data-export'
);

const PARAMS = {
  subject: { type: 'user', kiloUserId: 'usr_owner' },
  cursor: null,
  limit: 25,
} as const;

const issuer = STS_ISSUERS.production;
const { audience, scope } = STS_SESSION_INGEST_RPC_USER_DATA_EXPORT;

describe('UserDataExportRPC STS admission', () => {
  let privateKey: CryptoKey;
  let kid: string;
  let jwks: { keys: Record<string, unknown>[] };

  beforeAll(async () => {
    const pair = await generateKeyPair('EdDSA', { extractable: true });
    privateKey = pair.privateKey;
    const exported = await exportJWK(pair.publicKey);
    kid = await calculateJwkThumbprint(exported);
    jwks = { keys: [{ ...exported, kid, alg: 'EdDSA', use: 'sig' }] };
  });

  beforeEach(() => {
    serviceMocks.listCliSessionsV2Page.mockReset();
    serviceMocks.listSessionClosedTurnsPage.mockReset();
    serviceMocks.readSessionTranscriptsPage.mockReset();
    dbMocks.getWorkerDb.mockReset();
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url === `${issuer}/.well-known/jwks.json`) return Response.json(jwks);
      throw new Error('Unexpected JWKS request');
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function token(
    overrides: Record<string, unknown> = {},
    signingKey = privateKey
  ): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({
      iss: issuer,
      aud: audience,
      sub: 'service:user-data-export',
      client_id: 'user-data-export',
      req: 'user-data-export',
      scope,
      env: 'production',
      iat: now,
      exp: now + 300,
      jti: crypto.randomUUID(),
      ...overrides,
    })
      .setProtectedHeader({ typ: 'at+jwt', kid, alg: 'EdDSA' })
      .sign(signingKey);
  }

  function rpc(caller = 'user-data-export') {
    return new UserDataExportRPC(
      { props: { caller }, waitUntil: () => undefined } as unknown as ExecutionContext,
      { STS_ENVIRONMENT: 'production', WORKER_ENV: 'production' } as never
    );
  }

  it('admits a valid user-data-export token and binding caller', async () => {
    serviceMocks.listCliSessionsV2Page.mockResolvedValue({ rows: [], nextCursor: null });

    await expect(rpc().listCliSessionsV2Page(PARAMS as never, await token())).resolves.toEqual({
      rows: [],
      nextCursor: null,
    });
    expect(serviceMocks.listCliSessionsV2Page).toHaveBeenCalledOnce();
  });

  const refusedTokenCases: ReadonlyArray<readonly [string, () => Promise<string | undefined>]> = [
    ['a missing token', async () => undefined],
    ['a wrong scope', async () => token({ scope: 'session-ingest:rpc.cloud-agent' })],
    ['a wrong workload', async () => token({ sub: 'service:web', client_id: 'web', req: 'web' })],
    [
      'an unrelated signing key',
      async () => token({}, (await generateKeyPair('EdDSA')).privateKey),
    ],
  ];
  it.each(refusedTokenCases)('refuses %s before any store read', async (_label, mint) => {
    await expect(rpc().listCliSessionsV2Page(PARAMS as never, await mint())).rejects.toThrow(
      'Session Ingest RPC caller refused'
    );
    expect(serviceMocks.listCliSessionsV2Page).not.toHaveBeenCalled();
  });

  it('refuses a binding caller other than user-data-export', async () => {
    await expect(
      rpc('cloud-agent-next').listCliSessionsV2Page(PARAMS as never, await token())
    ).rejects.toThrow('Session Ingest RPC caller refused');
    expect(serviceMocks.listCliSessionsV2Page).not.toHaveBeenCalled();
  });

  it('serves closed turns and transcripts through the same admitted caller', async () => {
    serviceMocks.listSessionClosedTurnsPage.mockResolvedValue({ rows: [], nextCursor: null });
    serviceMocks.readSessionTranscriptsPage.mockResolvedValue({ items: [], nextCursor: null });
    const auth = await token();

    await expect(rpc().listSessionClosedTurnsPage(PARAMS as never, auth)).resolves.toEqual({
      rows: [],
      nextCursor: null,
    });
    await expect(rpc().readSessionTranscriptsPage(PARAMS as never, auth)).resolves.toEqual({
      items: [],
      nextCursor: null,
    });
  });

  it('exposes only the three contracted RPC methods', () => {
    const methods = Object.getOwnPropertyNames(UserDataExportRPC.prototype)
      .filter(name => name !== 'constructor')
      .sort();

    expect(methods).toEqual([
      'listCliSessionsV2Page',
      'listSessionClosedTurnsPage',
      'readSessionTranscriptsPage',
    ]);
  });
});

type FakeRow = Record<string, unknown>;
type FakeConditionToken =
  | { type: 'column'; name: string }
  | { type: 'value'; value: unknown }
  | { type: 'symbol'; value: string };

type ColumnLike = { name: string; columnType: string };

function isColumn(value: unknown): value is ColumnLike {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof (value as { name?: unknown }).name === 'string' &&
    'columnType' in value
  );
}

function conditionTokens(node: unknown, tokens: FakeConditionToken[] = []): FakeConditionToken[] {
  if (node === null || typeof node !== 'object') return tokens;
  if (Array.isArray(node)) {
    for (const item of node) conditionTokens(item, tokens);
    return tokens;
  }
  if ('queryChunks' in node) {
    for (const chunk of (node as { queryChunks: unknown[] }).queryChunks) {
      conditionTokens(chunk, tokens);
    }
    return tokens;
  }
  if (isColumn(node)) {
    tokens.push({ type: 'column', name: node.name });
    return tokens;
  }
  if ('value' in node) {
    const value = (node as { value: unknown }).value;
    if (Array.isArray(value) && value.every(item => typeof item === 'string')) {
      const text = value.join('');
      for (const match of text.matchAll(/\(|\)|\band\b|\bor\b|=|>|</g)) {
        tokens.push({ type: 'symbol', value: match[0] as string });
      }
      const leftover = text.replace(/\(|\)|\band\b|\bor\b|=|>|</g, '').trim();
      if (leftover !== '') throw new Error(`Unsupported condition SQL: ${leftover}`);
      return tokens;
    }
    tokens.push({ type: 'value', value });
  }
  return tokens;
}

function evaluateCondition(condition: unknown, row: FakeRow): boolean {
  const tokens = conditionTokens(condition);
  let index = 0;
  const peek = () => tokens[index];
  const take = () => tokens[index++];
  const isSymbol = (token: FakeConditionToken | undefined, value: string) =>
    token?.type === 'symbol' && token.value === value;

  const valueOf = (token: FakeConditionToken | undefined): unknown => {
    if (!token) throw new Error('Missing SQL operand');
    if (token.type === 'column') return row[token.name] ?? null;
    if (token.type === 'value') return token.value;
    throw new Error(`Unexpected SQL operand: ${token.value}`);
  };

  const parseComparison = (): boolean => {
    const left = take();
    const operator = take();
    const right = take();
    if (operator?.type !== 'symbol' || !['=', '>', '<'].includes(operator.value)) {
      throw new Error('Expected comparison operator');
    }
    const l = valueOf(left);
    const r = valueOf(right);
    if (l === null || l === undefined || r === null || r === undefined) return false;
    if (operator.value === '=') return l === r;
    const comparable =
      typeof l === 'number' && typeof r === 'number'
        ? l - r
        : comparableString(l) < comparableString(r)
          ? -1
          : comparableString(l) > comparableString(r)
            ? 1
            : 0;
    return operator.value === '>' ? comparable > 0 : comparable < 0;
  };

  const parseOr = (): boolean => {
    let value = parseAnd();
    while (isSymbol(peek(), 'or')) {
      take();
      const right = parseAnd();
      value = value || right;
    }
    return value;
  };

  const parsePrimary = (): boolean => {
    if (isSymbol(peek(), '(')) {
      take();
      const value = parseOr();
      if (!isSymbol(take(), ')')) throw new Error('Unclosed SQL group');
      return value;
    }
    return parseComparison();
  };

  const parseAnd = (): boolean => {
    let value = parsePrimary();
    while (isSymbol(peek(), 'and')) {
      take();
      const right = parsePrimary();
      value = value && right;
    }
    return value;
  };

  const result = parseOr();
  if (index !== tokens.length) throw new Error('Unconsumed SQL condition tokens');
  return result;
}

function columnName(value: unknown): string | undefined {
  return isColumn(value) ? value.name : undefined;
}

function collectOrderColumns(node: unknown, columns: string[] = []): string[] {
  if (node === null || typeof node !== 'object') return columns;
  if (isColumn(node)) {
    columns.push(node.name);
    return columns;
  }
  if ('queryChunks' in node) {
    for (const chunk of (node as { queryChunks: unknown[] }).queryChunks) {
      collectOrderColumns(chunk, columns);
    }
  }
  return columns;
}

function comparableString(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return String(value);
  if (value === null || value === undefined) return '';
  return JSON.stringify(value);
}

function compareFakeValues(a: unknown, b: unknown): number {
  if (a === b) return 0;
  if (a === null || a === undefined) return -1;
  if (b === null || b === undefined) return 1;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return comparableString(a) < comparableString(b) ? -1 : 1;
}

function createFakeDb(tables: Record<string, FakeRow[]>) {
  return {
    select(selection: Record<string, unknown>) {
      let tableName = '';
      let whereCondition: unknown = null;
      let orderColumns: string[] = [];
      let limitValue: number | undefined;
      const resolve = () => {
        let rows = tables[tableName] ?? [];
        if (whereCondition !== null) {
          rows = rows.filter(row => evaluateCondition(whereCondition, row));
        }
        if (orderColumns.length > 0) {
          rows = [...rows].sort((a, b) => {
            for (const column of orderColumns) {
              const compared = compareFakeValues(a[column], b[column]);
              if (compared !== 0) return compared;
            }
            return 0;
          });
        }
        if (limitValue !== undefined) rows = rows.slice(0, limitValue);
        return rows.map(row => {
          const selected: FakeRow = {};
          for (const [key, value] of Object.entries(selection)) {
            selected[key] = row[columnName(value) ?? key];
          }
          return selected;
        });
      };
      const chain = {
        from(table: unknown) {
          tableName = getTableName(table as never);
          return chain;
        },
        where(condition: unknown) {
          whereCondition = condition;
          return chain;
        },
        orderBy(...args: unknown[]) {
          orderColumns = args.flatMap(arg => collectOrderColumns(arg));
          return chain;
        },
        limit(limit: number) {
          limitValue = limit;
          return Promise.resolve(resolve());
        },
      };
      return chain;
    },
  };
}

type FakeTranscriptItem = {
  id: number;
  itemId: string;
  itemType: string;
  itemData: string;
  ingestedAt: number | null;
};

function transcriptStub(items: FakeTranscriptItem[]) {
  return {
    exportTranscriptPage: vi.fn(
      async (cursor: { ingestedAt: number | null; id: number } | null, limit: number) => {
        const remaining = items.filter(item => {
          if (!cursor) return true;
          if (cursor.ingestedAt === null) {
            return item.ingestedAt === null ? item.id > cursor.id : true;
          }
          if (item.ingestedAt === null) return false;
          if (item.ingestedAt !== cursor.ingestedAt) return item.ingestedAt > cursor.ingestedAt;
          return item.id > cursor.id;
        });
        const page = remaining.slice(0, limit);
        const last = page.at(-1);
        return {
          items: page.map(({ itemId, itemType, itemData, ingestedAt }) => ({
            itemId,
            itemType,
            itemData,
            ingestedAt,
          })),
          nextCursor:
            remaining.length > page.length && last
              ? { ingestedAt: last.ingestedAt, id: last.id }
              : null,
        };
      }
    ),
  };
}

function fakeEnv(
  tables: Record<string, FakeRow[]>,
  stubs: Record<string, ReturnType<typeof transcriptStub>> = {}
) {
  dbMocks.getWorkerDb.mockReturnValue(createFakeDb(tables) as never);
  return {
    HYPERDRIVE: { connectionString: 'postgres://test' },
    SESSION_INGEST_DO: {
      getByName: vi.fn((name: string) => {
        const stub = stubs[name];
        if (!stub) throw new Error(`Unexpected Durable Object ${name}`);
        return stub;
      }),
    },
  } as never;
}

function cliSessionRow(
  sessionId: string,
  kiloUserId: string,
  organizationId: string | null,
  title = `Title ${sessionId}`
): FakeRow {
  return {
    session_id: sessionId,
    kilo_user_id: kiloUserId,
    organization_id: organizationId,
    version: 2,
    title,
  };
}

function closedTurnRow(
  kiloUserId: string,
  sessionId: string,
  turnMessageId: string,
  organizationId: string | null
): FakeRow {
  return {
    kilo_user_id: kiloUserId,
    session_id: sessionId,
    turn_message_id: turnMessageId,
    organization_id: organizationId,
    reason: 'completed',
  };
}

describe('session-ingest live export service', () => {
  const cliRows = [
    cliSessionRow('ses_1', 'user-a', 'org-1'),
    cliSessionRow('ses_1', 'user-b', 'org-1'),
    cliSessionRow('ses_2', 'user-a', 'org-1'),
    cliSessionRow('ses_3', 'user-a', null),
    cliSessionRow('ses_4', 'user-c', null),
  ];

  const closedTurnRows = [
    closedTurnRow('user-a', 'ses_1', 'msg_1', 'org-1'),
    closedTurnRow('user-b', 'ses_1', 'msg_1', 'org-1'),
    closedTurnRow('user-a', 'ses_1', 'msg_2', 'org-1'),
    closedTurnRow('user-a', 'ses_2', 'msg_1', 'org-1'),
    closedTurnRow('user-c', 'ses_4', 'msg_1', null),
  ];

  it('pages cli_sessions_v2 for a user without other owners or organizations', async () => {
    const env = fakeEnv({ cli_sessions_v2: cliRows });
    const seen: string[] = [];
    let cursor: { key: string[] } | null = null;

    do {
      const page = await actualService.listCliSessionsV2Page(env, {
        subject: { type: 'user', kiloUserId: 'user-a' },
        cursor,
        limit: 1,
      });
      seen.push(...page.rows.map(row => `${String(row.session_id)}:${String(row.kilo_user_id)}`));
      cursor = page.nextCursor;
    } while (cursor);

    expect(seen).toEqual(['ses_1:user-a', 'ses_2:user-a', 'ses_3:user-a']);
    expect(dbMocks.getWorkerDb).toHaveBeenCalledWith('postgres://test');
  });

  it('pages cli_sessions_v2 for an organization without personal rows or session-id skips', async () => {
    const env = fakeEnv({ cli_sessions_v2: cliRows });
    const seen: string[] = [];
    let cursor: { key: string[] } | null = null;

    do {
      const page = await actualService.listCliSessionsV2Page(env, {
        subject: { type: 'organization', organizationId: 'org-1' },
        cursor,
        limit: 1,
      });
      seen.push(...page.rows.map(row => `${String(row.session_id)}:${String(row.kilo_user_id)}`));
      cursor = page.nextCursor;
    } while (cursor);

    expect(seen).toEqual(['ses_1:user-a', 'ses_1:user-b', 'ses_2:user-a']);
  });

  it('pages closed turns on the full composite key for both subject kinds', async () => {
    const env = fakeEnv({ session_closed_turns: closedTurnRows });
    const collect = async (
      subject:
        | { type: 'user'; kiloUserId: string }
        | { type: 'organization'; organizationId: string }
    ) => {
      const seen: string[] = [];
      let cursor: { key: string[] } | null = null;
      do {
        const page = await actualService.listSessionClosedTurnsPage(env, {
          subject,
          cursor,
          limit: 1,
        });
        seen.push(
          ...page.rows.map(
            row =>
              `${String(row.kilo_user_id)}:${String(row.session_id)}:${String(row.turn_message_id)}`
          )
        );
        cursor = page.nextCursor;
      } while (cursor);
      return seen;
    };

    await expect(collect({ type: 'user', kiloUserId: 'user-a' })).resolves.toEqual([
      'user-a:ses_1:msg_1',
      'user-a:ses_1:msg_2',
      'user-a:ses_2:msg_1',
    ]);
    await expect(collect({ type: 'organization', organizationId: 'org-1' })).resolves.toEqual([
      'user-a:ses_1:msg_1',
      'user-a:ses_1:msg_2',
      'user-a:ses_2:msg_1',
      'user-b:ses_1:msg_1',
    ]);
  });

  it('pages transcripts across sessions with one database handle per page', async () => {
    const stubs = {
      'user-a/ses_1': transcriptStub([
        {
          id: 1,
          itemId: 'message/m1',
          itemType: 'message',
          itemData: '{"canary":"synthetic-transcript-canary-1"}',
          ingestedAt: 10,
        },
        {
          id: 2,
          itemId: 'message/m2',
          itemType: 'message',
          itemData: '{"canary":"synthetic-transcript-canary-2"}',
          ingestedAt: 11,
        },
        {
          id: 3,
          itemId: 'message/m3',
          itemType: 'message',
          itemData: '{"canary":"synthetic-transcript-canary-3"}',
          ingestedAt: 11,
        },
      ]),
      'user-b/ses_1': transcriptStub([
        {
          id: 1,
          itemId: 'message/b1',
          itemType: 'message',
          itemData: '{"canary":"synthetic-transcript-canary-b"}',
          ingestedAt: 20,
        },
      ]),
      'user-a/ses_2': transcriptStub([
        {
          id: 1,
          itemId: 'message/s2a',
          itemType: 'message',
          itemData: '{"canary":"synthetic-transcript-canary-s2a"}',
          ingestedAt: 12,
        },
        {
          id: 2,
          itemId: 'message/s2b',
          itemType: 'message',
          itemData: '{"canary":"synthetic-transcript-canary-s2b"}',
          ingestedAt: 13,
        },
      ]),
      'user-a/ses_3': transcriptStub([
        {
          id: 1,
          itemId: 'message/personal',
          itemType: 'message',
          itemData: '{"canary":"synthetic-transcript-personal"}',
          ingestedAt: 30,
        },
      ]),
    };
    const env = fakeEnv({ cli_sessions_v2: cliRows }, stubs);
    const seen: string[] = [];
    let cursor: { key: string[] } | null = null;
    let pages = 0;

    do {
      const page = await actualService.readSessionTranscriptsPage(env, {
        subject: { type: 'organization', organizationId: 'org-1' },
        cursor,
        limit: 2,
      });
      pages += 1;
      seen.push(
        ...page.items.map(
          item =>
            `${item.kiloUserId}:${item.sessionId}:${item.itemId}:${String(item.ingestedAt)}:${item.itemData}`
        )
      );
      cursor = page.nextCursor;
    } while (cursor);

    expect(pages).toBe(3);
    expect(seen).toEqual([
      'user-a:ses_1:message/m1:10:{"canary":"synthetic-transcript-canary-1"}',
      'user-a:ses_1:message/m2:11:{"canary":"synthetic-transcript-canary-2"}',
      'user-a:ses_1:message/m3:11:{"canary":"synthetic-transcript-canary-3"}',
      'user-b:ses_1:message/b1:20:{"canary":"synthetic-transcript-canary-b"}',
      'user-a:ses_2:message/s2a:12:{"canary":"synthetic-transcript-canary-s2a"}',
      'user-a:ses_2:message/s2b:13:{"canary":"synthetic-transcript-canary-s2b"}',
    ]);
    expect(dbMocks.getWorkerDb).toHaveBeenCalledTimes(3);
    const names = (
      env as { SESSION_INGEST_DO: { getByName: ReturnType<typeof vi.fn> } }
    ).SESSION_INGEST_DO.getByName.mock.calls.map(call => call[0]);
    expect(names).not.toContain('user-a/ses_3');
  });

  it('restarts the item cursor at the next session when a resumed session was deleted', async () => {
    const tables: Record<string, FakeRow[]> = {
      cli_sessions_v2: [
        cliSessionRow('ses_1', 'user-a', null),
        cliSessionRow('ses_2', 'user-a', null),
      ],
    };
    const firstSession = transcriptStub([
      {
        id: 1,
        itemId: 'message/m1',
        itemType: 'message',
        itemData: '{"canary":"synthetic-transcript-first-session"}',
        ingestedAt: 10,
      },
      {
        id: 2,
        itemId: 'message/m2',
        itemType: 'message',
        itemData: '{"canary":"synthetic-transcript-first-session-tail"}',
        ingestedAt: 20,
      },
    ]);
    const nextSession = transcriptStub([
      {
        id: 1,
        itemId: 'message/next',
        itemType: 'message',
        itemData: '{"canary":"synthetic-transcript-next-session"}',
        ingestedAt: 5,
      },
    ]);
    const env = fakeEnv(tables, {
      'user-a/ses_1': firstSession,
      'user-a/ses_2': nextSession,
    });

    const first = await actualService.readSessionTranscriptsPage(env, {
      subject: { type: 'user', kiloUserId: 'user-a' },
      cursor: null,
      limit: 1,
    });
    expect(first.items).toHaveLength(1);
    expect(first.nextCursor).toEqual({ key: ['ses_1', 'user-a', '10', '1'] });

    // The cursor's session is deleted before the export resumes.
    tables.cli_sessions_v2 = [cliSessionRow('ses_2', 'user-a', null)];

    const resumed = await actualService.readSessionTranscriptsPage(env, {
      subject: { type: 'user', kiloUserId: 'user-a' },
      cursor: first.nextCursor,
      limit: 2,
    });

    expect(nextSession.exportTranscriptPage).toHaveBeenCalledWith(null, 2);
    expect(resumed.items).toEqual([
      {
        kiloUserId: 'user-a',
        sessionId: 'ses_2',
        itemId: 'message/next',
        itemType: 'message',
        itemData: '{"canary":"synthetic-transcript-next-session"}',
        ingestedAt: 5,
      },
    ]);
    expect(resumed.nextCursor).toBeNull();
  });

  it.each([
    ['cli sessions', 1],
    ['cli sessions too many', 3],
  ] as const)('rejects malformed cli session cursors: %s', async (_label, arity) => {
    const env = fakeEnv({ cli_sessions_v2: cliRows });
    const cursor = { key: new Array<string>(arity).fill('value') };

    await expect(
      actualService.listCliSessionsV2Page(env, {
        subject: { type: 'user', kiloUserId: 'user-a' },
        cursor,
        limit: 1,
      })
    ).rejects.toThrow('Invalid export cursor');
  });

  it.each([
    ['closed turns', 2],
    ['closed turns too many', 4],
  ] as const)('rejects malformed closed-turn cursors: %s', async (_label, arity) => {
    const env = fakeEnv({ session_closed_turns: closedTurnRows });
    const cursor = { key: new Array<string>(arity).fill('value') };

    await expect(
      actualService.listSessionClosedTurnsPage(env, {
        subject: { type: 'organization', organizationId: 'org-1' },
        cursor,
        limit: 1,
      })
    ).rejects.toThrow('Invalid export cursor');
  });

  it.each([
    ['a short cursor', ['ses_1']],
    ['a five-key cursor', ['ses_1', 'user-a', '10', '1', 'extra']],
    ['a malformed item id', ['ses_1', 'user-a', '10', 'not-a-number']],
    ['a malformed ingested time', ['ses_1', 'user-a', 'not-a-number', '1']],
  ] as const)('rejects malformed transcript cursors: %s', async (_label, key) => {
    const env = fakeEnv({ cli_sessions_v2: cliRows });

    await expect(
      actualService.readSessionTranscriptsPage(env, {
        subject: { type: 'organization', organizationId: 'org-1' },
        cursor: { key: [...key] },
        limit: 1,
      })
    ).rejects.toThrow('Invalid export cursor');
  });
});
