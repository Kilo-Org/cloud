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

  const target = { ...operation, caller, environment };
  if (secrets.status === 'absent') {
    if (environment === 'production') {
      console.error(JSON.stringify({ event: 'uts.feed_rpc.key_missing', ...target }));
      return { status: 'unavailable' };
    }
    if (auth !== undefined) {
      console.warn(JSON.stringify({ event: 'uts.feed_rpc.proof_ignored_unconfigured', ...target }));
    }
    return { status: 'admitted' };
  }

  if (auth === undefined || !(await verifyFeedRpcProof(secrets.keys, target, auth))) {
    console.warn(JSON.stringify({ event: 'uts.feed_rpc.auth_refused', ...target }));
    return { status: 'refused' };
  }
  return { status: 'admitted' };
}
