import { describe, expect, it, vi } from 'vitest';
import type * as UtsContracts from '@kilocode/uts-contracts';
import { executeWebSearchToolCall } from '../../entrypoints/sidepanel/agent-web-search-tool-runtime';
import { fetchKiloGatewayModels } from './kilo-api-client';
import { fetchKiloGatewayChatCompletionStream } from './kilo-gateway-chat-stream-client';
import type { FetchLike } from './kilo-api-url';

const probeHeader = vi.hoisted(() => 'x-organization-header-probe');

vi.mock('@kilocode/uts-contracts', async importOriginal => {
  const actual = await importOriginal<typeof UtsContracts>();
  return { ...actual, ORGANIZATION_ID_HEADER: probeHeader };
});

const jsonResponse = (body: unknown): Response => Response.json(body);

const streamResponse = (): Response =>
  new Response('data: [DONE]\n\n', {
    headers: { 'Content-Type': 'text/event-stream' },
    status: 200,
  });

describe('organization scoping header contract', () => {
  it('derives the gateway models header from the shared contract', async () => {
    let headers: Headers | undefined;
    const fetch: FetchLike = (_input, init) => {
      headers = new Headers(init?.headers);
      return jsonResponse({ data: [] });
    };

    await fetchKiloGatewayModels({
      apiBaseUrl: 'https://app.kilo.ai',
      fetch,
      organizationId: 'org-1',
      token: 'token-1',
    });

    expect(headers?.get(probeHeader)).toBe('org-1');
    expect(headers?.has('x-kilocode-organizationid')).toBe(false);
  });

  it('derives the gateway chat stream header from the shared contract', async () => {
    let headers: Headers | undefined;
    const fetch: FetchLike = (_input, init) => {
      headers = new Headers(init?.headers);
      return streamResponse();
    };

    await fetchKiloGatewayChatCompletionStream({
      apiBaseUrl: 'https://app.kilo.ai',
      fetch,
      messages: [{ content: 'hi', role: 'user' }],
      model: 'model-1',
      onContentDelta: () => {},
      organizationId: 'org-1',
      token: 'token-1',
      tools: [],
    });

    expect(headers?.get(probeHeader)).toBe('org-1');
    expect(headers?.has('x-kilocode-organizationid')).toBe(false);
  });

  it('derives the web search proxy header from the shared contract', async () => {
    const fetch = vi.fn<FetchLike>().mockResolvedValue(jsonResponse({ results: [] }));

    await executeWebSearchToolCall(
      { query: 'test' },
      {
        apiBaseUrl: 'https://app.kilo.ai',
        fetch,
        getToken: () => Promise.resolve('token-1'),
        organizationId: 'org-1',
      }
    );

    const init = fetch.mock.calls[0]?.[1];
    const headers = new Headers(init?.headers);
    expect(headers.get(probeHeader)).toBe('org-1');
    expect(headers.has('x-kilocode-organizationid')).toBe(false);
  });

  it('omits the header when the organization id is undefined or empty', async () => {
    let headers: Headers | undefined;
    const fetch: FetchLike = (_input, init) => {
      headers = new Headers(init?.headers);
      return jsonResponse({ data: [] });
    };

    await fetchKiloGatewayModels({
      apiBaseUrl: 'https://app.kilo.ai',
      fetch,
      organizationId: '',
      token: 'token-1',
    });
    expect(headers?.has(probeHeader)).toBe(false);

    await fetchKiloGatewayModels({
      apiBaseUrl: 'https://app.kilo.ai',
      fetch,
      token: 'token-1',
    });
    expect(headers?.has(probeHeader)).toBe(false);
  });
});
