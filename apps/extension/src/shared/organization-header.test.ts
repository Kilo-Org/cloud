import { describe, expect, it, vi } from 'vitest';
import type { ORGANIZATION_ID_HEADER } from '@kilocode/uts-contracts';
import { executeWebSearchToolCall } from '@/entrypoints/sidepanel/agent-web-search-tool-runtime';
import { fetchKiloGatewayModels } from './kilo-api-client';
import { fetchKiloGatewayChatCompletionStream } from './kilo-gateway-chat-stream-client';
import type { FetchLike } from './kilo-api-url';

type OrganizationIdHeader = typeof ORGANIZATION_ID_HEADER;

const probeHeader = vi.hoisted(
  () =>
    // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- the probe replaces the shared constant at runtime to prove consumers read it rather than hardcoding the header name
    'x-organization-header-probe' as OrganizationIdHeader
);

vi.mock(import('@kilocode/uts-contracts'), async importOriginal => {
  const actual = await importOriginal();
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
    const capture: { headers: Headers | undefined } = { headers: undefined };
    const fetch: FetchLike = (_input, init) => {
      capture.headers = new Headers(init?.headers);
      return jsonResponse({ data: [] });
    };

    await fetchKiloGatewayModels({
      apiBaseUrl: 'https://app.kilo.ai',
      fetch,
      organizationId: 'org-1',
      token: 'token-1',
    });

    expect(capture.headers?.get(probeHeader)).toBe('org-1');
    expect(capture.headers?.has('x-kilocode-organizationid')).toBe(false);
  });

  it('derives the gateway chat stream header from the shared contract', async () => {
    const capture: { headers: Headers | undefined } = { headers: undefined };
    const fetch: FetchLike = (_input, init) => {
      capture.headers = new Headers(init?.headers);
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

    expect(capture.headers?.get(probeHeader)).toBe('org-1');
    expect(capture.headers?.has('x-kilocode-organizationid')).toBe(false);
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
    const capture: { headers: Headers | undefined } = { headers: undefined };
    const fetch: FetchLike = (_input, init) => {
      capture.headers = new Headers(init?.headers);
      return jsonResponse({ data: [] });
    };

    await fetchKiloGatewayModels({
      apiBaseUrl: 'https://app.kilo.ai',
      fetch,
      organizationId: '',
      token: 'token-1',
    });
    expect(capture.headers?.has(probeHeader)).toBe(false);

    await fetchKiloGatewayModels({
      apiBaseUrl: 'https://app.kilo.ai',
      fetch,
      token: 'token-1',
    });
    expect(capture.headers?.has(probeHeader)).toBe(false);
  });
});
