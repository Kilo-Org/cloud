import { afterEach, describe, expect, it, vi } from 'vitest';
import { logRuntimeProxyReceipt } from './runtime-credential-proxy-receipt';

afterEach(() => {
  vi.restoreAllMocks();
});

const base = {
  operation: 'getRuntimeCredentialProxyFence' as const,
  caller: 'session-control-plane',
  sessionId: 'session_1',
  sandboxId: 'sbx_1',
  startedAt: Date.now() - 5,
};

function recorded(spy: { mock: { calls: unknown[][] } }): string {
  return (
    spy.mock.calls
      .map(call => String(call[0]))
      .find(line => line.includes('"event":"authority_receipt"')) ?? ''
  );
}

describe('logRuntimeProxyReceipt', () => {
  it('records an allowed fence with the decision and opaque ids', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await logRuntimeProxyReceipt({
      ...base,
      outcome: 'allowed',
      decision: 'fence_returned',
      ...Object.assign({ handle: 'handle-secret', token: 'ghs_private_token' }),
    });

    const line = recorded(log);
    const receipt = JSON.parse(line);
    expect(receipt).toMatchObject({
      event: 'authority_receipt',
      operation: 'getRuntimeCredentialProxyFence',
      outcome: 'allowed',
      workload: 'cloud-agent-next',
      caller: 'session-control-plane',
      decision: 'fence_returned',
      sessionId: 'session_1',
      sandboxId: 'sbx_1',
    });
    expect(receipt.durationMs).toBeGreaterThanOrEqual(0);
    expect(line).not.toContain('handle-secret');
    expect(line).not.toContain('ghs_private_token');
  });

  it('records a denied resolve and an error on the error channel', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    await logRuntimeProxyReceipt({
      ...base,
      operation: 'resolveRuntimeCredentialProxyGrant',
      caller: 'runtime-credential-proxy',
      outcome: 'denied',
      decision: 'grant_denied',
    });
    await logRuntimeProxyReceipt({
      ...base,
      operation: 'resolveRuntimeCredentialProxyGrant',
      caller: 'runtime-credential-proxy',
      outcome: 'error',
      decision: 'resolution_error',
    });
    expect(JSON.parse(recorded(log))).toMatchObject({
      operation: 'resolveRuntimeCredentialProxyGrant',
      outcome: 'denied',
      decision: 'grant_denied',
    });
    expect(JSON.parse(recorded(error))).toMatchObject({
      operation: 'resolveRuntimeCredentialProxyGrant',
      outcome: 'error',
      decision: 'resolution_error',
    });
  });

  it('omits an absent session and sandbox id', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await logRuntimeProxyReceipt({
      operation: 'getRuntimeCredentialProxyFence',
      outcome: 'denied',
      decision: 'invalid_request',
      caller: 'session-control-plane',
      startedAt: Date.now(),
    });
    const receipt = JSON.parse(recorded(log));
    expect(receipt).not.toHaveProperty('sessionId');
    expect(receipt).not.toHaveProperty('sandboxId');
  });
});
