import { describe, expect, it, vi } from 'vitest';
import type { ServiceTokens } from '@kilocode/service-token-client';
import { createGitHubEgressFetchForOrganization } from './github-egress.js';

const ORGANIZATION = '11111111-1111-4111-8111-111111111111';
const ORIGIN = 'https://egress.example.com';
const STS_TOKEN = 'synthetic-sts-token';

function tokens(): ServiceTokens {
  return { get: vi.fn(async () => STS_TOKEN) };
}

function sts() {
  return { mintTokens: vi.fn() };
}

describe('createGitHubEgressFetchForOrganization', () => {
  it('sends the caller request to the egress with the organization and STS token', async () => {
    const transport = vi.fn(async (_input: Request, _init: RequestInit) =>
      Response.json({ id: 42 })
    );
    const githubFetch = createGitHubEgressFetchForOrganization(
      { GITHUB_EGRESS_ORIGIN: ORIGIN, STS: sts() },
      ORGANIZATION,
      { serviceTokens: tokens(), transport }
    );

    const response = await githubFetch('https://api.github.com/repos/acme/repo/pulls/42', {
      headers: { Authorization: 'Bearer installation-token' },
    });

    expect(response.status).toBe(200);
    expect(transport).toHaveBeenCalledOnce();
    const request = transport.mock.calls[0]?.[0] as unknown as Request;
    expect(request.url).toBe(`${ORIGIN}/cloud-agent-next/api.github.com/repos/acme/repo/pulls/42`);
    expect(request.headers.get('Authorization')).toBe('Bearer installation-token');
    expect(request.headers.get('kilo-egress-authorization')).toBe(`Bearer ${STS_TOKEN}`);
    expect(request.headers.get('x-kilo-org')).toBe(ORGANIZATION);
    expect(request.headers.get('kilo-egress-request-id')).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('fails closed without an egress origin', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(() =>
        createGitHubEgressFetchForOrganization({ STS: sts() }, ORGANIZATION, {
          serviceTokens: tokens(),
          transport: vi.fn(),
        })
      ).toThrow(TypeError);
    } finally {
      log.mockRestore();
    }
  });

  it('fails closed without the STS binding and logs the shared egress client failure', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(() =>
        createGitHubEgressFetchForOrganization({ GITHUB_EGRESS_ORIGIN: ORIGIN }, ORGANIZATION, {
          transport: vi.fn(),
        })
      ).toThrow('The STS service binding is missing');
      const lines = log.mock.calls.map(([line]) => JSON.parse(String(line)) as object);
      expect(lines).toEqual([
        {
          event: 'github_egress_client_failed',
          code: 'egress_sts_binding_missing',
          duration_ms: 0,
        },
      ]);
    } finally {
      log.mockRestore();
    }
  });

  it('logs github_egress_denied for an egress refusal', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const transport = vi.fn(
        async () =>
          new Response(null, {
            status: 403,
            headers: { 'kilo-egress-refusal': 'egress_org_mismatch' },
          })
      );
      const githubFetch = createGitHubEgressFetchForOrganization(
        { GITHUB_EGRESS_ORIGIN: ORIGIN, STS: sts() },
        ORGANIZATION,
        { serviceTokens: tokens(), transport }
      );

      await expect(
        githubFetch('https://api.github.com/repos/acme/repo/pulls/42')
      ).rejects.toMatchObject({ name: 'GitHubEgressError', reason: 'egress_org_mismatch' });

      const lines = log.mock.calls.map(([line]) => JSON.parse(String(line)) as object);
      expect(lines).toContainEqual(
        expect.objectContaining({ event: 'github_egress_denied', reason: 'egress_org_mismatch' })
      );
    } finally {
      log.mockRestore();
    }
  });
});
