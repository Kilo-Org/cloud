import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { NextRequest } from 'next/server';

type AfterCallback = () => void | Promise<void>;

const afterCallbacks: AfterCallback[] = [];
const mockCapture = jest.fn();
const mockPostHogClient = jest.fn(() => ({ capture: mockCapture }));

jest.mock('next/server', () => {
  const actual = jest.requireActual('next/server') as Record<string, unknown>;
  return {
    ...actual,
    after: (callback: AfterCallback) => {
      afterCallbacks.push(callback);
    },
  };
});

jest.mock('@kilocode/web-shared/lib/posthog', () => ({
  __esModule: true,
  default: () => mockPostHogClient(),
}));

const REDIRECT_URL = 'https://marketplace.visualstudio.com/items?itemName=kilocode.kilo-code';

function makeRequest(cookie?: string): NextRequest {
  return new NextRequest('https://example.test/vscode-marketplace', {
    headers: cookie ? { cookie } : undefined,
  });
}

async function flushAfterCallbacks(): Promise<void> {
  for (const callback of afterCallbacks) {
    await callback();
  }
  afterCallbacks.length = 0;
}

beforeEach(() => {
  afterCallbacks.length = 0;
  mockCapture.mockReset();
  mockPostHogClient.mockReset();
  mockPostHogClient.mockReturnValue({ capture: mockCapture });
});

afterEach(() => {
  afterCallbacks.length = 0;
});

describe('GET /vscode-marketplace', () => {
  it('returns a temporary redirect with the exact marketplace location', async () => {
    const { GET } = await import('./route');

    const response = await GET(makeRequest());

    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe(REDIRECT_URL);
    expect(await response.text()).toBe('');
  });

  it('captures once after the response is created', async () => {
    const { GET } = await import('./route');

    const response = await GET(makeRequest());

    expect(response.status).toBe(307);
    expect(afterCallbacks).toHaveLength(1);
    expect(mockCapture).not.toHaveBeenCalled();

    await flushAfterCallbacks();

    expect(mockCapture).toHaveBeenCalledTimes(1);
    expect(mockCapture).toHaveBeenCalledWith({
      distinctId: expect.any(String),
      event: 'vscode_marketplace_redirect',
      properties: { source: 'vscode-marketplace-page' },
    });
  });

  it('uses the distinct id from a PostHog cookie when present', async () => {
    const { GET } = await import('./route');
    const cookieValue = encodeURIComponent(
      JSON.stringify({ distinct_id: 'visitor-from-cookie', $device_id: 'device' })
    );

    const response = await GET(makeRequest(`other=value; ph_phc_test_posthog=${cookieValue}`));
    await flushAfterCallbacks();

    expect(response.status).toBe(307);
    expect(mockCapture).toHaveBeenCalledTimes(1);
    expect(mockCapture.mock.calls[0]![0]).toMatchObject({
      distinctId: 'visitor-from-cookie',
      event: 'vscode_marketplace_redirect',
      properties: { source: 'vscode-marketplace-page' },
    });
  });

  it('falls back to a fresh UUID when the PostHog cookie is absent or invalid', async () => {
    const { GET } = await import('./route');

    await GET(makeRequest());
    await GET(makeRequest('ph_phc_test_posthog=not-json'));
    await flushAfterCallbacks();

    expect(mockCapture).toHaveBeenCalledTimes(2);
    const first = mockCapture.mock.calls[0]![0] as { distinctId: string };
    const second = mockCapture.mock.calls[1]![0] as { distinctId: string };
    const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    expect(first.distinctId).toMatch(uuidPattern);
    expect(second.distinctId).toMatch(uuidPattern);
    expect(first.distinctId).not.toBe(second.distinctId);
  });

  it('still returns the redirect when server analytics fails', async () => {
    mockPostHogClient.mockImplementation(() => {
      throw new Error('analytics unavailable');
    });
    const { GET } = await import('./route');

    const response = await GET(makeRequest());
    await expect(flushAfterCallbacks()).resolves.toBeUndefined();

    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe(REDIRECT_URL);
  });

  it('is forced dynamic and never imports the client PostHog SDK', () => {
    const source = readFileSync(resolve(__dirname, 'route.ts'), 'utf8');

    expect(source).toMatch(/\bexport\s+const\s+dynamic\s*=\s*['"]force-dynamic['"]/);
    expect(source).not.toMatch(
      /\bimport\s+(?:type\s+)?(?:[\w*{}\s,$]+?\s+from\s+)?['"]posthog-js(?:\/[^'"]*)?['"]/
    );
    expect(source).not.toMatch(/['"]use client['"]/);
    expect(source).not.toMatch(/__KILO_EAGER_POSTHOG__/);
    expect(source).not.toMatch(/window\.location/);
    expect(source).toMatch(/\bafter\s*\(/);
    expect(existsSync(resolve(__dirname, 'page.tsx'))).toBe(false);
    expect(existsSync(resolve(__dirname, 'page.ts'))).toBe(false);
  });
});
