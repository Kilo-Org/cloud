import { beforeEach, describe, expect, it, vi } from 'vitest';
import { jwtVerify } from 'jose';
import { releaseHealth } from './release-health.js';
import type { Context } from 'hono';
import type { HonoContext } from '../hono-context.js';

vi.mock('jose', () => ({
  createRemoteJWKSet: vi.fn(() => vi.fn()),
  jwtVerify: vi.fn(),
}));

const installation = '11111111-1111-4111-8111-111111111111';
const account = '123456789012';
const region = 'us-east-1';

function context(options: { body?: unknown; jsonError?: boolean } = {}) {
  const getByName = vi.fn(() => ({
    releaseHealth: vi.fn(async () => ({ protocol: 3, version: 'fixture', heartbeat: 1 })),
  }));
  const headers = new Map<string, string>();
  const c = {
    req: {
      header: (name: string) => (name === 'Authorization' ? 'Bearer token' : undefined),
      json: options.jsonError
        ? async () => {
            throw new SyntaxError('Unexpected token');
          }
        : async () => options.body,
    },
    env: { ENVIRONMENT: 'production', AWS_STACK_PROXY: { getByName } },
    header: (name: string, value: string) => headers.set(name, value),
    json: (data: unknown, status = 200) => Response.json(data, { status }),
    notFound: () => new Response(null, { status: 404 }),
  };
  return { c: c as unknown as Context<HonoContext>, getByName, headers };
}

describe('releaseHealth', () => {
  beforeEach(() => {
    vi.mocked(jwtVerify).mockResolvedValue({
      payload: {
        repository: 'Kilo-Org/cloud',
        ref: 'refs/heads/main',
        environment: 'byoc-proxy-production',
        job_workflow_ref: 'Kilo-Org/cloud/.github/workflows/byoc-proxy-release.yml@refs/heads/main',
      },
    } as never);
  });

  it('forwards a valid stack identity and preserves the response shape', async () => {
    const { c, getByName, headers } = context({
      body: { installation, account, region },
    });
    const response = await releaseHealth(c);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      min: expect.any(Number),
      max: expect.any(Number),
      link: { protocol: 3, version: 'fixture', heartbeat: 1 },
    });
    expect(getByName).toHaveBeenCalledWith(installation, expect.any(Object));
    expect(headers.get('Cache-Control')).toBe('no-store');
  });

  it('rejects invalid payloads with HTTP 400 before calling the Durable Object', async () => {
    const invalidBodies = [
      { installation, account, region: 'us-west-2' },
      { installation, account: '12345', region },
      { installation: 'not-a-uuid', account, region },
      { installation, account },
    ];
    for (const body of invalidBodies) {
      const { c, getByName } = context({ body });
      expect((await releaseHealth(c)).status).toBe(400);
      expect(getByName).not.toHaveBeenCalled();
    }
    const { c, getByName } = context({ jsonError: true });
    expect((await releaseHealth(c)).status).toBe(400);
    expect(getByName).not.toHaveBeenCalled();
  });
});
