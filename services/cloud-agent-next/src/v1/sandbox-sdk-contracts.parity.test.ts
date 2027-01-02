import * as profile from '@kilocode/cloud-agent-profile';
import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import { configInput, configWire } from '../../../../packages/sandbox-sdk/src/config-types';
import { routes, type Endpoint } from '../../../../packages/sandbox-sdk/src/endpoints';
import { v1OpenApiDocument } from './openapi';
import { SANDBOX_V1_ROUTE_SCOPES, V1_PUBLIC_ROUTE_IDS, V1_ROUTES, type V1RouteId } from './scopes';

type OpenApiDocument = {
  paths: Record<string, Record<string, { parameters?: Array<{ in?: string; name?: string }> }>>;
};

function expectSameParse(sdkSchema: z.ZodType, canonicalSchema: z.ZodType, input: unknown) {
  const sdk = sdkSchema.safeParse(input);
  const canonical = canonicalSchema.safeParse(input);
  expect(sdk.success).toBe(canonical.success);
  if (sdk.success && canonical.success) expect(sdk.data).toEqual(canonical.data);
  return sdk;
}

const user = '00000000-0000-4000-8000-000000000001';
const time = '2026-01-01T00:00:00.000Z';
const environmentId = '00000000-0000-4000-8000-000000000002';
const host = (...labels: string[]) => labels.join('.');
const loopback = ['local', 'host'].join('');

describe('sandbox SDK configuration contract parity', () => {
  it('canonicalizes egress hosts and allowlists like the profile contracts', () => {
    const input = {
      name: 'fixture',
      egressMode: 'allowlist',
      egressAllowlist: ['B.example.com.', 'a.example.com', 'a.example.com'],
      extra: 'stripped',
    };
    const sdk = expectSameParse(
      configInput.environment,
      profile.createEnvironmentBodySchema,
      input
    );
    expect(sdk.success && sdk.data).toEqual({
      name: 'fixture',
      egressMode: 'allowlist',
      egressAllowlist: ['a.example.com', 'b.example.com'],
    });
    expectSameParse(configInput.environmentUpdate, profile.updateEnvironmentBodySchema, {
      name: 'fixture',
      extra: 'stripped',
    });
    expectSameParse(configInput.profile, profile.createProfileBodySchema, {
      name: 'default',
      extra: 'stripped',
    });
    expectSameParse(configInput.profileUpdate, profile.updateProfileBodySchema, {
      description: 'updated',
      extra: 'stripped',
    });
    expectSameParse(configInput.build, profile.requestEnvironmentBuildBodySchema, {
      expectedRevision: 1,
      extra: 'stripped',
    });
  });

  it('enforces allowlist mode and rejects environment egressAudit', () => {
    expect(
      expectSameParse(configInput.environment, profile.createEnvironmentBodySchema, {
        name: 'fixture',
        egressAllowlist: ['api.example.com'],
      }).success
    ).toBe(false);
    expect(
      expectSameParse(configInput.environment, profile.createEnvironmentBodySchema, {
        name: 'fixture',
        egressMode: 'unrestricted',
        egressAudit: true,
      }).success
    ).toBe(false);
    for (const rejected of [
      '*.example.com',
      host('127', '0', '0', '1'),
      loopback,
      '.example.com',
    ]) {
      expect(
        expectSameParse(configInput.environment, profile.createEnvironmentBodySchema, {
          name: 'fixture',
          egressMode: 'allowlist',
          egressAllowlist: [rejected],
        }).success
      ).toBe(false);
    }
  });

  it('canonicalizes network secret policies and rejects private, Kilo and SCM hosts', () => {
    const input = {
      name: 'fixture',
      egressMode: 'allowlist',
      egressAllowlist: ['api.example.com'],
      networkSecrets: [
        {
          key: 'NPM_TOKEN',
          value: 'fixture',
          allowedHosts: ['B.example.com.', 'a.example.com', 'a.example.com'],
        },
      ],
    };
    const sdk = expectSameParse(
      configInput.environment,
      profile.createEnvironmentBodySchema,
      input
    );
    expect(sdk.success && sdk.data).toEqual({
      name: 'fixture',
      egressMode: 'allowlist',
      egressAllowlist: ['api.example.com'],
      networkSecrets: [
        {
          key: 'NPM_TOKEN',
          value: 'fixture',
          allowedHosts: ['a.example.com', 'b.example.com'],
          locations: ['header'],
        },
      ],
    });
    for (const rejected of [
      host('metadata', 'google', 'internal'),
      loopback,
      host('printer', 'local'),
      'api.github.com',
      'github.com',
      'gitlab.com',
      'api.bitbucket.org',
      'bitbucket.org',
      'kilo.ai',
      'sub.kilo.ai',
    ]) {
      expect(
        expectSameParse(configInput.environment, profile.createEnvironmentBodySchema, {
          name: 'fixture',
          networkSecrets: [{ key: 'NPM_TOKEN', value: 'fixture', allowedHosts: [rejected] }],
        }).success
      ).toBe(false);
    }
  });

  it('validates network secret keys and values like the worker contract', () => {
    for (const key of ['GH_TOKEN', 'GITLAB_TOKEN', 'BITBUCKET_TOKEN', 'GLAB_IS_OAUTH2']) {
      expect(
        expectSameParse(configInput.environment, profile.createEnvironmentBodySchema, {
          name: 'fixture',
          networkSecrets: [{ key, value: 'fixture', allowedHosts: ['api.example.com'] }],
        }).success
      ).toBe(false);
    }
    for (const value of ['line\nbreak', 'line\rbreak', 'null\0byte']) {
      expect(
        expectSameParse(configInput.environment, profile.createEnvironmentBodySchema, {
          name: 'fixture',
          networkSecrets: [{ key: 'NPM_TOKEN', value, allowedHosts: ['api.example.com'] }],
        }).success
      ).toBe(false);
    }
  });

  it('keeps configuration response schemas aligned with the profile contracts', () => {
    const environment = {
      id: environmentId,
      name: 'fixture',
      createdAt: time,
      updatedAt: time,
      repositories: [{ platform: 'github', repoFullName: ' Owner/Repo ' }],
      plainVars: [],
      commands: [],
      startCommands: [],
      secretKeys: [],
      networkSecrets: [],
      configurationRevision: 1,
      sandboxAllocation: null,
      egressMode: 'allowlist',
      egressAllowlist: ['api.example.com'],
      egressRequiredHosts: [],
      isDraft: false,
      extra: 'stripped',
    };
    expectSameParse(configWire.environment, profile.environmentResponseSchema, environment);
    const summary = {
      id: environmentId,
      name: 'fixture',
      createdAt: time,
      updatedAt: time,
      repositories: [{ platform: 'github', repoFullName: 'owner/repo' }],
      plainVarCount: 0,
      secretCount: 0,
      commandCount: 0,
      configurationRevision: 1,
      sandboxAllocation: null,
    };
    expectSameParse(configWire.environments, profile.environmentListResponseSchema, {
      items: [summary],
    });
    const profileResponse = {
      id: user,
      name: 'Default',
      description: null,
      isDefault: false,
      createdAt: time,
      updatedAt: time,
      lastUsedAt: null,
      vars: [],
      commands: [],
      mcpServers: [],
      skills: [],
      agents: [],
      kiloCommands: [],
      instructions: [],
    };
    expectSameParse(configWire.profile, profile.profileResponseSchema, profileResponse);
  });
});

function sdkRouteEntries(): Array<[string, Endpoint]> {
  return Object.entries(routes);
}

function routeKey(route: { method: string; path: string }): string {
  return `${route.method} ${route.path}`;
}

describe('sandbox SDK route table parity', () => {
  it('maps every non-public worker route once with the same method and path', () => {
    const workerRoutes = V1_ROUTES.filter(route => !V1_PUBLIC_ROUTE_IDS.has(route.id));
    const sdkRoutes = sdkRouteEntries();
    expect(sdkRoutes).toHaveLength(workerRoutes.length);
    expect(sdkRoutes.some(([, route]) => route.path === '/v1/openapi.json')).toBe(false);
    const sdkByKey = new Map(sdkRoutes.map(([name, route]) => [routeKey(route), { name, route }]));
    for (const workerRoute of workerRoutes) {
      expect(sdkByKey.get(routeKey(workerRoute)), workerRoute.id).toBeDefined();
    }
    const sdkKeys = sdkRoutes.map(([, route]) => routeKey(route));
    expect(new Set(sdkKeys).size).toBe(sdkKeys.length);
  });

  it('matches worker scopes and OpenAPI Idempotency-Key parameters', () => {
    const document = v1OpenApiDocument() as unknown as OpenApiDocument;
    const sdkByKey = new Map(sdkRouteEntries().map(([, route]) => [routeKey(route), route]));
    for (const workerRoute of V1_ROUTES) {
      if (V1_PUBLIC_ROUTE_IDS.has(workerRoute.id)) continue;
      const sdkRoute = sdkByKey.get(routeKey(workerRoute));
      expect(sdkRoute, workerRoute.id).toBeDefined();
      if (sdkRoute === undefined) continue;
      expect(new Set(sdkRoute.scopes), workerRoute.id).toEqual(
        new Set(SANDBOX_V1_ROUTE_SCOPES[workerRoute.id as V1RouteId])
      );
      const openApiPath = workerRoute.path.replace(/:([^/]+)/g, '{$1}');
      const operation = document.paths[openApiPath]?.[workerRoute.method.toLowerCase()];
      expect(operation, workerRoute.id).toBeDefined();
      const hasIdempotencyKey =
        operation?.parameters?.some(
          parameter => parameter.in === 'header' && parameter.name === 'Idempotency-Key'
        ) ?? false;
      expect(sdkRoute.idempotency === true, workerRoute.id).toBe(hasIdempotencyKey);
    }
  });
});
