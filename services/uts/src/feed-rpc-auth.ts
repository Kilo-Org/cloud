import {
  FEED_DEPLOYMENTS,
  readFeedRpcSecretKeys,
  verifyFeedRpcProof,
  type FeedRpcOperation,
} from '@kilocode/uts-contracts';
import { callerOf } from './callers';
import type { Env, UtsConfig } from './env';

type Admission = { status: 'admitted' } | { status: 'refused' } | { status: 'unavailable' };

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

  const target = { ...operation, caller, environment };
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
