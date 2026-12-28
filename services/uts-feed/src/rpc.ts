import {
  FEED_DEPLOYMENTS,
  mintFeedRpcProofWithKey,
  raceRpcCall,
  type FeedRpcOperation,
  type SafeParseSchema,
} from '@kilocode/uts-contracts';
import type { FeedConfig } from './env';

export type { SafeParseSchema };

/** Keeps the legacy argument count when no key has been provisioned. */
export async function callWithFeedRpcProof(
  { environment, feedRpcKey }: FeedConfig,
  operation: FeedRpcOperation,
  call: (...auth: [proof?: string]) => Promise<unknown>
): Promise<unknown> {
  if (feedRpcKey.status === 'absent') return call();
  if (feedRpcKey.status === 'misconfigured') return { status: 'unavailable' };
  const proof = await mintFeedRpcProofWithKey(await feedRpcKey.key, {
    ...operation,
    environment,
    caller: FEED_DEPLOYMENTS[environment],
  });
  return call(proof);
}

/**
 * One timed RPC call to a mint Worker binding, validated against `schema` and disposed exactly
 * once. A call that throws answers `failed`, one that answers after `timeoutMs` answers
 * `timed_out` (its late result is only disposed), and one whose answer fails `schema` answers
 * `invalid`. Each outcome logs `${event}.failed`, `${event}.timed_out` or
 * `${event}.invalid_answer`, as the readers that call this logged before it was shared.
 * `options.context` adds fields to every line, and `options.timeoutLogLevel` can downgrade or
 * silence the timeout line for callers that log it after failover resolves.
 */
export type TimedRpcResult<T> =
  | { status: 'ok'; data: T }
  | { status: 'failed' }
  | { status: 'timed_out' }
  | { status: 'invalid' };

export type TimedRpcLogOptions = {
  context?: Record<string, unknown>;
  timeoutLogLevel?: 'error' | 'warn' | 'none';
};

export async function timedRpcCall<T>(
  call: () => Promise<unknown>,
  schema: SafeParseSchema<T>,
  timeoutMs: number,
  event: string,
  options: TimedRpcLogOptions = {}
): Promise<TimedRpcResult<T>> {
  const context = options.context ?? {};
  const raced = await raceRpcCall(call, schema, timeoutMs);
  if (raced.status === 'failed') {
    console.error(
      JSON.stringify({ event: `${event}.failed`, error: String(raced.error), ...context })
    );
    return { status: 'failed' };
  }
  if (raced.status === 'timed_out') {
    const timeoutLogLevel = options.timeoutLogLevel ?? 'error';
    if (timeoutLogLevel === 'error') {
      console.error(JSON.stringify({ event: `${event}.timed_out`, ...context }));
    } else if (timeoutLogLevel === 'warn') {
      console.warn(JSON.stringify({ event: `${event}.timed_out`, ...context }));
    }
    return { status: 'timed_out' };
  }
  if (raced.status === 'invalid') {
    console.error(JSON.stringify({ event: `${event}.invalid_answer`, ...context }));
    return { status: 'invalid' };
  }
  return { status: 'ok', data: raced.data };
}
