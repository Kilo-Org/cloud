import { afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';
import type { ServiceTokenRequest } from '@kilocode/service-token-client';
import type * as StsTokensType from '@kilocode/web-shared/lib/sts-service-tokens';
import type * as TrpcType from './cloud-agent-client';

jest.mock('@kilocode/web-shared/lib/sts-service-tokens', () => ({
  stsServiceToken: jest.fn(),
  stsServiceTokenFrom: jest.fn(),
  stsCallerToken: jest.fn(),
  stsTokenFailure: jest.fn(() => ({ errorName: 'FixtureMintFailure' })),
}));
jest.mock('@kilocode/web-shared/lib/internal-api-secret', () => ({
  readInternalApiSecret: jest.fn(),
}));

const portOffset = 1800;
const basePort = 8794;
let StsTokens: typeof StsTokensType;
let CloudAgentNextClient: typeof TrpcType.CloudAgentNextClient;

beforeAll(async () => {
  delete process.env.VERCEL;
  delete process.env.VERCEL_ENV;
  delete process.env.VERCEL_TARGET_ENV;
  process.env.KILO_STS_WORKLOAD = 'web';
  process.env.KILO_PORT_OFFSET = String(portOffset);
  process.env.STS_URL = `http://localhost:${8825 + portOffset}`;
  process.env.CLOUD_AGENT_NEXT_API_URL = `http://localhost:${basePort + portOffset}`;
  StsTokens = await import('@kilocode/web-shared/lib/sts-service-tokens');
  ({ CloudAgentNextClient } = await import('./cloud-agent-client'));
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('Cloud Agent Next Web sender with a local port offset at module load', () => {
  it('resolves the canonical local worker origin exactly once', async () => {
    const mint = jest.mocked(StsTokens.stsCallerToken);
    mint.mockReset();
    mint.mockImplementation(async (_environment, request: ServiceTokenRequest) => request.scope);
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(Response.json({ result: { data: {} } }));

    await new CloudAgentNextClient('customer-fixture', { delegatedAuthority: true }).prepareSession(
      {
        prompt: 'fixture',
        mode: 'code',
        model: 'fixture-model',
        githubRepo: 'owner/repo',
      }
    );

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [input, init] = fetchSpy.mock.calls[0]!;
    const request = new Request(input, init);
    expect(new URL(request.url).port).toBe(String(basePort + portOffset));
    expect(mint.mock.calls).toEqual([
      ['development', { audience: 'cloud-agent-next', scope: 'cloud-agent-next:session.prepare' }],
    ]);
  });
});
