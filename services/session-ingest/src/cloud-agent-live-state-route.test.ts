import { STS_ISSUERS } from '@kilocode/sts-contracts';
import { resetInternalAuthObservation } from '@kilocode/worker-utils/internal-auth-observation';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class DurableObject {
    constructor(_state: unknown, _env: unknown) {}
  },
  WorkerEntrypoint: class WorkerEntrypoint {},
}));

vi.mock('@kilocode/db/client', () => ({
  getWorkerDb: vi.fn(),
}));

vi.mock('./dos/SessionIngestDO', () => ({
  getSessionIngestDO: vi.fn(),
  SessionIngestDO: class SessionIngestDO {},
}));

vi.mock('./dos/SessionAccessCacheDO', () => ({
  SessionAccessCacheDO: class SessionAccessCacheDO {},
  getSessionAccessCacheDO: vi.fn(),
}));

vi.mock('./dos/UserConnectionDO', () => ({
  getUserConnectionDO: vi.fn(),
}));

vi.mock('./services/cloud-agent-live-state', () => ({
  deliverCloudAgentLiveState: vi.fn(),
  publishAuthorizedCloudAgentLiveState: vi.fn(),
}));

import { app } from './index';
import { publishAuthorizedCloudAgentLiveState } from './services/cloud-agent-live-state';
import {
  CLOUD_AGENT_LIVE_STATE_SCOPE,
  LIVE_STATE_SENDER,
  LIVE_STATE_STS_AUDIENCE,
} from './cloud-agent-live-state-auth';
import {
  serviceClaims,
  signToken,
  testSigner,
  type TestSigner,
} from '@kilocode/sts-contracts/testing';

const ISSUER = STS_ISSUERS.production;
const JWKS_URL = `${ISSUER}/.well-known/jwks.json`;
const ROUTE = '/internal/cloud-agent/live-state';
const cloudAgentSessionId = 'workspace_11111111-1111-4111-8111-111111111111';
const BODY = JSON.stringify({
  version: 1,
  identity: {
    kiloUserId: 'user-1',
    kiloSessionId: 'ses_12345678901234567890123456',
    cloudAgentSessionId,
    organizationId: null,
    worktreeId: null,
  },
  update: { kind: 'wakeup', cloudAgentSessionId },
});

const env = {
  STS_ENVIRONMENT: 'production',
  HYPERDRIVE: { connectionString: 'postgres://unused' },
};

let signer: TestSigner;

beforeAll(async () => {
  signer = await testSigner();
});

beforeEach(() => {
  vi.resetAllMocks();
  resetInternalAuthObservation();
  vi.mocked(publishAuthorizedCloudAgentLiveState).mockResolvedValue('published');
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Serves the stand-in key set at the production STS issuer; records every outbound fetch. */
function stubFetch() {
  const urls: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : String(input);
      urls.push(url);
      if (url === JWKS_URL) return Response.json({ keys: signer.jwks.keys });
      return new Response('unexpected', { status: 599 });
    })
  );
  return urls;
}

async function token(overrides: { workload?: string; scope?: string } = {}) {
  return await signToken(signer, {
    ...serviceClaims({
      issuer: ISSUER,
      workload: overrides.workload ?? LIVE_STATE_SENDER,
      audience: LIVE_STATE_STS_AUDIENCE,
      scope: overrides.scope ?? CLOUD_AGENT_LIVE_STATE_SCOPE,
    }),
  });
}

async function call(headers: Record<string, string>, body = BODY) {
  return await app.request(
    ROUTE,
    { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body },
    env
  );
}

describe('POST /internal/cloud-agent/live-state', () => {
  it('admits only the Cloud Agent Next workload scope', async () => {
    stubFetch();
    const res = await call({ authorization: `Bearer ${await token()}` });

    expect(res.status).toBe(204);
    expect(publishAuthorizedCloudAgentLiveState).toHaveBeenCalledTimes(1);
  });

  it('refuses another workload even with the right scope name', async () => {
    stubFetch();
    const res = await call({ authorization: `Bearer ${await token({ workload: 'web' })}` });

    expect(res.status).toBe(403);
    expect(publishAuthorizedCloudAgentLiveState).not.toHaveBeenCalled();
  });

  it('refuses a Cloud Agent Next token minted for another scope', async () => {
    stubFetch();
    const res = await call({
      authorization: `Bearer ${await token({ scope: 'session-ingest:session-access.invalidate' })}`,
    });

    expect(res.status).toBe(403);
    expect(publishAuthorizedCloudAgentLiveState).not.toHaveBeenCalled();
  });

  it('refuses the retired shared secret and a missing bearer', async () => {
    stubFetch();
    expect((await call({ 'X-Internal-Secret': 'synthetic' })).status).toBe(401);
    expect((await call({})).status).toBe(401);
    expect(publishAuthorizedCloudAgentLiveState).not.toHaveBeenCalled();
  });

  it('caps the body before parsing it', async () => {
    stubFetch();
    const res = await call(
      { authorization: `Bearer ${await token()}` },
      JSON.stringify({
        version: 1,
        identity: {},
        update: { blob: 'x'.repeat(40_000) },
      })
    );

    expect(res.status).toBe(413);
    expect(publishAuthorizedCloudAgentLiveState).not.toHaveBeenCalled();
  });

  it('answers a refused publication with 403 instead of a delivered 204', async () => {
    stubFetch();
    vi.mocked(publishAuthorizedCloudAgentLiveState).mockResolvedValue('refused');

    const res = await call({ authorization: `Bearer ${await token()}` });

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ success: false, error: 'Publication refused' });
  });

  it('answers an oversized update with 413 instead of a delivered 204', async () => {
    stubFetch();
    vi.mocked(publishAuthorizedCloudAgentLiveState).mockResolvedValue('too_large');

    const res = await call({ authorization: `Bearer ${await token()}` });

    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ success: false, error: 'Publication too large' });
  });

  it('rejects an invalid frame after the body cap', async () => {
    stubFetch();
    const res = await call({ authorization: `Bearer ${await token()}` }, '{"version":2}');

    expect(res.status).toBe(400);
    expect(publishAuthorizedCloudAgentLiveState).not.toHaveBeenCalled();
  });

  it('answers 503 when the authorization read fails', async () => {
    stubFetch();
    vi.mocked(publishAuthorizedCloudAgentLiveState).mockRejectedValue(new Error('database down'));

    const res = await call({ authorization: `Bearer ${await token()}` });

    expect(res.status).toBe(503);
  });
});
