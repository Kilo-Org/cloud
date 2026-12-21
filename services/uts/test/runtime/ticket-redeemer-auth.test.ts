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

function redeemer(props: unknown = { caller }, overrides?: Partial<Env>) {
  const ctx = Object.assign(createExecutionContext(), { props });
  const identityStore = vi.fn(() => env.IDENTITY_STORE);
  const entrypoint = new TicketRedeemer(ctx, {
    ...env,
    STS_URL: LOCAL_STS_ISSUER,
    ...overrides,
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

  it('admits a valid token', async () => {
    serveKeys();
    const rpc = redeemer();
    expect(await rpc.redeem(await token())).toEqual({ status: 'invalid_ticket' });
    expect(rpc.identityStore).toHaveBeenCalled();
  });

  it('refuses a missing token before accessing the identity store', async () => {
    const rpc = redeemer();
    expect(await rpc.redeem()).toEqual({ status: 'refused' });
    expect(rpc.identityStore).not.toHaveBeenCalled();
  });

  it('refuses bad credentials without fallback', async () => {
    serveKeys();
    const rpc = redeemer();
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

  it('refuses an unlisted workload even with matching props', async () => {
    serveKeys();
    const rpc = redeemer({ caller: 'web' });
    expect(await rpc.redeem(await token('web'))).toEqual({ status: 'refused' });
    expect(rpc.identityStore).not.toHaveBeenCalled();
  });

  it('requires binding caller props even with a valid token', async () => {
    serveKeys();
    const rpc = redeemer({});
    expect(await rpc.redeem(await token())).toEqual({ status: 'refused' });
    expect(rpc.identityStore).not.toHaveBeenCalled();
  });

  it('reports a cold JWKS 503 as unavailable without falling back or accessing the identity store', async () => {
    // Use the production issuer for a separate, cold verifier. No request leaves this test.
    const fetchKeys = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => new Response(null, { status: 503 }));
    const workload = 'cloud-agent-next';
    const rpc = redeemer(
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
