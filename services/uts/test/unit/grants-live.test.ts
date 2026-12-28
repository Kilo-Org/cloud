import { createServer, type Socket } from 'node:net';
import { UTS_GRANTS_LIVE_PATH, type GrantPair } from '@kilocode/uts-contracts';
import type * as PgModule from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as DbClientModule from '../../src/db/client';
import { IdentityStoreError, type UtsDb, type WaitUntil } from '../../src/db/client';
import {
  GRANTS_LIVE_DEADLINE_MS,
  MAX_GRANTS_LIVE_BODY_BYTES,
  type GrantsLiveDeps,
  type GrantsLiveState,
  handleGrantsLiveRequest,
  identityStoreGrantsLive,
  readGrantsLive,
} from '../../src/grants/live';
import type { ServiceTokenVerifier } from '../../src/subjects/service-tokens';

type GrantsLiveStoreOptions = {
  connectionTimeoutMillis?: number;
  connectDeadlineMillis?: number;
  operationDeadlineMillis?: number;
};

type FakePgClient = {
  readonly config: Record<string, unknown>;
  ended: boolean;
  on(): void;
  connect(): Promise<void>;
  end(): Promise<void>;
  query(input: unknown, values?: unknown): Promise<unknown>;
};

const pgMock = vi.hoisted(() => {
  const clients: FakePgClient[] = [];
  const state = {
    useFakeClient: true,
    connect: async (_client: FakePgClient): Promise<void> => undefined,
    end: async (_client: FakePgClient): Promise<void> => undefined,
    query: async (_client: FakePgClient, _input: unknown, _values?: unknown): Promise<unknown> => ({
      command: 'SELECT',
      rowCount: 0,
      rows: [],
    }),
  };
  return {
    clients,
    state,
    reset() {
      clients.length = 0;
      state.useFakeClient = true;
      state.connect = async () => undefined;
      state.end = async () => undefined;
      state.query = async () => ({ command: 'SELECT', rowCount: 0, rows: [] });
    },
  };
});

const identityStoreMock = vi.hoisted(() => ({
  calls: [] as Array<GrantsLiveStoreOptions | undefined>,
}));

vi.mock('pg', async importOriginal => {
  const actual = await importOriginal<typeof PgModule>();
  const RealClient = actual.default.Client;
  class FakeClient implements FakePgClient {
    readonly config: Record<string, unknown>;
    ended = false;
    constructor(config: Record<string, unknown>) {
      this.config = config;
      pgMock.clients.push(this);
    }
    on(): void {}
    connect(): Promise<void> {
      return pgMock.state.connect(this);
    }
    end(): Promise<void> {
      this.ended = true;
      return pgMock.state.end(this);
    }
    query(input: unknown, values?: unknown): Promise<unknown> {
      return pgMock.state.query(this, input, values);
    }
  }
  class RoutedClient {
    constructor(config: Record<string, unknown>) {
      if (pgMock.state.useFakeClient) {
        return new FakeClient(config) as unknown as RoutedClient;
      }
      return new RealClient(config as never) as unknown as RoutedClient;
    }
  }
  return {
    ...actual,
    default: { ...actual.default, Client: RoutedClient },
    Client: RoutedClient,
  };
});

vi.mock('../../src/db/client', async importOriginal => {
  const actual = await importOriginal<typeof DbClientModule>();
  return {
    ...actual,
    withIdentityStore: function withIdentityStore<Result>(
      connectionString: string,
      context: DbClientModule.WaitUntil,
      work: (store: DbClientModule.IdentityStore) => Promise<Result>,
      options?: GrantsLiveStoreOptions
    ) {
      identityStoreMock.calls.push(options);
      return actual.withIdentityStore(connectionString, context, work, options);
    },
  };
});

/**
 * `POST /internal/grants/live` over a stub STS check and a stub read: who may ask, the exact-pairs
 * answer, the bound, and the fail-closed answers while the store is unbound or down. test/db runs
 * the statement itself.
 */

const ISSUER = 'http://localhost:8800';
// RFC 4122 example/test UUIDs; both include hex letters so case preservation is exercised.
const SID = '123e4567-e89b-12d3-a456-426614174000';
const OTHER_SID = '123e4567-e89b-12d3-a456-426614174001';

/** Uppercases only the first hex letter so both cases are present. */
function mixedCase(uuid: string): string {
  return uuid.replace(/[a-f]/, char => char.toUpperCase());
}

/** The bearer a test sends: `<workload> <scope>`; the stub check reads it back. */
const tokens: ServiceTokenVerifier = async (authorization, scope) => {
  if (authorization === null) return { status: 'missing' };
  const [workload, granted] = authorization.replace(/^Bearer /, '').split(' ');
  if (granted === undefined) return { status: 'invalid' };
  if (granted !== scope) return { status: 'insufficient_scope' };
  return { status: 'verified', workload };
};

function post(body: unknown, workload = 'notifications', method = 'POST'): Request {
  return new Request(`${ISSUER}${UTS_GRANTS_LIVE_PATH}`, {
    method,
    headers: { Authorization: `Bearer ${workload} uts:grants.live.read` },
    body: method === 'POST' ? JSON.stringify(body) : undefined,
  });
}

async function call(request: Request, deps: GrantsLiveDeps): Promise<Response> {
  const response = await handleGrantsLiveRequest(request, new URL(request.url).pathname, deps);
  if (response === null) throw new Error('not the grant liveness route');
  return response;
}

const GRANTS_LIVE_STORE_OPTIONS = {
  connectionTimeoutMillis: 1_000,
  connectDeadlineMillis: 1_000,
  operationDeadlineMillis: GRANTS_LIVE_DEADLINE_MS,
};

function waitUntilCollector(): { context: WaitUntil; promises: Promise<unknown>[] } {
  const promises: Promise<unknown>[] = [];
  return {
    context: {
      waitUntil: promise => {
        promises.push(promise);
      },
    },
    promises,
  };
}

async function within<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} exceeded ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function rejectionWithin(
  promise: Promise<unknown>,
  label: string,
  timeoutMs = GRANTS_LIVE_DEADLINE_MS + 1_000
): Promise<unknown> {
  try {
    await within(promise, timeoutMs, label);
  } catch (error) {
    return error;
  }
  throw new Error(`${label}: expected a rejection`);
}

function storeError(failure: 'retryable' | 'permanent') {
  return new IdentityStoreError(failure, {
    sqlState: failure === 'retryable' ? '08006' : '42501',
    constraint: undefined,
    table: undefined,
    systemCode: undefined,
  });
}

const PAIRS: GrantPair[] = [
  { user_id: 'user-a', sid: SID },
  { user_id: 'user-b', sid: OTHER_SID },
];

type GrantsLiveRow = {
  user_id: string;
  sid: string;
  accountActive: boolean;
  accountHeld: boolean;
};

function grantsDb(rows: GrantsLiveRow[]): UtsDb {
  const builder = {
    from: () => builder,
    innerJoin: () => builder,
    where: () => builder,
    then<Result = unknown>(
      onFulfilled?: (value: unknown) => Result,
      onRejected?: (reason: unknown) => unknown
    ) {
      return Promise.resolve(rows).then(onFulfilled, onRejected);
    },
  };
  return { selectDistinct: () => builder } as unknown as UtsDb;
}

type WireRow = {
  user_id: string;
  sid: string;
  accountActive: boolean;
  accountHeld: boolean;
};

type WireFault =
  | { kind: 'blackhole-connect' }
  | { kind: 'delay-startup-stall-query'; startupDelayMs: number }
  | { kind: 'healthy'; rows?: readonly WireRow[] };

type WireServer = {
  readonly url: string;
  setFault(fault: WireFault): void;
  acceptedSockets(): number;
  activeSockets(): number;
  waitForIdle(timeoutMs?: number): Promise<void>;
  close(): Promise<void>;
};

const wireServers: WireServer[] = [];

function pgMessage(type: string, payload: Buffer): Buffer {
  const header = Buffer.alloc(5);
  header[0] = type.charCodeAt(0);
  header.writeInt32BE(payload.length + 4, 1);
  return Buffer.concat([header, payload]);
}

const PG_AUTH_OK = pgMessage('R', Buffer.alloc(4));
const PG_READY = pgMessage('Z', Buffer.from('I'));
const PG_PARSE_COMPLETE = pgMessage('1', Buffer.alloc(0));
const PG_BIND_COMPLETE = pgMessage('2', Buffer.alloc(0));
const PG_CLOSE_COMPLETE = pgMessage('3', Buffer.alloc(0));

function pgRowDescription(): Buffer {
  const fields = [
    { name: 'user_id', oid: 25 },
    { name: 'sid', oid: 25 },
    { name: 'accountActive', oid: 16 },
    { name: 'accountHeld', oid: 16 },
  ];
  const count = Buffer.alloc(2);
  count.writeInt16BE(fields.length, 0);
  const encoded = fields.map(field => {
    const descriptor = Buffer.alloc(18);
    descriptor.writeInt32BE(0, 0);
    descriptor.writeInt16BE(0, 4);
    descriptor.writeInt32BE(field.oid, 6);
    descriptor.writeInt16BE(field.oid === 16 ? 1 : -1, 10);
    descriptor.writeInt32BE(-1, 12);
    descriptor.writeInt16BE(0, 16);
    return Buffer.concat([Buffer.from(`${field.name}\0`), descriptor]);
  });
  return pgMessage('T', Buffer.concat([count, ...encoded]));
}

function pgDataRow(row: WireRow): Buffer {
  const values = [row.user_id, row.sid, row.accountActive ? 't' : 'f', row.accountHeld ? 't' : 'f'];
  const count = Buffer.alloc(2);
  count.writeInt16BE(values.length, 0);
  const encoded = values.map(value => {
    const data = Buffer.from(value);
    const length = Buffer.alloc(4);
    length.writeInt32BE(data.length, 0);
    return Buffer.concat([length, data]);
  });
  return pgMessage('D', Buffer.concat([count, ...encoded]));
}

function pgCommandComplete(tag: string): Buffer {
  return pgMessage('C', Buffer.from(`${tag}\0`));
}

function pgParameterDescription(count: number): Buffer {
  const encoded = Buffer.alloc(2 + count * 4);
  encoded.writeInt16BE(count, 0);
  for (let index = 0; index < count; index += 1) {
    encoded.writeInt32BE(25, 2 + index * 4);
  }
  return pgMessage('t', encoded);
}

/**
 * A deterministic local PostgreSQL wire-protocol stub. Each connection snapshots the injected
 * fault, so tests can stall a connect or query, observe socket teardown, then switch to healthy
 * answers for a clean retry.
 */
async function createWireServer(initial: WireFault): Promise<WireServer> {
  const active = new Set<Socket>();
  let accepted = 0;
  let fault: WireFault = initial;
  const server = createServer({ allowHalfOpen: false }, socket => {
    accepted += 1;
    active.add(socket);
    const connectionFault = fault;
    let buffer = Buffer.alloc(0);
    let startupDone = false;
    let stallQueries = false;
    let parameterCount = 0;
    let startupTimer: ReturnType<typeof setTimeout> | undefined;

    const send = (data: Buffer | string): void => {
      if (!socket.destroyed && socket.writable) socket.write(data);
    };
    socket.on('close', () => {
      if (startupTimer !== undefined) clearTimeout(startupTimer);
      active.delete(socket);
    });
    socket.on('error', () => undefined);

    const handleMessage = (type: string, body: Buffer): void => {
      switch (type) {
        case 'P': {
          const nameEnd = body.indexOf(0);
          if (nameEnd !== -1) {
            const queryEnd = body.indexOf(0, nameEnd + 1);
            if (queryEnd !== -1 && queryEnd + 3 <= body.length) {
              parameterCount = body.readInt16BE(queryEnd + 1);
            }
          }
          send(PG_PARSE_COMPLETE);
          break;
        }
        case 'B':
          send(PG_BIND_COMPLETE);
          break;
        case 'D':
          if (body.length > 0 && body[0] === 'S'.charCodeAt(0)) {
            send(pgParameterDescription(parameterCount));
          }
          send(pgRowDescription());
          break;
        case 'E': {
          const rows = connectionFault.kind === 'healthy' ? (connectionFault.rows ?? []) : [];
          send(Buffer.concat([...rows.map(pgDataRow), pgCommandComplete(`SELECT ${rows.length}`)]));
          break;
        }
        case 'S':
          send(PG_READY);
          break;
        case 'C':
          send(PG_CLOSE_COMPLETE);
          break;
        case 'H':
          break;
        case 'X':
          socket.end();
          break;
        case 'Q': {
          const rows = connectionFault.kind === 'healthy' ? (connectionFault.rows ?? []) : [];
          send(
            Buffer.concat([
              pgRowDescription(),
              ...rows.map(pgDataRow),
              pgCommandComplete(`SELECT ${rows.length}`),
              PG_READY,
            ])
          );
          break;
        }
        default:
          break;
      }
    };

    socket.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      if (!startupDone) {
        while (buffer.length >= 4) {
          const length = buffer.readInt32BE(0);
          if (length < 8 || buffer.length < length) break;
          const code = buffer.readInt32BE(4);
          buffer = buffer.subarray(length);
          if (code === 80877103 || code === 80877104) {
            send('N');
            continue;
          }
          startupDone = true;
          if (connectionFault.kind === 'blackhole-connect') {
            buffer = Buffer.alloc(0);
            return;
          }
          if (connectionFault.kind === 'delay-startup-stall-query') {
            const startupDelayMs = connectionFault.startupDelayMs;
            stallQueries = true;
            startupTimer = setTimeout(() => {
              send(Buffer.concat([PG_AUTH_OK, PG_READY]));
            }, startupDelayMs);
            break;
          }
          send(Buffer.concat([PG_AUTH_OK, PG_READY]));
          break;
        }
      }
      if (!startupDone || stallQueries || connectionFault.kind === 'blackhole-connect') {
        if (stallQueries || connectionFault.kind === 'blackhole-connect') buffer = Buffer.alloc(0);
        return;
      }
      while (buffer.length >= 5) {
        const type = String.fromCharCode(buffer[0]!);
        const length = buffer.readInt32BE(1);
        if (length < 4 || buffer.length < 1 + length) break;
        const body = buffer.subarray(5, 1 + length);
        buffer = buffer.subarray(1 + length);
        handleMessage(type, body);
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('expected a TCP port');

  const handle: WireServer = {
    url: `postgres://uts_app_a:unused@127.0.0.1:${address.port}/uts`,
    setFault: next => {
      fault = next;
    },
    acceptedSockets: () => accepted,
    activeSockets: () => active.size,
    waitForIdle: async (timeoutMs = 1_000) => {
      const deadline = Date.now() + timeoutMs;
      while (active.size > 0) {
        if (Date.now() > deadline) {
          throw new Error(`expected PostgreSQL sockets to close, ${active.size} still open`);
        }
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    },
    close: async () => {
      for (const socket of active) socket.destroy();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
  wireServers.push(handle);
  return handle;
}

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(wireServers.splice(0).map(server => server.close()));
  pgMock.reset();
  identityStoreMock.calls.length = 0;
});

describe('POST /internal/grants/live', () => {
  it('rejects a valid JSON body over the contract-derived cap before the liveness read', async () => {
    const request = new Request(post({ pairs: PAIRS }), {
      body: JSON.stringify({ pairs: PAIRS }) + ' '.repeat(MAX_GRANTS_LIVE_BODY_BYTES),
    });
    const read = vi.fn(async () => ({ live: [], held: [] }));
    const response = await call(request, { serviceTokens: tokens, read });
    expect(response.status).toBe(400);
    expect(read).not.toHaveBeenCalled();
  });
  it('projects matched rows back to every exact asked sid casing without duplicates', async () => {
    const upper = SID.toUpperCase();
    const mixed = mixedCase(SID);
    const otherUpper = OTHER_SID.toUpperCase();
    const otherMixed = mixedCase(OTHER_SID);
    const db = grantsDb([
      { user_id: 'user-a', sid: SID, accountActive: true, accountHeld: false },
      { user_id: 'user-b', sid: OTHER_SID, accountActive: false, accountHeld: true },
    ]);

    const answer = await readGrantsLive(db, [
      { user_id: 'user-a', sid: upper },
      { user_id: 'user-a', sid: mixed },
      { user_id: 'user-a', sid: upper },
      { user_id: 'user-b', sid: otherUpper },
      { user_id: 'user-b', sid: otherMixed },
      { user_id: 'user-b', sid: otherUpper },
    ]);

    expect(answer).toEqual({
      live: [
        { user_id: 'user-a', sid: upper },
        { user_id: 'user-a', sid: mixed },
      ],
      held: [
        { user_id: 'user-b', sid: otherUpper },
        { user_id: 'user-b', sid: otherMixed },
      ],
    });
    const returned = [...answer.live, ...answer.held];
    expect(new Set(returned).size).toBe(returned.length);
  });

  it('keeps user_id matching case-sensitive when projecting rows back', async () => {
    const db = grantsDb([{ user_id: 'user-a', sid: SID, accountActive: true, accountHeld: false }]);
    expect(await readGrantsLive(db, [{ user_id: 'USER-A', sid: SID.toUpperCase() }])).toEqual({
      live: [],
      held: [],
    });
  });

  it('answers exact asked sid casing through POST /internal/grants/live', async () => {
    const upper = SID.toUpperCase();
    const otherMixed = mixedCase(OTHER_SID);
    const db = grantsDb([
      { user_id: 'user-a', sid: SID, accountActive: true, accountHeld: false },
      { user_id: 'user-b', sid: OTHER_SID, accountActive: false, accountHeld: true },
    ]);
    const pairs: GrantPair[] = [
      { user_id: 'user-a', sid: upper },
      { user_id: 'user-b', sid: otherMixed },
    ];
    const response = await call(post({ pairs, held: true }), {
      serviceTokens: tokens,
      read: asked => readGrantsLive(db, asked),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      live: [{ user_id: 'user-a', sid: upper }],
      held: [{ user_id: 'user-b', sid: otherMixed }],
    });
  });

  it('answers a maximum 200-pair batch with multi-byte subjects', async () => {
    // 255 characters per subject (the contract max), each a 3-byte UTF-8 character, so the
    // body is well over the old 64 KiB cap while still a valid maximum batch.
    const pairs: GrantPair[] = Array.from({ length: 200 }, (_, index) => ({
      user_id: '€'.repeat(254) + String(index % 10),
      sid: SID,
    }));
    const read = vi.fn(async (asked: readonly GrantPair[]) => ({ live: [...asked], held: [] }));
    const response = await call(post({ pairs }), { serviceTokens: tokens, read });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ live: pairs });
    expect(read).toHaveBeenCalledWith(pairs);
  });
  it('answers a maximum 200-pair batch with fully escaped subjects', async () => {
    const subject = '€'.repeat(255);
    const pairs = Array.from({ length: 200 }, () => ({ user_id: subject, sid: SID }));
    const request = new Request(post(null), {
      body: JSON.stringify({ pairs }).replaceAll('€', '\\u20ac'),
    });
    const read = vi.fn(async (asked: readonly GrantPair[]) => ({ live: [...asked], held: [] }));
    const response = await call(request, { serviceTokens: tokens, read });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ live: pairs });
    expect(read).toHaveBeenCalledWith(pairs);
  });

  it('answers the live subset for notifications and the web app', async () => {
    const read = vi.fn(async (pairs: readonly GrantPair[]) => ({
      live: [pairs[0]!],
      held: [],
    }));
    for (const workload of ['notifications', 'web']) {
      const response = await call(post({ pairs: PAIRS }, workload), {
        serviceTokens: tokens,
        read,
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ live: [PAIRS[0]] });
    }
    expect(read).toHaveBeenCalledWith(PAIRS);
  });

  it('separates held grants for a caller that asks, and keeps them live for the web app', async () => {
    const read = vi.fn(async (pairs: readonly GrantPair[]) => ({
      live: [pairs[0]!],
      held: [pairs[1]!],
    }));
    const asked = await call(post({ pairs: PAIRS, held: true }), {
      serviceTokens: tokens,
      read,
    });
    expect(asked.status).toBe(200);
    expect(await asked.json()).toEqual({ live: [PAIRS[0]], held: [PAIRS[1]] });
    expect(read).toHaveBeenLastCalledWith(PAIRS);
    // The web app did not ask, and a hold clears on its own: a masked grant stays live for it so
    // registration ownership never changes hands during the hold.
    const web = await call(post({ pairs: PAIRS }, 'web'), { serviceTokens: tokens, read });
    expect(web.status).toBe(200);
    expect(await web.json()).toEqual({ live: [PAIRS[0], PAIRS[1]] });
  });

  it('answers a retryable 503 rather than a held grant to an earlier notifications caller', async () => {
    const heldRead = vi.fn(async (pairs: readonly GrantPair[]) => ({
      live: [pairs[0]!],
      held: [pairs[1]!],
    }));
    // An earlier notifications release sends no `held` and delivers every pair in `live`, so a
    // masked grant handed to it would push content during a prepared hold. The batch is retried
    // instead, and nothing is retired.
    const held = await call(post({ pairs: PAIRS }), { serviceTokens: tokens, read: heldRead });
    expect(held.status).toBe(503);
    expect(held.headers.get('Retry-After')).toBe('2');
    expect(await held.json()).toEqual({ error: 'temporarily_unavailable' });
    // No masked grant in the batch: the same caller answers the live subset, as before.
    const plainRead = vi.fn(async (pairs: readonly GrantPair[]) => ({
      live: [pairs[0]!],
      held: [],
    }));
    const plain = await call(post({ pairs: PAIRS }), { serviceTokens: tokens, read: plainRead });
    expect(plain.status).toBe(200);
    expect(await plain.json()).toEqual({ live: [PAIRS[0]] });
  });

  it('refuses another workload, another scope and no credential before any read', async () => {
    const read = vi.fn(async () => ({ live: [], held: [] }));
    expect(
      (await call(post({ pairs: PAIRS }, 'cloud-agent'), { serviceTokens: tokens, read })).status
    ).toBe(403);
    const other = new Request(`${ISSUER}${UTS_GRANTS_LIVE_PATH}`, {
      method: 'POST',
      headers: { Authorization: 'Bearer notifications uts:accounts.read' },
      body: JSON.stringify({ pairs: PAIRS }),
    });
    expect((await call(other, { serviceTokens: tokens, read })).status).toBe(403);
    const anonymous = new Request(`${ISSUER}${UTS_GRANTS_LIVE_PATH}`, {
      method: 'POST',
      body: JSON.stringify({ pairs: PAIRS }),
    });
    expect((await call(anonymous, { serviceTokens: tokens, read })).status).toBe(401);
    expect(read).not.toHaveBeenCalled();
  });

  it('refuses an empty, oversized, malformed or listing request', async () => {
    const read = vi.fn(async () => ({ live: [], held: [] }));
    const many = Array.from({ length: 201 }, () => ({ user_id: 'user-a', sid: SID }));
    for (const body of [
      { pairs: [] },
      { pairs: many },
      { pairs: [{ user_id: 'user-a', sid: 'not-a-uuid' }] },
      { pairs: [{ user_id: 'user-a' }] },
      { user_id: 'user-a' },
      { pairs: PAIRS, extra: true },
      { pairs: PAIRS, held: 'yes' },
    ]) {
      expect((await call(post(body), { serviceTokens: tokens, read })).status).toBe(400);
    }
    expect(read).not.toHaveBeenCalled();
  });

  it('fails closed while the store is unbound or down, never answering no live grant', async () => {
    expect((await call(post({ pairs: PAIRS }), { serviceTokens: tokens, read: null })).status).toBe(
      503
    );
    const down = await call(post({ pairs: PAIRS }), {
      serviceTokens: tokens,
      read: async () => {
        throw storeError('retryable');
      },
    });
    expect(down.status).toBe(503);
    expect(down.headers.get('Retry-After')).toBe('2');
    const broken = await call(post({ pairs: PAIRS }), {
      serviceTokens: tokens,
      read: async () => {
        throw storeError('permanent');
      },
    });
    expect(broken.status).toBe(500);
  });

  it('answers 503 with Retry-After by its deadline when the read never settles', async () => {
    const started = Date.now();
    const stalled = await call(post({ pairs: PAIRS }), {
      serviceTokens: tokens,
      read: () => new Promise<never>(() => undefined),
    });
    expect(stalled.status).toBe(503);
    expect(stalled.headers.get('Retry-After')).toBe('2');
    expect(Date.now() - started).toBeLessThan(GRANTS_LIVE_DEADLINE_MS + 1000);
  });

  it('leaves another path alone and takes POST only', async () => {
    expect(
      await handleGrantsLiveRequest(post({}), '/internal/accounts/check', {
        serviceTokens: tokens,
        read: null,
      })
    ).toBeNull();
    expect(
      (await call(post(undefined, 'notifications', 'GET'), { serviceTokens: tokens, read: null }))
        .status
    ).toBe(405);
  });
});

describe('identityStoreGrantsLive deadline propagation', () => {
  beforeEach(() => {
    pgMock.state.useFakeClient = true;
  });

  it('bounds a stalled connect by the connect deadline and ends the client', async () => {
    vi.useFakeTimers();
    const { context, promises } = waitUntilCollector();
    pgMock.state.connect = () => new Promise<void>(() => undefined);
    const read = identityStoreGrantsLive('postgres://unused', context);
    const pending = read(PAIRS);
    let state: 'pending' | 'fulfilled' | 'rejected' = 'pending';
    let failure: unknown;
    void pending.then(
      () => {
        state = 'fulfilled';
      },
      error => {
        state = 'rejected';
        failure = error;
      }
    );

    await vi.advanceTimersByTimeAsync(999);
    expect(state).toBe('pending');
    expect(pgMock.clients).toHaveLength(1);
    expect(pgMock.clients[0]?.ended).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(state).toBe('rejected');
    expect(failure).toMatchObject({
      name: 'IdentityStoreError',
      failure: 'retryable',
      systemCode: 'ETIMEDOUT',
    });
    expect(identityStoreMock.calls).toEqual([GRANTS_LIVE_STORE_OPTIONS]);
    expect(pgMock.clients[0]?.config.connectionTimeoutMillis).toBe(1_000);
    await Promise.all(promises);
    expect(pgMock.clients[0]?.ended).toBe(true);
  });

  it('bounds connect plus a stalled query by the remaining route deadline', async () => {
    vi.useFakeTimers();
    const { context, promises } = waitUntilCollector();
    pgMock.state.connect = () =>
      new Promise<void>(resolve => {
        setTimeout(resolve, 60);
      });
    pgMock.state.query = () => new Promise(() => undefined);
    const read = identityStoreGrantsLive('postgres://unused', context);
    const pending = read(PAIRS);
    let state: 'pending' | 'fulfilled' | 'rejected' = 'pending';
    let failure: unknown;
    void pending.then(
      () => {
        state = 'fulfilled';
      },
      error => {
        state = 'rejected';
        failure = error;
      }
    );

    await vi.advanceTimersByTimeAsync(60);
    expect(pgMock.clients).toHaveLength(1);
    expect(pgMock.clients[0]?.ended).toBe(false);
    expect(state).toBe('pending');

    await vi.advanceTimersByTimeAsync(GRANTS_LIVE_DEADLINE_MS - 60 - 1);
    expect(state).toBe('pending');

    await vi.advanceTimersByTimeAsync(1);
    expect(state).toBe('rejected');
    expect(failure).toMatchObject({
      name: 'IdentityStoreError',
      failure: 'retryable',
      systemCode: 'ETIMEDOUT',
    });
    expect(identityStoreMock.calls).toEqual([GRANTS_LIVE_STORE_OPTIONS]);
    await Promise.all(promises);
    expect(pgMock.clients[0]?.ended).toBe(true);
  });

  it('keeps the remaining deadline for a query that answers within budget', async () => {
    vi.useFakeTimers();
    const { context, promises } = waitUntilCollector();
    pgMock.state.connect = () =>
      new Promise<void>(resolve => {
        setTimeout(resolve, 500);
      });
    pgMock.state.query = () =>
      new Promise(resolve => {
        setTimeout(() => resolve({ command: 'SELECT', rowCount: 0, rows: [] }), 900);
      });
    const read = identityStoreGrantsLive('postgres://unused', context);
    const responsePromise = call(post({ pairs: PAIRS }), { serviceTokens: tokens, read });
    let settled = false;
    void responsePromise.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      }
    );

    await vi.advanceTimersByTimeAsync(1_399);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    const response = await responsePromise;
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ live: [] });
    expect(identityStoreMock.calls).toEqual([GRANTS_LIVE_STORE_OPTIONS]);
    await Promise.all(promises);
    expect(pgMock.clients[0]?.ended).toBe(true);
  });
});

describe('identityStoreGrantsLive fault injection over a local PostgreSQL stub', () => {
  beforeEach(() => {
    pgMock.state.useFakeClient = false;
  });

  it('closes a blackholed connect at the connect deadline', async () => {
    const server = await createWireServer({ kind: 'blackhole-connect' });
    const { context, promises } = waitUntilCollector();
    const started = Date.now();
    const failure = await rejectionWithin(
      identityStoreGrantsLive(server.url, context)(PAIRS),
      'blackholed connect'
    );
    const elapsed = Date.now() - started;

    expect(failure).toMatchObject({
      name: 'IdentityStoreError',
      failure: 'retryable',
      systemCode: 'ETIMEDOUT',
    });
    expect(elapsed).toBeGreaterThanOrEqual(800);
    expect(elapsed).toBeLessThan(1_800);
    expect(identityStoreMock.calls).toEqual([GRANTS_LIVE_STORE_OPTIONS]);
    await Promise.all(promises);
    expect(promises).toHaveLength(1);
    await server.waitForIdle();
    expect(server.activeSockets()).toBe(0);
  });

  it('bounds delayed startup plus a stalled query by the route deadline and answers 503', async () => {
    const server = await createWireServer({
      kind: 'delay-startup-stall-query',
      startupDelayMs: 400,
    });
    const { context, promises } = waitUntilCollector();
    const read = identityStoreGrantsLive(server.url, context);
    let pending: Promise<GrantsLiveState> | undefined;
    const started = Date.now();
    const response = await call(post({ pairs: PAIRS }), {
      serviceTokens: tokens,
      read: pairs => {
        pending = read(pairs);
        return pending;
      },
    });

    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('2');
    expect(await response.json()).toEqual({ error: 'temporarily_unavailable' });
    const inFlight = pending;
    if (inFlight === undefined) throw new Error('expected the liveness read to start');
    const failure = await rejectionWithin(inFlight, 'delayed startup and stalled query', 1_500);
    const elapsed = Date.now() - started;

    expect(failure).toMatchObject({
      name: 'IdentityStoreError',
      failure: 'retryable',
      systemCode: 'ETIMEDOUT',
    });
    expect(elapsed).toBeGreaterThanOrEqual(GRANTS_LIVE_DEADLINE_MS - 100);
    expect(elapsed).toBeLessThan(GRANTS_LIVE_DEADLINE_MS + 800);
    expect(identityStoreMock.calls).toEqual([GRANTS_LIVE_STORE_OPTIONS]);
    await Promise.all(promises);
    expect(promises).toHaveLength(1);
    await server.waitForIdle();
    expect(server.activeSockets()).toBe(0);
    expect(server.acceptedSockets()).toBe(1);
  });

  it('tears down every socket in a concurrent stalled burst by the deadline', async () => {
    const server = await createWireServer({
      kind: 'delay-startup-stall-query',
      startupDelayMs: 200,
    });
    const { context, promises } = waitUntilCollector();
    const read = identityStoreGrantsLive(server.url, context);
    const started = Date.now();
    const failures = await Promise.all(
      Array.from({ length: 4 }, (_value, index) =>
        rejectionWithin(read(PAIRS), `stalled burst request ${index + 1}`)
      )
    );
    const elapsed = Date.now() - started;

    for (const failure of failures) {
      expect(failure).toMatchObject({
        name: 'IdentityStoreError',
        failure: 'retryable',
        systemCode: 'ETIMEDOUT',
      });
    }
    expect(elapsed).toBeGreaterThanOrEqual(GRANTS_LIVE_DEADLINE_MS - 100);
    expect(elapsed).toBeLessThan(GRANTS_LIVE_DEADLINE_MS + 1_000);
    expect(identityStoreMock.calls).toEqual(
      Array.from({ length: 4 }, () => GRANTS_LIVE_STORE_OPTIONS)
    );
    await Promise.all(promises);
    expect(promises).toHaveLength(4);
    expect(server.acceptedSockets()).toBe(4);
    await server.waitForIdle();
    expect(server.activeSockets()).toBe(0);
  });

  it('closes a timed-out socket and answers 200 when a retry succeeds', async () => {
    const server = await createWireServer({
      kind: 'delay-startup-stall-query',
      startupDelayMs: 200,
    });
    const { context, promises } = waitUntilCollector();
    const read = identityStoreGrantsLive(server.url, context);
    let pending: Promise<GrantsLiveState> | undefined;
    const faulted = await call(post({ pairs: PAIRS }), {
      serviceTokens: tokens,
      read: pairs => {
        pending = read(pairs);
        return pending;
      },
    });

    expect(faulted.status).toBe(503);
    expect(faulted.headers.get('Retry-After')).toBe('2');
    expect(await faulted.json()).toEqual({ error: 'temporarily_unavailable' });
    const inFlight = pending;
    if (inFlight === undefined) throw new Error('expected the liveness read to start');
    const failure = await rejectionWithin(inFlight, 'faulted read teardown', 1_500);
    expect(failure).toMatchObject({
      name: 'IdentityStoreError',
      failure: 'retryable',
      systemCode: 'ETIMEDOUT',
    });
    await Promise.all(promises);
    expect(promises).toHaveLength(1);
    await server.waitForIdle();
    expect(server.activeSockets()).toBe(0);

    const livePair = PAIRS[0]!;
    server.setFault({
      kind: 'healthy',
      rows: [
        {
          user_id: livePair.user_id,
          sid: livePair.sid,
          accountActive: true,
          accountHeld: false,
        },
      ],
    });
    const retry = waitUntilCollector();
    const recovered = await call(post({ pairs: PAIRS }), {
      serviceTokens: tokens,
      read: identityStoreGrantsLive(server.url, retry.context),
    });

    expect(recovered.status).toBe(200);
    expect(await recovered.json()).toEqual({ live: [livePair] });
    expect(identityStoreMock.calls).toEqual([GRANTS_LIVE_STORE_OPTIONS, GRANTS_LIVE_STORE_OPTIONS]);
    await Promise.all(retry.promises);
    expect(retry.promises).toHaveLength(1);
    await server.waitForIdle();
    expect(server.activeSockets()).toBe(0);
  });
});
