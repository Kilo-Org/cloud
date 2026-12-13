import { randomUUID } from 'node:crypto';
import { STS_ISSUERS } from '@kilocode/sts-contracts';
import { UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_SCOPE } from '@kilocode/uts-contracts';
import { webStsDeployment } from '@/lib/internal-api-auth';
import { stsServiceTokenFrom } from '@kilocode/web-shared/lib/sts-service-tokens';
import { migrateGitForgeGrant, revokeMigratedGitForgeGrant } from './git-forge-grants';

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
const AUTHORIZED_AT = '2026-01-02T03:04:05.000Z';
const IDEMPOTENCY_KEY = 'fixture-idempotency-key';

const mockWebStsDeployment = jest.mocked(webStsDeployment);
const mockStsServiceTokenFrom = jest.mocked(stsServiceTokenFrom);

let fetchSpy: jest.SpyInstance;

beforeEach(() => {
  jest.clearAllMocks();
  fetchSpy = jest.spyOn(globalThis, 'fetch');
  mockWebStsDeployment.mockResolvedValue({
    environment: 'production',
    issuer: STS_ISSUERS.production,
    origin: 'https://app.example.test',
  });
  mockStsServiceTokenFrom.mockResolvedValue('synthetic-sts-token');
});

afterEach(() => {
  fetchSpy.mockRestore();
});

describe('migrateGitForgeGrant', () => {
  it('mints from the STS workload credential with the connection authorization time', async () => {
    const grantId = randomUUID();
    fetchSpy.mockResolvedValue(Response.json({ grant_id: grantId }, { status: 201 }));

    await expect(
      migrateGitForgeGrant({
        userId: USER,
        scopes: [SCOPE],
        authorizedAt: AUTHORIZED_AT,
        idempotencyKey: IDEMPOTENCY_KEY,
      })
    ).resolves.toEqual({ kind: 'created', grantId });

    expect(mockStsServiceTokenFrom).toHaveBeenCalledWith(STS_ISSUERS.production, {
      audience: 'uts',
      scope: UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_SCOPE,
    });
    const [input, init] = fetchSpy.mock.calls[0] ?? [];
    if (!(input instanceof URL)) throw new Error('the migration mint sent a relative request');
    expect(input.pathname).toBe('/internal/workflow-grants/migrate-git-forge');
    expect(init?.method).toBe('POST');
    expect(init?.headers).toEqual({
      Authorization: 'Bearer synthetic-sts-token',
      'Content-Type': 'application/json',
    });
    expect(JSON.parse(String(init?.body))).toEqual({
      user_id: USER,
      scopes: [SCOPE],
      authorized_at: AUTHORIZED_AT,
      idempotency_key: IDEMPOTENCY_KEY,
    });
  });

  it('names the organization only when the grant is organization-scoped', async () => {
    fetchSpy.mockResolvedValue(Response.json({ grant_id: randomUUID() }, { status: 201 }));

    await migrateGitForgeGrant({
      userId: USER,
      scopes: [SCOPE],
      org: ORG,
      authorizedAt: AUTHORIZED_AT,
      idempotencyKey: IDEMPOTENCY_KEY,
    });

    const [, init] = fetchSpy.mock.calls[0] ?? [];
    expect(JSON.parse(String(init?.body))).toEqual({
      user_id: USER,
      scopes: [SCOPE],
      authorized_at: AUTHORIZED_AT,
      idempotency_key: IDEMPOTENCY_KEY,
      org: ORG,
    });
  });

  it.each([400, 403, 404])('treats %i as a final refusal for the row', async status => {
    fetchSpy.mockResolvedValue(Response.json({ error: 'refused' }, { status }));

    await expect(
      migrateGitForgeGrant({
        userId: USER,
        scopes: [SCOPE],
        authorizedAt: AUTHORIZED_AT,
        idempotencyKey: IDEMPOTENCY_KEY,
      })
    ).resolves.toEqual({ kind: 'denied' });
  });

  it('reports a revoked subject apart from an organization refusal', async () => {
    fetchSpy.mockResolvedValue(Response.json({ error: 'subject_revoked' }, { status: 403 }));

    await expect(
      migrateGitForgeGrant({
        userId: USER,
        scopes: [SCOPE],
        authorizedAt: AUTHORIZED_AT,
        idempotencyKey: IDEMPOTENCY_KEY,
      })
    ).resolves.toEqual({ kind: 'subject_revoked' });
  });

  it('reports a hold-fenced subject absence apart from a final refusal', async () => {
    fetchSpy.mockResolvedValue(
      Response.json(
        { error: 'subject_not_found' },
        { status: 404, headers: { 'X-Kilo-Subject-Absent': '1' } }
      )
    );

    await expect(
      migrateGitForgeGrant({
        userId: USER,
        scopes: [SCOPE],
        authorizedAt: AUTHORIZED_AT,
        idempotencyKey: IDEMPOTENCY_KEY,
      })
    ).resolves.toEqual({ kind: 'denied', reason: 'subject_not_found' });
  });

  it('treats a legacy 404 subject_not_found without the hold-fenced absence header as an ordinary denial', async () => {
    fetchSpy.mockResolvedValue(Response.json({ error: 'subject_not_found' }, { status: 404 }));

    await expect(
      migrateGitForgeGrant({
        userId: USER,
        scopes: [SCOPE],
        authorizedAt: AUTHORIZED_AT,
        idempotencyKey: IDEMPOTENCY_KEY,
      })
    ).resolves.toEqual({ kind: 'denied' });
  });

  it('reports subject_not_found only on a 404', async () => {
    fetchSpy.mockResolvedValue(
      Response.json(
        { error: 'subject_not_found' },
        { status: 403, headers: { 'X-Kilo-Subject-Absent': '1' } }
      )
    );

    await expect(
      migrateGitForgeGrant({
        userId: USER,
        scopes: [SCOPE],
        authorizedAt: AUTHORIZED_AT,
        idempotencyKey: IDEMPOTENCY_KEY,
      })
    ).resolves.toEqual({ kind: 'denied' });
  });

  it.each([
    ['a non-JSON body', () => new Response('not json', { status: 404 })],
    ['a non-string error code', () => Response.json({ error: 404 }, { status: 404 })],
    ['an array body', () => Response.json(['subject_not_found'], { status: 404 })],
  ])('treats a 404 with %s as a plain final refusal', async (_label, body) => {
    fetchSpy.mockResolvedValue(body());

    await expect(
      migrateGitForgeGrant({
        userId: USER,
        scopes: [SCOPE],
        authorizedAt: AUTHORIZED_AT,
        idempotencyKey: IDEMPOTENCY_KEY,
      })
    ).resolves.toEqual({ kind: 'denied' });
  });

  it.each([500, 503])('treats %i as retryable', async status => {
    fetchSpy.mockResolvedValue(Response.json({ error: 'unavailable' }, { status }));

    await expect(
      migrateGitForgeGrant({
        userId: USER,
        scopes: [SCOPE],
        authorizedAt: AUTHORIZED_AT,
        idempotencyKey: IDEMPOTENCY_KEY,
      })
    ).resolves.toEqual({ kind: 'unavailable' });
  });

  it('treats a transport failure as retryable', async () => {
    fetchSpy.mockRejectedValue(new TypeError('fetch failed'));

    await expect(
      migrateGitForgeGrant({
        userId: USER,
        scopes: [SCOPE],
        authorizedAt: AUTHORIZED_AT,
        idempotencyKey: IDEMPOTENCY_KEY,
      })
    ).resolves.toEqual({ kind: 'unavailable' });
  });

  it('treats a success body without a grant id as retryable', async () => {
    fetchSpy.mockResolvedValue(Response.json({ grant_id: 'not-a-grant' }, { status: 201 }));

    await expect(
      migrateGitForgeGrant({
        userId: USER,
        scopes: [SCOPE],
        authorizedAt: AUTHORIZED_AT,
        idempotencyKey: IDEMPOTENCY_KEY,
      })
    ).resolves.toEqual({ kind: 'unavailable' });
  });

  it('answers unavailable without a UTS connection', async () => {
    mockWebStsDeployment.mockResolvedValue(null);

    await expect(
      migrateGitForgeGrant({
        userId: USER,
        scopes: [SCOPE],
        authorizedAt: AUTHORIZED_AT,
        idempotencyKey: IDEMPOTENCY_KEY,
      })
    ).resolves.toEqual({ kind: 'unavailable' });
    expect(mockStsServiceTokenFrom).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('revokeMigratedGitForgeGrant', () => {
  it('ends the minted grant under the migration scope', async () => {
    const grantId = randomUUID();
    fetchSpy.mockResolvedValue(Response.json({ revoked: true }, { status: 200 }));

    await expect(revokeMigratedGitForgeGrant({ grantId, userId: USER })).resolves.toEqual({
      kind: 'revoked',
    });

    expect(mockStsServiceTokenFrom).toHaveBeenCalledWith(STS_ISSUERS.production, {
      audience: 'uts',
      scope: UTS_WORKFLOW_GRANT_MIGRATE_GIT_FORGE_SCOPE,
    });
    const [input, init] = fetchSpy.mock.calls[0] ?? [];
    if (!(input instanceof URL)) throw new Error('the migration revoke sent a relative request');
    expect(input.pathname).toBe('/internal/workflow-grants/migrate-git-forge/revoke');
    expect(init?.method).toBe('POST');
    expect(JSON.parse(String(init?.body))).toEqual({ grant_id: grantId, user_id: USER });
  });

  it('derives the grant from the deterministic key when no grant id came back', async () => {
    fetchSpy.mockResolvedValue(Response.json({ revoked: true }, { status: 200 }));

    await expect(
      revokeMigratedGitForgeGrant({
        idempotencyKey: IDEMPOTENCY_KEY,
        userId: USER,
        scopes: [SCOPE],
        org: ORG,
      })
    ).resolves.toEqual({ kind: 'revoked' });

    const [input, init] = fetchSpy.mock.calls[0] ?? [];
    if (!(input instanceof URL)) throw new Error('the migration revoke sent a relative request');
    expect(input.pathname).toBe('/internal/workflow-grants/migrate-git-forge/revoke');
    expect(JSON.parse(String(init?.body))).toEqual({
      idempotency_key: IDEMPOTENCY_KEY,
      user_id: USER,
      scopes: [SCOPE],
      org: ORG,
    });
  });

  it('sends the null organization for a personal derivation', async () => {
    fetchSpy.mockResolvedValue(Response.json({ revoked: false }, { status: 200 }));

    await expect(
      revokeMigratedGitForgeGrant({
        idempotencyKey: IDEMPOTENCY_KEY,
        userId: USER,
        scopes: [SCOPE],
        org: null,
      })
    ).resolves.toEqual({ kind: 'revoked' });

    const [, init] = fetchSpy.mock.calls[0] ?? [];
    expect(JSON.parse(String(init?.body))).toEqual({
      idempotency_key: IDEMPOTENCY_KEY,
      user_id: USER,
      scopes: [SCOPE],
      org: null,
    });
  });

  it.each([400, 403, 503])('reports an unconfirmed retirement at %i', async status => {
    fetchSpy.mockResolvedValue(Response.json({ error: 'refused' }, { status }));

    await expect(
      revokeMigratedGitForgeGrant({ grantId: randomUUID(), userId: USER })
    ).resolves.toEqual({ kind: 'unavailable' });
  });

  it('reports a transport failure as retryable', async () => {
    fetchSpy.mockRejectedValue(new TypeError('fetch failed'));

    await expect(
      revokeMigratedGitForgeGrant({ grantId: randomUUID(), userId: USER })
    ).resolves.toEqual({ kind: 'unavailable' });
  });

  it('answers unavailable without a UTS connection', async () => {
    mockWebStsDeployment.mockResolvedValue(null);

    await expect(
      revokeMigratedGitForgeGrant({ grantId: randomUUID(), userId: USER })
    ).resolves.toEqual({ kind: 'unavailable' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
