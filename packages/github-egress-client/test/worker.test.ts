import type * as ServiceTokenClientModule from '@kilocode/service-token-client';
import type { MintBinding, ServiceTokens } from '@kilocode/service-token-client';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { createWorkerGitHubEgressFetch } from '../src/worker';

const createWorkerServiceTokensMock = vi.hoisted(() => vi.fn());
vi.mock('@kilocode/service-token-client', async importOriginal => ({
  ...(await importOriginal<typeof ServiceTokenClientModule>()),
  createWorkerServiceTokens: createWorkerServiceTokensMock,
}));

const EGRESS_ORIGIN = 'https://egress.example.com';
const CALLER = 'cloudflare-security-sync';
const ORGANIZATION_ID = '11111111-2222-3333-4444-555555555555';
const STS_TOKEN = 'sts-example-service-token';

function binding(): MintBinding {
  return { mintTokens: vi.fn() };
}

function fakeTokens(): ServiceTokens {
  return { get: vi.fn(async () => STS_TOKEN) };
}

let logSpy: MockInstance<typeof console.log>;

beforeEach(() => {
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  createWorkerServiceTokensMock.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('createWorkerGitHubEgressFetch', () => {
  it('sends a call through the egress with the caller scope and organization', async () => {
    const transport = vi.fn(async () => Response.json({ id: 101 }));
    const serviceTokens = fakeTokens();
    const githubFetch = createWorkerGitHubEgressFetch(
      { GITHUB_EGRESS_ORIGIN: EGRESS_ORIGIN },
      CALLER,
      ORGANIZATION_ID,
      { serviceTokens, transport }
    );

    const response = await githubFetch('https://api.github.com/repositories/7/dependabot/alerts', {
      headers: { Authorization: 'Bearer installation-token' },
    });
    expect(response.status).toBe(200);

    const [request] = transport.mock.calls[0] as unknown as [Request, RequestInit];
    expect(request.url).toBe(
      `${EGRESS_ORIGIN}/${CALLER}/api.github.com/repositories/7/dependabot/alerts`
    );
    expect(request.headers.get('X-Kilo-Org')).toBe(ORGANIZATION_ID);
    expect(request.headers.get('Kilo-Egress-Authorization')).toBe(`Bearer ${STS_TOKEN}`);
    expect(serviceTokens.get).toHaveBeenCalledWith(
      { audience: 'github-egress-rest', scope: `github-egress-rest:${CALLER}` },
      undefined
    );
  });

  it('fails closed when the origin is missing', () => {
    expect(() =>
      createWorkerGitHubEgressFetch({}, CALLER, ORGANIZATION_ID, {
        serviceTokens: fakeTokens(),
      })
    ).toThrow(TypeError);
    expect(logSpy).toHaveBeenCalledWith(
      JSON.stringify({
        event: 'github_egress_client_failed',
        code: 'egress_invalid_configuration',
        duration_ms: 0,
      })
    );
  });

  it('logs a stable failure and fails closed when the STS binding is missing', () => {
    expect(() =>
      createWorkerGitHubEgressFetch(
        { GITHUB_EGRESS_ORIGIN: EGRESS_ORIGIN },
        CALLER,
        ORGANIZATION_ID
      )
    ).toThrow('STS');
    expect(logSpy).toHaveBeenCalledWith(
      JSON.stringify({
        event: 'github_egress_client_failed',
        code: 'egress_sts_binding_missing',
        duration_ms: 0,
      })
    );
    expect(logSpy).toHaveBeenCalledTimes(1);
  });

  it('keeps one service-token client per STS binding', async () => {
    const client = fakeTokens();
    createWorkerServiceTokensMock.mockReturnValue(client);
    const sts = binding();
    const transport = vi.fn(async () => Response.json({ id: 101 }));
    const first = createWorkerGitHubEgressFetch(
      { GITHUB_EGRESS_ORIGIN: EGRESS_ORIGIN, STS: sts },
      CALLER,
      ORGANIZATION_ID,
      { transport }
    );
    const second = createWorkerGitHubEgressFetch(
      { GITHUB_EGRESS_ORIGIN: EGRESS_ORIGIN, STS: sts },
      CALLER,
      ORGANIZATION_ID,
      { transport }
    );

    await first('https://api.github.com/repos/o/r');
    await second('https://api.github.com/repos/o/r');

    expect(createWorkerServiceTokensMock).toHaveBeenCalledOnce();
    expect(createWorkerServiceTokensMock).toHaveBeenCalledWith(sts);
    expect(client.get).toHaveBeenCalledTimes(2);
  });
});
