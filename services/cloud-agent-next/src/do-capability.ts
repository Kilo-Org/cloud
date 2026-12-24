import { base64urlToBytes, bytesToBase64url } from '@kilocode/worker-utils/base64url';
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
const ENCODER = new TextEncoder();

function usableKey(value: string | undefined): string[] {
  return value !== undefined && value.length >= MIN_KEY_LENGTH ? [value] : [];
}

function importKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    ENCODER.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify']
  );
}

/** JSON keeps every field delimited, so two different field lists never sign the same bytes. */
function signedBytes(fields: readonly (string | number)[]): Uint8Array {
  return ENCODER.encode(JSON.stringify(fields));
}

async function sign(
  env: WorkerCapabilityEnv,
  fields: readonly (string | number)[]
): Promise<string | undefined> {
  const [secret] = usableKey(env.CLOUD_AGENT_DO_CAPABILITY_KEY);
  if (secret === undefined) return undefined;
  const mac = await crypto.subtle.sign('HMAC', await importKey(secret), signedBytes(fields));
  return `v1.${bytesToBase64url(new Uint8Array(mac))}`;
}

async function verify(
  env: WorkerCapabilityEnv,
  candidates: readonly (readonly (string | number)[])[],
  presented: unknown
): Promise<WorkerProofVerdict> {
  const secrets = [
    ...usableKey(env.CLOUD_AGENT_DO_CAPABILITY_KEY),
    ...usableKey(env.CLOUD_AGENT_DO_CAPABILITY_KEY_PREVIOUS),
  ];
  if (secrets.length === 0 || presented === undefined) return 'unproven';
  if (typeof presented !== 'string' || !TOKEN_PATTERN.test(presented)) return 'refused';
  const mac = new Uint8Array(base64urlToBytes(presented.slice('v1.'.length)));
  for (const secret of secrets) {
    const key = await importKey(secret);
    for (const fields of candidates) {
      if (await crypto.subtle.verify('HMAC', key, mac, signedBytes(fields))) return 'verified';
    }
  }
  return 'refused';
}

function hasKey(env: WorkerCapabilityEnv): boolean {
  return usableKey(env.CLOUD_AGENT_DO_CAPABILITY_KEY).length > 0;
}

function callFields(doClass: CapabilityClass, method: string, objectName: string, bucket: number) {
  return ['do-call', doClass, method, objectName, bucket];
}

/** The trailing capability argument of one Durable Object call; empty while no key is deployed. */
export async function doCapabilityArgs(
  env: WorkerCapabilityEnv,
  doClass: CapabilityClass,
  method: string,
  objectName: string
): Promise<[capability?: string]> {
  const bucket = Math.floor(Date.now() / BUCKET_MS);
  const token = await sign(env, callFields(doClass, method, objectName, bucket));
  return token === undefined ? [] : [token];
}

/** Throws before any state is touched when a call carries a capability that does not verify. */
export async function assertDoCapability(
  env: WorkerCapabilityEnv,
  doClass: CapabilityClass,
  method: string,
  objectName: string | undefined,
  presented: unknown
): Promise<void> {
  const bucket = Math.floor(Date.now() / BUCKET_MS);
  const verdict = await verify(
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
): Promise<string | undefined> {
  return sign(env, ['queue', queue, JSON.stringify(message)]);
}

export async function verifyQueueMessage(
  env: WorkerCapabilityEnv,
  queue: string,
  message: unknown,
  presented: unknown
): Promise<WorkerProofVerdict> {
  const verdict = await verify(env, [['queue', queue, JSON.stringify(message)]], presented);
  if (verdict === 'unproven' && hasKey(env)) {
    logger
      .withFields({ event: 'worker_capability_missing', queue })
      .warn('Queue message carried no provenance');
  }
  return verdict;
}
