import {
  MAX_AUDIENCES_PER_MINT,
  MintRequestSchema,
  STS_SCOPE_REGISTRY,
  isRegisteredStsScope,
  type IssuedToken,
  type MintDeniedReason,
  type MintEntryResult,
  type MintResult,
  type StsScopeRegistry,
} from '@kilocode/sts-contracts';
import { DENIAL_FIELD_MAX_LENGTH, recordDenial, type TokenDenial } from '../audit/denials';
import {
  MIN_TOKEN_LIFETIME_SECONDS,
  TOKEN_SIGNER_DEADLINE_MS,
  TOKEN_SIGNER_RETRY_AFTER_SECONDS,
  TOKEN_SIGNER_SLOW_MS,
} from '../constants';
import { mintDoCapability } from '../dos/capability-auth';
import { getTokenSignerStub, pickTokenSignerShard, tokenSignerObjectName } from '../dos/stubs';
import type { Env, StsConfig } from '../env';
import { policyIndex } from '../policy';
import { policyIdentityDigest, type PolicyIndex } from '../policy/load';
import type { Policy } from '../policy/schema';
import { callWithDeadline } from '../rpc';

/** What a mint is checked against: the policy files, scope registry, and optional rate limit. */
export type MintAuthority = {
  policies: PolicyIndex;
  scopes: StsScopeRegistry;
  mintRateLimit?: { limit: number; windowMs?: number };
};

export const defaultMintAuthority: MintAuthority = {
  policies: policyIndex,
  scopes: STS_SCOPE_REGISTRY,
};

/**
 * A best-effort, per-isolate circuit breaker on one workload's mints, not a fleet-wide limit:
 * each isolate counts only the calls it serves. 30,000 a minute (500/s) sits above the documented
 * bursts of the largest single workload (about 211 calls/s per signer shard), so it trips only on
 * a runaway caller.
 */
const DEFAULT_MINT_RATE_LIMIT = 30_000;
const DEFAULT_MINT_RATE_WINDOW_MS = 60_000;
const workloadMintBuckets = new Map<string, { windowStart: number; count: number }>();

export function resetMintRateBuckets(): void {
  workloadMintBuckets.clear();
}

function consumeWorkloadMintBudget(
  key: string,
  limit: number,
  windowMs: number,
  nowMs = Date.now()
): boolean {
  const entry = workloadMintBuckets.get(key);
  if (entry === undefined || nowMs - entry.windowStart >= windowMs) {
    if (workloadMintBuckets.size >= 512) workloadMintBuckets.clear();
    workloadMintBuckets.set(key, { windowStart: nowMs, count: 1 });
    return true;
  }
  if (entry.count >= limit) return false;
  entry.count += 1;
  return true;
}

/** An identified caller: a Worker binding's props, or a provider token that verified. */
export type MintCaller = {
  channel: TokenDenial['channel'];
  /** The policy workload; for a verified token that maps to none, the provider's stable id. */
  workload: string;
  /** `worker-binding`, or the provider the token came from. */
  identity: string;
  /** The attestation's `exp` in seconds; null for a worker binding, which has none. */
  attestationExp: number | null;
  /** Stable claims for a denial row (the provider, never the token). */
  claims: Record<string, string>;
};

type Decision = { audience: string; scope: string; reason: MintDeniedReason | null };

/**
 * Per-token policy decision, in this order: a workload with no policy in this environment, a scope
 * the registry does not list, an audience or a scope the policy does not grant (design 6.3:
 * default deny).
 */
function decide(
  policy: Policy | null,
  scopes: StsScopeRegistry,
  entry: { audience: string; scope: string }
): MintDeniedReason | null {
  if (policy === null) return 'unknown_workload';
  if (!isRegisteredStsScope(entry.audience, entry.scope, scopes)) return 'unknown_scope';
  if (!policy.audiences.includes(entry.audience)) return 'audience_not_allowed';
  if (!policy.scopes.includes(entry.scope)) return 'scope_not_allowed';
  return null;
}

/**
 * Mints service tokens for an identified caller: validates the request, decides each token by
 * policy, then signs every allowed token in one token-signer hop that also appends the one audit
 * row of the call. Each refused token is recorded as an `ai.kilo.sts.token.denied` denial, all of
 * them in one denial-object hop after the response. The signer hop is not retried (a retry after
 * a committed append would audit tokens the caller never got) and is bounded by
 * `TOKEN_SIGNER_DEADLINE_MS`; a failed or late hop answers `unavailable` and returns no token.
 */
export async function serveMint(
  env: Env,
  config: StsConfig,
  input: {
    caller: MintCaller;
    request: unknown;
    waitUntil: (promise: Promise<unknown>) => void;
    authority: MintAuthority;
  }
): Promise<MintResult> {
  const { caller, request, waitUntil, authority } = input;
  if (typeof request !== 'object' || request === null || !('tokens' in request)) {
    return { status: 'invalid_request' };
  }
  const { tokens: entries } = request;
  if (!Array.isArray(entries) || entries.length === 0 || entries.length > MAX_AUDIENCES_PER_MINT) {
    return { status: 'invalid_request' };
  }
  const boundedEntries: readonly unknown[] = entries;
  for (const entry of boundedEntries) {
    if (
      typeof entry !== 'object' ||
      entry === null ||
      !('audience' in entry) ||
      typeof entry.audience !== 'string' ||
      entry.audience.length > DENIAL_FIELD_MAX_LENGTH ||
      !('scope' in entry) ||
      typeof entry.scope !== 'string' ||
      entry.scope.length > DENIAL_FIELD_MAX_LENGTH
    ) {
      return { status: 'invalid_request' };
    }
  }
  const parsed = MintRequestSchema.safeParse(request);
  if (!parsed.success) return { status: 'invalid_request' };

  const policy = authority.policies.get(config.environment, caller.workload);
  const expiring =
    caller.attestationExp !== null &&
    caller.attestationExp - Math.floor(Date.now() / 1000) < MIN_TOKEN_LIFETIME_SECONDS;
  const decisions: Decision[] = parsed.data.tokens.map(entry => {
    const reason = decide(policy, authority.scopes, entry);
    return { ...entry, reason: reason ?? (expiring ? 'attestation_expiring' : null) };
  });
  const allowed = decisions.filter(decision => decision.reason === null);

  let signed = new Map<string, IssuedToken>();
  let signerElapsedMs = 0;
  if (policy !== null && allowed.length > 0) {
    const rateLimit = authority.mintRateLimit?.limit ?? DEFAULT_MINT_RATE_LIMIT;
    const rateWindowMs = authority.mintRateLimit?.windowMs ?? DEFAULT_MINT_RATE_WINDOW_MS;
    if (
      !consumeWorkloadMintBudget(
        `${config.environment}:${caller.workload}`,
        rateLimit,
        rateWindowMs
      )
    ) {
      // The policy refusals of this call are still audited, as on a failed signer hop.
      recordRefusals(env, config, caller, decisions, waitUntil);
      return { status: 'unavailable', retryAfterSeconds: TOKEN_SIGNER_RETRY_AFTER_SECONDS };
    }
    const shard = pickTokenSignerShard();
    const started = performance.now();
    // Rollout step 2: bind the digest of the exact policy that admitted this caller. The
    // signer still accepts an absent digest from a draining older isolate (step 3 requires it).
    const identityDigest = await policyIdentityDigest(policy);
    const outcome = await callWithDeadline(
      async () =>
        await getTokenSignerStub(env, config, shard).mint(
          {
            environment: config.environment,
            workload: caller.workload,
            identity: caller.identity,
            attestationExp: caller.attestationExp,
            request: { tokens: allowed.map(({ audience, scope }) => ({ audience, scope })) },
            policyIdentityDigest: identityDigest,
          },
          await mintDoCapability(env, 'TokenSignerDO', 'mint', tokenSignerObjectName(config, shard))
        ),
      TOKEN_SIGNER_DEADLINE_MS
    );
    signerElapsedMs = Math.round(performance.now() - started);
    const signerOutcome = outcome.status === 'answered' ? outcome.value.status : outcome.status;
    if (signerElapsedMs >= TOKEN_SIGNER_SLOW_MS) {
      console.warn('sts: token signer call was slow', {
        event: 'sts.token_signer.call_slow',
        stage: 'signer',
        workload: caller.workload,
        shard,
        elapsedMs: signerElapsedMs,
        outcome: signerOutcome,
      });
    }
    if (outcome.status !== 'answered' || outcome.value.status === 'unavailable') {
      console.error('sts: token signer call failed; no token is returned', {
        event: 'sts.token_signer.call_failed',
        stage: 'signer',
        workload: caller.workload,
        shard,
        outcome: signerOutcome,
        elapsedMs: signerElapsedMs,
        retryAfterSeconds: TOKEN_SIGNER_RETRY_AFTER_SECONDS,
      });
      recordRefusals(env, config, caller, decisions, waitUntil);
      return { status: 'unavailable', retryAfterSeconds: TOKEN_SIGNER_RETRY_AFTER_SECONDS };
    }
    if (outcome.value.status === 'attestation_expiring') {
      for (const decision of allowed) decision.reason = 'attestation_expiring';
    } else {
      signed = new Map(outcome.value.tokens.map(token => [token.audience, { ...token }]));
    }
  }

  recordRefusals(env, config, caller, decisions, waitUntil);
  const tokens: MintEntryResult[] = [];
  for (const decision of decisions) {
    const { audience, scope, reason } = decision;
    if (reason !== null) {
      tokens.push({ status: 'denied', audience, scope, reason });
      continue;
    }
    const issued = signed.get(audience);
    // The signer answers one token per allowed entry; anything else returns no token at all.
    if (issued === undefined) {
      console.error('sts: token signer answered without a requested token', {
        stage: 'signer',
        workload: caller.workload,
        outcome: 'incomplete',
        elapsedMs: signerElapsedMs,
        retryAfterSeconds: TOKEN_SIGNER_RETRY_AFTER_SECONDS,
      });
      return { status: 'unavailable', retryAfterSeconds: TOKEN_SIGNER_RETRY_AFTER_SECONDS };
    }
    tokens.push(issued);
  }
  return { status: 'ok', tokens };
}

function recordRefusals(
  env: Env,
  config: StsConfig,
  caller: MintCaller,
  decisions: Decision[],
  waitUntil: (promise: Promise<unknown>) => void
): void {
  const denials: TokenDenial[] = decisions.flatMap(decision =>
    decision.reason === null
      ? []
      : [
          {
            kind: 'token',
            channel: caller.channel,
            reason: decision.reason,
            actor: caller.workload,
            audience: decision.audience,
            scope: decision.scope,
            claims: caller.claims,
          },
        ]
  );
  recordDenial(env, config, waitUntil, ...denials);
}
