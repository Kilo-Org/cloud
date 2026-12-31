import { describe, expect, it, vi } from 'vitest';

const metadataTrace = vi.hoisted(() => ({ current: undefined as unknown }));

vi.mock('./uts-route', () => ({
  autoRoutingProtectedResourceMetadata: async () => {
    const { currentTraceContext } = await import('./trace');
    metadataTrace.current = currentTraceContext();
    return new Response('metadata', { status: 200 });
  },
}));

import { RESOURCE_METADATA_PATH } from './auth';
import { app } from './index';
import { parseTraceContext } from './trace';

describe('request trace context', () => {
  it('is active inside the protected-resource metadata handler', async () => {
    const traceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    const tracestate = 'congo=t61rcWkgMzE';

    const response = await app.request(
      `https://auto-routing.example.com${RESOURCE_METADATA_PATH}`,
      { method: 'GET', headers: { traceparent, tracestate } },
      {} as never,
      {} as ExecutionContext
    );

    expect(response.status).toBe(200);
    expect(metadataTrace.current).toEqual(
      parseTraceContext(new Headers({ traceparent, tracestate }))
    );
  });
});
