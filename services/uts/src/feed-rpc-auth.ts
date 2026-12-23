import {
  FEED_DEPLOYMENTS,
  readFeedRpcSecretKeys,
  verifyFeedRpcProof,
  type FeedRpcOperation,
  type FeedRpcSecretKeys,
  type FeedRpcTarget,
} from '@kilocode/uts-contracts';
import { callerOf } from './callers';
import type { Env, UtsConfig } from './env';

type Admission = { status: 'admitted' } | { status: 'refused' } | { status: 'unavailable' };

/** Bump when admission policy changes so previously cached admissions cannot be reused. */
export const FEED_RPC_ADMISSION_POLICY_REVISION = 'v1';

type AdmissionOutcome = Admission['status'];

/**
 * The canonical admission decision behind both `admitFeedRpcCaller` and the FeedReads caches.
 * Every terminal path carries its final outcome; `verify_proof` is the only asynchronous path and
 * carries the cacheable inputs plus the speculative-mint decision derived from the same state.
 */
export type FeedRpcAdmissionPlan =
  | {
      status: 'caller_refused';
      caller: string | null;
      outcome: 'refused';
      cacheKeyParts: null;
      speculativeMint: false;
    }
  | {
      status: 'misconfigured';
      caller: string;
      target: FeedRpcTarget;
      secrets: Extract<FeedRpcSecretKeys, { status: 'misconfigured' }>;
      outcome: 'unavailable';
      cacheKeyParts: null;
      speculativeMint: false;
    }
  | {
      status: 'absent_unavailable';
      caller: string;
      target: FeedRpcTarget;
      outcome: 'unavailable';
      cacheKeyParts: null;
      speculativeMint: false;
    }
  | {
      status: 'absent_admitted';
      caller: string;
      target: FeedRpcTarget;
      proofPresented: boolean;
      outcome: 'admitted';
      cacheKeyParts: null;
      speculativeMint: true;
    }
  | {
      status: 'proof_missing';
      caller: string;
      target: FeedRpcTarget;
      outcome: 'refused';
      cacheKeyParts: null;
      speculativeMint: false;
    }
  | {
      status: 'verify_proof';
      caller: string;
      target: FeedRpcTarget;
      secrets: Extract<FeedRpcSecretKeys, { status: 'configured' }>;
      proof: string;
      outcome: null;
      /** Non-null only when a proof admission can be cached and reused. */
      cacheKeyParts: readonly string[];
      /** A presented proof can be admitted, so speculative DO token minting is safe. */
      speculativeMint: true;
    };

/**
 * The single admission decision behind both `admitFeedRpcCaller` and the FeedReads caches:
 * caller eligibility, key failure mode, final fail-closed outcome, cacheable admission inputs,
 * and whether speculative minting can succeed.
 */
export function planFeedRpcAdmission(
  env: Env,
  { environment }: Pick<UtsConfig, 'environment'>,
  props: unknown,
  operation: FeedRpcOperation,
  auth: unknown
): FeedRpcAdmissionPlan {
  const caller = callerOf(props);
  if (caller === null || caller !== FEED_DEPLOYMENTS[environment]) {
    return {
      status: 'caller_refused',
      caller,
      outcome: 'refused',
      cacheKeyParts: null,
      speculativeMint: false,
    };
  }
  const target: FeedRpcTarget = { ...operation, caller, environment };
  const secrets = readFeedRpcSecretKeys(env);
  if (secrets.status === 'misconfigured') {
    return {
      status: 'misconfigured',
      caller,
      target,
      secrets,
      outcome: 'unavailable',
      cacheKeyParts: null,
      speculativeMint: false,
    };
  }
  if (secrets.status === 'absent') {
    if (environment === 'production') {
      return {
        status: 'absent_unavailable',
        caller,
        target,
        outcome: 'unavailable',
        cacheKeyParts: null,
        speculativeMint: false,
      };
    }
    return {
      status: 'absent_admitted',
      caller,
      target,
      proofPresented: auth !== undefined,
      outcome: 'admitted',
      cacheKeyParts: null,
      speculativeMint: true,
    };
  }
  const proof = typeof auth === 'string' && auth.length > 0 ? auth : null;
  if (proof === null) {
    return {
      status: 'proof_missing',
      caller,
      target,
      outcome: 'refused',
      cacheKeyParts: null,
      speculativeMint: false,
    };
  }
  return {
    status: 'verify_proof',
    caller,
    target,
    secrets,
    proof,
    outcome: null,
    cacheKeyParts: [
      environment,
      caller,
      operation.entrypoint,
      operation.method,
      FEED_RPC_ADMISSION_POLICY_REVISION,
      ...secrets.keys,
      proof,
    ],
    speculativeMint: true,
  };
}

const CALLER_REFUSED_EVENTS = {
  SignerKeys: 'uts.signer_keys.refused',
  FeedReads: 'uts.feed_reads.refused',
  WidgetGrantReads: 'uts.widget_grant_reads.refused',
};

export async function admitFeedRpcCaller(
  env: Env,
  { environment }: Pick<UtsConfig, 'environment'>,
  props: unknown,
  operation: FeedRpcOperation,
  auth: unknown
): Promise<Admission> {
  const plan = planFeedRpcAdmission(env, { environment }, props, operation, auth);
  const terminal = (outcome: AdmissionOutcome): Admission => ({ status: outcome });
  switch (plan.status) {
    case 'caller_refused':
      console.warn(
        JSON.stringify({
          event: CALLER_REFUSED_EVENTS[operation.entrypoint],
          ...(operation.entrypoint === 'WidgetGrantReads' ? {} : { caller: plan.caller }),
        })
      );
      return terminal(plan.outcome);
    case 'misconfigured':
      console.error(
        JSON.stringify({
          event: 'uts.feed_rpc.misconfigured_key',
          name: plan.secrets.name,
          length: plan.secrets.length,
        })
      );
      return terminal(plan.outcome);
    case 'absent_unavailable':
      console.error(JSON.stringify({ event: 'uts.feed_rpc.key_missing', ...plan.target }));
      return terminal(plan.outcome);
    case 'absent_admitted':
      if (plan.proofPresented) {
        console.warn(
          JSON.stringify({ event: 'uts.feed_rpc.proof_ignored_unconfigured', ...plan.target })
        );
      }
      return terminal(plan.outcome);
    case 'proof_missing':
      console.warn(JSON.stringify({ event: 'uts.feed_rpc.auth_refused', ...plan.target }));
      return terminal(plan.outcome);
    case 'verify_proof':
      if (!(await verifyFeedRpcProof(plan.secrets.keys, plan.target, plan.proof))) {
        console.warn(JSON.stringify({ event: 'uts.feed_rpc.auth_refused', ...plan.target }));
        return { status: 'refused' };
      }
      return { status: 'admitted' };
  }
}
