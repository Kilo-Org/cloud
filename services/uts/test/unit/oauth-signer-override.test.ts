import {
  KILO_GATEWAY_INFERENCE_SCOPE,
  UTS_ENDPOINTS,
  UTS_OPENID_EMAIL_SCOPE,
  utsScopeEntry,
} from '@kilocode/uts-contracts';
import { describe, expect, it, vi } from 'vitest';
import type { Env, UtsConfig } from '../../src/env';
import type { Minted } from '../../src/grants/store';
import type { MintOptions } from '../../src/http';
import { completeMint } from '../../src/oauth/token-endpoint';
import { oauthService } from '../../src/oauth/routes';
import type { ServiceTokenVerifier } from '../../src/subjects/service-tokens';
import type { SignerAccess } from '../../src/token/mint';

vi.mock('cloudflare:workers', () => ({
  DurableObject: class {},
  WorkerEntrypoint: class {},
}));

const config: UtsConfig = {
  environment: 'development',
  endpoints: UTS_ENDPOINTS.development,
  jurisdiction: 'none',
  relyingParty: { rpId: 'app.example.com', origins: ['https://app.example.com'] },
  managerBaseUrl: null,
  loginRotation: { status: 'off' },
};

const CLIENT_ID = 'https://client.example.com/oauth/metadata.json';

describe('oauthService custom signer override', () => {
  it('honors options.signer for an OIDC authorization_code exchange instead of the single-RPC signer', async () => {
    const refusing: ServiceTokenVerifier = async () => ({ status: 'invalid' });
    const sign = vi.fn<SignerAccess>(async () => ({ status: 'unavailable' }));
    const options: MintOptions = {
      authorizationHandoff: null,
      signer: sign,
      scopes: utsScopeEntry,
      recordingMailer: null,
      serviceTokens: refusing,
      botTokenCallers: refusing,
      runtimeDelegationCallers: refusing,
      metadataFetcher: async () => {
        throw new Error('unexpected metadata fetch');
      },
      stsCallers: null,
    };
    const env = {
      IDENTITY_STORE: { connectionString: 'unused' },
    } as unknown as Env;
    const context = {
      waitUntil: () => undefined,
      passThroughOnException: () => undefined,
    } as unknown as ExecutionContext;
    const service = oauthService(env, context, config, options, async () => {
      throw new Error('unexpected secrets read');
    });
    if (service.kind !== 'ready') throw new Error('expected the oauth service');
    expect(service.deps.sign).toBe(sign);
    expect(service.deps.signWithIdToken).toBeUndefined();
    const minted: Minted = {
      subjectId: 'user-signer-override',
      orgId: null,
      orgRole: null,
      authTime: new Date(Date.now() - 60_000),
      amr: ['passkey'],
      tokenIds: [crypto.randomUUID(), crypto.randomUUID()],
      scopes: [KILO_GATEWAY_INFERENCE_SCOPE, UTS_OPENID_EMAIL_SCOPE],
      oidc: { nonce: 'n-1', email: { address: 'user@example.com', verified: true } },
    };
    const response = await completeMint(
      service.deps,
      { kind: 'third_party', clientId: CLIENT_ID },
      '60223b50-29a9-491c-aa4e-22e9921874bf',
      minted,
      null,
      'authorization_code'
    );
    expect(response.status).toBe(503);
    expect(sign).toHaveBeenCalledTimes(1);
  });
});
