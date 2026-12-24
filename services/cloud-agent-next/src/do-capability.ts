import { createHmac, timingSafeEqual } from 'node:crypto';
import { logger } from './logger.js';

/**
 * Proof that a Durable Object call or a queue message came from this Worker. Every Worker in the
 * account can bind these namespaces and queues, but only this Worker holds the key.
 *
 * A call capability is an HMAC over the object class, method, object name and a 30-second bucket,
 * so it never verifies for another object or method. Without a key nothing is signed. A missing
 * proof is accepted and logged, because callers from an older version send none; a wrong proof is
 * always refused. Refusing a missing proof is safe only once the key is deployed everywhere and
 * the `worker_capability_missing` log is silent.
 *
 * Coverage is staged: every `AwsStackProxy` RPC and the callback queue verify a proof, but only
 * the `SandboxControl` calls that use `authorizeCall` do.
 *
 * Signing and verifying are synchronous: a yield before `deliver` lets a concurrent call, such as
 * the post-attach worktree capture, reach the wrapper ahead of the prompt.
 */
export type WorkerCapabilityEnv = {
  CLOUD_AGENT_DO_CAPABILITY_KEY?: string;
  /** Verify-only: holds the other key while a rotation rolls out. */
  CLOUD_AGENT_DO_CAPABILITY_KEY_PREVIOUS?: string;
};

export type WorkerProofVerdict = 'verified' | 'unproven' | 'refused';

type CapabilityClass = 'AwsStackProxy' | 'SandboxControl';

const BUCKET_MS = 30_000;
const MIN_KEY_LENGTH = 32;
const TOKEN_PATTERN = /^v1\.[A-Za-z0-9_-]{43}$/;

function usableKey(value: string | undefined): string[] {
  return value !== undefined && value.length >= MIN_KEY_LENGTH ? [value] : [];
}

/** JSON keeps every field delimited, so two different field lists never sign the same bytes. */
function proof(secret: string, fields: readonly (string | number)[]): string {
  const mac = createHmac('sha256', secret).update(JSON.stringify(fields)).digest('base64url');
  return `v1.${mac}`;
}

function sign(env: WorkerCapabilityEnv, fields: readonly (string | number)[]): string | undefined {
  const [secret] = usableKey(env.CLOUD_AGENT_DO_CAPABILITY_KEY);
  return secret === undefined ? undefined : proof(secret, fields);
}

function verify(
  env: WorkerCapabilityEnv,
  candidates: readonly (readonly (string | number)[])[],
  presented: unknown
): WorkerProofVerdict {
  const secrets = [
    ...usableKey(env.CLOUD_AGENT_DO_CAPABILITY_KEY),
    ...usableKey(env.CLOUD_AGENT_DO_CAPABILITY_KEY_PREVIOUS),
  ];
  if (secrets.length === 0 || presented === undefined) return 'unproven';
  if (typeof presented !== 'string' || !TOKEN_PATTERN.test(presented)) return 'refused';
  // The pattern fixes the length, which `timingSafeEqual` requires to match.
  const actual = Buffer.from(presented);
  const verified = secrets.some(secret =>
    candidates.some(fields => timingSafeEqual(actual, Buffer.from(proof(secret, fields))))
  );
  return verified ? 'verified' : 'refused';
}

function hasKey(env: WorkerCapabilityEnv): boolean {
  return usableKey(env.CLOUD_AGENT_DO_CAPABILITY_KEY).length > 0;
}

function callFields(doClass: CapabilityClass, method: string, objectName: string, bucket: number) {
  return ['do-call', doClass, method, objectName, bucket];
}

/** The trailing capability argument of one Durable Object call; empty while no key is deployed. */
export function doCapabilityArgs(
  env: WorkerCapabilityEnv,
  doClass: CapabilityClass,
  method: string,
  objectName: string
): [capability?: string] {
  const bucket = Math.floor(Date.now() / BUCKET_MS);
  const token = sign(env, callFields(doClass, method, objectName, bucket));
  return token === undefined ? [] : [token];
}

/** Throws before any state is touched when a call carries a capability that does not verify. */
export function assertDoCapability(
  env: WorkerCapabilityEnv,
  doClass: CapabilityClass,
  method: string,
  objectName: string | undefined,
  presented: unknown
): void {
  const bucket = Math.floor(Date.now() / BUCKET_MS);
  const verdict = verify(
    env,
    [bucket, bucket - 1, bucket + 1].map(at => callFields(doClass, method, objectName ?? '', at)),
    presented
  );
  if (verdict === 'refused') {
    logger
      .withFields({ event: 'worker_capability_refused', doClass, method })
      .error('Durable Object call refused');
    throw new Error('Durable Object capability refused');
  }
  if (verdict === 'unproven' && hasKey(env)) {
    logger
      .withFields({ event: 'worker_capability_missing', doClass, method })
      .warn('Durable Object call carried no capability');
  }
}

/** Binds a queue message to its exact content. Undefined while no key is deployed. */
export function signQueueMessage(
  env: WorkerCapabilityEnv,
  queue: string,
  message: unknown
): string | undefined {
  return sign(env, ['queue', queue, JSON.stringify(message)]);
}

export function verifyQueueMessage(
  env: WorkerCapabilityEnv,
  queue: string,
  message: unknown,
  presented: unknown
): WorkerProofVerdict {
  const verdict = verify(env, [['queue', queue, JSON.stringify(message)]], presented);
  if (verdict === 'unproven' && hasKey(env)) {
    logger
      .withFields({ event: 'worker_capability_missing', queue })
      .warn('Queue message carried no provenance');
  }
  return verdict;
}
