import {
  SECURITY_ANALYSIS_RESULT_PATH,
  SECURITY_ANALYSIS_RESULT_RESOURCE_PATH,
  STS_ISSUERS,
  STS_SESSION_INGEST_SECURITY_ANALYSIS_RESULT_READ,
  SecurityAnalysisResultRequestSchema,
} from '@kilocode/sts-contracts';
import {
  sessionIdSchema,
  storedCloudAgentSessionIdSchema,
} from '@kilocode/session-ingest-contracts';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  serviceClaims,
  signToken,
  testSigner,
  type TestSigner,
} from '@kilocode/sts-contracts/testing';
import { securityAnalysisResultApi } from './security-analysis-result';

const { lookup, readText } = vi.hoisted(() => ({
  lookup: vi.fn(),
  readText: vi.fn(async () => ({ kind: 'value', text: 'Bounded analysis result' })),
}));

vi.mock('@kilocode/db/client', () => ({
  getWorkerDb: () => ({
    select: () => ({
      from: () => {
        const query = { innerJoin: () => query, where: () => ({ limit: lookup }) };
        return query;
      },
    }),
  }),
}));
vi.mock('../dos/SessionIngestDO', () => ({
  getSessionIngestDO: () => ({ readLatestAssistantResult: readText }),
}));

const fixture = {
  findingId: '6b09f898-0ed1-4b20-ac77-d77bfc84a396',
  claim: '9d4e3e28-3c30-4df2-a789-5d72102a44cf',
  cloudAgentSessionId: 'agent_fixture',
  kiloSessionId: 'ses_12345678901234567890123456',
};
const attempt = { claim: fixture.claim, userId: 'usr_fixture' };
const { scope } = STS_SESSION_INGEST_SECURITY_ANALYSIS_RESULT_READ;
const issuer = STS_ISSUERS.production;
let signer: TestSigner;

beforeAll(async () => {
  signer = await testSigner();
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = input instanceof Request ? input.url : String(input);
    expect(url).toBe(`${issuer}/.well-known/jwks.json`);
    return Response.json(signer.jwks);
  });
  lookup.mockResolvedValue([attempt]);
});

afterEach(() => vi.unstubAllGlobals());

async function readResult(workload = 'security-auto-analysis', claim = fixture.claim) {
  const token = await signToken(
    signer,
    serviceClaims({ issuer, workload, audience: 'session-ingest', scope })
  );
  return securityAnalysisResultApi.request(
    SECURITY_ANALYSIS_RESULT_PATH,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...fixture, claim }),
    },
    { STS_ENVIRONMENT: 'production', HYPERDRIVE: { connectionString: 'fixture' } }
  );
}

describe('scoped security analysis result read', () => {
  it('pins the shared security analysis result endpoint paths', () => {
    expect(SECURITY_ANALYSIS_RESULT_RESOURCE_PATH).toBe('/internal/security-analysis');
    expect(SECURITY_ANALYSIS_RESULT_PATH).toBe('/internal/security-analysis/result');
  });

  it('rejects other workloads and deterministic restart claims without reading a result', async () => {
    expect((await readResult('web')).status).toBe(403);
    expect(
      (await readResult('security-auto-analysis', `manual-restart:${fixture.claim}`)).status
    ).toBe(400);
    expect(lookup).not.toHaveBeenCalled();
    expect(readText).not.toHaveBeenCalled();
  });

  it('accepts a stored cloud agent session id up to the shared reader contract', async () => {
    const token = await signToken(
      signer,
      serviceClaims({
        issuer,
        workload: 'security-auto-analysis',
        audience: 'session-ingest',
        scope,
      })
    );
    const cloudAgentSessionId = `workspace_${'a'.repeat(190)}`;
    expect(cloudAgentSessionId).toHaveLength(200);
    const result = await securityAnalysisResultApi.request(
      SECURITY_ANALYSIS_RESULT_PATH,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...fixture, cloudAgentSessionId }),
      },
      { STS_ENVIRONMENT: 'production', HYPERDRIVE: { connectionString: 'fixture' } }
    );
    expect(result.status).toBe(200);
    await expect(result.json()).resolves.toEqual({ text: 'Bounded analysis result' });
  });

  it('rejects a request that violates the shared result request schema before lookup', async () => {
    const token = await signToken(
      signer,
      serviceClaims({
        issuer,
        workload: 'security-auto-analysis',
        audience: 'session-ingest',
        scope,
      })
    );
    const result = await securityAnalysisResultApi.request(
      SECURITY_ANALYSIS_RESULT_PATH,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...fixture, kiloSessionId: 'ses_short' }),
      },
      { STS_ENVIRONMENT: 'production', HYPERDRIVE: { connectionString: 'fixture' } }
    );
    expect(result.status).toBe(400);
    expect(lookup).not.toHaveBeenCalled();
    expect(readText).not.toHaveBeenCalled();
  });

  it('requires the current private claim and returns only the result text', async () => {
    expect((await readResult('security-auto-analysis', crypto.randomUUID())).status).toBe(404);
    expect(readText).not.toHaveBeenCalled();
    const result = await readResult();
    expect(result.status).toBe(200);
    expect(result.headers.get('cache-control')).toBe('no-store');
    await expect(result.json()).resolves.toEqual({ text: 'Bounded analysis result' });
  });
});

describe('security analysis result contract parity', () => {
  it('agrees with canonical session-id schemas on valid and boundary inputs', () => {
    const {
      cloudAgentSessionId: contractCloudAgentSessionId,
      kiloSessionId: contractKiloSessionId,
    } = SecurityAnalysisResultRequestSchema.shape;

    const cloudAgentSessionIds = ['agent_fixture', 'a', 'a'.repeat(256), '', 'a'.repeat(257)];
    for (const cloudAgentSessionId of cloudAgentSessionIds) {
      const canonical = storedCloudAgentSessionIdSchema.safeParse(cloudAgentSessionId).success;
      expect(contractCloudAgentSessionId.safeParse(cloudAgentSessionId).success).toBe(canonical);
      expect(
        SecurityAnalysisResultRequestSchema.safeParse({ ...fixture, cloudAgentSessionId }).success
      ).toBe(canonical);
    }

    const kiloSessionIds = [
      fixture.kiloSessionId,
      `ses_${'a'.repeat(25)}`,
      'ses_short',
      `ses_${'a'.repeat(27)}`,
      `xyz_${'a'.repeat(26)}`,
    ];
    for (const kiloSessionId of kiloSessionIds) {
      const canonical = sessionIdSchema.safeParse(kiloSessionId).success;
      expect(contractKiloSessionId.safeParse(kiloSessionId).success).toBe(canonical);
      expect(
        SecurityAnalysisResultRequestSchema.safeParse({ ...fixture, kiloSessionId }).success
      ).toBe(canonical);
    }
  });
});
