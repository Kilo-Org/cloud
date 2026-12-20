import { UTS_ENDPOINTS } from '@kilocode/uts-contracts';
import { exportJWK, generateKeyPair, type JWTPayload, SignJWT } from 'jose';
import type * as Pg from 'pg';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WaitUntil } from '../../src/db/client';
import type { Env, UtsConfig } from '../../src/env';
import type { JwksDocument } from '../../src/oidc-exchange/ssrf-jwks';
import type { FeedEntry } from '../../src/revocation/entries';
import type { SsfTransmitter } from '../../src/ssf/config';
import { handleSsfEvents, type SsfDeps } from '../../src/ssf/receiver';
import { CAEP_SESSION_REVOKED } from '../../src/ssf/set';
import { ssfDeps } from '../../src/ssf/store';

const config: UtsConfig = {
  environment: 'development',
  endpoints: UTS_ENDPOINTS.development,
  jurisdiction: 'none',
  relyingParty: { rpId: 'app.example.com', origins: ['https://app.example.com'] },
  managerBaseUrl: null,
  loginRotation: { status: 'off' },
};
const ISSUER = 'https://idp.example.com';
const AUDIENCE = config.endpoints.issuer;
const NOW = 1_800_000_000;
const NOW_MS = NOW * 1000;

type Query = { clientId: number; text: string; values: readonly unknown[] };

type Receipt = {
  operation: string;
  target: string;
  entries: { kind: string; id: string; revoked_at: number; expires_at: number }[];
};

type RevocationRow = {
  kind: string;
  id: string;
  revoked_before: number | null;
  revoked_at: number;
  expires_at: number;
  tx: number;
};

const pgState = vi.hoisted(() => ({
  clients: [] as { id: number; ended: boolean }[],
  queries: [] as Query[],
  events: [] as string[],
  receipts: [] as Receipt[],
  revocations: [] as RevocationRow[],
  knownAccounts: [] as string[],
  failQuery: null as string | null,
  txCount: 0,
  currentTx: 0,
  grantSeq: 0,
  lastGrantId: '',
  reset() {
    this.clients.length = 0;
    this.queries.length = 0;
    this.events.length = 0;
    this.receipts.length = 0;
    this.revocations.length = 0;
    this.knownAccounts.length = 0;
    this.failQuery = null;
    this.txCount = 0;
    this.currentTx = 0;
    this.grantSeq = 0;
    this.lastGrantId = '';
  },
}));

vi.mock('pg', async importOriginal => {
  const actual = await importOriginal<typeof Pg>();
  class FakeClient {
    readonly #id: number;
    ended = false;
    constructor() {
      this.#id = pgState.clients.length + 1;
      pgState.clients.push({ id: this.#id, ended: false });
    }
    on(): void {}
    async connect(): Promise<void> {
      pgState.events.push(`connect:${this.#id}`);
    }
    async end(): Promise<void> {
      this.ended = true;
      const client = pgState.clients.find(entry => entry.id === this.#id);
      if (client !== undefined) client.ended = true;
      pgState.events.push(`end:${this.#id}`);
    }
    async query(
      input: string | { text?: string; values?: readonly unknown[]; rowMode?: string },
      values?: readonly unknown[]
    ): Promise<{
      rows: unknown[];
      fields: unknown[];
      command: string;
      rowCount: number;
      oid: number;
    }> {
      const text = typeof input === 'string' ? input : (input.text ?? '');
      const params = values ?? (typeof input === 'string' ? [] : (input.values ?? []));
      const arrayMode = typeof input !== 'string' && input.rowMode === 'array';
      const lower = text.trim().toLowerCase();
      pgState.queries.push({ clientId: this.#id, text, values: params });
      pgState.events.push(`query:${this.#id}`);
      if (/^\s*begin\b/.test(lower)) {
        pgState.txCount++;
        pgState.currentTx = pgState.txCount;
        return { rows: [], fields: [], command: 'BEGIN', rowCount: 0, oid: 0 };
      }
      if (/^\s*commit\b/.test(lower)) {
        return { rows: [], fields: [], command: 'COMMIT', rowCount: 0, oid: 0 };
      }
      if (/^\s*rollback\b/.test(lower)) {
        return { rows: [], fields: [], command: 'ROLLBACK', rowCount: 0, oid: 0 };
      }
      if (pgState.failQuery !== null && lower.includes(pgState.failQuery)) {
        throw Object.assign(new actual.default.DatabaseError('simulated failure', 0, 'error'), {
          code: '40001',
        });
      }
      const reply = respond({ clientId: this.#id, text, values: params });
      const rows = arrayMode
        ? reply.rows.map(row => (Array.isArray(row) ? row : Object.values(row as object)))
        : reply.rows;
      return {
        rows,
        fields: [],
        command: reply.command ?? commandOf(lower),
        rowCount: reply.rowCount ?? rows.length,
        oid: 0,
      };
    }
  }
  return {
    ...actual,
    default: { ...actual.default, Client: FakeClient },
    Client: FakeClient,
  };
});

function commandOf(lower: string): string {
  if (/^\s*insert\b/.test(lower)) return 'INSERT';
  if (/^\s*update\b/.test(lower)) return 'UPDATE';
  if (/^\s*delete\b/.test(lower)) return 'DELETE';
  return 'SELECT';
}

function respond(query: Query): { rows: unknown[]; rowCount?: number; command?: string } {
  const t = query.text.trim().toLowerCase();
  if (t.startsWith('select') && t.includes('"sign_in_methods"')) {
    return { rows: pgState.knownAccounts.map(id => ({ id })) };
  }
  if (t.includes('pg_advisory_xact_lock')) return { rows: [] };
  if (t.includes('"authority_hold_effects"')) return { rows: [] };
  if (t.includes('from "uts"."authority_holds"')) return { rows: [] };
  if (t.startsWith('select') && t.includes('from "uts"."subject_operations"')) return { rows: [] };
  if (t.includes('from "uts"."accounts"') && t.includes('for update')) {
    return { rows: [{ status: 'active', version: '0', importVersion: null, wait: 0 }] };
  }
  if (t.startsWith('update "uts"."browser_sessions"')) return { rows: [] };
  if (t.startsWith('with recursive')) {
    const subject =
      query.values.find(
        (value): value is string =>
          typeof value === 'string' && pgState.knownAccounts.includes(value)
      ) ?? 'acct-unknown';
    const id = `grant-${pgState.grantSeq++}-${subject}`;
    pgState.lastGrantId = id;
    return {
      rows: [
        {
          id,
          parent_grant_id: null,
          account_id: subject,
          client_id: 'client',
          audit_environment: null,
          device_session_id: 'device',
          matched: true,
          session_amr: null,
        },
      ],
    };
  }
  if (t.startsWith('update "uts"."device_sessions"')) return { rows: [] };
  if (t.startsWith('select id from "uts"."refresh_grants"')) {
    return { rows: [{ id: pgState.lastGrantId }] };
  }
  if (t.startsWith('insert into "uts"."revocations"')) {
    pgState.revocations.push({
      kind: 'grant',
      id: pgState.lastGrantId,
      revoked_before: null,
      revoked_at: NOW_MS,
      expires_at: NOW_MS + 60_000,
      tx: pgState.currentTx,
    });
    return { rows: [], rowCount: 1 };
  }
  if (t.startsWith('update "uts"."device_codes"')) return { rows: [], rowCount: 0 };
  if (t.startsWith('delete from "uts"."authorization_codes"')) return { rows: [], rowCount: 0 };
  if (t.startsWith('select') && t.includes('from "uts"."revocations"')) {
    if (t.includes('exists')) return { rows: [] };
    return {
      rows: pgState.revocations
        .filter(row => row.tx === pgState.currentTx)
        .sort((a, b) => a.id.localeCompare(b.id))
        .map(row => ({
          kind: row.kind,
          id: row.id,
          revoked_before: row.revoked_before,
          revoked_at: row.revoked_at,
          expires_at: row.expires_at,
        })),
    };
  }
  if (t.includes('insert into "uts"."audit_events"')) return { rows: [] };
  if (t.includes('insert into "uts"."subject_operations"')) {
    pgState.receipts.push({
      operation: String(query.values[1]),
      target: String(query.values[2]),
      entries: JSON.parse(String(query.values[4])) as Receipt['entries'],
    });
    return { rows: [] };
  }
  return { rows: [] };
}

let signingKey: CryptoKey;
let jwks: JwksDocument;

beforeAll(async () => {
  const pair = await generateKeyPair('ES256', { extractable: true });
  signingKey = pair.privateKey;
  const jwk = await exportJWK(pair.publicKey);
  jwks = { keys: [{ kty: 'EC', crv: jwk.crv, x: jwk.x, y: jwk.y, kid: 'k1', alg: 'ES256' }] };
});

beforeEach(() => {
  pgState.reset();
});

afterEach(() => {
  vi.restoreAllMocks();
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

function makeDeps(context: WaitUntil, published: FeedEntry[][]): SsfDeps {
  const transmitter: SsfTransmitter = { issuer: ISSUER, provider: 'google' };
  const env = {
    IDENTITY_STORE: { connectionString: 'postgres://unused' },
  } as unknown as Env;
  const base = ssfDeps(env, context, config, [transmitter]);
  if (base.store === null) throw new Error('expected an identity-store bound SSF store');
  return {
    ...base,
    jwks: async () => jwks,
    nowSeconds: () => NOW,
    store: {
      ...base.store,
      publish: async entries => {
        pgState.events.push('publish');
        published.push(entries.map(entry => Object.assign({}, entry)));
        return 'published';
      },
    },
  };
}

function post(body: string): Request {
  return new Request(`${AUDIENCE}/ssf/events`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/secevent+jwt',
      'CF-Connecting-IP': '198.51.100.7',
    },
    body,
  });
}

describe('SSF identity-store batching', () => {
  it('reuses one connection and one transaction with sorted subject locks', async () => {
    pgState.knownAccounts = ['acct-b', 'acct-a'];
    const { context, promises } = waitUntilCollector();
    const published: FeedEntry[][] = [];
    const deps = makeDeps(context, published);

    const response = await handleSsfEvents(post(await signSet()), deps);
    await drain(promises);

    expect(response.status).toBe(202);
    expect(pgState.clients).toHaveLength(1);
    expect(pgState.queries.every(query => query.clientId === 1)).toBe(true);
    expect(pgState.txCount).toBe(1);
    const begin = pgState.queries.find(query => /^\s*begin\b/i.test(query.text));
    expect(begin?.text).toContain("SET LOCAL transaction_timeout = '35000ms'");

    const locks = pgState.queries
      .filter(query => query.text.toLowerCase().includes('pg_advisory_xact_lock'))
      .map(query => query.values[0]);
    expect(locks).toEqual(['acct-a', 'acct-b']);

    expect(pgState.events.indexOf('end:1')).toBeGreaterThan(-1);
    expect(pgState.events.indexOf('end:1')).toBeLessThan(pgState.events.indexOf('publish'));
    expect(published.flat()).toHaveLength(4);

    expect(pgState.receipts.map(receipt => [receipt.operation, receipt.target])).toEqual([
      ['end_browser_sessions', 'acct-b'],
      ['end_device_sessions', 'acct-b'],
      ['end_browser_sessions', 'acct-a'],
      ['end_device_sessions', 'acct-a'],
    ]);
    for (const receipt of pgState.receipts) {
      expect(receipt.entries).toHaveLength(1);
    }
    expect(new Set(pgState.receipts.flatMap(receipt => receipt.entries.map(e => e.id))).size).toBe(
      4
    );
  });

  it('opens one connection for the lookup and no transaction without accounts', async () => {
    pgState.knownAccounts = [];
    const { context, promises } = waitUntilCollector();
    const published: FeedEntry[][] = [];
    const deps = makeDeps(context, published);

    const response = await handleSsfEvents(post(await signSet()), deps);
    await drain(promises);

    expect(response.status).toBe(202);
    expect(pgState.clients).toHaveLength(1);
    expect(pgState.clients.every(client => client.ended)).toBe(true);
    expect(pgState.txCount).toBe(0);
    expect(pgState.receipts).toEqual([]);
    expect(published.flat()).toEqual([]);
  });

  it.each([
    ['lookup', '"sign_in_methods"'],
    ['batch', 'pg_advisory_xact_lock'],
  ])(
    'ends the held client and answers 503 when the %s fails retryably',
    async (_stage, endpoint) => {
      const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      pgState.knownAccounts = ['acct-a'];
      pgState.failQuery = endpoint;
      const { context, promises } = waitUntilCollector();
      const published: FeedEntry[][] = [];
      const deps = makeDeps(context, published);

      const response = await handleSsfEvents(post(await signSet()), deps);
      await drain(promises);

      expect(response.status).toBe(503);
      expect(response.headers.get('Retry-After')).toBe('2');
      expect(published).toEqual([]);
      expect(pgState.clients).toEqual([{ id: 1, ended: true }]);
      expect(pgState.events).toContain('end:1');
      expect(errors).toHaveBeenCalledWith(
        JSON.stringify({ event: 'uts.ssf.store_failed', failure: 'retryable', sqlState: '40001' })
      );
    }
  );
});
