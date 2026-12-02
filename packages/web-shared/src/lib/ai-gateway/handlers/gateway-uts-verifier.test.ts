import { describe, expect, test } from '@jest/globals';
import { STS_ISSUERS } from '@kilocode/sts-contracts';
import { KILO_GATEWAY_AUDIENCE, KILO_GATEWAY_INFERENCE_SCOPE } from '@kilocode/uts-contracts';
import { createVerifier } from '@kilocode/verify';
import {
  UTS_FIXTURE_RESOURCE,
  createUtsFixture,
  emptyRevocationList,
} from '@kilocode/web-shared/tests/helpers/uts-fixture.helper';
import { utsEnvironmentTransportFor } from '@kilocode/web-shared/lib/user/uts-environment-transport';

/**
 * The Gateway verifier applies its own CI policy after UTS verification, so the shared verifier
 * must not bound a scope by the registry's client list. This builds the production configuration
 * with its real scope registry and a CI client the registry does not list.
 */
describe('the production Gateway UTS verifier configuration', () => {
  test('admits a CI client on inference that the registry client list omits', async () => {
    const config = utsEnvironmentTransportFor('development', STS_ISSUERS.development);
    expect(config.status).toBe('configured');
    if (config.status !== 'configured') return;

    const fixture = await createUtsFixture([]);
    const transport = fixture.transport({ list: emptyRevocationList(), available: true });
    const verifier = createVerifier({
      audience: KILO_GATEWAY_AUDIENCE,
      environment: 'development',
      resourceMetadataUrl: `${UTS_FIXTURE_RESOURCE}/.well-known/oauth-protected-resource`,
      uts: {
        issuer: transport.issuer,
        jwks: transport.jwks,
        revocation: transport.revocation,
        bootstrap: transport.bootstrap,
        scopeRegistry: config.transport.scopeRegistry,
      },
    });
    const token = await fixture.token({
      sub: crypto.randomUUID(),
      aud: KILO_GATEWAY_AUDIENCE,
      scope: KILO_GATEWAY_INFERENCE_SCOPE,
      client_id: 'ci-kilocode-docs-sync',
    });

    const result = await verifier.verify(
      `Bearer ${token}`,
      { issuer: 'uts', scope: KILO_GATEWAY_INFERENCE_SCOPE },
      { waitUntil: promise => void promise.catch(() => {}) }
    );

    expect(result.ok).toBe(true);
  });
});
