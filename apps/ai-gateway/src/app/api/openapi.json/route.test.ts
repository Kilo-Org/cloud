import { describe, expect, test } from '@jest/globals';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import * as v1OpenApiRoute from '../v1/openapi.json/route';

describe('legacy /api/openapi.json gateway route', () => {
  test('is not routed; the specification is served under /api/v1/openapi.json', async () => {
    expect(existsSync(join(__dirname, 'route.ts'))).toBe(false);

    const getResponse = await v1OpenApiRoute.GET(
      new Request('https://ai-gateway.kilo.ai/api/v1/openapi.json')
    );
    expect(getResponse.status).toBe(200);
    const contentLength = getResponse.headers.get('content-length');
    const document = (await getResponse.json()) as { openapi?: string };
    expect(document.openapi).toBe('3.1.0');

    const headResponse = await v1OpenApiRoute.HEAD(
      new Request('https://ai-gateway.kilo.ai/api/v1/openapi.json', { method: 'HEAD' })
    );
    expect(headResponse.status).toBe(200);
    expect(headResponse.headers.get('content-length')).toBe(contentLength);
    expect(await headResponse.text()).toBe('');
  });
});
