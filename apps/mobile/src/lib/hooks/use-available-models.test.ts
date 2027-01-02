/* eslint-disable max-lines -- the model-catalog failure suites and organization endpoint encoding suites share one fetch harness */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { OrganizationDefaultsResponseSchema } from '@kilocode/app-shared/organizations';

import { TELEMETRY_DESCRIPTION_KEY } from '@/lib/telemetry/error-sink';

import {
  fetchModels,
  fetchOrgDefaults,
  OpenRouterModelsResponseSchema,
  sortModelOptions,
  toModelOptions,
} from './use-available-models';

// Stub native/expo modules so pure-node Vitest can resolve the
// module graph when importing from use-available-models.ts.
vi.mock('expo-secure-store', () => ({}));
vi.mock('@tanstack/react-query', () => ({}));
vi.mock('@/lib/config', () => ({
  API_BASE_URL: 'https://api.example.com',
  WEB_BASE_URL: 'https://api.example.com',
}));
vi.mock('@/lib/storage-keys', () => ({
  ACTIVE_USER_ID_KEY: 'active-user-id',
  APP_UNLOCK_ENABLED_KEY: 'app-unlock-enabled',
  AUTH_TOKEN_KEY: 'mock-token',
  LIVE_ACTIVITY_KEY: 'live-activity-enabled',
  ORGANIZATION_STORAGE_KEY: 'organization',
}));
vi.mock('@/lib/auth/uts-api', () => ({
  kiloApiAccessToken: () => Promise.resolve('token-1'),
}));
vi.mock('@/lib/auth/uts-gateway', () => ({
  fetchPersonalGatewayModels: () =>
    fetch('https://api.example.com/api/v1/models', {
      credentials: 'omit',
      redirect: 'error',
      headers: { Accept: 'application/json', Authorization: 'Bearer token-1' },
    }),
}));

describe('toModelOptions', () => {
  it('passes pricing through to the ModelOption', () => {
    const pricing = { prompt: '0.00000175', completion: '0.000014' };
    const result = toModelOptions(
      {
        data: [
          {
            id: 'priced/model',
            name: 'Display: Priced Model',
            pricing,
            preferredIndex: 0,
            opencode: { variants: { high: {} } },
          },
        ],
      },
      'en'
    );

    expect(result).toHaveLength(1);
    expect(result[0]?.pricing).toEqual(pricing);
    expect(result[0]?.id).toBe('priced/model');
    expect(result[0]?.name).toBe('Priced Model');
  });

  it('returns empty array for undefined data', () => {
    expect(toModelOptions(undefined, 'en')).toEqual([]);
  });

  it('re-sorts the non-preferred tail with the handed language', () => {
    // Czech collation makes the "ch" in Schematron a letter after h, so it
    // drops behind Seed; English keeps the plain S-t-i order. The call site
    // hands `i18n.language` (the source the memo keys on), so the same rows
    // sort differently per language with no other input.
    const catalog = {
      data: [
        { id: 'c/seed', name: 'Seed 2.1 Turbo' },
        { id: 'c/schematron', name: 'Schematron V2 Turbo' },
      ],
    };
    expect(toModelOptions(catalog, 'en').map(option => option.id)).toEqual([
      'c/schematron',
      'c/seed',
    ]);
    expect(toModelOptions(catalog, 'cs').map(option => option.id)).toEqual([
      'c/seed',
      'c/schematron',
    ]);
  });

  it('sorts a copy so a cached array keeps its order', () => {
    const cached = [
      { id: 'c/schematron', name: 'Schematron V2 Turbo' },
      { id: 'c/seed', name: 'Seed 2.1 Turbo' },
    ];

    const sorted = sortModelOptions(cached, 'cs');

    expect(sorted.map(option => option.id)).toEqual(['c/seed', 'c/schematron']);
    expect(sorted).not.toBe(cached);
    expect(cached.map(option => option.id)).toEqual(['c/schematron', 'c/seed']);
  });

  it('keeps a date-only retires_on on the option and drops an off-contract one', () => {
    const options = toModelOptions(
      {
        data: [
          { id: 'a', name: 'A', retires_on: '2026-07-01' },
          { id: 'b', name: 'B', retires_on: '2026-07-01T00:00:00Z' },
        ],
      },
      'en'
    );
    const byId = new Map(options.map(option => [option.id, option]));
    expect(byId.get('a')?.retires_on).toBe('2026-07-01');
    expect(byId.get('b')).toBeDefined();
    expect(byId.get('b')?.retires_on).toBeUndefined();
  });
});

describe('OpenRouterModelsResponseSchema', () => {
  it('parses a valid body with a data array', () => {
    const body = {
      data: [
        {
          id: 'priced/model',
          name: 'Display: Priced Model',
          pricing: { prompt: '0.00000175', completion: '0.000014' },
          preferredIndex: 0,
          opencode: { variants: { high: {} } },
        },
      ],
    };
    expect(OpenRouterModelsResponseSchema.parse(body)).toEqual(body);
  });

  it('rejects a body missing the data field', () => {
    expect(() => OpenRouterModelsResponseSchema.parse({})).toThrow();
  });

  it('rejects a data array entry missing the id field', () => {
    expect(() => OpenRouterModelsResponseSchema.parse({ data: [{ name: 'Noid' }] })).toThrow();
  });

  it('ignores extra fields on a data entry', () => {
    const parsed = OpenRouterModelsResponseSchema.parse({
      data: [{ id: 'a', name: 'A', someUnknown: true }],
    });
    expect(parsed.data[0]).toEqual({ id: 'a', name: 'A' });
  });

  it('parses a date-only retires_on unchanged', () => {
    const parsed = OpenRouterModelsResponseSchema.parse({
      data: [{ id: 'a', name: 'A', retires_on: '2026-07-01' }],
    });
    expect(parsed.data[0]).toEqual({ id: 'a', name: 'A', retires_on: '2026-07-01' });
  });

  it('drops a non-string retires_on instead of rejecting the catalog', () => {
    const parsed = OpenRouterModelsResponseSchema.parse({
      data: [
        { id: 'a', name: 'A', retires_on: null },
        { id: 'b', name: 'B', retires_on: 42 },
      ],
    });
    expect(parsed.data.map(entry => entry.id)).toEqual(['a', 'b']);
    expect(parsed.data.map(entry => entry.retires_on)).toEqual([undefined, undefined]);
  });
});

describe('OrganizationDefaultsResponseSchema', () => {
  it('parses a body with a defaultFreeModel id or null', () => {
    expect(
      OrganizationDefaultsResponseSchema.parse({
        defaultModel: 'priced/model',
        defaultFreeModel: 'free/model',
      })
    ).toEqual({
      defaultModel: 'priced/model',
      defaultFreeModel: 'free/model',
    });
    expect(
      OrganizationDefaultsResponseSchema.parse({
        defaultModel: 'priced/model',
        defaultFreeModel: null,
      })
    ).toEqual({
      defaultModel: 'priced/model',
      defaultFreeModel: null,
    });
  });

  it('accepts a legacy body that omits defaultFreeModel', () => {
    expect(OrganizationDefaultsResponseSchema.parse({ defaultModel: 'priced/model' })).toEqual({
      defaultModel: 'priced/model',
    });
  });

  it('rejects a body missing defaultModel', () => {
    expect(() => OrganizationDefaultsResponseSchema.parse({})).toThrow();
  });

  it('ignores extra fields', () => {
    expect(OrganizationDefaultsResponseSchema.parse({ defaultModel: 'm', extra: true })).toEqual({
      defaultModel: 'm',
    });
  });
});

const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function refusal(status: number, statusText: string): Response {
  return new Response(null, { status, statusText });
}

function declaredTelemetry(error: Error): unknown {
  return Reflect.get(error, TELEMETRY_DESCRIPTION_KEY);
}

async function rejectionOf(read: () => Promise<unknown>): Promise<Error> {
  try {
    await read();
  } catch (error) {
    return error as Error;
  }
  throw new Error('Expected the read to reject');
}

describe('fetchOrgDefaults', () => {
  it('preserves a free model id and null from the defaults response', async () => {
    fetchMock.mockResolvedValueOnce(
      Response.json({ defaultModel: 'priced/model', defaultFreeModel: 'free/model' })
    );
    await expect(fetchOrgDefaults('org_1')).resolves.toEqual({
      defaultModel: 'priced/model',
      defaultFreeModel: 'free/model',
    });

    fetchMock.mockResolvedValueOnce(
      Response.json({ defaultModel: 'priced/model', defaultFreeModel: null })
    );
    await expect(fetchOrgDefaults('org_1')).resolves.toEqual({
      defaultModel: 'priced/model',
      defaultFreeModel: null,
    });
  });

  it('accepts a legacy response without defaultFreeModel', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ defaultModel: 'priced/model' }));
    await expect(fetchOrgDefaults('org_1')).resolves.toEqual({ defaultModel: 'priced/model' });
  });

  it('rejects a schema-invalid response with the catalog error behavior', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ unexpected: true }, { status: 200 }));

    const error = await rejectionOf(() => fetchOrgDefaults('org_1'));

    expect(error.name).toBe('ModelCatalogInvalidSchemaError');
    expect(declaredTelemetry(error)).toEqual({
      level: 'error',
      fingerprint: ['models-fetch', 'org-defaults', 'invalid-schema'],
      tags: {
        'error.subsystem': 'model-catalog',
        'error.operation': 'org-defaults',
      },
    });
  });
});

describe('model-catalog read failures', () => {
  it('keeps a successful models read unchanged', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ data: [{ id: 'a', name: 'A' }] }));

    await expect(fetchModels('org_1', 'member')).resolves.toEqual({
      data: [{ id: 'a', name: 'A' }],
    });
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      'https://api.example.com/api/organizations/org_1/models'
    );
  });

  it('files an expected 401 models answer as a warning, not an app error', async () => {
    fetchMock.mockResolvedValueOnce(refusal(401, 'Unauthorized'));

    const error = await rejectionOf(() => fetchModels(undefined, 'member'));

    expect(error.name).toBe('ModelCatalogFetchError');
    expect(error.message).toBe('Failed to fetch models: 401 Unauthorized');
    expect(declaredTelemetry(error)).toEqual({
      level: 'warning',
      report: 'none',
      fingerprint: ['models-fetch', 'models', 'http.401', 'member'],
      tags: {
        'error.subsystem': 'model-catalog',
        'error.operation': 'models',
        'http.status': 401,
      },
    });
  });

  it('files a 500 models answer as an error under the same stable fingerprint', async () => {
    fetchMock.mockResolvedValueOnce(refusal(500, 'Internal Server Error'));

    const error = await rejectionOf(() => fetchModels(undefined, 'member'));

    expect(error.message).toBe('Failed to fetch models: 500 Internal Server Error');
    expect(declaredTelemetry(error)).toEqual({
      level: 'error',
      report: 'none',
      fingerprint: ['models-fetch', 'models', 'http.500', 'member'],
      tags: {
        'error.subsystem': 'model-catalog',
        'error.operation': 'models',
        'http.status': 500,
      },
    });
  });

  it('keeps the audience in the models fingerprint', async () => {
    fetchMock.mockResolvedValueOnce(refusal(500, 'Internal Server Error'));

    const error = await rejectionOf(() => fetchModels('org_1', 'shared_services'));

    expect(declaredTelemetry(error)).toMatchObject({
      fingerprint: ['models-fetch', 'models', 'http.500', 'shared_services'],
    });
  });

  it('names a truncated models JSON body on HTTP 200 as an invalid-json warning', async () => {
    fetchMock.mockResolvedValueOnce(new Response('{"data":[{"id":"a"', { status: 200 }));

    const error = await rejectionOf(() => fetchModels(undefined, 'member'));

    expect(error.name).toBe('ModelCatalogInvalidJsonError');
    expect(error.message).toBe('Failed to parse model catalog JSON: models');
    expect(error.cause).toBeInstanceOf(SyntaxError);
    expect(declaredTelemetry(error)).toEqual({
      level: 'warning',
      fingerprint: ['models-fetch', 'models', 'invalid-json', 'member'],
      tags: {
        'error.subsystem': 'model-catalog',
        'error.operation': 'models',
      },
    });
  });

  it('names a schema-invalid models body on HTTP 200 as an invalid-schema error', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ unexpected: true }, { status: 200 }));

    const error = await rejectionOf(() => fetchModels(undefined, 'member'));

    expect(error.name).toBe('ModelCatalogInvalidSchemaError');
    expect(error.message).toBe('Model catalog JSON failed schema validation: models');
    expect(error.cause).toBeInstanceOf(Error);
    expect(declaredTelemetry(error)).toEqual({
      level: 'error',
      fingerprint: ['models-fetch', 'models', 'invalid-schema', 'member'],
      tags: {
        'error.subsystem': 'model-catalog',
        'error.operation': 'models',
      },
    });
  });

  it('names a truncated org-defaults JSON body on HTTP 200 without an audience', async () => {
    fetchMock.mockResolvedValueOnce(new Response('{"defaultModel":"', { status: 200 }));

    const error = await rejectionOf(() => fetchOrgDefaults('org_1'));

    expect(error.name).toBe('ModelCatalogInvalidJsonError');
    expect(error.cause).toBeInstanceOf(SyntaxError);
    expect(declaredTelemetry(error)).toEqual({
      level: 'warning',
      fingerprint: ['models-fetch', 'org-defaults', 'invalid-json'],
      tags: {
        'error.subsystem': 'model-catalog',
        'error.operation': 'org-defaults',
      },
    });
  });

  it('treats an edge-refusal 403 on the org defaults as expected and a 503 as a defect', async () => {
    fetchMock.mockResolvedValueOnce(refusal(403, 'Forbidden'));
    const expected = await rejectionOf(() => fetchOrgDefaults('org_1'));

    expect(expected.message).toBe('Failed to fetch org defaults: 403 Forbidden');
    expect(declaredTelemetry(expected)).toEqual({
      level: 'warning',
      report: 'none',
      fingerprint: ['models-fetch', 'org-defaults', 'http.403'],
      tags: {
        'error.subsystem': 'model-catalog',
        'error.operation': 'org-defaults',
        'http.status': 403,
      },
    });

    fetchMock.mockResolvedValueOnce(refusal(503, 'Service Unavailable'));
    const defect = await rejectionOf(() => fetchOrgDefaults('org_1'));

    expect(declaredTelemetry(defect)).toMatchObject({
      level: 'error',
      fingerprint: ['models-fetch', 'org-defaults', 'http.503'],
    });
  });
});

describe('organization endpoint path encoding', () => {
  it('encodes the organization id as one segment in models and defaults paths', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ data: [] }));
    await fetchModels('org/../x?y#z', 'shared_services');
    const modelsUrl = new URL(fetchMock.mock.calls[0]?.[0] as string);
    expect(modelsUrl.pathname).toBe('/api/organizations/org%2F..%2Fx%3Fy%23z/models');
    expect(modelsUrl.search).toBe('?audience=shared_services');
    expect(modelsUrl.hash).toBe('');

    fetchMock.mockResolvedValueOnce(Response.json({ defaultModel: 'a/b' }));
    await fetchOrgDefaults('org/../x?y#z');
    const defaultsUrl = new URL(fetchMock.mock.calls[1]?.[0] as string);
    expect(defaultsUrl.pathname).toBe('/api/organizations/org%2F..%2Fx%3Fy%23z/defaults');
    expect(defaultsUrl.search).toBe('');
    expect(defaultsUrl.hash).toBe('');
  });

  it('rejects dot-segment ids in the models path without issuing a request', async () => {
    const attempts = ['.', '..'].map(organizationId => fetchModels(organizationId, 'member'));
    await Promise.all(attempts.map(attempt => expect(attempt).rejects.toThrow()));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects empty and dot-segment ids in the defaults path without issuing a request', async () => {
    const attempts = ['', '.', '..'].map(organizationId => fetchOrgDefaults(organizationId));
    await Promise.all(attempts.map(attempt => expect(attempt).rejects.toThrow()));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('encodes a lone surrogate in defaults without throwing', async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ defaultModel: 'a/b' }));
    await fetchOrgDefaults('org\uD800');
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      'https://api.example.com/api/organizations/org%EF%BF%BD/defaults'
    );
  });
});
