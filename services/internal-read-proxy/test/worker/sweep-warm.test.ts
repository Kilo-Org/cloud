import { env } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import { readConfig, tokenLedgerStub } from '../../src/env';
import { sweepActiveTokensAgainstUtsFeed } from '../../src/index';
import { fakeAuthDeps } from './fake-auth';

const config = readConfig(env);

describe('sweep lazy UTS warm', () => {
  // This test must run first in the file: it proves an all-empty sweep never warms.
  it('does not warm the verifier when every ledger is empty', async () => {
    const deps = fakeAuthDeps({}, 'warm-empty-subject');
    const warm = vi.mocked(deps.verifier.warm);
    const result = await sweepActiveTokensAgainstUtsFeed(env, { authDeps: () => deps });
    expect(result).toEqual({ checked: 0, revoked: 0 });
    expect(warm).not.toHaveBeenCalled();
  });

  it('warms the verifier exactly once, before any feed check, when ledgers hold active tokens', async () => {
    for (const service of ['db', 'axiom'] as const) {
      const minted = await tokenLedgerStub(env, config, service).mint({
        subject: `warm-active-${service}`,
        service,
        name: `${service} warm token`,
        ttlDays: 7,
        permissionGeneration: 1,
        nowMs: Date.now(),
      });
      expect(minted.status, service).toBe('minted');
    }
    const deps = fakeAuthDeps({}, 'warm-active-db');
    const warm = vi.mocked(deps.verifier.warm);
    const order: string[] = [];
    warm.mockImplementation(() => {
      order.push('warm');
    });
    vi.mocked(deps.verifier.checkBrowserSession).mockImplementation(async () => {
      order.push('check');
      return { ok: true as const };
    });
    const result = await sweepActiveTokensAgainstUtsFeed(env, { authDeps: () => deps });
    expect(warm).toHaveBeenCalledTimes(1);
    expect(warm).toHaveBeenCalledWith({ waitUntil: expect.any(Function), issuers: 'uts' });
    // Warming happens during ledger listing, before the swept tokens are feed-checked.
    expect(order[0]).toBe('warm');
    expect(result.checked).toBe(2);
    expect(result.revoked).toBe(0);
  });
});
