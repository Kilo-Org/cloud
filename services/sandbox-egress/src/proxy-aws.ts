import { z } from 'zod';
import {
  awsCredentialsSchema,
  AwsRequestError,
  createAwsClient,
  readAwsResponse,
  readAwsResponseBytes,
  type AwsCredentials,
  type AwsFetch,
} from '@kilocode/worker-utils/aws-client';
import { awsBucketSchema, awsRegionSchema } from '@kilocode/worker-utils/aws-byoc';
import { awsEc2AccountIdSchema, awsEc2InstanceIdSchema } from '@kilocode/worker-utils/aws-ec2';
import type { AwsStackProxyGrant } from '@kilocode/worker-utils/aws-stack-proxy';
import type { AwsNetworkSecretRef } from '@kilocode/worker-utils/network-secrets';

const METADATA_ORIGIN = 'http://169.254.169.254';
const LAUNCH_DOCUMENT_LIMIT = 262_144;
const CREDENTIAL_REFRESH_MS = 5 * 60_000;
/** A parameter version never changes, so the cache only bounds how long a value stays in memory. */
const SECRET_CACHE_MS = 60_000;
const SECRET_CACHE_ENTRIES = 256;
/** These SSM answers stay the same on retry: the version is gone or the role cannot read it. */
const FINAL_SECRET_ERRORS = new Set([
  'ParameterNotFound',
  'ParameterVersionNotFound',
  'AccessDeniedException',
  'InvalidKeyId',
  'ValidationException',
]);

/** A failed secret read. `retryable` is false only when SSM gave a lasting answer. */
export class SecretReadError extends Error {
  constructor(readonly retryable: boolean) {
    super('Network secret read failed');
    this.name = 'SecretReadError';
  }
}

const identitySchema = z.object({
  accountId: awsEc2AccountIdSchema,
  region: awsRegionSchema,
  instanceId: awsEc2InstanceIdSchema,
});
export type InstanceIdentity = z.infer<typeof identitySchema>;
const roleCredentialsSchema = z.object({
  Code: z.literal('Success'),
  AccessKeyId: z.string(),
  SecretAccessKey: z.string(),
  Token: z.string(),
  Expiration: z.iso.datetime(),
});

/** The proxy instance role from IMDSv2. Credentials refresh well before AWS rotates them. */
export function createInstanceRole(fetcher: AwsFetch = fetch, now = Date.now) {
  let cached: { credentials: AwsCredentials; refreshAt: number } | undefined;
  let loading: Promise<AwsCredentials> | undefined;

  async function metadata(path: string, token?: string) {
    const response = await fetcher(
      new Request(METADATA_ORIGIN + path, {
        method: token ? 'GET' : 'PUT',
        headers: token
          ? { 'x-aws-ec2-metadata-token': token }
          : { 'x-aws-ec2-metadata-token-ttl-seconds': '60' },
        redirect: 'error',
        signal: AbortSignal.timeout(2_000),
      })
    );
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('EC2 metadata unavailable');
    }
    return readAwsResponse(response, 32_768);
  }
  async function token() {
    const value = await metadata('/latest/api/token');
    if (!value || value.length > 4096) throw new Error('EC2 metadata token unavailable');
    return value;
  }
  async function load() {
    const session = await token();
    const role = z
      .string()
      .regex(/^[A-Za-z0-9+=,.@_-]{1,128}$/)
      .parse((await metadata('/latest/meta-data/iam/security-credentials/', session)).trim());
    const grant = roleCredentialsSchema.parse(
      JSON.parse(await metadata('/latest/meta-data/iam/security-credentials/' + role, session))
    );
    const credentials = awsCredentialsSchema.parse({
      accessKeyId: grant.AccessKeyId,
      secretAccessKey: grant.SecretAccessKey,
      sessionToken: grant.Token,
      expiresAt: Date.parse(grant.Expiration),
    });
    const expiresAt = credentials.expiresAt ?? 0;
    if (expiresAt <= now()) throw new Error('EC2 instance role expired');
    cached = { credentials, refreshAt: Math.max(now(), expiresAt - CREDENTIAL_REFRESH_MS) };
    return credentials;
  }

  return {
    async identity(): Promise<InstanceIdentity> {
      const session = await token();
      return identitySchema.parse(
        JSON.parse(await metadata('/latest/dynamic/instance-identity/document', session))
      );
    },
    async credentials(): Promise<AwsCredentials> {
      if (cached && cached.refreshAt > now()) return cached.credentials;
      loading ??= load().finally(() => (loading = undefined));
      return loading;
    },
  };
}

type InstanceRole = ReturnType<typeof createInstanceRole>;

/** SSM returns its error type in the JSON body, sometimes with a namespace prefix. */
async function ssmErrorCode(response: Response) {
  const body = z
    .object({ __type: z.string() })
    .safeParse(JSON.parse(await readAwsResponse(response, 8_192)));
  return body.success ? body.data.__type.split('#').pop() : undefined;
}

/** The AWS calls of the stack proxy, all made with its own instance role. */
export function createProxyAws(input: {
  role: InstanceRole;
  identity: InstanceIdentity;
  bucket: string;
  fetch?: AwsFetch;
  now?: () => number;
}) {
  const now = input.now ?? Date.now;
  const secrets = new Map<string, { value: string; expiresAt: number }>();
  const { region, accountId } = input.identity;
  const bucket = awsBucketSchema.parse(input.bucket);
  const client = async (service: string) =>
    createAwsClient({
      region,
      service,
      credentials: await input.role.credentials(),
      fetch: input.fetch,
      readErrorCode: service === 'ssm' ? ssmErrorCode : undefined,
    });
  const objectUrl = (prefix: 'launch' | 'stopped', grant: AwsStackProxyGrant) => {
    const instanceArn = `arn:aws:ec2:${region}:${accountId}:instance/${grant.instanceId}`;
    return `https://${bucket}.s3.${region}.amazonaws.com/kilo/${prefix}/${instanceArn}/${grant.allocationId}.json`;
  };
  async function ssm(action: string, body: object, signal?: AbortSignal) {
    const response = await (
      await client('ssm')
    ).request(`https://ssm.${region}.amazonaws.com/`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-amz-json-1.1',
        'x-amz-target': 'AmazonSSM.' + action,
      },
      body: JSON.stringify(body),
      signal,
    });
    return JSON.parse(await readAwsResponse(response, 65_536)) as unknown;
  }

  return {
    /** The launch document that the Worker wrote for this grant's allocation. 404 until it exists. */
    async readLaunch(grant: AwsStackProxyGrant, signal: AbortSignal): Promise<Response> {
      try {
        const response = await (await client('s3')).request(objectUrl('launch', grant), { signal });
        const bytes = await readAwsResponseBytes(response, LAUNCH_DOCUMENT_LIMIT);
        return new Response(Buffer.from(bytes), {
          headers: { 'content-type': 'application/json' },
        });
      } catch (error) {
        if (error instanceof AwsRequestError && [403, 404].includes(error.status))
          return new Response(null, { status: 404 });
        throw error;
      }
    },
    /** The Worker reads this marker to tell a clean workload stop from a lost VM. */
    async recordStop(grant: AwsStackProxyGrant, signal: AbortSignal): Promise<void> {
      try {
        const response = await (
          await client('s3')
        ).request(objectUrl('stopped', grant), {
          method: 'PUT',
          headers: { 'content-type': 'application/json', 'if-none-match': '*' },
          body: '{}',
          signal,
        });
        await response.body?.cancel();
      } catch (error) {
        if (!(error instanceof AwsRequestError) || error.status !== 412) throw error;
      }
    },
    /**
     * One network secret version, read with the proxy role. The Worker named the version for this
     * request after its own admission, so a deleted secret stops at the Worker, not at this cache.
     */
    async readSecret(ref: AwsNetworkSecretRef, signal: AbortSignal): Promise<string> {
      const name = `${ref.parameter}:${ref.version}`;
      const cached = secrets.get(name);
      if (cached && cached.expiresAt > now()) return cached.value;
      secrets.delete(name);
      const answer = await ssm('GetParameter', { Name: name, WithDecryption: true }, signal).catch(
        (error: unknown) => {
          throw new SecretReadError(
            !(error instanceof AwsRequestError && FINAL_SECRET_ERRORS.has(error.code))
          );
        }
      );
      const parsed = z
        .object({ Parameter: z.object({ Value: z.string().min(1).max(8192) }) })
        .safeParse(answer);
      if (!parsed.success) throw new SecretReadError(false);
      for (const [key, entry] of secrets) if (entry.expiresAt <= now()) secrets.delete(key);
      if (secrets.size >= SECRET_CACHE_ENTRIES) secrets.delete(secrets.keys().next().value ?? '');
      const value = parsed.data.Parameter.Value;
      secrets.set(name, { value, expiresAt: now() + SECRET_CACHE_MS });
      return value;
    },
    async readParameter(name: string): Promise<string | undefined> {
      try {
        const parsed = z
          .object({ Parameter: z.object({ Value: z.string() }) })
          .parse(await ssm('GetParameter', { Name: name, WithDecryption: true }));
        return parsed.Parameter.Value;
      } catch (error) {
        if (error instanceof AwsRequestError && error.code === 'ParameterNotFound')
          return undefined;
        throw error;
      }
    },
    /** Returns false when another writer created the parameter first. */
    async createParameter(name: string, value: string, keyId: string): Promise<boolean> {
      try {
        await ssm('PutParameter', {
          Name: name,
          Value: value,
          Type: 'SecureString',
          KeyId: keyId,
          Overwrite: false,
          Tier: 'Standard',
        });
        return true;
      } catch (error) {
        if (error instanceof AwsRequestError && error.code === 'ParameterAlreadyExists')
          return false;
        throw error;
      }
    },
  };
}
