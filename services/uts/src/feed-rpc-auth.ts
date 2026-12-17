import {
  FEED_DEPLOYMENTS,
  readFeedRpcSecretKeys,
  verifyFeedRpcProof,
  type FeedRpcOperation,
} from '@kilocode/uts-contracts';
import { z } from 'zod';
import { callerOf } from './callers';
import type { Env, UtsConfig } from './env';

type Admission = { status: 'admitted' } | { status: 'refused' } | { status: 'unavailable' };
type FeedRpcAuthMode = 'expand' | 'enforce';

const FeedRpcAuthModeSchema = z.enum(['expand', 'enforce']);

const CALLER_REFUSED_EVENTS = {
  SignerKeys: 'uts.signer_keys.refused',
  FeedReads: 'uts.feed_reads.refused',
  WidgetGrantReads: 'uts.widget_grant_reads.refused',
};

function readFeedRpcAuthMode(env: Pick<Env, 'UTS_FEED_RPC_AUTH_MODE'>): FeedRpcAuthMode | null {
  const raw = env.UTS_FEED_RPC_AUTH_MODE;
  if (raw === undefined || raw === '') return 'expand';
  const parsed = FeedRpcAuthModeSchema.safeParse(raw);
  if (!parsed.success) {
    console.error(JSON.stringify({ event: 'uts.feed_rpc.misconfigured_mode' }));
    return null;
  }
  return parsed.data;
}

export async function admitFeedRpcCaller(
  env: Env,
  { environment }: Pick<UtsConfig, 'environment'>,
  props: unknown,
  operation: FeedRpcOperation,
  auth: unknown
): Promise<Admission> {
  const caller = callerOf(props);
  if (caller !== FEED_DEPLOYMENTS[environment]) {
    console.warn(
      JSON.stringify({
        event: CALLER_REFUSED_EVENTS[operation.entrypoint],
        ...(operation.entrypoint === 'WidgetGrantReads' ? {} : { caller }),
      })
    );
    return { status: 'refused' };
  }

  const mode = readFeedRpcAuthMode(env);
  if (mode === null) return { status: 'unavailable' };

  const secrets = readFeedRpcSecretKeys(env);
  if (secrets.status === 'misconfigured') {
    console.error(
      JSON.stringify({
        event: 'uts.feed_rpc.misconfigured_key',
        name: secrets.name,
        length: secrets.length,
      })
    );
    return { status: 'unavailable' };
  }

  const target = { ...operation, caller, environment };
  if (mode === 'enforce') {
    if (secrets.status === 'absent') {
      console.error(JSON.stringify({ event: 'uts.feed_rpc.key_missing', ...target }));
      return { status: 'unavailable' };
    }
    if (auth === undefined || !(await verifyFeedRpcProof(secrets.keys, target, auth))) {
      console.warn(JSON.stringify({ event: 'uts.feed_rpc.auth_refused', ...target }));
      return { status: 'refused' };
    }
    return { status: 'admitted' };
  }

  if (auth === undefined) {
    // During expand, deploy the receiver's key before enabling proofs on the sender.
    if (secrets.status === 'configured') {
      console.warn(
        JSON.stringify({
          event: 'uts.feed_rpc.legacy_unauthenticated',
          ...operation,
          caller,
          environment,
        })
      );
    }
    return { status: 'admitted' };
  }

  if (secrets.status === 'absent') {
    // Expand-phase rollback safety: a receiver rolled back to a version deployed before
    // `UTS_FEED_RPC_HMAC_KEY` was provisioned stays in legacy mode instead of refusing signed
    // calls from an already-signing feed Worker.
    console.warn(JSON.stringify({ event: 'uts.feed_rpc.proof_ignored_unconfigured', ...target }));
    return { status: 'admitted' };
  }
  if (!(await verifyFeedRpcProof(secrets.keys, target, auth))) {
    console.warn(JSON.stringify({ event: 'uts.feed_rpc.auth_refused', ...target }));
    return { status: 'refused' };
  }
  return { status: 'admitted' };
}
