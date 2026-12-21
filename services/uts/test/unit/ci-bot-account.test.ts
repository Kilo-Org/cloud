import { GATEWAY_CI_BOT_SLUGS, UTS_CI_BOT_ACCOUNT_PROVISION_SCOPE } from '@kilocode/uts-contracts';
import { describe, expect, it, vi } from 'vitest';
import { handleInternalBotAccount } from '../../src/bot-token/ci-account';
import type { ServiceTokenVerifier } from '../../src/subjects/service-tokens';

const request = (input: unknown) =>
  new Request('https://fixture.invalid/internal/internal-bot-account', {
    method: 'POST',
    headers: { Authorization: 'Bearer fixture', 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });

const ensured = {
  outcome: 'ensured' as const,
  accountCreated: false,
  membershipCreated: false,
};

function fixture(workload = 'web') {
  const verify = vi.fn<ServiceTokenVerifier>(async () => ({ status: 'verified', workload }));
  const ensure = vi.fn(async () => ensured);
  return { verify, ensure };
}

describe('internal bot provisioning', () => {
  it('ensures every registered CI bot selector after exact Web STS admission', async () => {
    for (const bot of GATEWAY_CI_BOT_SLUGS) {
      const { verify, ensure } = fixture();
      const response = await handleInternalBotAccount(request({ bot }), verify, ensure);
      expect(verify).toHaveBeenCalledOnce();
      expect(verify).toHaveBeenCalledWith('Bearer fixture', UTS_CI_BOT_ACCOUNT_PROVISION_SCOPE);
      expect(ensure).toHaveBeenCalledOnce();
      expect(ensure).toHaveBeenCalledWith(bot);
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual(ensured);
    }
  });

  it('still ensures the two fixed internal bots', async () => {
    for (const bot of ['bouncer-watch', 'benchmark'] as const) {
      const { verify, ensure } = fixture();
      const response = await handleInternalBotAccount(request({ bot }), verify, ensure);
      expect(response.status).toBe(200);
      expect(ensure).toHaveBeenCalledWith(bot);
    }
  });

  it('answers a missing token with a bare Bearer challenge and an invalid one with invalid_token', async () => {
    for (const [status, challenge] of [
      ['missing', 'Bearer realm="uts"'],
      ['invalid', 'Bearer realm="uts", error="invalid_token"'],
    ] as const) {
      const verify = vi.fn<ServiceTokenVerifier>(async () => ({ status }));
      const ensure = vi.fn(async () => ensured);
      const response = await handleInternalBotAccount(
        request({ bot: 'benchmark' }),
        verify,
        ensure
      );
      expect(response.status).toBe(401);
      expect(response.headers.get('WWW-Authenticate')).toBe(challenge);
      await expect(response.json()).resolves.toEqual({ error: 'invalid_token' });
      expect(ensure).not.toHaveBeenCalled();
    }
  });

  it('does not permit a CI workload to provision any bot', async () => {
    const { verify, ensure } = fixture('ci-kilocode-docs-sync');
    const response = await handleInternalBotAccount(
      request({ bot: 'ci-kilocode-docs-sync' }),
      verify,
      ensure
    );
    expect(response.status).toBe(403);
    expect(response.headers.get('WWW-Authenticate')).toBe(
      'Bearer realm="uts", error="insufficient_scope"'
    );
    await expect(response.json()).resolves.toEqual({ error: 'insufficient_scope' });
    expect(ensure).not.toHaveBeenCalled();
  });

  it('refuses an unregistered selector and any caller-chosen account or organization', async () => {
    const { verify, ensure } = fixture();
    for (const body of [
      { bot: 'ci' },
      { bot: 'ci-kilo-bench-unknown' },
      { bot: 'ci-kilocode-docs-sync', organizationId: '1944703b-ea86-4f97-849a-64364a7f21e7' },
      { account: 'bot-internal-ci-kilocode-docs-sync' },
    ]) {
      const response = await handleInternalBotAccount(request(body), verify, ensure);
      expect(response.status).toBe(400);
    }
    expect(ensure).not.toHaveBeenCalled();
  });

  it('maps a conflict to 409 and a missing store to 503', async () => {
    const { verify } = fixture();
    const conflict = await handleInternalBotAccount(
      request({ bot: 'ci-kilo-bench-smoke' }),
      verify,
      vi.fn(async () => null)
    );
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({ error: 'account_unusable' });
    const unavailable = await handleInternalBotAccount(request({ bot: 'benchmark' }), verify, null);
    expect(unavailable.status).toBe(503);
  });
});
