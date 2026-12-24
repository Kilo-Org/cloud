import { createServer, type Server, type Socket } from 'node:net';

import {
  SESSION_SYNC_LIVE_AUDIENCE,
  sessionSyncRelayResource,
} from '@kilocode/worker-utils/cloud-agent-session-sync';
import { createUtsFixture } from '@kilocode/worker-uts-auth/testing';
import { SignJWT } from 'jose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { authorize, authorizeUtsAccount, exchange, type AuthEnv } from '../../src/auth';
import type { Env } from '../../src/env';
import { verifyLiveTicket, type LiveTicket } from '../../src/live/ticket';
import { readLocalSessionSyncPolicy } from '../../src/local-session-sync-policy';
import { liveOrganizationAccess } from '../../src/postgres';
import type { Principal } from '../../src/protocol';
import { stsBinding } from '../sts-fixture';

const NEXTAUTH_SECRET = 'query-timeout-nextauth-secret-0123456789';
const GRANT_SECRET = 'query-timeout-grant-secret-0123456789abcdef';
const USER_ID = 'oauth/query-timeout-user';
const PEPPER = 'synthetic-pepper';
const TEST_UUID = '00000000-0000-0000-0000-000000000000';
const ORG_ID = TEST_UUID;
const SESSION_ID = 'ses_query_timeout';
const SID = TEST_UUID;
const MEMBERSHIP_ID = TEST_UUID;
const OPAQUE_TICKET = 'A'.repeat(43);
const FIVE_YEARS = 157_680_000;
const OBSERVATION_MS = 4_000;

type FaultMode = 'healthy' | 'blackhole-query' | 'stall-handshake';
type StubColumn = { name: string; oid: number };
type StubResult = { columns: StubColumn[]; rows: (string | null)[][] };

const STARTUP_PROTOCOL_3_0 = 196_608;
const SSL_REQUEST_CODE = 80_877_103;
const TEXT_OID = 25;
const BOOLEAN_OID = 16;
const TIMESTAMPTZ_OID = 1184;
const UUID_OID = 2950;

class ObservationTimeoutError extends Error {
  constructor(label: string) {
    super(`${label} did not settle within ${OBSERVATION_MS}ms`);
    this.name = 'ObservationTimeoutError';
  }
}

function within<T>(label: string, promise: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new ObservationTimeoutError(label)), OBSERVATION_MS);
    void promise.then(
      value => {
        clearTimeout(timer);
        resolve(value);
      },
      error => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

function int16(value: number): Buffer {
  const buffer = Buffer.alloc(2);
  buffer.writeInt16BE(value);
  return buffer;
}

function int32(value: number): Buffer {
  const buffer = Buffer.alloc(4);
  buffer.writeInt32BE(value);
  return buffer;
}

function message(type: string, payload: Buffer = Buffer.alloc(0)): Buffer {
  const header = Buffer.alloc(5);
  header.write(type, 0, 1, 'ascii');
  header.writeInt32BE(payload.length + 4, 1);
  return Buffer.concat([header, payload]);
}

function cstring(value: string): Buffer {
  return Buffer.from(`${value}\0`, 'utf8');
}

function readCString(buffer: Buffer, offset: number): { value: string; next: number } | undefined {
  const end = buffer.indexOf(0, offset);
  if (end === -1) return undefined;
  return { value: buffer.subarray(offset, end).toString('utf8'), next: end + 1 };
}

function parseParseMessage(payload: Buffer): { text: string; paramCount: number } | undefined {
  const name = readCString(payload, 0);
  if (name === undefined) return undefined;
  const query = readCString(payload, name.next);
  if (query === undefined) return undefined;
  let paramCount = 0;
  if (query.next + 2 <= payload.length) paramCount = payload.readInt16BE(query.next);
  return { text: query.value, paramCount };
}

function typeSize(oid: number): number {
  if (oid === BOOLEAN_OID) return 1;
  if (oid === TIMESTAMPTZ_OID) return 8;
  if (oid === UUID_OID) return 16;
  return -1;
}

function rowDescription(columns: StubColumn[]): Buffer {
  const parts: Buffer[] = [int16(columns.length)];
  for (const column of columns) {
    parts.push(
      cstring(column.name),
      int32(0),
      int16(0),
      int32(column.oid),
      int16(typeSize(column.oid)),
      int32(-1),
      int16(0)
    );
  }
  return message('T', Buffer.concat(parts));
}

function dataRow(values: (string | null)[]): Buffer {
  const parts: Buffer[] = [int16(values.length)];
  for (const value of values) {
    if (value === null) {
      parts.push(int32(-1));
      continue;
    }
    const bytes = Buffer.from(value, 'utf8');
    parts.push(int32(bytes.length), bytes);
  }
  return message('D', Buffer.concat(parts));
}

function parameterDescription(count: number): Buffer {
  const parts: Buffer[] = [int16(count)];
  for (let index = 0; index < count; index += 1) parts.push(int32(0));
  return message('t', Buffer.concat(parts));
}

function commandComplete(tag: string): Buffer {
  return message('C', cstring(tag));
}

function readyForQuery(): Buffer {
  return message('Z', Buffer.from('I'));
}

function parameterStatus(name: string, value: string): Buffer {
  return message('S', Buffer.concat([cstring(name), cstring(value)]));
}

function startupResponse(): Buffer {
  return Buffer.concat([
    message('R', int32(0)),
    parameterStatus('server_version', '16.0'),
    parameterStatus('server_encoding', 'UTF8'),
    parameterStatus('client_encoding', 'UTF8'),
    parameterStatus('standard_conforming_strings', 'on'),
    parameterStatus('DateStyle', 'ISO, MDY'),
    parameterStatus('TimeZone', 'UTC'),
    message('K', Buffer.concat([int32(1), int32(1)])),
    readyForQuery(),
  ]);
}

/**
 * An isolated loopback PostgreSQL wire-protocol stub. It knows only the account, policy view and
 * membership queries this Worker runs, and can deterministically stall the startup handshake or
 * stop answering after startup so the tests exercise real pg timeouts without a database.
 */
class PostgresStub {
  private readonly server: Server;
  private readonly sockets = new Set<Socket>();
  private mode: FaultMode = 'healthy';

  constructor() {
    this.server = createServer(socket => this.handleConnection(socket));
  }

  async start(): Promise<string> {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => reject(error);
      this.server.once('error', onError);
      this.server.listen(0, '127.0.0.1', () => {
        this.server.off('error', onError);
        resolve();
      });
    });
    const address = this.server.address();
    if (address === null || typeof address === 'string') {
      throw new Error('The PostgreSQL stub did not bind a TCP port');
    }
    return `postgres://session_sync:synthetic@127.0.0.1:${address.port}/account?sslmode=disable`;
  }

  setMode(mode: FaultMode): void {
    this.mode = mode;
  }

  async stop(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    await new Promise<void>(resolve => this.server.close(() => resolve()));
  }

  private write(socket: Socket, data: Buffer): void {
    if (!socket.destroyed && socket.writable) socket.write(data);
  }

  private handleConnection(socket: Socket): void {
    this.sockets.add(socket);
    socket.on('close', () => this.sockets.delete(socket));
    socket.on('error', () => undefined);

    let buffer = Buffer.alloc(0);
    let started = false;
    let stalled = false;
    let blackholed = false;
    let queryText = '';
    let paramCount = 0;
    let result: StubResult | undefined;
    let described = false;
    let pending: Buffer[] = [];

    const flushPending = () => {
      if (pending.length === 0) return;
      this.write(socket, Buffer.concat(pending));
      pending = [];
    };

    socket.on('data', chunk => {
      if (stalled || blackholed) return;
      buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
      for (;;) {
        if (!started) {
          if (buffer.length < 4) return;
          const length = buffer.readInt32BE(0);
          if (length < 8 || length > 16_384) {
            socket.destroy();
            return;
          }
          if (buffer.length < length) return;
          const packet = buffer.subarray(0, length);
          buffer = buffer.subarray(length);
          const code = packet.readInt32BE(4);
          if (code === SSL_REQUEST_CODE) {
            this.write(socket, Buffer.from('N'));
            continue;
          }
          if (code !== STARTUP_PROTOCOL_3_0) {
            socket.destroy();
            return;
          }
          if (this.mode === 'stall-handshake') {
            stalled = true;
            return;
          }
          started = true;
          this.write(socket, startupResponse());
          continue;
        }

        if (buffer.length < 5) return;
        const type = String.fromCharCode(buffer[0] ?? 0);
        const length = buffer.readInt32BE(1);
        if (length < 4 || length > 1_000_000) {
          socket.destroy();
          return;
        }
        const total = length + 1;
        if (buffer.length < total) return;
        const payload = buffer.subarray(5, total);
        buffer = buffer.subarray(total);
        if (this.mode === 'blackhole-query') {
          blackholed = true;
          return;
        }

        switch (type) {
          case 'P': {
            const parsed = parseParseMessage(payload);
            if (parsed === undefined) {
              socket.destroy();
              return;
            }
            queryText = parsed.text;
            paramCount = parsed.paramCount;
            result = undefined;
            described = false;
            pending.push(message('1'));
            break;
          }
          case 'B':
            pending.push(message('2'));
            break;
          case 'D': {
            if (described) break;
            const kind = String.fromCharCode(payload[0] ?? 0);
            result ??= this.resultFor(queryText);
            if (kind === 'S') pending.push(parameterDescription(paramCount));
            pending.push(rowDescription(result.columns));
            described = true;
            break;
          }
          case 'E': {
            result ??= this.resultFor(queryText);
            if (!described) {
              pending.push(rowDescription(result.columns));
              described = true;
            }
            for (const row of result.rows) pending.push(dataRow(row));
            pending.push(commandComplete(`SELECT ${result.rows.length}`));
            break;
          }
          case 'H':
            flushPending();
            break;
          case 'S':
            pending.push(readyForQuery());
            flushPending();
            queryText = '';
            paramCount = 0;
            result = undefined;
            described = false;
            break;
          case 'C':
            pending.push(message('3'));
            break;
          case 'X':
            socket.end();
            return;
          case 'Q': {
            const simple = readCString(payload, 0);
            if (simple === undefined) {
              socket.destroy();
              return;
            }
            const queryResult = this.resultFor(simple.value);
            this.write(
              socket,
              Buffer.concat([
                rowDescription(queryResult.columns),
                ...queryResult.rows.map(dataRow),
                commandComplete(`SELECT ${queryResult.rows.length}`),
                readyForQuery(),
              ])
            );
            break;
          }
          default:
            break;
        }
      }
    });
  }

  private resultFor(sql: string): StubResult {
    if (sql.includes('api_token_pepper')) {
      const columns: StubColumn[] = [
        { name: 'api_token_pepper', oid: TEXT_OID },
        { name: 'blocked_reason', oid: TEXT_OID },
        { name: 'blocked_at', oid: TIMESTAMPTZ_OID },
        { name: 'deviceSessionActive', oid: BOOLEAN_OID },
        { name: 'organizationAccess', oid: BOOLEAN_OID },
      ];
      const row: (string | null)[] = [PEPPER, null, null, 'f', 't'];
      if (sql.includes('organization_local_session_sync_policy')) {
        columns.push({ name: 'localSessionSyncPolicy', oid: TEXT_OID });
        row.push('allow');
      }
      return { columns, rows: [row] };
    }
    if (sql.includes('organization_local_session_sync_policy')) {
      return {
        columns: [{ name: 'policy', oid: TEXT_OID }],
        rows: [['allow']],
      };
    }
    if (sql.includes('organization_memberships')) {
      return {
        columns: [{ name: 'id', oid: UUID_OID }],
        rows: [[MEMBERSHIP_ID]],
      };
    }
    throw new Error(`Unexpected SQL in local PostgreSQL stub: ${sql}`);
  }
}

let stub: PostgresStub;
let env: AuthEnv;
let utsToken: string;
let expectedTicket: LiveTicket;
let liveEnv: Env;

async function legacyCredential(): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    version: 3,
    kiloUserId: USER_ID,
    apiTokenPepper: PEPPER,
    env: 'development',
    deviceAuthRequestCode: 'SYNTH-0001',
    iat: now,
    exp: now + FIVE_YEARS,
  })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .sign(new TextEncoder().encode(NEXTAUTH_SECRET));
}

function exchangeRequest(token: string): Request {
  return new Request('https://session-sync.test/v1/auth/exchange', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ version: 1 }),
  });
}

function authorizeRequest(token: string, method = 'GET'): Request {
  return new Request('https://session-sync.test/v1/sessions/ses_query_timeout/batches', {
    method,
    headers: { Authorization: `Bearer ${token}` },
  });
}

async function policyRecheckGrant(): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    version: 1,
    iss: 'session-sync',
    aud: 'session-sync',
    env: 'development',
    sub: USER_ID,
    tenant: { type: 'organization', id: ORG_ID },
    localSessionSync: 'unavailable',
    iat: now,
    exp: now + 120,
  })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .sign(new TextEncoder().encode(GRANT_SECRET));
}

function ticketRedeemer(resource: string) {
  return {
    redeem: vi.fn(async () => ({
      status: 'redeemed',
      redemption: {
        sub: USER_ID,
        sid: SID,
        client_id: 'kilo-cli',
        purpose: 'stream',
        audience: SESSION_SYNC_LIVE_AUDIENCE,
        resource,
      },
    })),
  };
}

function expectedLiveTicket(): LiveTicket {
  const now = Math.floor(Date.now() / 1000);
  return {
    version: 1,
    aud: 'session-relay',
    env: 'development',
    tenant: { type: 'user', id: USER_ID },
    sessionID: SESSION_ID,
    userID: USER_ID,
    role: 'viewer',
    sid: SID,
    iat: now,
    exp: now + 120,
  };
}

function expectFulfilled<T>(result: PromiseSettledResult<T>, label: string): T {
  if (result.status === 'rejected') {
    throw new Error(`${label} failed: ${String(result.reason)}`);
  }
  return result.value;
}

function hasTimeoutCause(error: unknown): boolean {
  let current = error;
  for (let depth = 0; depth < 5 && current !== null && typeof current === 'object'; depth += 1) {
    if (current instanceof Error && /timeout/i.test(current.message)) return true;
    if ('code' in current && current.code === 'QUERY_TIMEOUT') return true;
    current = 'cause' in current ? current.cause : undefined;
  }
  return false;
}

function expectTimeoutRejection(result: PromiseSettledResult<unknown>, label: string): void {
  if (result.status !== 'rejected') {
    throw new Error(`${label} unexpectedly resolved`);
  }
  if (result.reason instanceof ObservationTimeoutError) {
    throw new Error(`${label} hung instead of timing out: ${result.reason.message}`);
  }
  if (!hasTimeoutCause(result.reason)) {
    throw new Error(`${label} did not reject with a query timeout: ${String(result.reason)}`);
  }
}

async function errorCode(response: Response) {
  const body: { error?: { code?: unknown } } = await response.json();
  return { status: response.status, code: body.error?.code };
}

function expectResponse(value: Response | Principal | undefined, label: string): Response {
  if (!(value instanceof Response)) {
    throw new Error(`${label} did not return an HTTP response`);
  }
  return value;
}

beforeAll(async () => {
  stub = new PostgresStub();
  const connectionString = await stub.start();
  const uts = await createUtsFixture();
  utsToken = await uts.mint({
    aud: 'session-sync',
    scope: 'session-sync:grants.exchange',
    sub: USER_ID,
  });
  env = {
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    STS: stsBinding({ NEXTAUTH_SECRET, SESSION_SYNC_SECRET: GRANT_SECRET }),
    HYPERDRIVE: { connectionString } as Hyperdrive,
    ENVIRONMENT: 'development',
    UTS_FEED: uts.feed,
  };
  const relayResource = await sessionSyncRelayResource('viewer', SESSION_ID);
  liveEnv = {
    ...env,
    UTS_TICKETS: ticketRedeemer(relayResource),
  } as unknown as Env;
  expectedTicket = expectedLiveTicket();
});

afterAll(async () => {
  if (!stub) return;
  await stub.stop();
});

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Session Sync PostgreSQL timeout fault injection', () => {
  it('bounds blackholed queries for every caller and recovers once the endpoint answers', async () => {
    const personal: Principal = { userID: USER_ID, tenant: { type: 'user', id: USER_ID } };
    const organization: Principal = {
      userID: USER_ID,
      tenant: { type: 'organization', id: ORG_ID },
    };
    const identity = { amr: undefined, interactive: false };
    const exchangeToken = await legacyCredential();
    const recheckToken = await policyRecheckGrant();

    stub.setMode('blackhole-query');
    const blackholed = await Promise.allSettled([
      within('exchange', exchange(exchangeRequest(exchangeToken), env)),
      within('authorize with a UTS token', authorize(authorizeRequest(utsToken), env)),
      within('authorizeUtsAccount', authorizeUtsAccount(env, personal, identity)),
      within(
        'authorizeUtsAccount local write',
        authorizeUtsAccount(env, organization, identity, true)
      ),
      within(
        'authorize live policy recheck',
        authorize(authorizeRequest(recheckToken, 'POST'), env, undefined, undefined, true)
      ),
      within('verifyLiveTicket', verifyLiveTicket(OPAQUE_TICKET, liveEnv, expectedTicket)),
      within('readLocalSessionSyncPolicy', readLocalSessionSyncPolicy(env, ORG_ID)),
      within(
        'liveOrganizationAccess',
        liveOrganizationAccess(env, { userID: USER_ID, organizationID: ORG_ID })
      ),
    ]);

    const [
      exchangeResult,
      utsAuthorizeResult,
      directAuthorizeResult,
      localWriteResult,
      policyRecheckResult,
      liveTicketResult,
      policyReadResult,
      liveOrganizationResult,
    ] = blackholed;

    expect(await errorCode(expectFulfilled(exchangeResult, 'exchange'))).toEqual({
      status: 503,
      code: 'auth_unavailable',
    });
    expect(
      await errorCode(
        expectResponse(
          expectFulfilled(utsAuthorizeResult, 'authorize with a UTS token'),
          'authorize with a UTS token'
        )
      )
    ).toEqual({ status: 503, code: 'auth_unavailable' });
    expect(
      await errorCode(
        expectResponse(
          expectFulfilled(directAuthorizeResult, 'authorizeUtsAccount'),
          'authorizeUtsAccount'
        )
      )
    ).toEqual({
      status: 503,
      code: 'auth_unavailable',
    });

    const localWriteResponse = expectResponse(
      expectFulfilled(localWriteResult, 'authorizeUtsAccount local write'),
      'authorizeUtsAccount local write'
    );
    expect(await errorCode(localWriteResponse)).toEqual({
      status: 503,
      code: 'organization_session_sync_policy_unavailable',
    });
    expect(localWriteResponse.headers.get('Retry-After')).toBe('3');

    const recheckResponse = expectResponse(
      expectFulfilled(policyRecheckResult, 'authorize live policy recheck'),
      'authorize live policy recheck'
    );
    expect(await errorCode(recheckResponse)).toEqual({
      status: 503,
      code: 'organization_session_sync_policy_unavailable',
    });
    expect(recheckResponse.headers.get('Retry-After')).toBe('3');

    expect(expectFulfilled(liveTicketResult, 'verifyLiveTicket')).toEqual({
      ok: false,
      retryable: true,
    });
    expectTimeoutRejection(policyReadResult, 'readLocalSessionSyncPolicy');
    expectTimeoutRejection(liveOrganizationResult, 'liveOrganizationAccess');

    stub.setMode('healthy');
    const healthy = await Promise.allSettled([
      within('exchange recovery', exchange(exchangeRequest(exchangeToken), env)),
      within('authorize recovery', authorize(authorizeRequest(utsToken), env)),
      within('authorizeUtsAccount recovery', authorizeUtsAccount(env, personal, identity)),
      within(
        'authorizeUtsAccount local write recovery',
        authorizeUtsAccount(env, organization, identity, true)
      ),
      within(
        'authorize live policy recheck recovery',
        authorize(authorizeRequest(recheckToken, 'POST'), env, undefined, undefined, true)
      ),
      within('verifyLiveTicket recovery', verifyLiveTicket(OPAQUE_TICKET, liveEnv, expectedTicket)),
      within('readLocalSessionSyncPolicy recovery', readLocalSessionSyncPolicy(env, ORG_ID)),
      within(
        'liveOrganizationAccess recovery',
        liveOrganizationAccess(env, { userID: USER_ID, organizationID: ORG_ID })
      ),
    ]);

    const [
      healthyExchangeResult,
      healthyUtsAuthorizeResult,
      healthyDirectResult,
      healthyLocalWriteResult,
      healthyRecheckResult,
      healthyLiveTicketResult,
      healthyPolicyResult,
      healthyOrganizationResult,
    ] = healthy;

    const exchangeResponse = expectFulfilled(healthyExchangeResult, 'exchange recovery');
    expect(exchangeResponse.status).toBe(200);
    expect(await exchangeResponse.json()).toMatchObject({
      userID: USER_ID,
      tenant: { type: 'user', id: USER_ID },
    });
    expect(expectFulfilled(healthyUtsAuthorizeResult, 'authorize recovery')).toEqual(personal);
    expect(expectFulfilled(healthyDirectResult, 'authorizeUtsAccount recovery')).toBeUndefined();
    expect(
      expectFulfilled(healthyLocalWriteResult, 'authorizeUtsAccount local write recovery')
    ).toBeUndefined();
    expect(expectFulfilled(healthyRecheckResult, 'authorize live policy recheck recovery')).toEqual(
      organization
    );
    expect(expectFulfilled(healthyLiveTicketResult, 'verifyLiveTicket recovery')).toMatchObject({
      ok: true,
      ticket: {
        userID: USER_ID,
        sessionID: SESSION_ID,
        sid: SID,
        role: 'viewer',
      },
    });
    expect(expectFulfilled(healthyPolicyResult, 'readLocalSessionSyncPolicy recovery')).toBe(
      'allow'
    );
    expect(expectFulfilled(healthyOrganizationResult, 'liveOrganizationAccess recovery')).toBe(
      true
    );
  }, 20_000);

  it('bounds a stalled PostgreSQL startup handshake and recovers on the next connection', async () => {
    stub.setMode('stall-handshake');
    const stalled = await within(
      'exchange stalled handshake',
      exchange(exchangeRequest(await legacyCredential()), env)
    );
    expect(await errorCode(stalled)).toEqual({ status: 503, code: 'auth_unavailable' });

    stub.setMode('healthy');
    const recovered = await within(
      'exchange after handshake stall',
      exchange(exchangeRequest(await legacyCredential()), env)
    );
    expect(recovered.status).toBe(200);
  }, 20_000);
});
