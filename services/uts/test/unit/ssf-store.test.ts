import { randomUUID } from 'node:crypto';
import { UTS_ENDPOINTS } from '@kilocode/uts-contracts';
import { exportJWK, generateKeyPair, type JWTPayload, SignJWT } from 'jose';
import pg from 'pg';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WaitUntil } from '../../src/db/client';
import type { Env, UtsConfig } from '../../src/env';
import type { JwksDocument } from '../../src/oidc-exchange/ssrf-jwks';
import type { FeedEntry } from '../../src/revocation/entries';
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

type RevocationRow = {
  kind: string;
  id: string;
  revokedBefore: number | null;
  revokedAt: number;
  expiresAt: number;
};

type ReceiptRow = {
  operation: string;
  target: string;
  sourceVersion: string;
  entries: unknown[];
};

type DatabaseSnapshot = {
  revocations: Map<string, RevocationRow>;
  receipts: Map<string, ReceiptRow>;
  revokedSessions: Set<string>;
  revokedGrants: Set<string>;
};

let clients: { id: number; ended: boolean }[] = [];
let queries: QueryRecord[] = [];
let events: string[] = [];
let nextClientId = 0;
let accountsRows: string[][] = [];
let revocations = new Map<string, RevocationRow>();
let receipts = new Map<string, ReceiptRow>();
let revokedSessions = new Set<string>();
let revokedGrants = new Set<string>();
let heldEffectReplays = new Map<string, { subject: string; entries: unknown[] }>();
let transactionSnapshot: DatabaseSnapshot | null = null;
let transactionNow = NOW * 1000;
let transactionCount = 0;
let currentSubject = '';
let recordOperationCalls = 0;
let failRecordOperationAt: number | undefined;

function resetPgState(): void {
  clients = [];
  queries = [];
  events = [];
  nextClientId = 0;
  accountsRows = [];
  revocations = new Map();
  receipts = new Map();
  revokedSessions = new Set();
  revokedGrants = new Set();
  heldEffectReplays = new Map();
  transactionSnapshot = null;
  transactionNow = NOW * 1000;
  transactionCount = 0;
  currentSubject = '';
  recordOperationCalls = 0;
  failRecordOperationAt = undefined;
}

function revocationKey(kind: string, id: string): string {
  return `${kind}\u0000${id}`;
}

function snapshotDatabase(): DatabaseSnapshot {
  return {
    revocations: new Map(revocations),
    receipts: new Map(receipts),
    revokedSessions: new Set(revokedSessions),
    revokedGrants: new Set(revokedGrants),
  };
}

function restoreDatabase(snapshot: DatabaseSnapshot): void {
  revocations = new Map(snapshot.revocations);
  receipts = new Map(snapshot.receipts);
  revokedSessions = new Set(snapshot.revokedSessions);
  revokedGrants = new Set(snapshot.revokedGrants);
}

function upsertRevocation(row: RevocationRow): void {
  revocations.set(revocationKey(row.kind, row.id), row);
}

function flatten(value: unknown): unknown[] {
  return Array.isArray(value) ? value.flatMap(flatten) : [value];
}

function flattenedStrings(values: readonly unknown[]): string[] {
  return values.flatMap(flatten).filter((value): value is string => typeof value === 'string');
}

function stringAt(values: readonly unknown[], index: number): string | undefined {
  const value = values[index];
  return typeof value === 'string' ? value : undefined;
}

function subjectOf(values: readonly unknown[]): string {
  return flattenedStrings(values).find(value => value.startsWith('acct-')) ?? currentSubject;
}

function feedQueryResult(rows: readonly RevocationRow[], arrayMode: boolean) {
  const sorted = [...rows].sort((left, right) => left.id.localeCompare(right.id));
  return arrayMode
    ? queryResult(
        'SELECT',
        sorted.map(row => [row.kind, row.id, row.revokedBefore, row.revokedAt, row.expiresAt])
      )
    : queryResult(
        'SELECT',
        sorted.map(row => ({
          kind: row.kind,
          id: row.id,
          revoked_before: row.revokedBefore,
          revoked_at: row.revokedAt,
          expires_at: row.expiresAt,
        }))
      );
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
      transactionSnapshot = snapshotDatabase();
      transactionCount += 1;
      transactionNow = NOW * 1000 + transactionCount * 1000;
      currentSubject = '';
      return queryResult('BEGIN', []);
    }
    if (text === 'COMMIT') {
      transactionSnapshot = null;
      return queryResult('COMMIT', []);
    }
    if (text === 'ROLLBACK') {
      if (transactionSnapshot !== null) restoreDatabase(transactionSnapshot);
      transactionSnapshot = null;
      return queryResult('ROLLBACK', []);
    }
    if (/has_column_privilege/i.test(text)) {
      return arrayMode
        ? queryResult('SELECT', [[true]])
        : queryResult('SELECT', [{ allowed: true }]);
    }
    if (/^\s*select\s+count\(\*\)/i.test(text)) {
      return arrayMode ? queryResult('SELECT', [[0]]) : queryResult('SELECT', [{ count: 0 }]);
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
      const subject = subjectOf(query.values);
      if (subject !== '') currentSubject = subject;
      return arrayMode
        ? queryResult('SELECT', [['active', '0', null, 0]])
        : queryResult('SELECT', [
            { status: 'active', status_version: '0', credential_import_version: null, wait: 0 },
          ]);
    }
    if (/with recursive/i.test(text) && /update\s+"uts"\."refresh_grants"/i.test(text)) {
      const subject = subjectOf(query.values);
      if (!/<>|!=/.test(text) || subject === '' || revokedGrants.has(subject))
        return queryResult('UPDATE', []);
      revokedGrants.add(subject);
      return queryResult('UPDATE', [
        {
          id: `${subject}:grant`,
          parent_grant_id: null,
          account_id: subject,
          client_id: 'https://device.example.test',
          audit_environment: null,
          device_session_id: `${subject}:device`,
          matched: true,
          session_amr: null,
        },
      ]);
    }
    if (
      /^\s*select/i.test(text) &&
      /from\s+"uts"\."refresh_grants"/i.test(text) &&
      /for no key update/i.test(text)
    ) {
      const subject = subjectOf(query.values);
      if (!/<>|!=/.test(text) || subject === '' || revokedGrants.has(subject))
        return queryResult('SELECT', []);
      const id = `${subject}:grant`;
      return arrayMode ? queryResult('SELECT', [[id]]) : queryResult('SELECT', [{ id }]);
    }
    if (
      /^\s*select/i.test(text) &&
      /from\s+"uts"\."refresh_grants"/i.test(text) &&
      /idle_expires_at/i.test(text)
    ) {
      const ids = flattenedStrings(query.values).filter(value => value.endsWith(':grant'));
      return arrayMode
        ? queryResult(
            'SELECT',
            ids.map(id => [id])
          )
        : queryResult(
            'SELECT',
            ids.map(id => ({ id }))
          );
    }
    if (/update\s+"uts"\."browser_sessions"/i.test(text)) {
      const subject = subjectOf(query.values);
      if (subject === '' || revokedSessions.has(subject)) return queryResult('UPDATE', []);
      revokedSessions.add(subject);
      const id = `${subject}:session`;
      upsertRevocation({
        kind: 'session',
        id,
        revokedBefore: null,
        revokedAt: transactionNow,
        expiresAt: transactionNow + 10 * 60_000,
      });
      return arrayMode ? queryResult('UPDATE', [[id]]) : queryResult('UPDATE', [{ id }]);
    }
    if (/update\s+"uts"\."device_codes"/i.test(text)) return queryResult('UPDATE', []);
    if (/insert\s+into\s+"uts"\."revocations"/i.test(text)) {
      const strings = flattenedStrings(query.values);
      const subject = subjectOf(query.values);
      const numbers = query.values
        .flatMap(flatten)
        .filter((value): value is number => typeof value === 'number');
      if (/clock_timestamp\(\)/i.test(text)) {
        const keep = numbers[0] ?? 70;
        const existing = revocations.get(revocationKey('subject', subject));
        const revokedBefore =
          existing?.revokedAt === transactionNow
            ? (existing.revokedBefore ?? transactionNow)
            : transactionNow;
        const expiresAt = Math.max(existing?.expiresAt ?? 0, transactionNow + keep * 60_000);
        upsertRevocation({
          kind: 'subject',
          id: subject,
          revokedBefore,
          revokedAt: transactionNow,
          expiresAt,
        });
        return queryResult('INSERT', [{ cutoff: new Date(revokedBefore).toISOString() }]);
      }
      if (text.includes("'blocked_account'")) {
        const keep = numbers[0] ?? 70;
        const existing = revocations.get(revocationKey('blocked_account', subject));
        const expiresAt = Math.max(existing?.expiresAt ?? 0, transactionNow + keep * 60_000);
        upsertRevocation({
          kind: 'blocked_account',
          id: subject,
          revokedBefore: null,
          revokedAt: transactionNow,
          expiresAt,
        });
        return queryResult('INSERT', []);
      }
      if (text.includes("'grant'")) {
        for (const id of new Set(strings.filter(value => value.endsWith(':grant')))) {
          if (revocations.has(revocationKey('grant', id))) continue;
          upsertRevocation({
            kind: 'grant',
            id,
            revokedBefore: null,
            revokedAt: transactionNow,
            expiresAt: transactionNow + 20 * 60_000,
          });
        }
      }
      return queryResult('INSERT', []);
    }
    if (
      (/^\s*select/i.test(text) || /^\s*with\s+"targets"\s+as/i.test(text)) &&
      text.includes('"uts"."revocations"')
    ) {
      const all = [...revocations.values()];
      if (text.includes('"targets"')) {
        const subject = subjectOf(query.values);
        return feedQueryResult(
          all.filter(
            row =>
              (row.kind === 'session' || row.kind === 'grant') &&
              (subject === '' || row.id.startsWith(`${subject}:`)) &&
              row.expiresAt > transactionNow
          ),
          arrayMode
        );
      }
      if (/=\s*now\(\)/i.test(text)) {
        return feedQueryResult(
          all.filter(row => row.revokedAt === transactionNow),
          arrayMode
        );
      }
      const strings = flattenedStrings(query.values);
      return feedQueryResult(
        all.filter(
          row =>
            row.expiresAt > transactionNow && strings.includes(row.kind) && strings.includes(row.id)
        ),
        arrayMode
      );
    }
    if (/insert\s+into\s+"uts"\."subject_operations"/i.test(text)) {
      recordOperationCalls++;
      if (failRecordOperationAt === recordOperationCalls) throw new Error('injected failure');
      const operationId = stringAt(query.values, 0);
      if (operationId !== undefined) {
        const rawEntries = stringAt(query.values, 4);
        const sourceVersion = query.values[3];
        receipts.set(operationId, {
          operation: stringAt(query.values, 1) ?? '',
          target: stringAt(query.values, 2) ?? '',
          sourceVersion:
            typeof sourceVersion === 'string' || typeof sourceVersion === 'number'
              ? String(sourceVersion)
              : '',
          entries: rawEntries === undefined ? [] : (JSON.parse(rawEntries) as unknown[]),
        });
      }
      return queryResult('INSERT', []);
    }
    if (/^\s*select/i.test(text) && text.includes('from "uts"."subject_operations"')) {
      const operationId = flattenedStrings(query.values)[0];
      const receipt = operationId === undefined ? undefined : receipts.get(operationId);
      if (receipt === undefined) return queryResult('SELECT', []);
      return arrayMode
        ? queryResult('SELECT', [
            [receipt.operation, receipt.target, receipt.sourceVersion, receipt.entries],
          ])
        : queryResult('SELECT', [
            {
              operation: receipt.operation,
              target: receipt.target,
              source_version: receipt.sourceVersion,
              feed_entries: receipt.entries,
              sourceVersion: receipt.sourceVersion,
              entries: receipt.entries,
            },
          ]);
    }
    if (
      text.includes('from "uts"."authority_hold_effects"') &&
      text.includes('"authority_holds"')
    ) {
      const operationId = flattenedStrings(query.values)[0];
      const replay = operationId === undefined ? undefined : heldEffectReplays.get(operationId);
      if (replay === undefined) return queryResult('SELECT', []);
      const row = {
        intentId: `intent-${operationId}`,
        subject: replay.subject,
        state: 'committed',
        appliedCount: 1,
        position: 1,
        matches: true,
        settled: { outcome: 'applied', error: null, feed_entries: replay.entries },
      };
      return arrayMode
        ? queryResult('SELECT', [
            [
              row.intentId,
              row.subject,
              row.state,
              row.appliedCount,
              row.position,
              row.matches,
              row.settled,
            ],
          ])
        : queryResult('SELECT', [row]);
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
  const published: FeedEntry[][] = [];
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

function transactionLockSets(): string[][] {
  const sets: string[][] = [];
  let current: Set<string> | undefined;
  for (const query of queries) {
    if (/^\s*BEGIN\b/i.test(query.text)) {
      current = new Set();
      sets.push([]);
      continue;
    }
    if (query.text === 'COMMIT' || query.text === 'ROLLBACK') {
      current = undefined;
      continue;
    }
    if (current === undefined || !query.text.includes('pg_advisory_xact_lock(')) continue;
    const value = flattenedStrings(query.values)[0];
    if (value !== undefined) {
      current.add(value);
      sets[sets.length - 1] = [...current];
    }
  }
  return sets;
}

function revocationInsertCount(): number {
  return queries.filter(query => /insert\s+into\s+"uts"\."revocations"/i.test(query.text)).length;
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

describe('SSF identity-store reuse and bounded per-subject revocation', () => {
  it('shares one connection and one bounded transaction per subject across lookup and writes', async () => {
    accountsRows = [['acct-b'], ['acct-a']];
    const { context, promises } = waitUntilCollector();
    const { deps, published } = receiverDeps(context);

    const response = await handleSsfEvents(post(await signSet()), deps);
    await drain(promises);

    expect(response.status).toBe(202);
    expect(clients).toHaveLength(1);
    expect(clients[0]?.ended).toBe(true);
    expect(feedQueryCount('', 'BEGIN')).toBe(2);
    expect(feedQueryCount('COMMIT', 'exact')).toBe(2);
    expect(feedQueryCount('ROLLBACK', 'exact')).toBe(0);
    expect(transactionLockSets()).toEqual([['acct-a'], ['acct-b']]);
    const endAt = events.indexOf('end:1');
    const publishAt = events.findIndex(event => event.startsWith('publish:'));
    expect(endAt).toBeGreaterThanOrEqual(0);
    expect(publishAt).toBeGreaterThan(endAt);
    expect(published[0]).toHaveLength(4);
    expect(revocations.size).toBe(4);
    expect(revocationInsertCount()).toBeGreaterThan(0);
    const receiptRows = receiptEntries();
    expect(receiptRows).toHaveLength(4);
    for (const entries of receiptRows) expect(entries).toHaveLength(1);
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
    expect(feedQueryCount('', 'BEGIN')).toBe(2);
    expect(feedQueryCount('COMMIT', 'exact')).toBe(2);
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

  it('rolls back the failed subject transaction and discards the connection', async () => {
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
    expect(receipts.size).toBe(0);
    expect(revocations.size).toBe(0);
  });

  it('replays a retransmitted SET from stored receipts without rewriting revocations', async () => {
    accountsRows = [['acct-a']];
    const { context, promises } = waitUntilCollector();
    const { deps, published } = receiverDeps(context);
    const set = await signSet();

    const first = await handleSsfEvents(post(set), deps);
    await drain(promises);
    expect(first.status).toBe(202);
    expect(published[0]).toHaveLength(2);
    const firstKeys = published[0]!.map(entry => entry.kind + ':' + entry.id).sort();

    queries = [];
    const second = await handleSsfEvents(post(set), deps);
    await drain(promises);

    expect(second.status).toBe(202);
    expect(published[1]).toHaveLength(2);
    expect(published[1]!.map(entry => entry.kind + ':' + entry.id).sort()).toEqual(firstKeys);
    expect(revocationInsertCount()).toBe(0);
    expect(queries.some(query => /update\s+"uts"\."browser_sessions"/i.test(query.text))).toBe(
      false
    );
    expect(feedQueryCount('', 'BEGIN')).toBe(1);
    expect(feedQueryCount('COMMIT', 'exact')).toBe(1);
    expect(feedQueryCount('ROLLBACK', 'exact')).toBe(0);
    expect(receipts.size).toBe(2);
  });

  it('filters earlier in-transaction entries from duplicate operations and live feed reads', async () => {
    accountsRows = [['acct-a']];
    const { context, promises } = waitUntilCollector();
    const { store } = receiverDeps(context);
    const first = randomUUID();
    const second = randomUUID();
    const inputs: OperationInput[] = [
      {
        environment: 'development',
        workload: 'ssf',
        operation: 'end-browser-sessions',
        operationId: first,
        subject: 'acct-a',
        reason: 'ssf_signal',
        actor: 'system:ssf',
        sourceVersion: 0,
      },
      {
        environment: 'development',
        workload: 'ssf',
        operation: 'end-browser-sessions',
        operationId: second,
        subject: 'acct-a',
        reason: 'ssf_signal',
        actor: 'system:ssf',
        sourceVersion: 0,
      },
    ];

    const rows = await store.withScope!(() => store.applyOperations(inputs));
    await drain(promises);

    expect(rows).toHaveLength(2);
    expect('feedEntries' in rows[0]! && rows[0]!.feedEntries).toHaveLength(1);
    expect('feedEntries' in rows[1]! && rows[1]!.feedEntries).toEqual([]);
    expect(feedQueryCount('', 'BEGIN')).toBe(1);
    expect(queries.filter(query => /^\s*with\s+"targets"\s+as/i.test(query.text))).toHaveLength(2);
  });

  it('reads live browser-session feed entries through the targets CTE and baseline-filters them', async () => {
    accountsRows = [['acct-a']];
    revokedSessions.add('acct-a');
    revokedGrants.add('acct-a');
    upsertRevocation({
      kind: 'session',
      id: 'acct-a:session',
      revokedBefore: null,
      revokedAt: NOW * 1000,
      expiresAt: NOW * 1000 + 10 * 60_000,
    });
    upsertRevocation({
      kind: 'grant',
      id: 'acct-a:grant',
      revokedBefore: null,
      revokedAt: NOW * 1000,
      expiresAt: NOW * 1000 + 20 * 60_000,
    });
    const { context, promises } = waitUntilCollector();
    const { store } = receiverDeps(context);
    const base = {
      environment: 'development',
      workload: 'ssf',
      operation: 'end-browser-sessions',
      subject: 'acct-a',
      reason: 'ssf_signal',
      actor: 'system:ssf',
      sourceVersion: 0,
    } as const;
    const inputs: OperationInput[] = [randomUUID(), randomUUID()].map(operationId => ({
      ...base,
      operationId,
    }));

    const rows = await store.withScope!(() => store.applyOperations(inputs));
    await drain(promises);

    expect(rows).toHaveLength(2);
    const firstEntries = 'feedEntries' in rows[0]! ? rows[0]!.feedEntries : [];
    expect(firstEntries.map(entry => `${entry.kind}:${entry.id}`).sort()).toEqual([
      'grant:acct-a:grant',
      'session:acct-a:session',
    ]);
    expect('feedEntries' in rows[1]! && rows[1]!.feedEntries).toEqual([]);
    expect(queries.filter(query => /^\s*with\s+"targets"\s+as/i.test(query.text))).toHaveLength(2);
  });

  it('emits an entry again when a later operation advances its feed timestamps', async () => {
    accountsRows = [['acct-a']];
    const { context, promises } = waitUntilCollector();
    const { store } = receiverDeps(context);
    const base = {
      environment: 'development',
      workload: 'web',
      operation: 'revoke',
      subject: 'acct-a',
      actor: 'user:admin',
      sourceVersion: 0,
    } as const;
    const inputs: OperationInput[] = [
      { ...base, operationId: randomUUID(), reason: 'access_block' },
      { ...base, operationId: randomUUID(), reason: 'account_deleted' },
    ];

    const rows = await store.withScope!(() => store.applyOperations(inputs));
    await drain(promises);

    expect(rows).toHaveLength(2);
    const first = rows[0]!;
    const second = rows[1]!;
    expect('feedEntries' in first && 'feedEntries' in second).toBe(true);
    if (!('feedEntries' in first) || !('feedEntries' in second)) return;
    const firstEntries = new Map(
      first.feedEntries.map(entry => [`${entry.kind}:${entry.id}`, entry])
    );
    expect(firstEntries.has('subject:acct-a')).toBe(true);
    expect(firstEntries.has('blocked_account:acct-a')).toBe(true);
    const secondEntries = new Map(
      second.feedEntries.map(entry => [`${entry.kind}:${entry.id}`, entry])
    );
    const subject = secondEntries.get('subject:acct-a');
    const block = secondEntries.get('blocked_account:acct-a');
    expect(subject).toBeDefined();
    expect(block).toBeDefined();
    expect(subject!.expiresAt).toBeGreaterThan(firstEntries.get('subject:acct-a')!.expiresAt);
    expect(block!.expiresAt).toBeGreaterThan(firstEntries.get('blocked_account:acct-a')!.expiresAt);
    // The unchanged session and grant entries stay filtered out of the second operation.
    expect(secondEntries.size).toBe(2);
    expect(secondEntries.has('session:acct-a:session')).toBe(false);
    expect(secondEntries.has('grant:acct-a:grant')).toBe(false);
  });

  it('filters replayed held-effect entries already emitted earlier in the batch', async () => {
    accountsRows = [['acct-a']];
    const { context, promises } = waitUntilCollector();
    const { store } = receiverDeps(context);
    const firstId = randomUUID();
    const replayId = randomUUID();
    const first: OperationInput = {
      environment: 'development',
      workload: 'ssf',
      operation: 'end-browser-sessions',
      operationId: firstId,
      subject: 'acct-a',
      reason: 'ssf_signal',
      actor: 'system:ssf',
      sourceVersion: 0,
    };
    const replay: OperationInput = {
      environment: 'development',
      workload: 'web',
      operation: 'end-browser-sessions',
      operationId: replayId,
      subject: 'acct-a',
      reason: 'sign_out',
      actor: 'user:acct-a',
      sourceVersion: 0,
    };
    // The saved held-effect receipt names the same live session entry the first operation writes.
    heldEffectReplays.set(replayId.toLowerCase(), {
      subject: 'acct-a',
      entries: [
        {
          kind: 'session',
          id: 'acct-a:session',
          revoked_before: null,
          revoked_at: 1,
          expires_at: 2,
        },
      ],
    });

    const rows = await store.withScope!(() => store.applyOperations([first, replay]));
    await drain(promises);

    expect(rows).toHaveLength(2);
    const created = rows[0]!;
    const replayed = rows[1]!;
    expect('feedEntries' in created).toBe(true);
    expect('feedEntries' in replayed).toBe(true);
    if (!('feedEntries' in created) || !('feedEntries' in replayed)) return;
    expect(created.feedEntries).toHaveLength(1);
    expect(created.feedEntries[0]).toMatchObject({ kind: 'session', id: 'acct-a:session' });
    expect(replayed.feedEntries).toEqual([]);
    expect(replayed.outcome).toBe('already_applied');
  });

  it('filters replayed receipt entries already emitted earlier in the batch', async () => {
    accountsRows = [['acct-a']];
    const { context, promises } = waitUntilCollector();
    const { store } = receiverDeps(context);
    const operationId = randomUUID();
    const input: OperationInput = {
      environment: 'development',
      workload: 'ssf',
      operation: 'end-browser-sessions',
      operationId,
      subject: 'acct-a',
      reason: 'ssf_signal',
      actor: 'system:ssf',
      sourceVersion: 0,
    };

    const rows = await store.withScope!(() => store.applyOperations([input, input]));
    await drain(promises);

    expect(rows).toHaveLength(2);
    const created = rows[0]!;
    const replayed = rows[1]!;
    expect('feedEntries' in created).toBe(true);
    expect('feedEntries' in replayed).toBe(true);
    if (!('feedEntries' in created) || !('feedEntries' in replayed)) return;
    expect(created.feedEntries).toHaveLength(1);
    expect(created.feedEntries[0]).toMatchObject({ kind: 'session', id: 'acct-a:session' });
    expect(replayed.feedEntries).toEqual([]);
    expect(replayed.outcome).toBe('already_applied');
  });
});
