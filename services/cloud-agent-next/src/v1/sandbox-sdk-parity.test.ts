import {
  createEnvironmentBodySchema as canonicalCreateEnvironmentBodySchema,
  updateEnvironmentBodySchema as canonicalUpdateEnvironmentBodySchema,
} from '@kilocode/cloud-agent-profile';
import {
  egressAllowlistSchema as canonicalEgressAllowlistSchema,
  egressDomainSchema as canonicalEgressDomainSchema,
} from '@kilocode/worker-utils/egress-allowlist';
import { describe, expect, it } from 'vitest';
import { configInput } from '../../../../packages/sandbox-sdk/src/config-types';
import { routes } from '../../../../packages/sandbox-sdk/src/endpoints';
import { v1OpenApiDocument } from './openapi.js';
import { SANDBOX_V1_ROUTE_SCOPES, V1_PUBLIC_ROUTE_IDS, V1_ROUTES } from './scopes.js';

type OpenApiOperation = {
  parameters?: Array<{ in?: string; name?: string; required?: boolean }>;
};

function normalizePath(path: string): string {
  return path.replace(/:([^/]+)|\{[^}]+\}/g, ':param');
}

function routeKey(method: string, path: string): string {
  return `${method.toUpperCase()} ${normalizePath(path)}`;
}

describe('sandbox SDK config parity', () => {
  it('validates and canonicalizes egress hostnames like the canonical schema', () => {
    const cases = [
      'Example.COM',
      'EXAMPLE.com.',
      'sub.example.com',
      'a.co',
      'localhost',
      '127.0.0.1',
      'https://example.com',
      '*.example.com',
      '-example.com',
      'example..com',
      'example.com/path',
      'a'.repeat(256),
      'example.com',
    ];
    for (const hostname of cases) {
      const sdk = configInput.environment.safeParse({
        name: 'env',
        egressMode: 'allowlist',
        egressAllowlist: [hostname],
      });
      const canonicalDomain = canonicalEgressDomainSchema.safeParse(hostname);
      const canonicalAllowlist = canonicalEgressAllowlistSchema.safeParse([hostname]);
      expect(sdk.success).toBe(canonicalAllowlist.success);
      expect(sdk.success).toBe(canonicalDomain.success);
      if (sdk.success && canonicalAllowlist.success) {
        expect(sdk.data.egressAllowlist).toEqual(canonicalAllowlist.data);
      }
    }
  });

  it('deduplicates and sorts the egress allowlist like the canonical schema', () => {
    const input = ['Z.example.com.', 'a.example.com', 'z.example.com', 'A.EXAMPLE.COM'];
    const sdk = configInput.environment.parse({
      name: 'env',
      egressMode: 'allowlist',
      egressAllowlist: input,
    });
    expect(sdk.egressAllowlist).toEqual(canonicalEgressAllowlistSchema.parse(input));
  });

  it('requires allowlist mode whenever an egress allowlist is supplied', () => {
    const createBodies = [
      { name: 'env' },
      { name: 'env', egressMode: 'unrestricted' },
      { name: 'env', egressMode: 'allowlist', egressAllowlist: ['a.example.com'] },
      { name: 'env', egressAllowlist: ['a.example.com'] },
      { name: 'env', egressMode: 'unrestricted', egressAllowlist: ['a.example.com'] },
    ];
    for (const body of createBodies) {
      expect(configInput.environment.safeParse(body).success).toBe(
        canonicalCreateEnvironmentBodySchema.safeParse(body).success
      );
    }

    const updateBodies = [
      {},
      { egressMode: 'unrestricted' },
      { egressMode: 'allowlist', egressAllowlist: ['a.example.com'] },
      { egressAllowlist: ['a.example.com'] },
      { egressMode: 'unrestricted', egressAllowlist: ['a.example.com'] },
    ];
    for (const body of updateBodies) {
      expect(configInput.environmentUpdate.safeParse(body).success).toBe(
        canonicalUpdateEnvironmentBodySchema.safeParse(body).success
      );
    }
  });
});

describe('sandbox SDK route parity', () => {
  it('maps every non-public Worker route one-to-one by method, path, and scope set', () => {
    const sdkRoutes = Object.values(routes);
    const workerRoutes = V1_ROUTES.filter(route => !V1_PUBLIC_ROUTE_IDS.has(route.id));
    expect(sdkRoutes.length).toBe(workerRoutes.length);

    const workerByKey = new Map(
      workerRoutes.map(route => [routeKey(route.method, route.path), route])
    );
    expect(workerByKey.size).toBe(workerRoutes.length);

    const seen = new Set<string>();
    for (const route of sdkRoutes) {
      const key = routeKey(route.method, route.path);
      const workerRoute = workerByKey.get(key);
      expect(workerRoute, `missing Worker route for SDK ${key}`).toBeDefined();
      if (workerRoute === undefined) continue;
      expect(seen.has(key), `duplicate SDK route ${key}`).toBe(false);
      seen.add(key);
      expect([...route.scopes].sort()).toEqual([...SANDBOX_V1_ROUTE_SCOPES[workerRoute.id]].sort());
    }
    expect(seen.size).toBe(workerRoutes.length);
  });

  it('marks every route whose OpenAPI operation requires an Idempotency-Key header', () => {
    const document = v1OpenApiDocument() as {
      paths: Record<string, Record<string, OpenApiOperation>>;
    };
    const sdkByKey = new Map(
      Object.values(routes).map(route => [routeKey(route.method, route.path), route])
    );
    const required: string[] = [];
    for (const [path, methods] of Object.entries(document.paths)) {
      for (const [method, operation] of Object.entries(methods)) {
        const requiresKey = operation.parameters?.some(
          parameter =>
            parameter.in === 'header' &&
            parameter.name === 'Idempotency-Key' &&
            parameter.required === true
        );
        if (!requiresKey) continue;
        const key = routeKey(method, path);
        required.push(key);
        expect(sdkByKey.get(key)?.idempotency, `SDK route ${key} must be idempotent`).toBe(true);
      }
    }
    expect(required).toContain('POST /v1/environments');
    expect(required).toContain('POST /v1/environments/:param/builds');
    expect(required).toContain('POST /v1/profiles');
  });
});
