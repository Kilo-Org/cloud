import { createExecutionContext, waitOnExecutionContext } from 'cloudflare:test';
import { randomUUID } from 'node:crypto';
import {
  LOCAL_STS_ISSUER,
  STS_ISSUERS,
  STS_UTS_PAT_LOOKUP,
  STS_UTS_TICKETS_REDEEM,
  serviceSubject,
} from '@kilocode/sts-contracts';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Env } from '../../src/env';
import { TicketRedeemer } from '../../src/tickets/redeemer';
import { env } from './test-env';

const caller = 'uts-ticket-test';
const kid = 'uts-ticket-redeemer-test';

function redeemer(mode: string | undefined, props: unknown = { caller }, overrides?: Partial<Env>) {
  const ctx = Object.assign(createExecutionContext(), { props });
  const identityStore = vi.fn(() => env.IDENTITY_STORE);
  const entrypoint = new TicketRedeemer(ctx, {
    ...env,
    STS_URL: LOCAL_STS_ISSUER,
    ...overrides,
    UTS_TICKET_RPC_AUTH_MODE: mode,
    get IDENTITY_STORE() {
      return identityStore();
    },
  });
  return {
    identityStore,
    async redeem(auth?: unknown) {
      try {
        // A malformed ticket returns invalid_ticket only after admission, without opening Postgres.
        return await entrypoint.redeem('not-a-ticket', 'kilo-chat', 'stream', null, true, auth);
      } finally {
        await waitOnExecutionContext(ctx);
      }
    },
  };
}

describe('TicketRedeemer RPC admission', () => {
  let sign: (jwt: SignJWT) => Promise<string>;
  let serveKeys: () => void;

  beforeAll(async () => {
    const { privateKey, publicKey } = await generateKeyPair('EdDSA', { crv: 'Ed25519' });
    const jwk = { ...(await exportJWK(publicKey)), kid, alg: 'EdDSA', use: 'sig' };
    sign = jwt => jwt.sign(privateKey);
    serveKeys = () => {
      vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ keys: [jwk] }));
    };
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function token(
    workload = caller,
    scope: string = STS_UTS_TICKETS_REDEEM.scope,
    production = false
  ) {
    const now = Math.floor(Date.now() / 1000);
    return sign(
      new SignJWT({
        client_id: workload,
        req: workload,
        scope,
        env: production ? 'production' : 'development',
      })
        .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt', kid })
        .setIssuer(production ? STS_ISSUERS.production : LOCAL_STS_ISSUER)
        .setAudience(STS_UTS_TICKETS_REDEEM.audience)
        .setSubject(serviceSubject(workload))
        .setJti(randomUUID())
        .setIssuedAt(now)
        .setExpirationTime(now + 300)
    );
  }

  it.each(['expand', 'enforce'])('admits a valid token in %s', async mode => {
    serveKeys();
    const rpc = redeemer(mode);
    expect(await rpc.redeem(await token())).toEqual({ status: 'invalid_ticket' });
    expect(rpc.identityStore).toHaveBeenCalled();
  });

  it.each(['expand', undefined])('admits legacy calls in %s mode', async mode => {
    const rpc = redeemer(mode);
    expect(await rpc.redeem()).toEqual({ status: 'invalid_ticket' });
  });

  it('refuses a missing token in enforce mode before accessing the identity store', async () => {
    const rpc = redeemer('enforce');
    expect(await rpc.redeem()).toEqual({ status: 'refused' });
    expect(rpc.identityStore).not.toHaveBeenCalled();
  });

  it.each(['expand', 'enforce'])('refuses bad credentials without fallback in %s', async mode => {
    serveKeys();
    const rpc = redeemer(mode);
    for (const auth of [
      null,
      'not-a-jwt',
      await token(caller, STS_UTS_PAT_LOOKUP.scope),
      await token('cloud-agent-next'),
    ]) {
      expect(await rpc.redeem(auth)).toEqual({ status: 'refused' });
    }
    expect(rpc.identityStore).not.toHaveBeenCalled();
  });

  it.each(['expand', 'enforce'])(
    'refuses an unlisted workload in %s even with matching props',
    async mode => {
      serveKeys();
      const rpc = redeemer(mode, { caller: 'web' });
      expect(await rpc.redeem(await token('web'))).toEqual({ status: 'refused' });
      expect(rpc.identityStore).not.toHaveBeenCalled();
    }
  );

  it('requires binding caller props even with a valid token', async () => {
    serveKeys();
    const rpc = redeemer('expand', {});
    expect(await rpc.redeem(await token())).toEqual({ status: 'refused' });
    expect(rpc.identityStore).not.toHaveBeenCalled();
  });

  it.each(['', 'invalid'])('fails closed on mode %j', async mode => {
    const rpc = redeemer(mode);
    expect(await rpc.redeem()).toEqual({ status: 'unavailable' });
    expect(rpc.identityStore).not.toHaveBeenCalled();
  });

  it('reports a cold JWKS 503 as unavailable without falling back or accessing the identity store', async () => {
    // Use the production issuer for a separate, cold verifier. No request leaves this test.
    const fetchKeys = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => new Response(null, { status: 503 }));
    const workload = 'cloud-agent-next';
    const rpc = redeemer(
      'expand',
      { caller: workload },
      {
        UTS_ENVIRONMENT: 'production',
        DO_JURISDICTION: 'eu',
        WEBAUTHN_RP_ID: 'example.com',
        WEBAUTHN_ORIGINS: 'https://example.com',
        STS_ISSUER: STS_ISSUERS.production,
      }
    );
    expect(await rpc.redeem(await token(workload, undefined, true))).toEqual({
      status: 'unavailable',
    });
    expect(fetchKeys).toHaveBeenCalledWith(
      `${STS_ISSUERS.production}/.well-known/jwks.json`,
      expect.anything()
    );
    expect(rpc.identityStore).not.toHaveBeenCalled();
  });
});
