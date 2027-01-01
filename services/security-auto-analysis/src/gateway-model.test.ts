import { afterEach, describe, expect, it, vi } from 'vitest';
import { logger } from './logger.js';
import {
  DEFAULT_SECURITY_MODEL,
  createGatewayModel,
  resolveGatewayModelSlug,
  resolveGatewayModelWithCatalog,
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

  it('suppresses catalog fetches when the prefetched catalog is explicitly null', async () => {
    const fetchMock = stubCatalog([
      { id: DEFAULT_SECURITY_MODEL, opencode: { ai_sdk_provider: 'anthropic' } },
    ]);

    await expect(resolveGatewayModelSlug('vendor/current', connection, null)).resolves.toBe(
      'vendor/current'
    );
    await expect(
      resolveGatewayModelWithCatalog('vendor/current', connection, null)
    ).resolves.toEqual({ model: 'vendor/current', catalog: null });

    const model = await createGatewayModel('vendor/current', connection, null);

    expect(model.model).toBe('vendor/current');
    expect(model.catalog).toBeNull();
    expect(model.api).toBe('chat_completions');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reuses a null catalog from a failed probe without retrying the catalog request', async () => {
    const fetchMock = vi.fn(async () => new Response('unavailable', { status: 503 }));
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(logger, 'warn').mockImplementation(() => {});

    const first = await resolveGatewayModelWithCatalog('vendor/current', connection);
    expect(first).toEqual({ model: 'vendor/current', catalog: null });
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await expect(
      resolveGatewayModelWithCatalog('opencode-go/retired-model', connection, first.catalog)
    ).resolves.toEqual({ model: 'opencode-go/retired-model', catalog: null });
    const model = await createGatewayModel('vendor/current', connection, first.catalog);

    expect(model.model).toBe('vendor/current');
    expect(model.catalog).toBeNull();
    expect(model.api).toBe('chat_completions');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('fetches the catalog when no prefetched catalog is provided', async () => {
    const fetchMock = stubCatalog([
      { id: DEFAULT_SECURITY_MODEL, opencode: { ai_sdk_provider: 'anthropic' } },
    ]);

    await expect(resolveGatewayModelSlug('opencode-go/retired-model', connection)).resolves.toBe(
      DEFAULT_SECURITY_MODEL
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
