import { randomUUID } from 'node:crypto';
import { UTS_ENDPOINTS } from '@kilocode/uts-contracts';
import { exportJWK, generateKeyPair, type JWTPayload, SignJWT } from 'jose';
import pg from 'pg';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WaitUntil } from '../../src/db/client';
import type { Env, UtsConfig } from '../../src/env';
import type { JwksDocument } from '../../src/oidc-exchange/ssrf-jwks';
import { type SsfTransmitter } from '../../src/ssf/config';
import { handleSsfEvents } from '../../src/ssf/receiver';
import { ssfDeps } from '../../src/ssf/store';
import { CAEP_SESSION_REVOKED } from '../../src/ssf/set';
import type { OperationInput } from '../../src/subjects/store';

const ISSUER = 'https://idp.example.com';
const AUDIENCE = UTS_ENDPOINTS.development.issuer;
const NOW = 1_800_000_000;
const TRANSMITTER: SsfTransmitter = { issuer: ISSUER, provider: 'google' };
const CONFIG: UtsConfig = {
  environment: 'development',
  endpoints: UTS_ENDPOINTS.development,
  jurisdiction: 'none',
  relyingParty: { rpId: 'app.example.com', origins: ['https://app.example.com'] },
  managerBaseUrl: null,
  loginRotation: { status: 'off' },
};
const ENV = {
  IDENTITY_STORE: { connectionString: 'postgres://unused' },
  STS: {},
} as unknown as Env;

let signingKey: CryptoKey;
let jwks: JwksDocument;

beforeAll(async () => {
  const pair = await generateKeyPair('ES256', { extractable: true });
  signingKey = pair.privateKey;
  const jwk = await exportJWK(pair.publicKey);
  jwks = { keys: [{ kty: 'EC', crv: jwk.crv, x: jwk.x, y: jwk.y, kid: 'k1', alg: 'ES256' }] };
});

async function signSet(claims: JWTPayload = {}): Promise<string> {
  return new SignJWT({
    iss: ISSUER,
    aud: AUDIENCE,
    iat: NOW - 10,
    jti: 'set-1',
    sub_id: { format: 'iss_sub', iss: ISSUER, sub: 'google-sub-1' },
    events: { [CAEP_SESSION_REVOKED]: { event_timestamp: NOW - 20 } },
    ...claims,
  })
    .setProtectedHeader({ alg: 'ES256', kid: 'k1', typ: 'secevent+jwt' })
    .sign(signingKey);
}

function post(body: string): Request {
  return new Request(`${AUDIENCE}/ssf/events`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/secevent+jwt',
      Accept: 'application/json',
      'CF-Connecting-IP': '198.51.100.7',
    },
    body,
  });
}

type QueryRecord = {
  clientId: number;
  text: string;
  values: readonly unknown[];
  rowMode?: string;
};

let clients: { id: number; ended: boolean }[] = [];
let queries: QueryRecord[] = [];
let events: string[] = [];
let nextClientId = 0;
let accountsRows: string[][] = [];
let feedRows: unknown[][] = [];
let currentSubject = '';
let currentKind: 'session' | 'grant' = 'session';
let recordedFeedKeys = new Set<string>();
let recordOperationCalls = 0;
let failRecordOperationAt: number | undefined;

function resetPgState(): void {
  clients = [];
  queries = [];
  events = [];
  nextClientId = 0;
  accountsRows = [];
  feedRows = [];
  currentSubject = '';
  currentKind = 'session';
  recordedFeedKeys = new Set();
  recordOperationCalls = 0;
  failRecordOperationAt = undefined;
}

function queryParts(
  arg: unknown,
  values?: readonly unknown[]
): { text: string; values: readonly unknown[]; rowMode?: string } {
  if (typeof arg === 'string') return { text: arg, values: values ?? [] };
  const query = arg as { text?: string; values?: readonly unknown[]; rowMode?: string };
  return {
    text: query.text ?? '',
    values: query.values ?? values ?? [],
    rowMode: query.rowMode,
  };
}

function waitUntilCollector(): { context: WaitUntil; promises: Promise<unknown>[] } {
  const promises: Promise<unknown>[] = [];
  return { context: { waitUntil: promise => void promises.push(promise) }, promises };
}

async function drain(promises: Promise<unknown>[]): Promise<void> {
  while (promises.length > 0) {
    const batch = promises.splice(0);
    await Promise.all(batch);
  }
}

function queryResult(command: string, rows: unknown[]) {
  return { command, rowCount: rows.length, rows, fields: [], oid: 0 };
}

beforeEach(() => {
  resetPgState();
  let inTransaction = false;
  vi.spyOn(pg.Client.prototype, 'connect').mockImplementation(async function (this: pg.Client) {
    const id = ++nextClientId;
    (this as unknown as { connectionId: number }).connectionId = id;
    clients.push({ id, ended: false });
    events.push(`connect:${id}`);
  });
  vi.spyOn(pg.Client.prototype, 'end').mockImplementation(async function (this: pg.Client) {
    const id = (this as unknown as { connectionId?: number }).connectionId;
    const client = clients.find(entry => entry.id === id);
    if (client !== undefined) client.ended = true;
    events.push(`end:${id}`);
  });
  vi.spyOn(pg.Client.prototype, 'query').mockImplementation(async function (
    this: pg.Client,
    arg: unknown,
    values?: readonly unknown[]
  ) {
    const clientId = (this as unknown as { connectionId?: number }).connectionId ?? 0;
    const query = queryParts(arg, values);
    queries.push({ clientId, ...query });
    events.push(`query:${clientId}`);
    const text = query.text;
    const arrayMode = query.rowMode === 'array';
    if (/^\s*BEGIN\b/i.test(text)) {
      inTransaction = true;
      feedRows = [];
      recordedFeedKeys = new Set();
      currentSubject = '';
      currentKind = 'session';
      return queryResult('BEGIN', []);
    }
    if (text === 'COMMIT' || text === 'ROLLBACK') {
      inTransaction = false;
      return queryResult(text, []);
    }
    if (text.includes('from "uts"."sign_in_methods"')) {
      return arrayMode
        ? queryResult(
            'SELECT',
            accountsRows.map(([id]) => [id])
          )
        : queryResult(
            'SELECT',
            accountsRows.map(([id]) => ({ id }))
          );
    }
    if (text.includes('from "uts"."accounts"') && /for update/i.test(text)) {
      const subject = query.values.find(
        value => typeof value === 'string' && value.startsWith('acct-')
      );
      if (typeof subject === 'string') currentSubject = subject;
      return arrayMode
        ? queryResult('SELECT', [['active', '0', null, 0]])
        : queryResult('SELECT', [
            { status: 'active', status_version: '0', credential_import_version: null, wait: 0 },
          ]);
    }
    if (/update\s+"uts"\."browser_sessions"/i.test(text)) {
      currentKind = 'session';
      return queryResult('UPDATE', []);
    }
    if (/update\s+"uts"\."device_codes"/i.test(text)) {
      currentKind = 'grant';
      return queryResult('UPDATE', []);
    }
    if (
      inTransaction &&
      text.includes('from "uts"."revocations"') &&
      text.includes('= now()') &&
      !text.includes('"targets"')
    ) {
      const key = `${currentKind}:${currentSubject}`;
      if (currentSubject !== '' && !recordedFeedKeys.has(key)) {
        recordedFeedKeys.add(key);
        feedRows.push([
          currentKind,
          `${currentSubject}:${currentKind}`,
          null,
          1_800_000_000_000,
          1_800_000_600_000,
        ]);
      }
      const rows = arrayMode
        ? feedRows.map(row => [...row])
        : feedRows.map(([kind, id, revokedBefore, revokedAt, expiresAt]) => ({
            kind,
            id,
            revoked_before: revokedBefore,
            revoked_at: revokedAt,
            expires_at: expiresAt,
          }));
      return queryResult('SELECT', rows);
    }
    if (/insert into "uts"\."subject_operations"/i.test(text)) {
      recordOperationCalls++;
      if (failRecordOperationAt === recordOperationCalls) throw new Error('injected failure');
      return queryResult('INSERT', []);
    }
    return queryResult('SELECT', []);
  } as never);
});

afterEach(() => {
  vi.restoreAllMocks();
});

function inputsFor(accounts: readonly string[]): OperationInput[] {
  const inputs: OperationInput[] = [];
  for (const account of accounts) {
    for (const operation of ['end-browser-sessions', 'end-device-sessions'] as const) {
      inputs.push({
        environment: 'development',
        workload: 'ssf',
        operation,
        operationId: randomUUID(),
        subject: account,
        reason: 'ssf_signal',
        actor: 'system:ssf',
        sourceVersion: 0,
      });
    }
  }
  return inputs;
}

function receiverDeps(context: WaitUntil) {
  const deps = ssfDeps(ENV, context, CONFIG, [TRANSMITTER]);
  if (deps.store === null) throw new Error('expected an identity-store store');
  deps.jwks = async () => jwks;
  deps.nowSeconds = () => NOW;
  const published: unknown[][] = [];
  deps.store.publish = async entries => {
    events.push(`publish:${entries.length}`);
    published.push([...entries]);
    return 'published';
  };
  return { deps, store: deps.store, published };
}

function feedQueryCount(text: string, comparator: string): number {
  return queries.filter(query =>
    comparator === 'BEGIN'
      ? /^\s*BEGIN\b/i.test(query.text)
      : comparator === 'lock'
        ? query.text.includes('pg_advisory_xact_lock(')
        : query.text.trim() === text
  ).length;
}

function receiptEntries(): unknown[][] {
  return queries
    .filter(query => /insert into "uts"\."subject_operations"/i.test(query.text))
    .map(query => {
      const raw = query.values.find(
        value => typeof value === 'string' && value.trim().startsWith('[')
      );
      return raw === undefined ? [] : (JSON.parse(raw as string) as unknown[]);
    });
}

describe('SSF identity-store reuse and batched revocation', () => {
  it('shares one connection and one transaction across accounts lookup, ordered locks and writes', async () => {
    accountsRows = [['acct-b'], ['acct-a']];
    const { context, promises } = waitUntilCollector();
    const { deps, published } = receiverDeps(context);

    const response = await handleSsfEvents(post(await signSet()), deps);
    await drain(promises);

    expect(response.status).toBe(202);
    expect(clients).toHaveLength(1);
    expect(clients[0]?.ended).toBe(true);
    expect(feedQueryCount('', 'BEGIN')).toBe(1);
    expect(feedQueryCount('COMMIT', 'exact')).toBe(1);
    expect(feedQueryCount('ROLLBACK', 'exact')).toBe(0);
    const locks = queries
      .filter(query => query.text.includes('pg_advisory_xact_lock('))
      .map(query => query.values[0]);
    expect(locks.slice(0, 2)).toEqual(['acct-a', 'acct-b']);
    const endAt = events.indexOf('end:1');
    const publishAt = events.findIndex(event => event.startsWith('publish:'));
    expect(endAt).toBeGreaterThanOrEqual(0);
    expect(publishAt).toBeGreaterThan(endAt);
    expect(published[0]).toHaveLength(4);
    const receipts = receiptEntries();
    expect(receipts).toHaveLength(4);
    for (const entries of receipts) expect(entries).toHaveLength(1);
  });

  it('returns one row per operation in input order with only that operation feed entries', async () => {
    accountsRows = [['acct-b'], ['acct-a']];
    const { context, promises } = waitUntilCollector();
    const { store } = receiverDeps(context);
    const inputs = inputsFor(['acct-b', 'acct-a']);

    const rows = await store.withScope!(async () => {
      const accounts = await store.accounts(TRANSMITTER, {
        kind: 'provider_subject',
        value: 'google-sub-1',
      });
      expect(accounts).toEqual(['acct-b', 'acct-a']);
      return await store.applyOperations(inputs);
    });
    await drain(promises);

    expect(rows).toHaveLength(inputs.length);
    for (let index = 0; index < inputs.length; index += 1) {
      const input = inputs[index]!;
      const row = rows[index]!;
      expect('feedEntries' in row).toBe(true);
      if (!('feedEntries' in row)) continue;
      expect(row.feedEntries).toHaveLength(1);
      expect(row.feedEntries[0]).toMatchObject({
        id: `${input.subject}:${input.operation === 'end-browser-sessions' ? 'session' : 'grant'}`,
      });
    }
    expect(feedQueryCount('', 'BEGIN')).toBe(1);
    expect(feedQueryCount('COMMIT', 'exact')).toBe(1);
    expect(clients).toHaveLength(1);
    expect(clients[0]?.ended).toBe(true);
  });

  it('opens one lookup connection, no write transaction and closes it for zero matching accounts', async () => {
    accountsRows = [];
    const { context, promises } = waitUntilCollector();
    const { deps, published } = receiverDeps(context);

    const response = await handleSsfEvents(post(await signSet()), deps);
    await drain(promises);

    expect(response.status).toBe(202);
    expect(clients).toHaveLength(1);
    expect(clients[0]?.ended).toBe(true);
    expect(feedQueryCount('', 'BEGIN')).toBe(0);
    expect(feedQueryCount('COMMIT', 'exact')).toBe(0);
    expect(published).toEqual([[]]);
    const endAt = events.indexOf('end:1');
    const publishAt = events.findIndex(event => event.startsWith('publish:'));
    expect(endAt).toBeGreaterThanOrEqual(0);
    expect(publishAt).toBeGreaterThan(endAt);
  });

  it('rolls back atomically and discards the connection when an operation fails mid-transaction', async () => {
    accountsRows = [['acct-b'], ['acct-a']];
    failRecordOperationAt = 2;
    const { context, promises } = waitUntilCollector();
    const { store } = receiverDeps(context);
    const inputs = inputsFor(['acct-b', 'acct-a']);

    await expect(store.withScope!(() => store.applyOperations(inputs))).rejects.toThrow();
    await drain(promises);

    expect(feedQueryCount('', 'BEGIN')).toBe(1);
    expect(feedQueryCount('ROLLBACK', 'exact')).toBe(1);
    expect(feedQueryCount('COMMIT', 'exact')).toBe(0);
    expect(clients).toHaveLength(1);
    expect(clients[0]?.ended).toBe(true);
  });
});
