import { describe, expect, it } from 'vitest';
import { SANDBOX_V1_SCOPES } from '@kilocode/uts-contracts';
import {
  EGRESS_MODES,
  MAX_GIT_BRANCH_LENGTH,
  SANDBOX_PROCESS_RECORD_STATES as CANONICAL_SANDBOX_PROCESS_RECORD_STATES,
  SANDBOX_PROCESS_SIGNALS as CANONICAL_SANDBOX_PROCESS_SIGNALS,
  SANDBOX_PROCESS_TERMINAL_STATES as CANONICAL_SANDBOX_PROCESS_TERMINAL_STATES,
  SANDBOX_REPOSITORY_PLATFORMS as CANONICAL_SANDBOX_REPOSITORY_PLATFORMS,
  SANDBOX_WORKSPACE_MODES as CANONICAL_SANDBOX_WORKSPACE_MODES,
  createSandboxRepositorySchema as CANONICAL_CREATE_SANDBOX_REPOSITORY_SCHEMA,
  sandboxEgressModeSchema as CANONICAL_SANDBOX_EGRESS_MODE_SCHEMA,
  sandboxPatchSchema as CANONICAL_SANDBOX_PATCH_SCHEMA,
  sandboxRepositorySchema as CANONICAL_SANDBOX_REPOSITORY_SCHEMA,
} from '@kilocode/session-ingest-contracts';
import {
  SANDBOX_V1_ROUTE_SCOPES,
  V1_PUBLIC_ROUTE_IDS,
  V1_ROUTES,
  scopesForRoute,
  type V1RouteId,
} from './scopes.js';
import { v1OpenApiDocument } from './openapi.js';
import { routes as sdkRoutes } from '../../../../packages/sandbox-sdk/src/endpoints';
import {
  SANDBOX_PROCESS_RECORD_STATES,
  SANDBOX_PROCESS_SIGNALS,
  SANDBOX_PROCESS_TERMINAL_STATES,
  SANDBOX_REPOSITORY_PLATFORMS,
  SANDBOX_WORKSPACE_MODES,
  createSandboxRepositorySchema,
  sandboxEgressModeSchema,
  sandboxPatchSchema,
  sandboxRepositorySchema,
} from '../../../../packages/sandbox-sdk/src/sandbox-contracts';
import { input, wire } from '../../../../packages/sandbox-sdk/src/types';
import {
  SANDBOX_PROCESS_SIGNALS as CONTROL_PLANE_SANDBOX_PROCESS_SIGNALS,
  SANDBOX_WORKSPACE_MODES as CONTROL_PLANE_SANDBOX_WORKSPACE_MODES,
} from '../shared/control-plane-protocol.js';
import {
  patchSandboxSchema,
  processInfoSchema,
  repositorySchema,
  sandboxInfoSchema,
  signalSchema,
} from './schemas.js';

const ALL_SCOPES = new Set<string>(Object.values(SANDBOX_V1_SCOPES));

describe('the /v1 route-scope map', () => {
  it('maps every registered route and nothing else', () => {
    const registered = V1_ROUTES.map(route => route.id).sort();
    const mapped = Object.keys(SANDBOX_V1_ROUTE_SCOPES).sort();
    expect(mapped).toEqual(registered);
    expect(new Set(registered).size).toBe(registered.length);
  });

  it('registers each method and path once', () => {
    const pairs = V1_ROUTES.map(route => `${route.method} ${route.path}`);
    expect(new Set(pairs).size).toBe(pairs.length);
  });

  it('names only the three sandbox capabilities, without duplicates or empty writes', () => {
    for (const route of V1_ROUTES) {
      const scopes = scopesForRoute(route.id);
      expect(new Set(scopes).size).toBe(scopes.length);
      for (const scope of scopes) expect(ALL_SCOPES.has(scope)).toBe(true);
      if (!V1_PUBLIC_ROUTE_IDS.has(route.id)) expect(scopes.length).toBeGreaterThan(0);
    }
  });

  it('orders use first wherever use is admitted', () => {
    for (const route of V1_ROUTES) {
      const scopes = scopesForRoute(route.id);
      if (scopes.includes(SANDBOX_V1_SCOPES.use)) {
        expect(scopes[0]).toBe(SANDBOX_V1_SCOPES.use);
      }
    }
  });

  it('keeps the observer capability passive: no files, no writes, no exec, no previews', () => {
    const read = SANDBOX_V1_SCOPES.read;
    const use = SANDBOX_V1_SCOPES.use;
    for (const route of V1_ROUTES) {
      const scopes = scopesForRoute(route.id);
      if (!scopes.includes(read)) continue;
      // A read route runs no command and changes nothing.
      expect(['GET']).toContain(route.method);
      expect(route.path).not.toContain('/files');
      expect(route.path).not.toContain('/exec');
      expect(route.path).not.toContain('/previews');
      expect(route.path).not.toContain('/processes');
      expect(route.path).not.toContain('/changes/file');
      expect(route.path).not.toContain('/tools/');
      expect(route.path).not.toContain('/start');
      expect(route.path).not.toContain('/stop');
      expect(route.path).not.toMatch(/\/chats\/:id\/messages$/);
      if (route.path.startsWith('/v1/sandboxes/:id')) {
        // Nothing under a sandbox is an observer write.
        expect(scopes).toEqual([use, read]);
      }
    }
  });

  it('keeps the config capability out of every sandbox, file, exec and chat route', () => {
    const configuration = (route: { path: string }) =>
      route.path.startsWith('/v1/environments') || route.path.startsWith('/v1/profiles');
    for (const route of V1_ROUTES) {
      if (route.id === 'GET /v1/me' || configuration(route)) {
        expect(scopesForRoute(route.id)).toContain(SANDBOX_V1_SCOPES.config);
        continue;
      }
      expect(scopesForRoute(route.id)).not.toContain(SANDBOX_V1_SCOPES.config);
    }
  });

  it('admits config only for configuration writes, builds, build logs and build cancel', () => {
    const configWrites: V1RouteId[] = [
      'POST /v1/environments',
      'PATCH /v1/environments/:id',
      'DELETE /v1/environments/:id',
      'POST /v1/environments/:id/builds',
      'GET /v1/environments/:id/builds/:buildId/logs',
      'POST /v1/environments/:id/builds/:buildId/cancel',
      'POST /v1/profiles',
      'PATCH /v1/profiles/:id',
      'DELETE /v1/profiles/:id',
    ];
    for (const route of configWrites) {
      expect(scopesForRoute(route)).toEqual([SANDBOX_V1_SCOPES.config]);
    }
  });

  it('lets every capability read environments, profiles and the current build passively', () => {
    const passive: V1RouteId[] = [
      'GET /v1/environments',
      'GET /v1/environments/:id',
      'GET /v1/environments/:id/builds/current',
      'GET /v1/environments/:id/builds/:buildId',
      'GET /v1/profiles',
      'GET /v1/profiles/:id',
    ];
    for (const route of passive) {
      expect(scopesForRoute(route)).toEqual([
        SANDBOX_V1_SCOPES.use,
        SANDBOX_V1_SCOPES.config,
        SANDBOX_V1_SCOPES.read,
      ]);
    }
  });

  it('admits use alone for writes, exec, previews and chat turns', () => {
    const writes: V1RouteId[] = [
      'POST /v1/sandboxes',
      'POST /v1/sandboxes/preflight',
      'PATCH /v1/sandboxes/:id',
      'DELETE /v1/sandboxes/:id',
      'POST /v1/sandboxes/:id/start',
      'POST /v1/sandboxes/:id/stop',
      'POST /v1/sandboxes/:id/previews',
      'POST /v1/sandboxes/:id/processes',
      'POST /v1/sandboxes/:id/processes/:pid/signal',
      'POST /v1/sandboxes/:id/exec',
      'PUT /v1/sandboxes/:id/files',
      'DELETE /v1/sandboxes/:id/files',
      'POST /v1/sandboxes/:id/chats',
      'DELETE /v1/chats/:id',
      'POST /v1/chats/:id/messages',
      'POST /v1/chats/:id/interactions/:iid/reply',
      'POST /v1/chats/:id/interactions/:iid/reject',
      'POST /v1/chats/:id/interrupt',
      'POST /v1/chats/:id/stop',
    ];
    for (const route of writes) {
      expect(scopesForRoute(route)).toEqual([SANDBOX_V1_SCOPES.use]);
    }
  });

  it('keeps full workspace file contents out of the observer capability', () => {
    expect(scopesForRoute('GET /v1/sandboxes/:id/changes/file')).toEqual([SANDBOX_V1_SCOPES.use]);
    expect(scopesForRoute('GET /v1/sandboxes/:id/files')).toEqual([SANDBOX_V1_SCOPES.use]);
    expect(scopesForRoute('GET /v1/sandboxes/:id/files/list')).toEqual([SANDBOX_V1_SCOPES.use]);
    expect(scopesForRoute('GET /v1/sandboxes/:id/changes')).toEqual([
      SANDBOX_V1_SCOPES.use,
      SANDBOX_V1_SCOPES.read,
    ]);
    expect(scopesForRoute('GET /v1/chats/:id/tools/:ref')).toEqual([SANDBOX_V1_SCOPES.use]);
  });

  it('publishes an OpenAPI 3.1 document with one operation per route', () => {
    const document = v1OpenApiDocument() as {
      openapi: string;
      paths: Record<string, Record<string, unknown>>;
    };
    expect(document.openapi).toBe('3.1.0');
    const operations = Object.values(document.paths)
      .flatMap(path => Object.keys(path))
      .sort();
    expect(operations).toEqual(V1_ROUTES.map(route => route.method.toLowerCase()).sort());
    expect(Object.keys(document.paths).sort()).toEqual(
      [
        ...new Set(
          V1_ROUTES.map(route => route.path.replaceAll(/:([a-zA-Z][a-zA-Z0-9]*)/g, '{$1}'))
        ),
      ].sort()
    );
  });

  it('documents Factory question acceptance separately from settlement without adding access to interrupt', () => {
    const document = v1OpenApiDocument();
    for (const [action, outcome] of [
      ['reply', 'replied'],
      ['reject', 'rejected'],
    ]) {
      expect(document).toMatchObject({
        paths: {
          [`/v1/chats/{id}/interactions/{iid}/${action}`]: {
            post: {
              security: expect.arrayContaining([{ utsFactoryWorkflowToken: [] }]),
              parameters: expect.arrayContaining([
                expect.objectContaining({
                  name: 'Idempotency-Key',
                  required: false,
                  description: expect.stringContaining('Required for Factory'),
                }),
              ]),
              responses: {
                '202': {
                  headers: { Location: expect.any(Object), 'Retry-After': expect.any(Object) },
                  content: {
                    'application/json': {
                      schema: { properties: { status: { const: 'accepted' } } },
                    },
                  },
                },
                '200': {
                  content: {
                    'application/json': {
                      schema: {
                        anyOf: expect.arrayContaining([
                          expect.objectContaining({
                            properties: expect.objectContaining({
                              [outcome]: { type: 'boolean', const: true },
                              status: { type: 'string', const: 'settled' },
                            }),
                          }),
                        ]),
                      },
                    },
                  },
                },
              },
            },
          },
        },
      });
    }
    expect(document).toMatchObject({
      paths: {
        '/v1/chats/{id}/interrupt': {
          post: expect.not.objectContaining({ security: expect.any(Array) }),
        },
      },
    });
  });

  it('advertises the environment and profile references on the sandbox create', () => {
    const document = v1OpenApiDocument() as unknown as {
      paths: Record<
        string,
        {
          post?: {
            requestBody?: {
              content: Record<string, { schema: { properties?: Record<string, unknown> } }>;
            };
          };
        }
      >;
    };
    const properties =
      document.paths['/v1/sandboxes']?.post?.requestBody?.content['application/json']?.schema
        .properties;
    expect(properties).toBeDefined();
    expect(properties).toHaveProperty('environmentId');
    expect(properties).toHaveProperty('profileId');
    expect(properties).toHaveProperty('repositories');
  });
  it('documents the actual sandbox page and workspace chat shapes', () => {
    const document = v1OpenApiDocument();
    expect(document).toMatchObject({
      paths: {
        '/v1/sandboxes': {
          get: {
            parameters: [
              { name: 'X-Kilocode-OrganizationId', in: 'header', required: false },
              { name: 'limit', in: 'query' },
              { name: 'cursor', in: 'query' },
            ],
            responses: {
              '200': {
                content: {
                  'application/json': {
                    schema: {
                      properties: {
                        items: {
                          items: {
                            properties: {
                              provider: expect.any(Object),
                              workspaceMode: expect.any(Object),
                              label: expect.any(Object),
                              idleTimeoutSeconds: expect.any(Object),
                              environmentId: expect.any(Object),
                              profileId: expect.any(Object),
                              status: expect.any(Object),
                            },
                          },
                        },
                        nextCursor: expect.any(Object),
                      },
                    },
                  },
                },
              },
            },
          },
        },
        '/v1/sandboxes/{id}/chats': {
          get: {
            responses: {
              '200': {
                content: {
                  'application/json': {
                    schema: {
                      properties: {
                        items: { items: { required: ['id', 'kiloSessionId', 'status'] } },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    });
  });

  it('documents the captured change list and the exact file tuple', () => {
    const document = v1OpenApiDocument();
    expect(document).toMatchObject({
      paths: {
        '/v1/sandboxes/{id}/changes': {
          get: {
            responses: {
              '200': {
                content: {
                  'application/json': {
                    schema: {
                      properties: {
                        revision: {},
                        truncated: {},
                        files: {
                          type: 'array',
                          items: {
                            required: ['path', 'revision'],
                            properties: { path: {}, scope: {}, revision: {} },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
        '/v1/sandboxes/{id}/changes/file': {
          get: {
            parameters: expect.arrayContaining([
              expect.objectContaining({ name: 'path', in: 'query', required: true }),
              expect.objectContaining({ name: 'scope', in: 'query', required: false }),
              expect.objectContaining({ name: 'revision', in: 'query', required: true }),
            ]),
          },
        },
      },
    });
  });

  it('documents required idempotency keys and the Location of configuration creates', () => {
    const document = v1OpenApiDocument() as {
      paths: Record<
        string,
        Record<
          string,
          {
            parameters?: Array<Record<string, unknown>>;
            responses: Record<string, { headers?: Record<string, unknown> }>;
          }
        >
      >;
    };
    const build = document.paths['/v1/environments/{id}/builds']?.post;
    expect(build?.parameters).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'Idempotency-Key', in: 'header', required: true }),
      ])
    );
    expect(build?.responses['202']?.headers).toHaveProperty('Location');
    for (const path of ['/v1/environments', '/v1/profiles']) {
      const create = document.paths[path]?.post;
      expect(create?.parameters).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: 'Idempotency-Key', in: 'header', required: true }),
        ])
      );
      expect(create?.responses['201']?.headers).toHaveProperty('Location');
    }
  });

  it('matches the SDK endpoint routes one-for-one in method, path and accepted scopes', () => {
    const normalizePath = (path: string) => path.replace(/:[A-Za-z][A-Za-z0-9]*/g, ':param');
    const keyOf = (method: string, path: string) => `${method} ${normalizePath(path)}`;
    const sdkByKey = new Map(
      Object.values(sdkRoutes).map(route => [
        keyOf(route.method, route.path),
        [...route.scopes].sort(),
      ])
    );
    const serverRoutes = V1_ROUTES.filter(route => !V1_PUBLIC_ROUTE_IDS.has(route.id));
    expect([...sdkByKey.keys()].sort()).toEqual(
      serverRoutes.map(route => keyOf(route.method, route.path)).sort()
    );
    for (const route of serverRoutes) {
      expect(sdkByKey.get(keyOf(route.method, route.path))).toEqual(
        [...scopesForRoute(route.id)].sort()
      );
    }
  });

  it('shares canonical sandbox DTO contracts between the server and the SDK', () => {
    for (const platform of SANDBOX_REPOSITORY_PLATFORMS) {
      const repository = { platform, fullName: 'acme/widgets' };
      expect(repositorySchema.safeParse(repository).success).toBe(true);
      expect(sandboxRepositorySchema.safeParse(repository).success).toBe(true);
      expect(input.sandbox.safeParse({ repositories: [repository] }).success).toBe(true);
    }
    const patch = {
      label: null,
      egressMode: sandboxEgressModeSchema.enum.allowlist,
      egressAllowlist: ['registry.example.com'],
    };
    expect(patchSandboxSchema.safeParse(patch).success).toBe(true);
    expect(sandboxPatchSchema.safeParse(patch).success).toBe(true);
    expect(input.sandboxUpdate.safeParse({}).success).toBe(true);
    expect(input.sandboxUpdate.safeParse(patch).success).toBe(true);
    for (const mode of SANDBOX_WORKSPACE_MODES) {
      expect(sandboxInfoSchema.shape.workspaceMode.safeParse(mode).success).toBe(true);
      expect(wire.sandbox.shape.workspaceMode.safeParse(mode).success).toBe(true);
    }
    for (const status of SANDBOX_PROCESS_RECORD_STATES) {
      expect(processInfoSchema.shape.status.safeParse(status).success).toBe(true);
      expect(wire.process.shape.status.safeParse(status).success).toBe(true);
    }
    for (const signal of SANDBOX_PROCESS_SIGNALS) {
      expect(signalSchema.safeParse({ signal }).success).toBe(true);
      expect(input.processSignal.safeParse({ signal }).success).toBe(true);
    }
  });

  it('keeps the SDK contracts and isolated wrapper mirrors aligned with the canonical server contracts', () => {
    expect(SANDBOX_REPOSITORY_PLATFORMS).toEqual(CANONICAL_SANDBOX_REPOSITORY_PLATFORMS);
    expect(SANDBOX_WORKSPACE_MODES).toEqual(CANONICAL_SANDBOX_WORKSPACE_MODES);
    expect(CONTROL_PLANE_SANDBOX_WORKSPACE_MODES).toEqual(CANONICAL_SANDBOX_WORKSPACE_MODES);
    expect(SANDBOX_PROCESS_RECORD_STATES).toEqual(CANONICAL_SANDBOX_PROCESS_RECORD_STATES);
    expect(SANDBOX_PROCESS_TERMINAL_STATES).toEqual(CANONICAL_SANDBOX_PROCESS_TERMINAL_STATES);
    expect(SANDBOX_PROCESS_SIGNALS).toEqual(CANONICAL_SANDBOX_PROCESS_SIGNALS);
    expect(CONTROL_PLANE_SANDBOX_PROCESS_SIGNALS).toEqual(CANONICAL_SANDBOX_PROCESS_SIGNALS);
    expect(sandboxEgressModeSchema.options).toEqual([...EGRESS_MODES]);
    expect(sandboxEgressModeSchema.options).toEqual(CANONICAL_SANDBOX_EGRESS_MODE_SCHEMA.options);

    const validRepository = { platform: 'github', fullName: 'acme/widgets' };
    const repositoryCases: Array<{ value: unknown; accepted: boolean }> = [
      ...SANDBOX_REPOSITORY_PLATFORMS.map(platform => ({
        value: { ...validRepository, platform },
        accepted: true,
      })),
      { value: { ...validRepository, fullName: 'a/b' }, accepted: true },
      {
        value: {
          ...validRepository,
          fullName: `${'a'.repeat(250)}/${'b'.repeat(249)}`,
        },
        accepted: true,
      },
      {
        value: {
          ...validRepository,
          fullName: `${'a'.repeat(250)}/${'b'.repeat(250)}`,
        },
        accepted: false,
      },
      {
        value: { ...validRepository, branch: 'b'.repeat(MAX_GIT_BRANCH_LENGTH) },
        accepted: true,
      },
      {
        value: { ...validRepository, branch: 'b'.repeat(MAX_GIT_BRANCH_LENGTH + 1) },
        accepted: false,
      },
      { value: { ...validRepository, branch: '' }, accepted: false },
      { value: { ...validRepository, platform: 'sourcehut' }, accepted: false },
      { value: { ...validRepository, fullName: 'acme' }, accepted: false },
      { value: { ...validRepository, fullName: 'acme/..' }, accepted: false },
      { value: { ...validRepository, fullName: './widgets' }, accepted: false },
      { value: { ...validRepository, extra: true }, accepted: false },
    ];
    const patchCases: Array<{ value: unknown; accepted: boolean }> = [
      { value: {}, accepted: true },
      { value: { label: null }, accepted: true },
      { value: { label: 'x' }, accepted: true },
      { value: { label: 'x'.repeat(200) }, accepted: true },
      { value: { label: 'x'.repeat(201) }, accepted: false },
      { value: { label: '' }, accepted: false },
      ...EGRESS_MODES.map(egressMode => ({
        value: { egressMode },
        accepted: true,
      })),
      { value: { egressMode: 'open' }, accepted: false },
      { value: { egressAllowlist: [] }, accepted: true },
      { value: { egressAllowlist: Array(100).fill('registry.example.com') }, accepted: true },
      { value: { egressAllowlist: Array(101).fill('registry.example.com') }, accepted: false },
      { value: { egressAllowlist: ['a'.repeat(512)] }, accepted: true },
      { value: { egressAllowlist: ['a'.repeat(513)] }, accepted: false },
      { value: { egressAllowlist: [''] }, accepted: false },
      { value: { extra: true }, accepted: false },
    ];

    for (const [name, sdkSchema, canonicalSchema] of [
      ['sandboxRepositorySchema', sandboxRepositorySchema, CANONICAL_SANDBOX_REPOSITORY_SCHEMA],
      ['sandboxPatchSchema', sandboxPatchSchema, CANONICAL_SANDBOX_PATCH_SCHEMA],
    ] as const) {
      const cases = name === 'sandboxRepositorySchema' ? repositoryCases : patchCases;
      for (const { value, accepted } of cases) {
        const label = `${name} ${JSON.stringify(value)}`;
        expect(sdkSchema.safeParse(value).success, label).toBe(accepted);
        expect(canonicalSchema.safeParse(value).success, label).toBe(accepted);
      }
    }

    for (const maxBranchLength of [1, 5, MAX_GIT_BRANCH_LENGTH]) {
      const sdkSchema = createSandboxRepositorySchema(maxBranchLength);
      const canonicalSchema = CANONICAL_CREATE_SANDBOX_REPOSITORY_SCHEMA(maxBranchLength);
      const atLimit = { ...validRepository, branch: 'b'.repeat(maxBranchLength) };
      const overLimit = { ...validRepository, branch: 'b'.repeat(maxBranchLength + 1) };
      expect(sdkSchema.safeParse(atLimit).success).toBe(true);
      expect(canonicalSchema.safeParse(atLimit).success).toBe(true);
      expect(sdkSchema.safeParse(overLimit).success).toBe(false);
      expect(canonicalSchema.safeParse(overLimit).success).toBe(false);
    }

    const defaultSchemas = [
      ['createSandboxRepositorySchema()', createSandboxRepositorySchema()],
      [
        'CANONICAL_CREATE_SANDBOX_REPOSITORY_SCHEMA()',
        CANONICAL_CREATE_SANDBOX_REPOSITORY_SCHEMA(),
      ],
      ['sandboxRepositorySchema', sandboxRepositorySchema],
      ['CANONICAL_SANDBOX_REPOSITORY_SCHEMA', CANONICAL_SANDBOX_REPOSITORY_SCHEMA],
    ] as const;
    const defaultAtLimit = {
      ...validRepository,
      branch: 'b'.repeat(MAX_GIT_BRANCH_LENGTH),
    };
    const defaultOverLimit = {
      ...validRepository,
      branch: 'b'.repeat(MAX_GIT_BRANCH_LENGTH + 1),
    };
    for (const [name, schema] of defaultSchemas) {
      expect(schema.safeParse(defaultAtLimit).success, `${name} default at limit`).toBe(true);
      expect(schema.safeParse(defaultOverLimit).success, `${name} default over limit`).toBe(false);
    }
  });
});
