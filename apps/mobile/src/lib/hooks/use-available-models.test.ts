import { beforeEach, describe, expect, it, vi } from 'vitest';

import { MobileUtsError } from '@/lib/auth/uts-error';
import { TELEMETRY_DESCRIPTION_KEY } from '@/lib/telemetry/error-sink';

import {
  fetchModels,
  fetchOrgDefaults,
  OpenRouterModelsResponseSchema,
  OrganizationDefaultsResponseSchema,
  toModelOptions,
} from './use-available-models';

// Stub native/expo modules so pure-node Vitest can resolve the
// module graph when importing from use-available-models.ts.
vi.mock('expo-secure-store', () => ({}));
vi.mock('@tanstack/react-query', () => ({}));
vi.mock('@/lib/config', () => ({ API_BASE_URL: 'https://api.example.com' }));
vi.mock('@/lib/storage-keys', () => ({
  ACTIVE_USER_ID_KEY: 'active-user-id',
  AUTH_TOKEN_KEY: 'mock-token',
  ORGANIZATION_STORAGE_KEY: 'organization',
}));
const gatewayFetch = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth/uts-gateway', () => ({ fetchGatewayModels: gatewayFetch }));
const orgDefaultsFetch = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth/uts-organizations', () => ({
  fetchOrganizationDefaults: orgDefaultsFetch,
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
  it('parses a valid defaultModel body', () => {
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

beforeEach(() => {
  gatewayFetch.mockReset();
  orgDefaultsFetch.mockReset();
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

describe('model-catalog read failures', () => {
  it('keeps a successful models read unchanged', async () => {
    gatewayFetch.mockResolvedValueOnce(Response.json({ data: [{ id: 'a', name: 'A' }] }));

    await expect(fetchModels(undefined, 'member')).resolves.toEqual({
      data: [{ id: 'a', name: 'A' }],
    });
    expect(gatewayFetch).toHaveBeenCalledTimes(1);
  });

  it('files an expected 401 models answer as a warning, not an app error', async () => {
    gatewayFetch.mockResolvedValueOnce(refusal(401, 'Unauthorized'));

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
    gatewayFetch.mockResolvedValueOnce(refusal(500, 'Internal Server Error'));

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
    gatewayFetch.mockResolvedValueOnce(refusal(500, 'Internal Server Error'));

    const error = await rejectionOf(() => fetchModels(undefined, 'shared_services'));

    expect(declaredTelemetry(error)).toMatchObject({
      fingerprint: ['models-fetch', 'models', 'http.500', 'shared_services'],
    });
  });

  it('reads the organization catalogue with that organization', async () => {
    gatewayFetch.mockResolvedValueOnce(Response.json({ data: [{ id: 'org/model', name: 'Org' }] }));

    await expect(fetchModels('org_1', 'member')).resolves.toEqual({
      data: [{ id: 'org/model', name: 'Org' }],
    });
    expect(gatewayFetch).toHaveBeenCalledWith('org_1', 'member');
  });

  it('reads the personal catalogue when no organization is selected', async () => {
    gatewayFetch.mockResolvedValueOnce(
      Response.json({ data: [{ id: 'personal/model', name: 'Personal' }] })
    );

    await fetchModels(undefined, 'member');

    expect(gatewayFetch).toHaveBeenCalledWith(undefined, 'member');
  });

  it('keeps a refused grant as the catalogue error and never issues a personal fallback', async () => {
    gatewayFetch.mockRejectedValueOnce(new MobileUtsError('grant_refused'));

    const error = await rejectionOf(() => fetchModels('org_1', 'member'));

    expect(error).toMatchObject({ code: 'grant_refused' });
    expect(gatewayFetch).toHaveBeenCalledTimes(1);
    expect(gatewayFetch).toHaveBeenCalledWith('org_1', 'member');
  });

  it('passes the requested audience, never the member list, for an organization service', async () => {
    gatewayFetch.mockResolvedValueOnce(Response.json({ data: [{ id: 'org/model', name: 'Org' }] }));

    await fetchModels('org_1', 'shared_services');

    expect(gatewayFetch).toHaveBeenCalledWith('org_1', 'shared_services');
  });

  it('reads the organization default with the organization in the request', async () => {
    orgDefaultsFetch.mockResolvedValueOnce(
      Response.json({ defaultModel: 'org/default', defaultFreeModel: null })
    );

    await expect(fetchOrgDefaults('org_1')).resolves.toEqual({ defaultModel: 'org/default' });
    expect(orgDefaultsFetch).toHaveBeenCalledWith('org_1');
    expect(gatewayFetch).not.toHaveBeenCalled();
  });

  it('files a non-ok default answer as a model-catalog failure, with no catalogue fallback', async () => {
    orgDefaultsFetch.mockResolvedValueOnce(refusal(403, 'Forbidden'));

    const error = await rejectionOf(() => fetchOrgDefaults('org_1'));

    expect(declaredTelemetry(error)).toMatchObject({
      fingerprint: ['models-fetch', 'org-defaults', 'http.403'],
      tags: { 'error.operation': 'org-defaults', 'http.status': 403 },
    });
    expect(gatewayFetch).not.toHaveBeenCalled();
  });

  it('keeps a refused grant as the default-read error, with no fallback', async () => {
    orgDefaultsFetch.mockRejectedValueOnce(new MobileUtsError('grant_refused'));

    const error = await rejectionOf(() => fetchOrgDefaults('org_1'));

    expect(error).toMatchObject({ code: 'grant_refused' });
    expect(orgDefaultsFetch).toHaveBeenCalledTimes(1);
    expect(gatewayFetch).not.toHaveBeenCalled();
  });
});
