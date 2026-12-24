import {
  BundleRequestSchema,
  SecretCrudChallengeLookupRequestSchema,
  WorkloadNameSchema,
  type BundleRequest,
  type BundleResult,
  type MintRequest,
  type MintResult,
  type SecretCrudChallengeLookupResult,
} from '@kilocode/sts-contracts';
import { isNetworkConnectionLost } from '@kilocode/worker-utils';
import { WorkerEntrypoint } from 'cloudflare:workers';
import { z } from 'zod';
import { recordDenial, type BundleDenial } from './audit/denials';
import { verifyBrokerCaller } from './broker-auth';
import {
  BUNDLE_OBJECT_DEADLINE_MS,
  BUNDLE_OBJECT_NETWORK_LOSS_RETRY_AFTER_SECONDS,
  BUNDLE_OBJECT_RETRY_AFTER_SECONDS,
  SECRET_CRUD_CHALLENGE_DEADLINE_MS,
} from './constants';
import { errorName } from './dos/common';
import { mintDoCapability } from './dos/capability-auth';
import {
  bundleObjectName,
  getBundleStub,
  getSecretCrudStub,
  secretCrudObjectName,
} from './dos/stubs';
import { readConfig, type Env, type StsConfig } from './env';
import type { GithubRun } from './identity/verify';
import { policyIndex } from './policy';
import { mintPolicyIdentityDigest, type PolicyIndex } from './policy/load';
import { callWithDeadline } from './rpc';
import { defaultMintAuthority, serveMint, type MintAuthority } from './tokens/mint';

export type SecretsBrokerProps = { caller: string };

/** Runs work after the response, as `ExecutionContext.waitUntil` does. */
export type WaitUntil = (promise: Promise<unknown>) => void;

/** How a bundle call reached STS: the HTTP route, or an in-account Worker binding. */
export type BundleChannel = 'http' | 'worker_rpc';

type DeniedReason = BundleDenial['reason'];

const CallerPropsSchema = z.strictObject({ caller: WorkloadNameSchema });

/**
 * The challenge lookup's opt-in, the RPC equivalent of the
 * `STS_SECRET_CRUD_CHALLENGE_CONTEXT_HEADER` HTTP header (`x-sts-challenge-context: 1`):
 * only an explicit `includeContext: true` asks STS for requester/reason/ticket, so a caller
 * on an older binary (which ignores this second argument) and an older consumer of the
 * answer both stay on the legacy six-field view.
 */
const SecretCrudChallengeOptionsSchema = z.strictObject({
  includeContext: z.boolean().optional(),
});

/**
 * The in-account front door: STS verifies a per-workload proof for `props.caller`
 * before authorizing that caller against its policy files.
 */
export class SecretsBroker extends WorkerEntrypoint<Env, SecretsBrokerProps> {
  /**
   * The policies and scope registry a mint is checked against; a test fixture's subclass sets its
   * own. A static field, not a method: RPC exposes every prototype method of an entrypoint, and a
   * caller must not read the policy map through the binding.
   */
  static readonly mintAuthority: MintAuthority = defaultMintAuthority;

  /**
   * The policies and scope registry this instance was constructed with: the shipped one, or a
   * test fixture subclass's own. Read once here, so no cast to `this.constructor` is needed.
   */
  readonly #authority: MintAuthority;

  constructor(ctx: ExecutionContext, env: Env) {
    super(ctx, env);
    this.#authority = new.target.mintAuthority;
  }

  async getBundle(request: unknown, proof?: unknown): Promise<BundleResult> {
    const config = readConfig(this.env);
    const props = CallerPropsSchema.safeParse(this.ctx.props);
    if (!props.success) {
      // No caller name to audit: a binding without valid props is a deploy error.
      console.warn('sts: bundle call refused: the binding carries no valid props.caller');
      return { status: 'denied', reason: 'identity_rejected' };
    }
    const callerVerdict = await verifyBrokerCaller(
      this.env,
      config,
      'getBundle',
      props.data.caller,
      proof,
      Date.now(),
      [request]
    );
    if (callerVerdict.mode === 'refused') {
      recordDenial(this.env, config, promise => this.ctx.waitUntil(promise), {
        kind: 'bundle',
        channel: 'worker-binding',
        reason: 'identity_rejected',
        actor: props.data.caller,
        claims: {},
      });
      return { status: 'denied', reason: 'identity_rejected' };
    }
    // A Worker binding's request crosses RPC unchecked: the helper reads it after the policy
    // refusal, so an unauthorized caller's malformed body is still a denial, audited as one.
    return await serveWorkerCall(
      this.env,
      config,
      props.data.caller,
      request,
      promise => this.ctx.waitUntil(promise),
      'worker_rpc',
      this.#authority.policies
    );
  }

  /**
   * Service tokens for the caller named in props (design 6.1): one per requested audience, issued
   * or denied each by policy. One token-signer hop for the whole call.
   */
  async mintTokens(request: MintRequest, proof?: unknown): Promise<MintResult> {
    const config = readConfig(this.env);
    const props = CallerPropsSchema.safeParse(this.ctx.props);
    if (!props.success) {
      console.warn('sts: mint call refused: the binding carries no valid props.caller');
      return { status: 'identity_rejected' };
    }
    const callerVerdict = await verifyBrokerCaller(
      this.env,
      config,
      'mintTokens',
      props.data.caller,
      proof,
      Date.now(),
      [request]
    );
    if (callerVerdict.mode === 'refused') {
      recordDenial(this.env, config, promise => this.ctx.waitUntil(promise), {
        kind: 'token',
        channel: 'worker-binding',
        reason: 'identity_rejected',
        actor: props.data.caller,
        claims: {},
      });
      return { status: 'identity_rejected' };
    }
    return await serveWorkerMint(
      this.env,
      config,
      props.data.caller,
      request,
      promise => this.ctx.waitUntil(promise),
      this.#authority
    );
  }

  /**
   * The canonical change behind one secret-CRUD approval challenge, for the UTS-origin
   * confirmation page. Only the `uts` caller may ask; the answer comes straight from the
   * approval ledger, so the page renders exactly what STS recorded — never BFF-supplied
   * fields. Any mismatch (unknown, consumed or expired challenge) answers null, and so does a
   * failed or late ledger call: the answer is a plain copy, so the caller holds no disposer.
   */
  async secretCrudChallenge(
    request: unknown,
    options?: unknown,
    proof?: unknown
  ): Promise<SecretCrudChallengeLookupResult> {
    const config = readConfig(this.env);
    const props = CallerPropsSchema.safeParse(this.ctx.props);
    if (!props.success || props.data.caller !== 'uts') return null;
    const callerVerdict = await verifyBrokerCaller(
      this.env,
      config,
      'secretCrudChallenge',
      props.data.caller,
      proof,
      Date.now(),
      [request, options]
    );
    if (callerVerdict.mode === 'refused') return null;
    const parsed = SecretCrudChallengeLookupRequestSchema.safeParse(request);
    if (!parsed.success) return null;
    const parsedOptions = SecretCrudChallengeOptionsSchema.safeParse(options ?? {});
    const includeContext = parsedOptions.success && parsedOptions.data.includeContext === true;
    const outcome = await callWithDeadline(
      async () =>
        await getSecretCrudStub(this.env, config).challengeView(
          {
            requestId: parsed.data.requestId,
            nonceHash: parsed.data.nonceHash,
            now: Date.now(),
            includeContext,
          },
          await mintDoCapability(
            this.env,
            'SecretCrudDO',
            'challengeView',
            secretCrudObjectName(config)
          )
        ),
      SECRET_CRUD_CHALLENGE_DEADLINE_MS
    );
    return outcome.status === 'answered' ? outcome.value : null;
  }
}

/**
 * A worker-binding caller mints under its own policy. A policy bound to another identity kind
 * refuses the whole call; a caller with no policy here gets every token denied `unknown_workload`.
 */
export async function serveWorkerMint(
  env: Env,
  config: StsConfig,
  caller: string,
  request: unknown,
  waitUntil: WaitUntil,
  authority: MintAuthority
): Promise<MintResult> {
  const policy = authority.policies.get(config.environment, caller);
  if (policy !== null && policy.identity.kind !== 'worker-binding') {
    recordDenial(env, config, waitUntil, {
      kind: 'token',
      channel: 'worker-binding',
      reason: 'identity_rejected',
      actor: caller,
      claims: {},
    });
    return { status: 'identity_rejected' };
  }
  return await serveMint(env, config, {
    caller: {
      channel: 'worker-binding',
      workload: caller,
      identity: 'worker-binding',
      attestationExp: null,
      claims: {},
    },
    request,
    waitUntil,
    authority,
  });
}

/**
 * Why a Worker caller is refused before its request is read: no policy here (another
 * environment's, or none at all), or a policy bound to another identity kind.
 */
function workerRefusal(
  policies: PolicyIndex,
  config: StsConfig,
  caller: string
): DeniedReason | null {
  const policy = policies.get(config.environment, caller);
  if (policy === null) return policies.has(caller) ? 'environment_mismatch' : 'unknown_workload';
  return policy.identity.kind === 'worker-binding' ? null : 'identity_rejected';
}

/**
 * Refuses a caller without a worker-binding policy here, and audits the refusal, before its
 * request is read. `channel` is how the call reached STS: a Worker binding, or the local probe's
 * HTTP route through this helper.
 */
export async function serveWorkerCall(
  env: Env,
  config: StsConfig,
  caller: string,
  request: unknown,
  waitUntil: WaitUntil,
  channel: BundleChannel,
  policies = policyIndex
): Promise<BundleResult> {
  const reason = workerRefusal(policies, config, caller);
  if (reason !== null) {
    recordDenial(env, config, waitUntil, {
      kind: 'bundle',
      channel: 'worker-binding',
      reason,
      actor: caller,
      claims: {},
    });
    return { status: 'denied', reason };
  }
  // A Worker binding's request crosses RPC unchecked: after the policy, so a refusal is a denial,
  // and before the bundle hop, so a malformed body costs none.
  const parsed = BundleRequestSchema.safeParse(request);
  if (!parsed.success) {
    console.warn('sts: bundle request refused: it is not a bundle request', { caller });
    return {
      status: 'unavailable',
      reason: 'internal',
      retryAfterSeconds: BUNDLE_OBJECT_RETRY_AFTER_SECONDS,
    };
  }
  return await serveBundle(env, config, caller, parsed.data, { channel, policies });
}

/**
 * One hop to the workload's bundle object. Deliberately not retried: a delivery appends an audit
 * row, so a retry after a committed append would audit the same read twice. A failed hop answers
 * `unavailable`; the caller keeps its copy and retries after 30 seconds — after 5 seconds when
 * the hop's connection dropped outright on an unconditional Worker RPC read, where the caller
 * holds no copy and the lost connection is reconnectable at once. Conditional revalidations
 * (the caller still holds a bundle), HTTP callers, deadlines and every other failure keep 30 s.
 *
 * The hop is bounded by `BUNDLE_OBJECT_DEADLINE_MS` (`options.deadlineMs` overrides it), after
 * which STS answers `unavailable` (`callWithDeadline`). The bundle object finishes its own work,
 * so a fill still running stores the bundle and serves the next read. The trade-off: a delivery
 * the bundle object commits after the deadline is audited though the caller never got it, and the
 * caller's retry is audited again.
 */
export async function serveBundle(
  env: Env,
  config: StsConfig,
  workload: string,
  request: BundleRequest,
  options: {
    channel: BundleChannel;
    deadlineMs?: number;
    run?: GithubRun | null;
    policies?: PolicyIndex;
  }
): Promise<BundleResult> {
  const started = performance.now();
  // Rollout step 2: bind the digest of the exact policy that admitted this caller. A caller
  // with no policy here sends none; the object denies it on its own policy lookup as before.
  const policy = (options.policies ?? policyIndex).get(config.environment, workload);
  const outcome = await callWithDeadline(async () => {
    const [identityDigest, capability] = await Promise.all([
      policy === null ? Promise.resolve(undefined) : mintPolicyIdentityDigest(policy),
      mintDoCapability(
        env,
        'BundleDO',
        'getBundle',
        bundleObjectName(config.environment, workload)
      ),
    ]);
    return await getBundleStub(env, config, workload).getBundle(
      workload,
      config.environment,
      request,
      options.run ?? null,
      identityDigest,
      capability
    );
  }, options.deadlineMs ?? BUNDLE_OBJECT_DEADLINE_MS);
  if (outcome.status === 'answered') return outcome.value;
  const elapsedMs = Math.round(performance.now() - started);
  if (outcome.status === 'failed') {
    console.error('sts: bundle object call failed', {
      workload,
      channel: options.channel,
      reason: errorName(outcome.error),
      // One bounded line: an RPC failure must not print a token or a whole stack.
      detail:
        outcome.error instanceof Error
          ? outcome.error.message.replace(/\s+/g, ' ').slice(0, 200)
          : 'non-error',
      elapsedMs,
    });
  } else {
    console.error('sts: bundle object did not answer before the deadline', {
      workload,
      channel: options.channel,
      elapsedMs,
    });
  }
  const connectionLost =
    outcome.status === 'failed' &&
    options.channel === 'worker_rpc' &&
    request.ifNoneMatch === undefined &&
    isNetworkConnectionLost(outcome.error);
  return {
    status: 'unavailable',
    reason: 'internal',
    retryAfterSeconds: connectionLost
      ? BUNDLE_OBJECT_NETWORK_LOSS_RETRY_AFTER_SECONDS
      : BUNDLE_OBJECT_RETRY_AFTER_SECONDS,
  };
}
