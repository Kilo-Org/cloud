import { describe, expect, it } from 'vitest';
import {
  SANDBOX_CONTROL_PATH_PREFIX,
  SANDBOX_CONTROL_ROUTE_PATTERN,
  SANDBOX_CONTROL_STARTUP_FAILURE_ROUTE_PATTERN,
  SANDBOX_CONTROL_STARTUP_FAILURE_SUFFIX,
  sandboxControlPath,
  sandboxControlStartupFailurePath,
  sandboxControlWebSocketUrl,
} from './control-url.js';

describe('sandbox control route paths', () => {
  it('derives route patterns from the shared prefix and suffix', () => {
    expect(SANDBOX_CONTROL_PATH_PREFIX).toBe('/sandbox-control/');
    expect(SANDBOX_CONTROL_STARTUP_FAILURE_SUFFIX).toBe('/startup-failure');
    expect(SANDBOX_CONTROL_ROUTE_PATTERN).toBe('/sandbox-control/:sandboxId');
    expect(SANDBOX_CONTROL_STARTUP_FAILURE_ROUTE_PATTERN).toBe(
      '/sandbox-control/:sandboxId/startup-failure'
    );
  });

  it('encodes sandbox ids in control and startup-failure paths', () => {
    const sandboxId = 'sbx/with space';
    expect(sandboxControlPath(sandboxId)).toBe('/sandbox-control/sbx%2Fwith%20space');
    expect(sandboxControlStartupFailurePath(sandboxId)).toBe(
      '/sandbox-control/sbx%2Fwith%20space/startup-failure'
    );
  });

  it('builds websocket URLs with scheme mapping and trailing-slash normalization', () => {
    expect(sandboxControlWebSocketUrl('https://worker.example/', 'sbx/a')).toBe(
      'wss://worker.example/sandbox-control/sbx%2Fa'
    );
    expect(sandboxControlWebSocketUrl('http://worker.example', 'sbx/a')).toBe(
      'ws://worker.example/sandbox-control/sbx%2Fa'
    );
    expect(sandboxControlWebSocketUrl('https://worker.example/base', 'sbx-a')).toBe(
      'wss://worker.example/base/sandbox-control/sbx-a'
    );
  });
});
