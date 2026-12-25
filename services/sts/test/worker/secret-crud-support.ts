import {
  ACCESS_TOKEN_ALGORITHM,
  ACCESS_TOKEN_TYPE,
  SECRET_CRUD_EXECUTE_WRITE_ACTION,
  STS_SECRET_CRUD,
  STS_SECRET_CRUD_APPROVE,
  STS_SECRET_CRUD_APPROVAL_CHALLENGE_PATH,
  STS_SECRET_CRUD_APPROVE_PATH,
  STS_SECRET_CRUD_SUBMIT_REQUEST_PATH,
} from '@kilocode/sts-contracts';
import { sha256Hex } from '@kilocode/worker-utils/sha256';
import { SignJWT, exportJWK, generateKeyPair, type JWK } from 'jose';
import { vi } from 'vitest';
import type { SecretCrudDO } from '../../src/dos/SecretCrudDO';
import { serveSecretCrud, type SecretCrudDeps } from '../../src/secret-crud/serve';
import type { StaffIdentity } from '../../src/secret-crud/staff-token';

export type TestSigner = { kid: string; privateKey: CryptoKey; jwk: JWK };

export async function makeSigner(kid: string): Promise<TestSigner> {
  const { publicKey, privateKey } = await generateKeyPair('Ed25519', { extractable: true });
  const jwk = { ...(await exportJWK(publicKey)), kid, alg: ACCESS_TOKEN_ALGORITHM, use: 'sig' };
  return { kid, privateKey, jwk };
}

export async function signToken(
  signer: TestSigner,
  claims: Record<string, unknown>
): Promise<string> {
  return new SignJWT(claims)
    .setProtectedHeader({
      alg: ACCESS_TOKEN_ALGORITHM,
      typ: ACCESS_TOKEN_TYPE,
      kid: signer.kid,
    })
    .sign(signer.privateKey);
}

/**
 * The real ledger with selected methods replaced. A Durable Object stub's methods do not
 * survive a spread, so every method is forwarded explicitly.
 */
export function ledgerWith(
  real: SecretCrudDeps['ledger'],
  overrides: {
    submit?: (params: Parameters<SecretCrudDeps['ledger']['submit']>[0]) => Promise<unknown>;
    consumeSlot?: (
      params: Parameters<SecretCrudDeps['ledger']['consumeSlot']>[0]
    ) => Promise<unknown>;
    claimDelete?: (
      params: Parameters<SecretCrudDeps['ledger']['claimDelete']>[0]
    ) => Promise<unknown>;
    markExecuted?: (
      params: Parameters<SecretCrudDeps['ledger']['markExecuted']>[0]
    ) => Promise<unknown>;
    markFailed?: (
      params: Parameters<SecretCrudDeps['ledger']['markFailed']>[0]
    ) => Promise<unknown>;
    releaseDeleteClaim?: (
      params: Parameters<SecretCrudDeps['ledger']['releaseDeleteClaim']>[0]
    ) => Promise<unknown>;
    target?: (params: Parameters<SecretCrudDeps['ledger']['target']>[0]) => Promise<unknown>;
    releaseExecution?: (
      params: Parameters<SecretCrudDeps['ledger']['releaseExecution']>[0]
    ) => Promise<unknown>;
    recordAudit?: (...params: Parameters<SecretCrudDO['recordAudit']>) => Promise<unknown>;
    stillEntitled?: (
      params: Parameters<SecretCrudDeps['ledger']['stillEntitled']>[0]
    ) => Promise<unknown>;
    authorizeDev?: (
      params: Parameters<SecretCrudDeps['ledger']['authorizeDev']>[0]
    ) => Promise<unknown>;
  }
): SecretCrudDeps['ledger'] {
  return {
    submit: (params: Parameters<SecretCrudDeps['ledger']['submit']>[0]) => real.submit(params),
    list: (params: Parameters<SecretCrudDeps['ledger']['list']>[0]) => real.list(params),
    issueChallenge: (params: Parameters<SecretCrudDeps['ledger']['issueChallenge']>[0]) =>
      real.issueChallenge(params),
    approve: (params: Parameters<SecretCrudDeps['ledger']['approve']>[0]) => real.approve(params),
    reject: (params: Parameters<SecretCrudDeps['ledger']['reject']>[0]) => real.reject(params),
    openSlot: (params: Parameters<SecretCrudDeps['ledger']['openSlot']>[0]) =>
      real.openSlot(params),
    consumeSlot: (params: Parameters<SecretCrudDeps['ledger']['consumeSlot']>[0]) =>
      real.consumeSlot(params),
    claimDelete: (params: Parameters<SecretCrudDeps['ledger']['claimDelete']>[0]) =>
      real.claimDelete(params),
    stillEntitled: (params: Parameters<SecretCrudDeps['ledger']['stillEntitled']>[0]) =>
      real.stillEntitled(params),
    releaseDeleteClaim: (params: Parameters<SecretCrudDeps['ledger']['releaseDeleteClaim']>[0]) =>
      real.releaseDeleteClaim(params),
    releaseExecution: (params: Parameters<SecretCrudDeps['ledger']['releaseExecution']>[0]) =>
      real.releaseExecution(params),
    target: (params: Parameters<SecretCrudDeps['ledger']['target']>[0]) => real.target(params),
    markExecuted: (params: Parameters<SecretCrudDeps['ledger']['markExecuted']>[0]) =>
      real.markExecuted(params),
    markFailed: (params: Parameters<SecretCrudDeps['ledger']['markFailed']>[0]) =>
      real.markFailed(params),
    recordAudit: (...params: Parameters<SecretCrudDO['recordAudit']>) =>
      real.recordAudit(...params),
    authorizeDev: (params: Parameters<SecretCrudDeps['ledger']['authorizeDev']>[0]) =>
      real.authorizeDev(params),
    ...overrides,
  } as unknown as SecretCrudDeps['ledger'];
}

export function createSecretCrudHarness(options: {
  /** Namespace prefix for generated jti/sid values, e.g. `''` or `'resilience-'`. */
  jtiPrefix: string;
  now: () => number;
  ticketRef: string;
  /** Throw when the approval challenge is refused instead of returning the refusal. */
  throwOnChallengeFailure?: boolean;
}) {
  let jtiCounter = 0;

  const staff = (sub: string, scope: string = STS_SECRET_CRUD.scope): StaffIdentity => ({
    sub,
    jti: `${options.jtiPrefix}jti-${++jtiCounter}`,
    sid: `${options.jtiPrefix}session-${jtiCounter}`,
    scope,
    authTimeSeconds: Math.floor(options.now() / 1000) - 30,
    amr: ['passkey'],
  });

  /** Staff identity whose decision binding authorizes one exact blind write. */
  async function executeWriteStaff(
    sub: string,
    requestId: string,
    value: string
  ): Promise<StaffIdentity> {
    return {
      ...staff(sub),
      decisionBinding: {
        action: SECRET_CRUD_EXECUTE_WRITE_ACTION,
        request_id: requestId,
        value_sha256: await sha256Hex(value),
      },
    };
  }

  async function approveVia(
    d: SecretCrudDeps,
    sub: string,
    requestId: string,
    identity?: StaffIdentity
  ) {
    const who = identity ?? staff(sub, STS_SECRET_CRUD_APPROVE.scope);
    // The challenge rides the base staff scope; only the decision carries the bound
    // step-up approve scope.
    const challenge = await serveSecretCrud(
      STS_SECRET_CRUD_APPROVAL_CHALLENGE_PATH,
      { requestId, decision: 'approve' },
      { ...who, scope: STS_SECRET_CRUD.scope, decisionBinding: undefined },
      d
    );
    if (challenge.status !== 'ok' || challenge.approvalNonce === undefined) {
      if (options.throwOnChallengeFailure) {
        throw new Error(`challenge failed: ${JSON.stringify(challenge)}`);
      }
      return challenge;
    }
    return serveSecretCrud(
      STS_SECRET_CRUD_APPROVE_PATH,
      { requestId, approvalNonce: challenge.approvalNonce },
      {
        ...who,
        scope: STS_SECRET_CRUD_APPROVE.scope,
        decisionBinding: {
          action: 'secret_crud_approve',
          request_id: requestId,
          nonce: challenge.approvalNonce,
        },
      },
      d
    );
  }

  async function approvedDelete(d: SecretCrudDeps, folder: string, key: string): Promise<string> {
    const submitted = await serveSecretCrud(
      STS_SECRET_CRUD_SUBMIT_REQUEST_PATH,
      {
        environment: 'production',
        operation: 'delete',
        folder,
        key,
        reasonCode: 'decommission',
        ticketRef: options.ticketRef,
      },
      staff('requester-delete'),
      d
    );
    if (submitted.status !== 'ok' || submitted.request === undefined) {
      throw new Error(`delete submit failed: ${JSON.stringify(submitted)}`);
    }
    await approveVia(d, 'admin-1', submitted.request.id);
    return submitted.request.id;
  }

  /** Answers both Axiom queries of the delete gate with zero reads and a fresh watermark. */
  function stubAxiomOk(maxSeqByWorkload: Record<string, number> = {}, onQuery?: () => void): void {
    const tabular = (field: string, value: unknown) =>
      JSON.stringify({
        status: { isPartial: false },
        tables: [{ name: '0', fields: [{ name: field }], columns: [[value]] }],
      });
    vi.stubGlobal('fetch', async (_url: string, init?: RequestInit) => {
      onQuery?.();
      const parsedBody: unknown = JSON.parse(typeof init?.body === 'string' ? init.body : '{}');
      const apl =
        typeof parsedBody === 'object' && parsedBody !== null && 'apl' in parsedBody
          ? String(parsedBody.apl)
          : '';
      if (apl.includes('axiom_max_seq')) {
        const workloads = Object.keys(maxSeqByWorkload);
        const rows = workloads.length > 0 ? workloads : [''];
        return new Response(
          JSON.stringify({
            status: { isPartial: false },
            tables: [
              {
                name: '0',
                fields: [{ name: 'workload' }, { name: 'axiom_max_seq' }, { name: 'latest' }],
                columns: [
                  rows,
                  rows.map(w => maxSeqByWorkload[w] ?? 0),
                  rows.map(() => new Date(options.now() - 60_000).toISOString()),
                ],
              },
            ],
          }),
          { status: 200 }
        );
      }
      return new Response(
        apl.includes('fresh_clean_sweeps')
          ? tabular('fresh_clean_sweeps', 1)
          : apl.includes('summarize signals')
            ? tabular('signals', 0)
            : apl.includes('summarize reads')
              ? tabular('reads', 0)
              : tabular('latest', new Date(options.now() - 60_000).toISOString()),
        { status: 200 }
      );
    });
  }

  return { staff, executeWriteStaff, approveVia, approvedDelete, stubAxiomOk };
}
