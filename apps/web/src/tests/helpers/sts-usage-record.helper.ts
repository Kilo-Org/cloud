import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import {
  JWKS_PATH,
  LOCAL_STS_ISSUER,
  type MintRequest,
  type MintResult,
} from '@kilocode/sts-contracts';

/** The prefix of the test-only signer's `kid`; never a deployed STS key. */
const KID = 'usage-record-test';

/** The `env` claim of the local deployment the record routes verify outside Vercel. */
const ENVIRONMENT = 'development';

/** The identity of the queue writer that asks for the token. */
const WORKLOAD = 'usage-ingest';

/** The `STS` service binding a test hands the usage-ingest queue consumer. */
export type StsBinding = { mintTokens(request: MintRequest): Promise<MintResult> };

/**
 * A local STS for tests that call the usage-ingest Worker directly: its binding signs the
 * `web:usage.record` tokens the queue writer asks for, and its JWKS is the key set those tokens
 * verify against, so the web record routes check the write exactly as they check STS in
 * production.
 */
export type UsageRecordSts = {
  /** Where the web verifier fetches the key set. */
  jwksUrl: string;
  jwks: { keys: unknown[] };
  binding: StsBinding;
};

export async function usageRecordSts(): Promise<UsageRecordSts> {
  const { privateKey, publicKey } = await generateKeyPair('EdDSA', { crv: 'Ed25519' });
  const jwks = { keys: [{ ...(await exportJWK(publicKey)), kid: KID, alg: 'EdDSA' }] };
  return {
    jwksUrl: `${LOCAL_STS_ISSUER}${JWKS_PATH}`,
    jwks,
    binding: {
      async mintTokens(request: MintRequest): Promise<MintResult> {
        const issuedAt = Math.floor(Date.now() / 1000);
        return {
          status: 'ok',
          tokens: await Promise.all(
            request.tokens.map(async ({ audience, scope }) => ({
              status: 'issued' as const,
              audience,
              scope,
              token: await new SignJWT({
                client_id: WORKLOAD,
                req: WORKLOAD,
                env: ENVIRONMENT,
                scope,
              })
                .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt', kid: KID })
                .setIssuer(LOCAL_STS_ISSUER)
                .setSubject(`service:${WORKLOAD}`)
                .setAudience(audience)
                .setJti(crypto.randomUUID())
                .setIssuedAt(issuedAt)
                .setExpirationTime(issuedAt + 300)
                .sign(privateKey),
              jti: crypto.randomUUID(),
              expiresAt: issuedAt + 300,
            }))
          ),
        };
      },
    },
  };
}
