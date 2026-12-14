import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('cloudflare:workers', () => ({ DurableObject: class {} }));

import { SandboxSessionV2 } from './session/session-do';

/**
 * The receipts at the Session DO's real RPC entry point, not at the logging helper: a grant
 * denial and error. Each test asserts both the receipt and that the RPC result or rejection is
 * unchanged. The instances are bare prototypes with the collaborators these methods reach
 * stubbed, so no queue, database or provider runs.
 */

afterEach(() => {
  vi.restoreAllMocks();
});

type Receipt = Record<string, unknown>;

function recorded(spy: { mock: { calls: unknown[][] } }): Receipt[] {
  return spy.mock.calls
    .map(call => String(call[0]))
    .filter(line => line.includes('"event":"authority_receipt"'))
    .map(line => JSON.parse(line) as Receipt);
}

type SessionHarness = {
  metadata: { identity: { sessionId: string }; workspace: { sandboxId: string } } | undefined;
  resolveRuntimeProxyGrant: (...input: unknown[]) => Promise<unknown>;
  resolveRuntimeCredentialProxyGrant: (handle: string, originProof?: string) => Promise<unknown>;
};

function session(resolveRuntimeProxyGrant: SessionHarness['resolveRuntimeProxyGrant']) {
  const instance = Object.create(SandboxSessionV2.prototype) as unknown as SessionHarness;
  instance.metadata = {
    identity: { sessionId: 'kilo_1' },
    workspace: { sandboxId: 'sbx_1' },
  };
  instance.resolveRuntimeProxyGrant = resolveRuntimeProxyGrant;
  return instance;
}

describe('Session DO runtime proxy grant receipts', () => {
  it('logs a refused grant as denied and returns the null resolution unchanged', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const instance = session(async () => null);

    await expect(
      instance.resolveRuntimeCredentialProxyGrant('handle-secret', 'proof')
    ).resolves.toBe(null);
    expect(recorded(log)).toMatchObject([
      {
        operation: 'resolveRuntimeCredentialProxyGrant',
        outcome: 'denied',
        decision: 'grant_denied',
        sessionId: 'kilo_1',
        sandboxId: 'sbx_1',
      },
    ]);
    expect(JSON.stringify(recorded(log))).not.toContain('handle-secret');
  });

  it('logs a thrown resolution as error and rethrows the same failure unchanged', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const failure = new Error('credential broker unavailable');
    const instance = session(async () => {
      throw failure;
    });

    await expect(instance.resolveRuntimeCredentialProxyGrant('handle-secret')).rejects.toBe(
      failure
    );
    expect(recorded(error)).toMatchObject([
      {
        operation: 'resolveRuntimeCredentialProxyGrant',
        outcome: 'error',
        decision: 'resolution_error',
        sessionId: 'kilo_1',
        sandboxId: 'sbx_1',
      },
    ]);
  });
});
