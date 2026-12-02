import { env } from 'cloudflare:test';
import { expect, it, vi } from 'vitest';
import type { Env } from '../../src/env';
import { handleDirectIngestRequest } from '../../src/ingest/direct-ingest';

const sessionId = 'ses_personal_diff_io_00000001';
const kiloUserId = 'fixture-personal-diff-owner';

vi.mock('@kilocode/db/client', () => ({
  getWorkerDb: () => ({
    select: () => ({
      from: () => ({ where: () => ({ limit: async () => [{ sessionId }] }) }),
    }),
  }),
}));

it('writes a live personal edit and returns that version from the guarded reader', async () => {
  const bindings: Env = {
    ...env,
    USER_BEARER_ACCEPT: 'legacy-and-uts',
    DIRECT_INGEST_PERCENT: '100',
    DIRECT_INGEST_MAX_BYTES: '4194304',
  };
  const stub = env.SESSION_INGEST_DO.getByName(`${kiloUserId}/${sessionId}`);
  const file = { file: 'personal.ts', patch: '+export {}', additions: 1, deletions: 0 };
  const bytes = new TextEncoder().encode(
    JSON.stringify({ data: [{ type: 'session_diff', data: [file], orgId: null }] })
  );
  const body = new Response(bytes).body;
  if (body === null) throw new Error('missing fixture body');
  const received = await handleDirectIngestRequest({
    env: bindings,
    body,
    contentLength: String(bytes.byteLength),
    kiloUserId,
    sessionId,
    ingestVersion: 1,
    ingestedAt: 1000,
    ingestRequestId: crypto.randomUUID(),
  });
  expect(received.status).toBe(200);
  expect(await stub.readPersonalSessionDiff()).toEqual({ kind: 'value', files: [file] });
});
