import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  buildCloudAgentStreamConfig,
  type CloudAgentStreamConfigInput,
} from './cloud-agent-stream';

const { createLifecycleHooksMock } = vi.hoisted(() => ({
  createLifecycleHooksMock: vi.fn(() => ({ onVisibilityChange: vi.fn(), onOnline: vi.fn() })),
}));

vi.mock('@/lib/config', () => ({
  CLOUD_AGENT_WS_URL: 'wss://ws.test',
  WEB_BASE_URL: 'https://web.test',
}));
vi.mock('@/lib/user-web-connection-lifecycle', () => ({
  createNativeUserWebConnectionLifecycleHooks: createLifecycleHooksMock,
}));

const noop = () => undefined;

type StreamInputOverrides = Partial<CloudAgentStreamConfigInput> & {
  websocketUrl?: unknown;
  websocketHeaders?: unknown;
  lifecycleHooks?: unknown;
};

function streamInput(overrides: StreamInputOverrides = {}): CloudAgentStreamConfigInput {
  const input: CloudAgentStreamConfigInput = {
    ticket: { ticket: 't-1', expiresAt: 123 },
    onEvent: noop,
    onConnected: noop,
    onDisconnected: noop,
    onReconnected: noop,
    onError: noop,
    onRefreshTicket: () => Promise.resolve({ ticket: 't-2', expiresAt: 456 }),
  };
  return Object.assign(input, overrides);
}

beforeEach(() => {
  createLifecycleHooksMock.mockClear();
});

describe('buildCloudAgentStreamConfig', () => {
  it('builds the /stream URL with the session id and no ticket param', () => {
    const config = buildCloudAgentStreamConfig('agent 1/2', streamInput());
    const url = new URL(String(config.websocketUrl));
    expect(url.origin).toBe('wss://ws.test');
    expect(url.pathname).toBe('/stream');
    expect(url.searchParams.get('cloudAgentSessionId')).toBe('agent 1/2');
    expect(url.searchParams.get('ticket')).toBeNull();
  });

  it('sets the web Origin header and native lifecycle hooks', () => {
    const config = buildCloudAgentStreamConfig('agent-1', streamInput());
    expect(config.websocketHeaders).toEqual({ Origin: 'https://web.test' });
    expect(config.lifecycleHooks).toBe(createLifecycleHooksMock.mock.results[0]?.value);
  });

  it('creates fresh lifecycle hooks per connection', () => {
    const first = buildCloudAgentStreamConfig('agent-1', streamInput());
    const second = buildCloudAgentStreamConfig('agent-1', streamInput());
    expect(createLifecycleHooksMock).toHaveBeenCalledTimes(2);
    expect(first.lifecycleHooks).not.toBe(second.lifecycleHooks);
  });

  it('forwards caller-provided fields verbatim', () => {
    const input = streamInput();
    const config = buildCloudAgentStreamConfig('agent-1', input);
    expect(config.ticket).toBe(input.ticket);
    expect(config.onEvent).toBe(input.onEvent);
    expect(config.onConnected).toBe(input.onConnected);
    expect(config.onDisconnected).toBe(input.onDisconnected);
    expect(config.onReconnected).toBe(input.onReconnected);
    expect(config.onError).toBe(input.onError);
    expect(config.onRefreshTicket).toBe(input.onRefreshTicket);
  });

  it('does not let caller-provided canonical fields override the stream setup', () => {
    const input = streamInput({
      websocketUrl: 'wss://other.test/stream',
      websocketHeaders: { Origin: 'https://evil.test' },
      lifecycleHooks: {},
    });
    const config = buildCloudAgentStreamConfig('agent-1', input);
    const url = new URL(String(config.websocketUrl));
    expect(url.origin).toBe('wss://ws.test');
    expect(url.searchParams.get('ticket')).toBeNull();
    expect(config.websocketHeaders).toEqual({ Origin: 'https://web.test' });
    expect(config.lifecycleHooks).toBe(createLifecycleHooksMock.mock.results[0]?.value);
  });
});
