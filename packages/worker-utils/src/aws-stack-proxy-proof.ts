import { AwsV4Signer } from 'aws4fetch';
import { z } from 'zod';
import { awsRegion, readAwsResponse, type AwsCredentials, type AwsFetch } from './aws-client';
import { withTimeoutSignal } from './fetch-timeout';
import { awsEc2InstanceIdSchema } from './aws-ec2';
import {
  AWS_STACK_PROXY_NONCE_HEADER,
  awsStackProxyProofSchema,
  awsStackProxyRoleName,
  type AwsStackProxyProof,
} from './aws-stack-proxy';

/**
 * The proxy proves its instance role with a signed STS GetCallerIdentity request that it does not
 * send. The Worker rebuilds the request with a fixed STS host, sends it, and reads the caller ARN.
 * The Worker-issued nonce is a signed header, so a proof is good for one challenge only.
 */
const STS_BODY = 'Action=GetCallerIdentity&Version=2011-06-15';
const STS_CONTENT_TYPE = 'application/x-www-form-urlencoded; charset=utf-8';
const SIGNED_HEADERS = ['host', 'x-amz-date', 'x-amz-security-token', AWS_STACK_PROXY_NONCE_HEADER]
  .sort()
  .join(';');
const MAX_PROOF_AGE_MS = 120_000;
const STS_TIMEOUT_MS = 15_000;

export type AwsStackProxyProofFailure =
  | 'malformed'
  | 'nonce_mismatch'
  | 'stale'
  | 'rejected'
  | 'unavailable'
  | 'unexpected_identity';

/** Errors carry a code only. They never include STS response text or the signed request. */
export class AwsStackProxyProofError extends Error {
  constructor(readonly code: AwsStackProxyProofFailure) {
    super(`AWS stack proxy proof failed (${code})`);
    this.name = 'AwsStackProxyProofError';
  }
}

function stsUrl(region: string) {
  return `https://sts.${awsRegion(region)}.amazonaws.com/`;
}

function stsHeaders(nonce: string): Record<string, string> {
  return { 'content-type': STS_CONTENT_TYPE, [AWS_STACK_PROXY_NONCE_HEADER]: nonce };
}

export async function createAwsStackProxyProof(input: {
  credentials: AwsCredentials;
  region: string;
  nonce: string;
  now?: () => number;
}): Promise<AwsStackProxyProof> {
  const { accessKeyId, secretAccessKey, sessionToken } = input.credentials;
  if (!sessionToken) throw new Error('Instance role credentials need a session token');
  const nonce = awsStackProxyProofSchema.shape.nonce.parse(input.nonce);
  const signed = await new AwsV4Signer({
    method: 'POST',
    url: stsUrl(input.region),
    headers: stsHeaders(nonce),
    body: STS_BODY,
    accessKeyId,
    secretAccessKey,
    sessionToken,
    service: 'sts',
    region: awsRegion(input.region),
    datetime: new Date((input.now ?? Date.now)()).toISOString().replace(/[:-]|\.\d{3}/g, ''),
  }).sign();
  return awsStackProxyProofSchema.parse({
    nonce,
    date: signed.headers.get('x-amz-date'),
    sessionToken,
    authorization: signed.headers.get('authorization'),
  });
}

function signedAt(date: string) {
  const [, y, mo, d, h, mi, s] = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(date) ?? [];
  return Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s));
}

/** Returns the proxy instance ID. The caller must issue each nonce once and delete it on use. */
export async function verifyAwsStackProxyProof(input: {
  proof: unknown;
  nonce: string;
  region: string;
  accountId: string;
  installationId: string;
  fetch?: AwsFetch;
  now?: () => number;
  signal?: AbortSignal;
}): Promise<{ instanceId: string }> {
  const parsed = awsStackProxyProofSchema.safeParse(input.proof);
  if (!parsed.success) throw new AwsStackProxyProofError('malformed');
  const proof = parsed.data;
  if (proof.nonce !== input.nonce) throw new AwsStackProxyProofError('nonce_mismatch');
  const region = awsRegion(input.region);
  const accountId = z
    .string()
    .regex(/^\d{12}$/)
    .parse(input.accountId);
  const authorization =
    /^AWS4-HMAC-SHA256 Credential=[A-Z0-9]{16,128}\/(\d{8})\/([a-z0-9-]+)\/sts\/aws4_request, SignedHeaders=([a-z0-9;-]+), Signature=[a-f0-9]{64}$/.exec(
      proof.authorization
    );
  if (
    !authorization ||
    authorization[1] !== proof.date.slice(0, 8) ||
    authorization[2] !== region ||
    authorization[3] !== SIGNED_HEADERS
  )
    throw new AwsStackProxyProofError('malformed');
  const age = Math.abs((input.now ?? Date.now)() - signedAt(proof.date));
  if (!(age <= MAX_PROOF_AGE_MS)) throw new AwsStackProxyProofError('stale');

  let arn: string | undefined;
  try {
    arn = await withTimeoutSignal(
      STS_TIMEOUT_MS,
      async signal => {
        let response: Response;
        try {
          response = await (input.fetch ?? fetch)(
            new Request(stsUrl(region), {
              method: 'POST',
              headers: {
                ...stsHeaders(proof.nonce),
                'x-amz-date': proof.date,
                'x-amz-security-token': proof.sessionToken,
                authorization: proof.authorization,
              },
              body: STS_BODY,
              redirect: 'manual',
              signal,
            })
          );
        } catch {
          throw new AwsStackProxyProofError('unavailable');
        }
        if (!response.ok) {
          await response.body?.cancel();
          throw new AwsStackProxyProofError(
            response.status >= 500 || response.status === 429 ? 'unavailable' : 'rejected'
          );
        }
        try {
          return /<Arn>([^<]{1,2048})<\/Arn>/.exec(await readAwsResponse(response, 16_384))?.[1];
        } catch {
          throw new AwsStackProxyProofError('unavailable');
        }
      },
      input.signal
    );
  } catch (error) {
    if (error instanceof AwsStackProxyProofError) throw error;
    throw new AwsStackProxyProofError('unavailable');
  }
  const prefix = `arn:aws:sts::${accountId}:assumed-role/${awsStackProxyRoleName(input.installationId)}/`;
  const instanceId = arn?.startsWith(prefix)
    ? awsEc2InstanceIdSchema.safeParse(arn.slice(prefix.length)).data
    : undefined;
  if (!instanceId) throw new AwsStackProxyProofError('unexpected_identity');
  return { instanceId };
}
