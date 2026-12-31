import { beforeEach, describe, expect, it, vi } from 'vitest';

import { buildCloudAgentStreamConnectionConfig } from './cloud-agent-stream';

const createNativeUserWebConnectionLifecycleHooksMock = vi.hoisted(() =>
  vi.fn(() => ({ onVisibilityChange: vi.fn(), onOnline: vi.fn() }))
);

vi.mock('@/lib/config', () => ({
  CLOUD_AGENT_WS_URL: 'wss://ws.test',
  WEB_BASE_URL: 'https://web.test',
}));
vi.mock('@/lib/user-web-connection-lifecycle', () => ({
  createNativeUserWebConnectionLifecycleHooks: createNativeUserWebConnectionLifecycleHooksMock,
}));

beforeEach(() => {
  createNativeUserWebConnectionLifecycleHooksMock.mockClear();
});

describe('buildCloudAgentStreamConnectionConfig', () => {
  it('builds the /stream URL with the encoded session id and no ticket param', () => {
    const config = buildCloudAgentStreamConnectionConfig('agent 1&x');

    const url = new URL(
      typeof config.websocketUrl === 'string' ? config.websocketUrl : config.websocketUrl()
    );
    expect(url.pathname).toBe('/stream');
    expect(url.searchParams.get('cloudAgentSessionId')).toBe('agent 1&x');
    expect(url.searchParams.get('ticket')).toBeNull();
  });

  it('sets the web Origin header and fresh native lifecycle hooks per call', () => {
    const first = buildCloudAgentStreamConnectionConfig('agent-1');
    const second = buildCloudAgentStreamConnectionConfig('agent-1');

    expect(first.websocketHeaders).toEqual({ Origin: 'https://web.test' });
    expect(first.lifecycleHooks).toBeDefined();
    expect(second.lifecycleHooks).toBeDefined();
    expect(first.lifecycleHooks).not.toBe(second.lifecycleHooks);
    expect(createNativeUserWebConnectionLifecycleHooksMock).toHaveBeenCalledTimes(2);
  });
});
