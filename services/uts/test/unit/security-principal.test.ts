import { createExecutionContext } from 'cloudflare:test';
import {
  UTS_ENDPOINTS,
  UTS_WORK_GRANT_LINK_PATH,
  UTS_WORK_GRANT_LINK_SCOPE,
  UTS_WORK_GRANT_REVOKE_PATH,
  resourceOriginOf,
} from '@kilocode/uts-contracts';
import { afterEach, expect, it, vi } from 'vitest';
import type { UtsConfig } from '../../src/env';
import {
  workGrantLinkValidator,
  type PrincipalMintBinding,
} from '../../src/workflow-grants/security-principal';
import { handleWorkSourceRevoke } from '../../src/workflow-grants/work-source';
import type { WorkSources } from '../../src/workflow-grants/work-source-store';

const config: UtsConfig = {
  environment: 'development',
  endpoints: UTS_ENDPOINTS.development,
  jurisdiction: 'none',
  relyingParty: { rpId: 'localhost', origins: ['http://localhost:8800'] },
  extensionReleaseClient: false,
  managerBaseUrl: null,
  loginRotation: { status: 'off' },
};

const grantId = 'c0bf70eb-a135-49c3-ab7b-d8ffb1475338';

afterEach(() => vi.restoreAllMocks());

it.each([302, 307])(
  'refuses a %i callback without following it or retiring the grant',
  async status => {
    const fetchCallback = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        new Response(null, { status, headers: { Location: 'https://redirect.invalid/retirement' } })
      );
    const binding: PrincipalMintBinding = {
      mintTokens: async () => ({
        status: 'ok',
        tokens: [
          {
            status: 'issued',
            audience: 'web',
            scope: UTS_WORK_GRANT_LINK_SCOPE,
            token: 'test-service-token',
            jti: 'test-mint-id',
            expiresAt: Math.floor(Date.now() / 1000) + 600,
          },
        ],
      }),
    };
    const revoke = vi.fn<WorkSources['revoke']>();
    const publish = vi.fn();
    const response = await handleWorkSourceRevoke(
      new Request(`${config.endpoints.issuer}${UTS_WORK_GRANT_REVOKE_PATH}`, {
        method: 'POST',
        body: JSON.stringify({ grant_id: grantId, target: `installation:${grantId}` }),
      }),
      {
        config,
        callers: async () => ({ status: 'verified', workload: 'web' }),
        store: { create: vi.fn(), findRoot: vi.fn(), derive: vi.fn(), exchange: vi.fn(), revoke },
        validateWebRevocation: workGrantLinkValidator(binding, config, createExecutionContext()),
        publish,
      }
    );

    expect(response.status).toBe(503);
    expect(fetchCallback).toHaveBeenCalledExactlyOnceWith(
      new URL(
        UTS_WORK_GRANT_LINK_PATH,
        resourceOriginOf(config.environment, 'kilo-api') ?? undefined
      ),
      expect.objectContaining({ method: 'POST', redirect: 'manual' })
    );
    expect(revoke).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  }
);
