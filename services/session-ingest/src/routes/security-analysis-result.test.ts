import { STS_ISSUERS, STS_SESSION_INGEST_SECURITY_ANALYSIS_RESULT_READ } from '@kilocode/sts-contracts';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { serviceClaims, signToken, testSigner, type TestSigner } from '../sts-token.test-fixture';
import { securityAnalysisResultApi } from './security-analysis-result';

const { lookup, sessionAccess, getStream } = vi.hoisted(() => ({
  lookup: vi.fn(),
  sessionAccess: vi.fn(),
  getStream: vi.fn(async () => Response.json({ messages: [] }).body),
}));

vi.mock('@kilocode/db/client', () => ({
  getWorkerDb: () => ({
    select: () => ({
      from: () => ({ innerJoin: () => ({ where: () => ({ limit: lookup }) }) }),
    }),
  }),
}));
vi.mock('@kilocode/worker-utils/cloud-agent-session-access', () => ({
  queryAccessibleCloudAgentSession: sessionAccess,
}));
vi.mock('../dos/SessionIngestDO', () => ({
  getSessionIngestDO: () => ({ getAllStream: getStream }),
}));

const fixture = {
  findingId: '6b09f898-0ed1-4b20-ac77-d77bfc84a396',
  claim: 'fixture-active-claim',
  cloudAgentSessionId: 'agent_fixture',
  kiloSessionId: 'ses_12345678901234567890123456',
};
const organizationId = 'd1ff63ca-2e0e-47c8-bbe0-ab2020a66132';
const attempt = { claim: fixture.claim, organizationId, personalOwner: null, userId: 'usr_fixture' };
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
  sessionAccess.mockResolvedValue({ kiloSessionId: fixture.kiloSessionId });
});

afterEach(() => vi.unstubAllGlobals());

async function readResult(workload = 'security-auto-analysis', claim = fixture.claim) {
  const token = await signToken(
    signer,
    serviceClaims({ issuer, workload, audience: 'session-ingest', scope })
  );
  return securityAnalysisResultApi.request(
    '/internal/security-analysis/result',
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...fixture, claim }),
    },
    { STS_ENVIRONMENT: 'production', HYPERDRIVE: { connectionString: 'fixture' } }
  );
}

describe('scoped security analysis result read', () => {
  it('checks workload and current claim before attempting a transcript read', async () => {
    expect((await readResult('web')).status).toBe(403);
    expect(lookup).not.toHaveBeenCalled();
    expect((await readResult('security-auto-analysis', 'replaced-claim')).status).toBe(404);
    expect(sessionAccess).not.toHaveBeenCalled();
    expect(getStream).not.toHaveBeenCalled();
  });

  it('requires the persisted actor and tenant to have the exact requested session', async () => {
    sessionAccess.mockResolvedValueOnce({ kiloSessionId: 'ses_different' });
    expect((await readResult()).status).toBe(404);
    expect(getStream).not.toHaveBeenCalled();
    expect(sessionAccess).toHaveBeenCalledWith(expect.anything(), {
      kiloUserId: attempt.userId,
      cloudAgentSessionId: fixture.cloudAgentSessionId,
      expectedOrganizationId: organizationId,
    });
    const result = await readResult();
    expect(result.status).toBe(200);
    await expect(result.json()).resolves.toEqual({ messages: [] });
  });
});
