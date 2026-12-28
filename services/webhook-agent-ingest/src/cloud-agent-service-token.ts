import { stsBrokerProof, type StsBrokerEnv } from './secrets';
import { waitUntil } from 'cloudflare:workers';
import type { MintBinding } from '@kilocode/service-token-client';
import type {
  STS_CLOUD_AGENT_NEXT_BALANCE_BYPASS,
  STS_CLOUD_AGENT_NEXT_SESSION_PREPARE,
} from '@kilocode/sts-contracts';
import { readStsToken } from '@kilocode/worker-utils/sts-sender';
import { logger } from './util/logger';

type DispatchScope =
  | typeof STS_CLOUD_AGENT_NEXT_SESSION_PREPARE
  | typeof STS_CLOUD_AGENT_NEXT_BALANCE_BYPASS;

/**
 * STS refused the credential, or this Worker holds no minting binding. Neither clears by waiting:
 * a policy or identity change, or a deploy that binds STS, fixes it.
 */
export class CloudAgentCredentialRefusedError extends Error {
  constructor(
    readonly reason: 'token_denied' | 'sts_binding_missing',
    readonly deniedReason?: string
  ) {
    super(
      reason === 'token_denied'
        ? 'Cloud Agent service credentials are denied by STS'
        : 'Cloud Agent service credentials are unavailable: the STS binding is missing'
    );
    this.name = 'CloudAgentCredentialRefusedError';
  }
}

/**
 * STS could not serve the credential right now. The retry hint travels with the error so the queue
 * consumer retries on STS's schedule instead of a generic message delay.
 */
export class CloudAgentCredentialUnavailableError extends Error {
  constructor(readonly retryAfterSeconds: number) {
    super('Cloud Agent service credentials are temporarily unavailable');
    this.name = 'CloudAgentCredentialUnavailableError';
  }
}

/**
 * The bearer for one Cloud Agent action. A held token is a memory read; a cold one mints within
 * the client's attempt timeout, with `waitUntil` keeping the invocation alive for a renewal.
 */
export async function cloudAgentServiceBearer(
  env: StsBrokerEnv & { STS?: MintBinding },
  scope: DispatchScope
): Promise<string> {
  const read = await readStsToken(
    env.STS,
    scope,
    { waitUntil },
    { brokerProof: stsBrokerProof(env) }
  );
  if (read.kind === 'token') return `Bearer ${read.token}`;
  if (read.reason === 'token_denied' || read.reason === 'sts_binding_missing') {
    // Fixed labels only: the scope, the rule, and STS's own denial reason. Never a token.
    logger.error('Cloud Agent service credential refused', {
      scope: scope.scope,
      reason: read.reason,
      ...(read.deniedReason === undefined ? {} : { deniedReason: read.deniedReason }),
    });
    throw new CloudAgentCredentialRefusedError(read.reason, read.deniedReason);
  }
  throw new CloudAgentCredentialUnavailableError(read.retryAfterSeconds ?? 5);
}
