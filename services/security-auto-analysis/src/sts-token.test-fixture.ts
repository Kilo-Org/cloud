// Test-only STS stand-in. The signer and token plumbing is shared test support from
// @kilocode/sts-contracts/testing; only the prepare-token mint helper lives here.

import type { MintRequest, MintResult } from '@kilocode/sts-contracts';

export {
  serviceClaims,
  signToken,
  testSigner,
  type TestSigner,
} from '@kilocode/sts-contracts/testing';

export const FIXTURE_PREPARE_TOKEN = 'fixture-prepare-token';

export async function mintPrepareToken({ tokens }: MintRequest): Promise<MintResult> {
  return {
    status: 'ok',
    tokens: tokens.map(entry =>
      entry.audience === 'cloud-agent-next' && entry.scope === 'cloud-agent-next:session.prepare'
        ? {
            ...entry,
            status: 'issued',
            token: FIXTURE_PREPARE_TOKEN,
            jti: 'fixture-prepare',
            expiresAt: Math.floor(Date.now() / 1000) + 300,
          }
        : { ...entry, status: 'denied', reason: 'scope_not_allowed' }
    ),
  };
}
