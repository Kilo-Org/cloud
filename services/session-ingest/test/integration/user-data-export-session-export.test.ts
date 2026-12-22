import { env, runInDurableObject } from 'cloudflare:test';
import { STS_ISSUERS, STS_SESSION_INGEST_SESSION_EXPORT_READ } from '@kilocode/sts-contracts';
import {
  serviceClaims,
  signToken,
  testSigner,
  type TestSigner,
} from '@kilocode/sts-contracts/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { userDataExportApi } from '../../src/routes/user-data-export';

const dbState = vi.hoisted(() => ({ rows: [] as Array<{ session_id: string }> }));

vi.mock('@kilocode/db/client', () => ({
  getWorkerDb: () => ({
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => dbState.rows,
        }),
      }),
    }),
  }),
}));

const OWNER = 'usr_synthetic_export_owner';
const SESSION = 'ses_12345678901234567890123456';
const ISSUER = STS_ISSUERS.production;
const { audience, scope } = STS_SESSION_INGEST_SESSION_EXPORT_READ;

let signer: TestSigner;

beforeAll(async () => {
  signer = await testSigner();
});

beforeEach(() => {
  dbState.rows = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url !== `${ISSUER}/.well-known/jwks.json`) {
      throw new Error('Unexpected fixture network request');
    }
    return Response.json(signer.jwks);
  });
});

afterAll(() => {
  vi.unstubAllGlobals();
});

async function seedTranscript(r2Key: string) {
  const stub = env.SESSION_INGEST_DO.getByName(`${OWNER}/${SESSION}`);
  await env.SESSION_INGEST_R2.put(
    r2Key,
    JSON.stringify({ type: 'text', text: 'synthetic r2 body canary' })
  );
  await runInDurableObject(stub, (_instance, { storage }) => {
    const rows: Array<[string, string, string, string | null, number]> = [
      ['session', 'session', JSON.stringify({ id: SESSION, title: 'Synthetic title' }), null, 1],
      [
        'message/msg_synthetic',
        'message',
        JSON.stringify({ id: 'msg_synthetic', content: 'synthetic inline canary' }),
        null,
        2,
      ],
      ['part/msg_synthetic/part_r2', 'part', '{}', r2Key, 3],
    ];
    for (const [itemId, itemType, data, dataR2Key, ingestedAt] of rows) {
      storage.sql.exec(
        'INSERT INTO ingest_items (item_id, item_type, item_data, item_data_r2_key, ingested_at) VALUES (?, ?, ?, ?, ?)',
        itemId,
        itemType,
        data,
        dataR2Key,
        ingestedAt
      );
    }
  });
  return stub;
}

function routeEnv() {
  return {
    SESSION_INGEST_DO: env.SESSION_INGEST_DO,
    SESSION_INGEST_R2: env.SESSION_INGEST_R2,
    HYPERDRIVE: env.HYPERDRIVE,
    WORKER_ENV: 'production',
    STS_ENVIRONMENT: 'production',
  } as never;
}

function exportRequest(headers: Record<string, string>) {
  return {
    method: 'GET',
    headers,
  };
}

describe('user-data-export session transcript stream', () => {
  it('serves inline Durable Object items and R2-offloaded bodies through the authenticated route', async () => {
    const r2Key = `items/${OWNER}/${SESSION}/part/msg_synthetic/part_r2/1`;
    const stub = await seedTranscript(r2Key);
    dbState.rows = [{ session_id: SESSION }];
    const bearer = await signToken(
      signer,
      serviceClaims({
        issuer: ISSUER,
        workload: 'user-data-export',
        audience,
        scope,
      })
    );

    try {
      const response = await userDataExportApi.request(
        `/internal/user-data-export/session/${SESSION}/export`,
        exportRequest({
          authorization: `Bearer ${bearer}`,
          'x-kilo-user-id': OWNER,
        }),
        routeEnv(),
        { props: { caller: 'user-data-export' }, waitUntil: () => undefined } as never
      );

      expect(response.status).toBe(200);
      const text = await response.text();
      expect(text).toContain('synthetic inline canary');
      expect(text).toContain('synthetic r2 body canary');
      expect(text).toContain('Synthetic title');
    } finally {
      await env.SESSION_INGEST_R2.delete(r2Key);
      await stub.clear();
    }
  });

  it('returns 404 without reading the Durable Object when the live owner row is absent', async () => {
    const r2Key = `items/${OWNER}/${SESSION}/part/msg_synthetic/part_r2/1`;
    const stub = await seedTranscript(r2Key);
    dbState.rows = [];
    const bearer = await signToken(
      signer,
      serviceClaims({
        issuer: ISSUER,
        workload: 'user-data-export',
        audience,
        scope,
      })
    );

    try {
      const response = await userDataExportApi.request(
        `/internal/user-data-export/session/${SESSION}/export`,
        exportRequest({
          authorization: `Bearer ${bearer}`,
          'x-kilo-user-id': OWNER,
        }),
        routeEnv(),
        { props: { caller: 'user-data-export' }, waitUntil: () => undefined } as never
      );

      expect(response.status).toBe(404);
      await expect(response.json()).resolves.toEqual({ error: 'session_not_found' });
    } finally {
      await env.SESSION_INGEST_R2.delete(r2Key);
      await stub.clear();
    }
  });

  it('refuses an unauthenticated call to the export transcript route', async () => {
    const response = await userDataExportApi.request(
      `/internal/user-data-export/session/${SESSION}/export`,
      { headers: {} },
      routeEnv(),
      { props: { caller: 'user-data-export' }, waitUntil: () => undefined } as never
    );
    expect(response.status).toBe(401);
  });
});
