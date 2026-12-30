import { NextRequest } from 'next/server';
const mockFindFirst = jest.fn();
jest.mock('@/lib/internal-api-auth', () => ({
  authorizeInternalServiceRequest: jest.fn(async () => ({ credential: 'legacy' })),
}));
jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {
    query: {
      byoc_connections: { findFirst: (...args: unknown[]) => mockFindFirst(...args) },
    },
  },
}));

import { GET } from './route';

const ownerId = '00000000-0000-4000-8000-000000000001';
const credentialId = '00000000-0000-4000-8000-000000000002';

function row(overrides: Record<string, unknown> = {}) {
  return {
    id: credentialId,
    provider: 'aws-ec2',
    organization_id: ownerId,
    user_id: null,
    setup_status: 'ready',
    credentials_encrypted: { ciphertext: 'value' },
    ...overrides,
  };
}

function request(query: string) {
  return new NextRequest(`https://app.example.test/api/internal/byoc/connections?${query}`);
}

beforeEach(() => {
  mockFindFirst.mockReset();
});

describe('GET /api/internal/byoc/connections', () => {
  it('returns a valid organization connection', async () => {
    mockFindFirst.mockResolvedValue(row());
    const response = await GET(request(`provider=aws-ec2&organizationId=${ownerId}`));
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(await response.json()).toEqual({
      credentialId,
      setupStatus: 'ready',
      credentialsEncrypted: { ciphertext: 'value' },
      organizationId: ownerId,
    });
  });

  it('returns a valid user connection', async () => {
    mockFindFirst.mockResolvedValue(row({ organization_id: null, user_id: 'oauth/user-one' }));
    const response = await GET(request('provider=aws-ec2&userId=oauth/user-one'));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      credentialId,
      setupStatus: 'ready',
      credentialsEncrypted: { ciphertext: 'value' },
      userId: 'oauth/user-one',
    });
  });

  it.each([
    `provider=aws-ec2&credentialId=not-a-uuid`,
    `provider=gcp&organizationId=${ownerId}`,
    `organizationId=${ownerId}`,
    `provider=aws-ec2&organizationId=${ownerId}&userId=oauth/user-one`,
  ])('rejects invalid query %s with 400', async query => {
    const response = await GET(request(query));
    expect(response.status).toBe(400);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(mockFindFirst).not.toHaveBeenCalled();
  });

  it('returns 404 when the connection is missing', async () => {
    mockFindFirst.mockResolvedValue(undefined);
    const response = await GET(request(`provider=aws-ec2&organizationId=${ownerId}`));
    expect(response.status).toBe(404);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
  });

  it.each([
    ['invalid setup status', { setup_status: 'unknown' }],
    ['missing owner', { organization_id: null, user_id: null }],
    ['invalid credential id', { id: 'not-a-uuid' }],
  ])('returns 500 for a corrupt row with %s', async (_label, override) => {
    mockFindFirst.mockResolvedValue(row(override));
    const response = await GET(request(`provider=aws-ec2&organizationId=${ownerId}`));
    expect(response.status).toBe(500);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
  });
});
