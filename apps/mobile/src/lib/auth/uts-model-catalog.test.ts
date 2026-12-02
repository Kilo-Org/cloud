import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchOrganizationDefaults } from './uts-organizations';
import { fetchGatewayModels } from './uts-gateway';

const { request, accessToken } = vi.hoisted(() => ({
  request: vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(),
  accessToken: vi.fn(),
}));
vi.mock('expo/fetch', () => ({ fetch: request }));
vi.mock('@/lib/auth/uts-session', () => ({ mobileAccessToken: accessToken }));
vi.mock('@/lib/auth/uts-config', () => ({
  GATEWAY_SCOPE: 'kilo-gateway:inference',
  ORGANIZATIONS_SCOPE: 'kilo-api:organizations.read',
  mobileUtsConfig: () => ({ environment: 'production' }),
}));
vi.mock('@/lib/auth/auth-epoch', () => ({
  currentAuthEpoch: () => 7,
  isCurrentAuthEpoch: () => true,
}));

const GATEWAY_ORIGIN = 'https://ai-gateway.kilo.ai';
const KILO_API_ORIGIN = 'https://app.kilo.ai';
const EPOCH = 7;

function sentRequest(index = 0) {
  const [url, init] = request.mock.calls[index] ?? [];
  if (url === undefined) {
    throw new Error('Expected the adapter to send a request');
  }
  return { url, headers: new Headers(init?.headers) };
}

beforeEach(() => {
  request.mockReset().mockResolvedValue(Response.json({ data: [] }));
  accessToken.mockReset();
  accessToken.mockResolvedValue('token-1');
});

describe('gateway model catalogue', () => {
  it('names the organization and carries the gateway grant', async () => {
    await fetchGatewayModels('org_1');

    const { url, headers } = sentRequest();
    expect(url).toBe(`${GATEWAY_ORIGIN}/api/v1/models`);
    expect(headers.get('x-kilocode-organizationid')).toBe('org_1');
    expect(headers.get('authorization')).toBe('Bearer token-1');
    expect(accessToken).toHaveBeenCalledWith('kilo-gateway:inference', GATEWAY_ORIGIN, EPOCH);
  });

  it('omits the organization header for a personal read', async () => {
    await fetchGatewayModels();

    const { headers } = sentRequest();
    expect(headers.get('x-kilocode-organizationid')).toBeNull();
    expect(headers.get('authorization')).toBe('Bearer token-1');
  });

  it('asks for the shared-services audience only when an organization names it', async () => {
    await fetchGatewayModels('org_1', 'shared_services');
    await fetchGatewayModels('org_1', 'member');
    await fetchGatewayModels(undefined, 'shared_services');
    expect(sentRequest().url).toBe(`${GATEWAY_ORIGIN}/api/v1/models?audience=shared_services`);
    expect(sentRequest(1).url).toBe(`${GATEWAY_ORIGIN}/api/v1/models`);
    expect(sentRequest(2).url).toBe(`${GATEWAY_ORIGIN}/api/v1/models`);
    expect(sentRequest(2).headers.get('x-kilocode-organizationid')).toBeNull();
  });
});

describe('organization defaults', () => {
  it('reads the organization endpoint with the organizations grant', async () => {
    await fetchOrganizationDefaults('org_1');

    const { url, headers } = sentRequest();
    expect(url).toBe(`${KILO_API_ORIGIN}/api/organizations/org_1/defaults`);
    expect(headers.get('authorization')).toBe('Bearer token-1');
    expect(accessToken).toHaveBeenCalledWith('kilo-api:organizations.read', KILO_API_ORIGIN, EPOCH);
  });
});
