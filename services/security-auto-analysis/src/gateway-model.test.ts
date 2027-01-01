import { afterEach, describe, expect, it, vi } from 'vitest';
import { logger } from './logger.js';
import {
  DEFAULT_SECURITY_MODEL,
  createGatewayModel,
  resolveGatewayModelSlug,
} from './gateway-model.js';

const connection = {
  backendBaseUrl: 'https://gateway.test',
  authToken: 'test-token',
  headers: {},
};

function stubCatalog(catalog: unknown) {
  const fetchMock = vi.fn(async () => Response.json({ data: catalog }));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('gateway model catalog resolution', () => {
  it('uses the configured slug when the live catalog lists it', async () => {
    stubCatalog([{ id: 'vendor/current', opencode: { ai_sdk_provider: 'openai' } }]);

    await expect(resolveGatewayModelSlug('vendor/current', connection)).resolves.toBe(
      'vendor/current'
    );
  });

  it('falls back to the default model and warns when the configured slug is retired', async () => {
    const warn = vi.spyOn(logger, 'warn');
    stubCatalog([
      { id: DEFAULT_SECURITY_MODEL, opencode: { ai_sdk_provider: 'anthropic' } },
      { id: 'vendor/current' },
    ]);

    await expect(resolveGatewayModelSlug('opencode-go/retired-model', connection)).resolves.toBe(
      DEFAULT_SECURITY_MODEL
    );
    expect(warn).toHaveBeenCalledWith(
      'Configured model is not in the catalog, using the default model',
      {
        configured_model: 'opencode-go/retired-model',
        fallback_model: DEFAULT_SECURITY_MODEL,
        fallback_listed: true,
      }
    );
  });

  it('builds the fallback model with the default catalog entry provider', async () => {
    stubCatalog([{ id: DEFAULT_SECURITY_MODEL, opencode: { ai_sdk_provider: 'anthropic' } }]);

    const model = await createGatewayModel('opencode-go/retired-model', connection);

    expect(model.model).toBe(DEFAULT_SECURITY_MODEL);
    expect(model.api).toBe('messages');
  });

  it('keeps the configured slug when the catalog is unavailable', async () => {
    const warn = vi.spyOn(logger, 'warn');
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('unavailable', { status: 503 }))
    );

    await expect(resolveGatewayModelSlug('vendor/current', connection)).resolves.toBe(
      'vendor/current'
    );
    expect(warn).toHaveBeenCalledWith(
      'Model catalog unavailable, using Chat Completions',
      expect.objectContaining({ model: 'vendor/current', attempts: 2 })
    );
  });

  it('does not fall back from the default model itself', async () => {
    const warn = vi.spyOn(logger, 'warn');
    stubCatalog([]);

    await expect(resolveGatewayModelSlug(DEFAULT_SECURITY_MODEL, connection)).resolves.toBe(
      DEFAULT_SECURITY_MODEL
    );
    expect(warn).toHaveBeenCalledWith('Model is not in the catalog, using Chat Completions', {
      model: DEFAULT_SECURITY_MODEL,
    });
  });

  it('reuses a prefetched catalog without making a second catalog request', async () => {
    const fetchMock = stubCatalog([
      { id: DEFAULT_SECURITY_MODEL, opencode: { ai_sdk_provider: 'anthropic' } },
      { id: 'vendor/current' },
    ]);

    const triageModel = await createGatewayModel('vendor/current', connection);
    const analysisModel = await resolveGatewayModelSlug(
      'opencode-go/retired-model',
      connection,
      triageModel.catalog
    );

    expect(triageModel.model).toBe('vendor/current');
    expect(analysisModel).toBe(DEFAULT_SECURITY_MODEL);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('keeps the configured slug without fetching when the prefetched catalog is null', async () => {
    const fetchMock = stubCatalog([
      { id: DEFAULT_SECURITY_MODEL, opencode: { ai_sdk_provider: 'anthropic' } },
    ]);

    const model = await createGatewayModel('opencode-go/retired-model', connection, null);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(model.model).toBe('opencode-go/retired-model');
    expect(model.api).toBe('chat_completions');
    expect(model.catalog).toBeNull();
  });
});
