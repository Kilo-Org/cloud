import type { BrokerProofOptions, MintBinding } from '@kilocode/service-token-client';
import {
  LOCAL_STS_ISSUER,
  verifyBrokerCallerProof,
  type MintRequest,
  type MintResult,
} from '@kilocode/sts-contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { senderAuth } from './sts-sender';
import {
  STS_WEB_SCIM_SYNC,
  STS_WEB_USER_DATA_EXPORT_READY,
  isWebProductionOrigin,
  productionWebInternalAuth,
  webInternalCredential as resolveCredential,
  webStsCredential,
} from './web-internal-credential';

const BROKER_PROOF: BrokerProofOptions = {
  key: 'web-test-broker-key-that-is-long-enough-01234567890',
  caller: 'web-credential-test',
  environment: 'production',
};

type CredentialArgs = Parameters<typeof resolveCredential>;
function webInternalCredential(
  env: CredentialArgs[0],
  target: CredentialArgs[1],
  legacy: CredentialArgs[2],
  url?: CredentialArgs[3],
  options?: Partial<CredentialArgs[4]>
) {
  return resolveCredential(env, target, legacy, url, { brokerProof: BROKER_PROOF, ...options });
}

function issuing(): MintBinding & { requests: MintRequest[] } {
  const requests: MintRequest[] = [];
  return {
    requests,
    async mintTokens(request: MintRequest): Promise<MintResult> {
      requests.push(request);
      const expiresAt = Math.floor(Date.now() / 1000) + 300;
      return {
        status: 'ok',
        tokens: request.tokens.map(({ audience, scope }) => ({
          status: 'issued',
          audience,
          scope,
          token: `token-for-${scope}`,
          jti: `jti-${scope}`,
          expiresAt,
        })),
      };
    },
  };
}

function answering(result: MintResult): MintBinding {
  return { mintTokens: async () => result };
}

const legacySecret = (value: string | null) => ({
  header: 'x-internal-api-key',
  secret: vi.fn(async () => value),
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('senderAuth', () => {
  it('defaults to legacy and accepts sts once switched on', () => {
    expect(senderAuth(undefined)).toBe('legacy');
    expect(senderAuth('')).toBe('legacy');
    expect(senderAuth('legacy')).toBe('legacy');
    expect(senderAuth('sts')).toBe('sts');
  });

  it('refuses every other value', () => {
    expect(senderAuth('STS')).toBeNull();
    expect(senderAuth('secrets-store')).toBeNull();
    expect(senderAuth('dual')).toBeNull();
  });
});

describe('productionWebInternalAuth', () => {
  it('pins sts in production, whatever the switch says', () => {
    const env = { WEB_INTERNAL_AUTH: 'legacy', STS: issuing() };
    expect(productionWebInternalAuth(env, true)).toMatchObject({ WEB_INTERNAL_AUTH: 'sts' });
  });

  it('leaves a non-production deployment to its switch', () => {
    const env = { WEB_INTERNAL_AUTH: 'legacy', STS: issuing() };
    expect(productionWebInternalAuth(env, false)).toBe(env);
  });
});

describe('isWebProductionOrigin', () => {
  it.each([
    { url: 'https://app.kilo.ai', expected: true },
    { url: 'https://api.kilo.ai/api/internal/x', expected: true },
    { url: 'https://app.kilo.ai:443/api/internal/x', expected: true },
    { url: 'https://app.kilo.ai.evil.test', expected: false },
    { url: 'https://user:secret@app.kilo.ai', expected: false },
    { url: 'http://app.kilo.ai', expected: false },
    { url: 'not a url', expected: false },
  ])('reads $url as $expected', ({ url, expected }) => {
    expect(isWebProductionOrigin(url)).toBe(expected);
  });
});

describe('web credential broker proofs', () => {
  it.each([
    {
      name: 'webStsCredential',
      resolve: (binding: MintBinding, brokerProof: BrokerProofOptions) =>
        webStsCredential({ STS: binding }, STS_WEB_SCIM_SYNC, 'https://app.kilo.ai', {
          brokerProof,
        }),
    },
    {
      name: 'webInternalCredential',
      resolve: (binding: MintBinding, brokerProof: BrokerProofOptions) =>
        webInternalCredential(
          { WEB_INTERNAL_AUTH: 'sts', STS: binding },
          STS_WEB_SCIM_SYNC,
          legacySecret('shared-secret'),
          'https://app.kilo.ai',
          { brokerProof }
        ),
    },
  ])('$name mints with a valid proof for its caller', async ({ resolve }) => {
    const key = 'web-test-broker-key-that-is-long-enough-01234567890';
    const caller = 'web-credential-test';
    const environment = 'production';
    const issuer = issuing();
    const mintTokens: MintBinding['mintTokens'] = async (request, proof) => {
      if (!(await verifyBrokerCallerProof(key, 'mintTokens', environment, caller, proof))) {
        return { status: 'identity_rejected' };
      }
      return issuer.mintTokens(request, proof);
    };

    await expect(resolve({ mintTokens }, { key, caller, environment })).resolves.toEqual({
      kind: 'ready',
      header: 'authorization',
      value: 'Bearer token-for-web:scim.sync',
    });
  });
});

describe('webInternalCredential', () => {
  it('sends an STS bearer for the route scope under sts, never reading the secret', async () => {
    const binding = issuing();
    const legacy = legacySecret('shared-secret');

    const credential = await webInternalCredential(
      { WEB_INTERNAL_AUTH: 'sts', STS: binding },
      STS_WEB_SCIM_SYNC,
      legacy
    );

    expect(credential).toEqual({
      kind: 'ready',
      header: 'authorization',
      value: 'Bearer token-for-web:scim.sync',
    });
    expect(binding.requests).toEqual([{ tokens: [STS_WEB_SCIM_SYNC] }]);
    expect(legacy.secret).not.toHaveBeenCalled();
  });

  it('serves a held token from memory on the next request', async () => {
    const binding = issuing();
    const legacy = legacySecret('shared-secret');
    const env = { WEB_INTERNAL_AUTH: 'sts', STS: binding };

    await webInternalCredential(env, STS_WEB_USER_DATA_EXPORT_READY, legacy);
    await webInternalCredential(env, STS_WEB_USER_DATA_EXPORT_READY, legacy);

    expect(binding.requests).toHaveLength(1);
  });

  it('sends the legacy header, and no STS call, when the switch is absent', async () => {
    const binding = issuing();
    const legacy = legacySecret('shared-secret');

    const brokerProof = vi.fn(() => {
      throw new Error('proof is required only for STS');
    });
    const credential = await webInternalCredential(
      { STS: binding },
      STS_WEB_SCIM_SYNC,
      legacy,
      undefined,
      { brokerProof }
    );
    expect(brokerProof).not.toHaveBeenCalled();

    expect(credential).toEqual({
      kind: 'ready',
      header: 'x-internal-api-key',
      value: 'shared-secret',
    });
    expect(binding.requests).toHaveLength(0);
  });

  it('sends the legacy header, and no STS call, when switched back to legacy', async () => {
    const binding = issuing();
    const legacy = legacySecret('shared-secret');

    const credential = await webInternalCredential(
      { WEB_INTERNAL_AUTH: 'legacy', STS: binding },
      STS_WEB_SCIM_SYNC,
      legacy
    );

    expect(credential).toEqual({
      kind: 'ready',
      header: 'x-internal-api-key',
      value: 'shared-secret',
    });
    expect(binding.requests).toHaveLength(0);
  });

  it('formats the legacy value when the route expects a bearer secret', async () => {
    const credential = await webInternalCredential(
      { WEB_INTERNAL_AUTH: 'legacy' },
      STS_WEB_SCIM_SYNC,
      { header: 'authorization', secret: async () => 'shared', format: s => `Bearer ${s}` }
    );

    expect(credential).toEqual({ kind: 'ready', header: 'authorization', value: 'Bearer shared' });
  });

  it('sends nothing for an unknown mode, without reading either credential', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const binding = issuing();
    const legacy = legacySecret('shared-secret');

    const credential = await webInternalCredential(
      { WEB_INTERNAL_AUTH: 'dual', STS: binding },
      STS_WEB_SCIM_SYNC,
      legacy
    );

    expect(credential).toEqual({ kind: 'unavailable', reason: 'auth_misconfigured' });
    expect(binding.requests).toHaveLength(0);
    expect(legacy.secret).not.toHaveBeenCalled();
    expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toEqual({
      event: 'web_internal_credential_unavailable',
      audience: 'web',
      scope: 'web:scim.sync',
      reason: 'auth_misconfigured',
    });
  });

  it('refuses sts mode on a Worker without the STS binding, never falling back to the secret', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const legacy = legacySecret('shared-secret');

    const credential = await webInternalCredential(
      { WEB_INTERNAL_AUTH: 'sts' },
      STS_WEB_SCIM_SYNC,
      legacy
    );

    expect(credential).toEqual({ kind: 'unavailable', reason: 'sts_binding_missing' });
    expect(legacy.secret).not.toHaveBeenCalled();
  });

  it('reports a denial with its reason and no token', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const scope = { audience: 'web', scope: 'web:denied-test' };

    const credential = await webInternalCredential(
      {
        WEB_INTERNAL_AUTH: 'sts',
        STS: answering({
          status: 'ok',
          tokens: [
            { status: 'denied', audience: 'web', scope: scope.scope, reason: 'unknown_scope' },
          ],
        }),
      },
      scope,
      legacySecret('shared-secret')
    );

    expect(credential).toEqual({ kind: 'unavailable', reason: 'token_denied' });
    expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toMatchObject({
      reason: 'token_denied',
      denied_reason: 'unknown_scope',
    });
  });

  it('reports an STS outage as unavailable with its retry hint', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const scope = { audience: 'web', scope: 'web:outage-test' };

    const credential = await webInternalCredential(
      { WEB_INTERNAL_AUTH: 'sts', STS: answering({ status: 'unavailable', retryAfterSeconds: 7 }) },
      scope,
      legacySecret('shared-secret')
    );

    expect(credential).toEqual({ kind: 'unavailable', reason: 'token_unavailable' });
    const line = JSON.parse(String(warn.mock.calls[0]?.[0]));
    expect(line.reason).toBe('token_unavailable');
    expect(line.retry_after_seconds).toBeGreaterThanOrEqual(7);
  });

  it('refuses an sts token for a URL outside the web production origins, without minting', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const binding = issuing();
    const legacy = legacySecret('shared-secret');

    const credential = await webInternalCredential(
      { WEB_INTERNAL_AUTH: 'sts', STS: binding },
      STS_WEB_SCIM_SYNC,
      legacy,
      'https://not-the-web.test/api/internal/scim/sync'
    );

    expect(credential).toEqual({ kind: 'unavailable', reason: 'origin_mismatch' });
    expect(binding.requests).toHaveLength(0);
    expect(legacy.secret).not.toHaveBeenCalled();
    expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toMatchObject({
      reason: 'origin_mismatch',
    });
  });

  it.each(['https://app.kilo.ai', 'https://api.kilo.ai'])(
    'sends the sts token to the web production origin %s',
    async origin => {
      const binding = issuing();

      const credential = await webInternalCredential(
        { WEB_INTERNAL_AUTH: 'sts', STS: binding },
        STS_WEB_SCIM_SYNC,
        legacySecret('shared-secret'),
        `${origin}/api/internal/scim/sync`
      );

      expect(credential).toEqual({
        kind: 'ready',
        header: 'authorization',
        value: 'Bearer token-for-web:scim.sync',
      });
      expect(binding.requests).toHaveLength(1);
    }
  );

  it.each(['http://localhost:3000', 'http://127.0.0.1:3000'])(
    'sends the sts token to the local web origin %s when the loopback STS is named',
    async origin => {
      const binding = issuing();

      const credential = await webInternalCredential(
        { WEB_INTERNAL_AUTH: 'sts', STS: binding, STS_ISSUER: LOCAL_STS_ISSUER },
        STS_WEB_SCIM_SYNC,
        legacySecret('shared-secret'),
        `${origin}/api/internal/scim/sync`
      );

      expect(credential).toEqual({
        kind: 'ready',
        header: 'authorization',
        value: 'Bearer token-for-web:scim.sync',
      });
      expect(binding.requests).toHaveLength(1);
    }
  );

  it('refuses a loopback web origin when the deployment does not name the loopback STS', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const binding = issuing();

    const credential = await webInternalCredential(
      { WEB_INTERNAL_AUTH: 'sts', STS: binding, STS_ISSUER: 'https://sts.kilo-sts.dev' },
      STS_WEB_SCIM_SYNC,
      legacySecret('shared-secret'),
      'http://localhost:3000/api/internal/scim/sync'
    );

    expect(credential).toEqual({ kind: 'unavailable', reason: 'origin_mismatch' });
    expect(binding.requests).toHaveLength(0);
  });

  it('forwards an aborted read signal to the token read', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const binding = issuing();

    const credential = await webInternalCredential(
      { WEB_INTERNAL_AUTH: 'sts', STS: binding },
      STS_WEB_SCIM_SYNC,
      legacySecret('shared-secret'),
      undefined,
      { signal: AbortSignal.abort() }
    );

    expect(credential).toEqual({ kind: 'unavailable', reason: 'token_unavailable' });
    expect(binding.requests).toHaveLength(0);
  });

  it('leaves the legacy secret unpinned by the URL', async () => {
    const credential = await webInternalCredential(
      { WEB_INTERNAL_AUTH: 'legacy' },
      STS_WEB_SCIM_SYNC,
      legacySecret('shared-secret'),
      'http://localhost:3000/api/internal/scim/sync'
    );

    expect(credential).toEqual({
      kind: 'ready',
      header: 'x-internal-api-key',
      value: 'shared-secret',
    });
  });

  it('refuses an empty legacy secret', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const credential = await webInternalCredential({}, STS_WEB_SCIM_SYNC, legacySecret(''));

    expect(credential).toEqual({ kind: 'unavailable', reason: 'secret_missing' });
  });

  it('honors an aborted signal on the legacy secret read (pre-aborted, sync abort, and pending abort)', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const unread = vi.fn(async () => 'shared-secret');
    expect(
      await webInternalCredential(
        { WEB_INTERNAL_AUTH: 'legacy' },
        STS_WEB_SCIM_SYNC,
        { header: 'x-internal-api-key', secret: unread },
        undefined,
        { signal: AbortSignal.abort() }
      )
    ).toEqual({ kind: 'unavailable', reason: 'secret_missing' });
    expect(unread).not.toHaveBeenCalled();

    const syncController = new AbortController();
    const never = Promise.withResolvers<string>();
    expect(
      await webInternalCredential(
        { WEB_INTERNAL_AUTH: 'legacy' },
        STS_WEB_SCIM_SYNC,
        {
          header: 'x-internal-api-key',
          secret: () => {
            syncController.abort();
            return never.promise;
          },
        },
        undefined,
        { signal: syncController.signal }
      )
    ).toEqual({ kind: 'unavailable', reason: 'secret_missing' });

    const pendingController = new AbortController();
    const pending = Promise.withResolvers<string>();
    const reading = webInternalCredential(
      { WEB_INTERNAL_AUTH: 'legacy' },
      STS_WEB_SCIM_SYNC,
      { header: 'x-internal-api-key', secret: () => pending.promise },
      undefined,
      { signal: pendingController.signal }
    );
    pendingController.abort();
    expect(await reading).toEqual({ kind: 'unavailable', reason: 'secret_missing' });
    pending.reject(new Error('late failure after abort'));
  });
});
