import { UTS_CI_BOT_ACCOUNT_PROVISION_SCOPE } from '@kilocode/uts-contracts';
import { describe, expect, it, vi } from 'vitest';
import { handleCiBotAccount, handleInternalBotAccount } from '../../src/bot-token/ci-account';
import type { ServiceTokenVerifier } from '../../src/subjects/service-tokens';

const organizationId = '1944703b-ea86-4f97-849a-64364a7f21e7';
const otherOrganizationId = '87c9c1a9-998d-4f6a-a7de-65e3b05a3b97';
const request = (input: unknown) =>
  new Request('https://fixture.invalid/internal/ci-bot-account', {
    method: 'POST',
    headers: { Authorization: 'Bearer fixture', 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });

function fixture(workload = 'web') {
  const verify = vi.fn<ServiceTokenVerifier>(async () => ({ status: 'verified', workload }));
  const ensure = vi.fn(async (_organizationId: string) => true);
  return { verify, ensure };
}

describe('CI bot provisioning', () => {
  it('ensures either pinned organization after exact Web STS admission', async () => {
    const { verify, ensure } = fixture();
    const response = await handleCiBotAccount(
      request({ organizationId: otherOrganizationId }),
      [organizationId, otherOrganizationId],
      verify,
      ensure
    );
    expect(verify).toHaveBeenCalledOnce();
    expect(verify).toHaveBeenCalledWith('Bearer fixture', UTS_CI_BOT_ACCOUNT_PROVISION_SCOPE);
    expect(ensure).toHaveBeenCalledOnce();
    expect(ensure).toHaveBeenCalledWith(otherOrganizationId);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ outcome: 'ensured' });
  });

  it('does not permit the CI mint caller or Web to provision a different organization', async () => {
    const ci = fixture('ci-kilocode-docs-sync');
    const web = fixture();
    const unauthorized = await handleCiBotAccount(
      request({ organizationId }),
      [organizationId],
      ci.verify,
      ci.ensure
    );
    const wrongOrganization = await handleCiBotAccount(
      request({ organizationId: otherOrganizationId }),
      [organizationId],
      web.verify,
      web.ensure
    );
    expect(unauthorized.status).toBe(403);
    expect(wrongOrganization.status).toBe(403);
    expect(ci.ensure).not.toHaveBeenCalled();
    expect(web.ensure).not.toHaveBeenCalled();
  });

  it('distinguishes a permanently unusable bot from an unavailable store', async () => {
    const { verify, ensure } = fixture();
    ensure.mockResolvedValueOnce(false);
    const unusable = await handleCiBotAccount(
      request({ organizationId }),
      [organizationId],
      verify,
      ensure
    );
    expect(unusable.status).toBe(409);
    const unavailable = await handleCiBotAccount(
      request({ organizationId }),
      [organizationId],
      verify,
      null
    );
    expect(unavailable.status).toBe(503);
    expect(unavailable.headers.get('Retry-After')).toBeTruthy();
  });
});

describe('internal bot provisioning', () => {
  const internalRequest = (body: unknown) =>
    new Request('https://fixture.invalid/internal/internal-bot-account', {
      method: 'POST',
      headers: { Authorization: 'Bearer fixture', 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  const ensured = {
    outcome: 'ensured' as const,
    accountCreated: false,
    membershipCreated: false,
  };

  it('answers 404 while off, before the token, body or store', async () => {
    const verify = vi.fn<ServiceTokenVerifier>();
    const ensure = vi.fn(async () => ensured);
    for (const mode of [undefined, 'off', 'true', 'ON']) {
      const response = await handleInternalBotAccount(
        internalRequest({ bot: 'benchmark' }),
        mode,
        verify,
        ensure
      );
      expect(response.status).toBe(404);
    }
    expect(verify).not.toHaveBeenCalled();
    expect(ensure).not.toHaveBeenCalled();
  });

  it('maps a conflict to 409 and a missing store to 503', async () => {
    const { verify } = fixture();
    const conflict = await handleInternalBotAccount(
      internalRequest({ bot: 'benchmark' }),
      'on',
      verify,
      vi.fn(async () => null)
    );
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toEqual({ error: 'account_unusable' });
    const unavailable = await handleInternalBotAccount(
      internalRequest({ bot: 'benchmark' }),
      'on',
      verify,
      null
    );
    expect(unavailable.status).toBe(503);
  });
});
