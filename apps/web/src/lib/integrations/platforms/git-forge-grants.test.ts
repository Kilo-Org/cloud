import { randomUUID } from 'node:crypto';
import { webStsDeployment } from '@/lib/internal-api-auth';
import { stsServiceTokenFrom } from '@kilocode/web-shared/lib/sts-service-tokens';
import { migrateGitForgeGrant } from './git-forge-grants';

jest.mock('@/lib/internal-api-auth', () => ({ webStsDeployment: jest.fn() }));

jest.mock('@kilocode/web-shared/lib/sts-service-tokens', () => ({
  stsServiceTokenFrom: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session-config', () => ({
  ...jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/lib/uts-bff/browser-session-config'
  ),
  utsBrowserSessionServingEnvironment: jest.fn(() => 'production'),
}));

const USER = 'user-1';
const ORG = '123e4567-e89b-12d3-a456-426614174030';
const SCOPE = 'git-token-service:github-user-authorizations.read';

const mockWebStsDeployment = jest.mocked(webStsDeployment);
const mockStsServiceTokenFrom = jest.mocked(stsServiceTokenFrom);

let fetchSpy: jest.SpyInstance;

beforeEach(() => {
  jest.clearAllMocks();
  fetchSpy = jest.spyOn(globalThis, 'fetch');
  mockWebStsDeployment.mockResolvedValue({
    environment: 'production',
    issuer: 'https://sts.example.test',
    origin: 'https://app.example.test',
  });
  mockStsServiceTokenFrom.mockResolvedValue('synthetic-sts-token');
});

afterEach(() => {
  fetchSpy.mockRestore();
});

describe('migrateGitForgeGrant', () => {
  it('mints from the STS workload credential and reports the created grant', async () => {
    const grantId = randomUUID();
    fetchSpy.mockResolvedValue(Response.json({ grant_id: grantId }, { status: 201 }));

    await expect(migrateGitForgeGrant({ userId: USER, scopes: [SCOPE] })).resolves.toEqual({
      kind: 'created',
      grantId,
    });

    expect(mockStsServiceTokenFrom).toHaveBeenCalledWith('https://sts.example.test', {
      audience: 'uts',
      scope: 'uts:workflow-grant.migrate-git-forge',
    });
    const [input, init] = fetchSpy.mock.calls[0] ?? [];
    if (!(input instanceof URL)) throw new Error('the migration mint sent a relative request');
    expect(input.pathname).toBe('/internal/workflow-grants/migrate-git-forge');
    expect(init?.method).toBe('POST');
    expect(init?.headers).toEqual({
      Authorization: 'Bearer synthetic-sts-token',
      'Content-Type': 'application/json',
    });
    expect(JSON.parse(String(init?.body))).toEqual({ user_id: USER, scopes: [SCOPE] });
  });

  it('names the organization only when the grant is organization-scoped', async () => {
    fetchSpy.mockResolvedValue(Response.json({ grant_id: randomUUID() }, { status: 201 }));

    await migrateGitForgeGrant({ userId: USER, scopes: [SCOPE], org: ORG });

    const [, init] = fetchSpy.mock.calls[0] ?? [];
    expect(JSON.parse(String(init?.body))).toEqual({ user_id: USER, scopes: [SCOPE], org: ORG });
  });

  it.each([400, 403, 404])('treats %i as a final refusal for the row', async status => {
    fetchSpy.mockResolvedValue(Response.json({ error: 'refused' }, { status }));

    await expect(migrateGitForgeGrant({ userId: USER, scopes: [SCOPE] })).resolves.toEqual({
      kind: 'denied',
    });
  });

  it.each([500, 503])('treats %i as retryable', async status => {
    fetchSpy.mockResolvedValue(Response.json({ error: 'unavailable' }, { status }));

    await expect(migrateGitForgeGrant({ userId: USER, scopes: [SCOPE] })).resolves.toEqual({
      kind: 'unavailable',
    });
  });

  it('treats a transport failure as retryable', async () => {
    fetchSpy.mockRejectedValue(new TypeError('fetch failed'));

    await expect(migrateGitForgeGrant({ userId: USER, scopes: [SCOPE] })).resolves.toEqual({
      kind: 'unavailable',
    });
  });

  it('treats a success body without a grant id as retryable', async () => {
    fetchSpy.mockResolvedValue(Response.json({ grant_id: 'not-a-grant' }, { status: 201 }));

    await expect(migrateGitForgeGrant({ userId: USER, scopes: [SCOPE] })).resolves.toEqual({
      kind: 'unavailable',
    });
  });

  it('answers unavailable without a UTS connection', async () => {
    mockWebStsDeployment.mockResolvedValue(null);

    await expect(migrateGitForgeGrant({ userId: USER, scopes: [SCOPE] })).resolves.toEqual({
      kind: 'unavailable',
    });
    expect(mockStsServiceTokenFrom).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
