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
import {
  AWS_EC2_LAUNCH_DOCUMENT_MAX_BYTES,
  awsEc2AccountIdSchema,
  awsEc2EgressAllocationIdSchema,
  awsEc2HostObjectKey,
  awsEc2InstanceIdSchema,
  awsEc2NetworkInterfaceIdSchema,
  awsEc2SubnetIdSchema,
} from '@kilocode/worker-utils/aws-ec2';
import { createAwsEc2Client, type AwsEc2Address } from '@kilocode/worker-utils/aws-ec2-client';
import { createAwsQueryXmlReader } from '@kilocode/worker-utils/aws-query-xml';
import type { AwsStackProxyGrant } from '@kilocode/worker-utils/aws-stack-proxy';
import type { AwsNetworkSecretRef } from '@kilocode/worker-utils/network-secrets';
const METADATA_ORIGIN = 'http://169.254.169.254';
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

interface SecretFlight {
  promise: Promise<string>;
  controller: AbortController;
  waiters: number;
}

const identitySchema = z.object({
  accountId: awsEc2AccountIdSchema,
  region: awsRegionSchema,
  instanceId: awsEc2InstanceIdSchema,
});
export type InstanceIdentity = z.infer<typeof identitySchema>;
export interface InstanceNetworkState {
  interfaceId: string;
  primaryPrivateIp: string;
  localIpv4s: string[];
  publicIp?: string;
}
export interface InstanceRole {
  identity(): Promise<InstanceIdentity>;
  credentials(): Promise<AwsCredentials>;
  networkState(): Promise<InstanceNetworkState>;
}
const roleCredentialsSchema = z.object({
  Code: z.literal('Success'),
  AccessKeyId: z.string(),
  SecretAccessKey: z.string(),
  Token: z.string(),
  Expiration: z.iso.datetime(),
});

/** The proxy instance role from IMDSv2. Credentials refresh well before AWS rotates them. */
export function createInstanceRole(fetcher: AwsFetch = fetch, now = Date.now): InstanceRole {
  let cached: { credentials: AwsCredentials; refreshAt: number } | undefined;
  let loading: Promise<AwsCredentials> | undefined;

  async function metadataOptional(path: string, token?: string): Promise<string | undefined> {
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
    if (response.status === 404) {
      await response.body?.cancel();
      return undefined;
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('EC2 metadata unavailable');
    }
    return readAwsResponse(response, 32_768);
  }
  async function metadata(path: string, token?: string) {
    const value = await metadataOptional(path, token);
    if (value === undefined) throw new Error('EC2 metadata unavailable');
    return value;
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
    async networkState(): Promise<InstanceNetworkState> {
      const session = await token();
      const mac = z
        .string()
        .regex(/^[0-9a-f:]{11,32}$/i)
        .parse((await metadata('/latest/meta-data/mac', session)).split('\n')[0]?.trim());
      const prefix = `/latest/meta-data/network/interfaces/macs/${mac}`;
      const [interfaceIdText, localIpv4sText, publicIpv4sText] = await Promise.all([
        metadata(`${prefix}/interface-id`, session),
        metadata(`${prefix}/local-ipv4s`, session),
        metadataOptional(`${prefix}/public-ipv4s`, session),
      ]);
      const interfaceId = awsEc2NetworkInterfaceIdSchema.parse(interfaceIdText.trim());
      const localIpv4s = localIpv4sText
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(Boolean)
        .map(ip => z.ipv4().parse(ip));
      if (localIpv4s.length === 0) throw new Error('EC2 metadata local-ipv4s empty');
      const firstPublic = publicIpv4sText
        ?.split(/\r?\n/)
        .map(line => line.trim())
        .find(Boolean);
      const publicIp = firstPublic ? z.ipv4().parse(firstPublic) : undefined;
      return {
        interfaceId,
        primaryPrivateIp: localIpv4s[0],
        localIpv4s,
        ...(publicIp ? { publicIp } : {}),
      };
    },
  };
}
/** SSM returns its error type in the JSON body, sometimes with a namespace prefix. */
async function ssmErrorCode(response: Response) {
  const body = z
    .object({ __type: z.string() })
    .safeParse(JSON.parse(await readAwsResponse(response, 8_192)));
  return body.success ? body.data.__type.split('#').pop() : undefined;
}

function invalidCloudFormationError(): never {
  throw new AwsRequestError(422, 'InvalidCloudFormationError');
}
const cloudFormationErrorXml = createAwsQueryXmlReader(
  'http://cloudformation.amazonaws.com/doc/2010-05-15/',
  invalidCloudFormationError
);

/** CloudFormation reports the error code in the XML body, not in a header. */
async function cloudFormationErrorCode(response: Response) {
  try {
    const root = cloudFormationErrorXml.parse(
      await readAwsResponse(response, 8_192),
      'ErrorResponse'
    );
    const error = cloudFormationErrorXml.child(root, 'Error');
    return error ? cloudFormationErrorXml.scalar(error, 'Code') : undefined;
  } catch {
    return undefined;
  }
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
  const secretFlights = new Map<string, SecretFlight>();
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
  const objectUrl = (kind: 'launch' | 'stopped', grant: AwsStackProxyGrant) =>
    `https://${bucket}.s3.${region}.amazonaws.com/${awsEc2HostObjectKey({
      kind,
      region,
      accountId,
      instanceId: grant.instanceId,
      allocationId: grant.allocationId,
    })}`;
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

  async function fetchSecret(name: string, signal: AbortSignal): Promise<string> {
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
  }

  function startSecretFlight(name: string): SecretFlight {
    const controller = new AbortController();
    const promise = fetchSecret(name, controller.signal);
    const flight: SecretFlight = { promise, controller, waiters: 0 };
    const clear = () => {
      if (secretFlights.get(name) === flight) secretFlights.delete(name);
    };
    // A flight whose waiters all abort has no consumer; keep its settlement silent.
    void promise.then(clear, clear);
    return flight;
  }

  function awaitSecretFlight(
    name: string,
    flight: SecretFlight,
    signal: AbortSignal
  ): Promise<string> {
    if (signal.aborted) return Promise.reject(new SecretReadError(true));
    return new Promise<string>((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        flight.waiters -= 1;
        if (flight.waiters === 0) {
          if (secretFlights.get(name) === flight) secretFlights.delete(name);
          flight.controller.abort();
        }
        reject(new SecretReadError(true));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      flight.waiters += 1;
      flight.promise.then(
        value => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          flight.waiters -= 1;
          resolve(value);
        },
        (error: unknown) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          flight.waiters -= 1;
          reject(error);
        }
      );
    });
  }

  return {
    /** The launch document that the Worker wrote for this grant's allocation. 404 until it exists. */
    async readLaunch(grant: AwsStackProxyGrant, signal: AbortSignal): Promise<Response> {
      try {
        const response = await (await client('s3')).request(objectUrl('launch', grant), { signal });
        const bytes = await readAwsResponseBytes(response, AWS_EC2_LAUNCH_DOCUMENT_MAX_BYTES);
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
      if (signal.aborted) throw new SecretReadError(true);
      secrets.delete(name);
      const existing = secretFlights.get(name);
      if (existing) return awaitSecretFlight(name, existing, signal);
      if (secretFlights.size >= SECRET_CACHE_ENTRIES) return fetchSecret(name, signal);
      const flight = startSecretFlight(name);
      secretFlights.set(name, flight);
      return awaitSecretFlight(name, flight, signal);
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

export interface ProxyNetworkInterfaceSummary {
  networkInterfaceId: string;
  status?: string;
  attachmentInstanceId?: string;
  privateIps: string[];
}

export interface ProxyControlAws {
  describeAddress(allocationId: string, signal?: AbortSignal): Promise<AwsEc2Address | undefined>;
  describeNetworkInterfacesByPrivateIp(
    subnetId: string,
    privateIp: string,
    signal?: AbortSignal
  ): Promise<ProxyNetworkInterfaceSummary[]>;
  assignPrivateIpAddress(
    networkInterfaceId: string,
    privateIp: string,
    allowReassignment: boolean,
    signal?: AbortSignal
  ): Promise<void>;
  unassignPrivateIpAddress(
    networkInterfaceId: string,
    privateIp: string,
    signal?: AbortSignal
  ): Promise<void>;
  associateAddress(
    allocationId: string,
    networkInterfaceId: string,
    privateIp: string,
    allowReassociation: boolean,
    signal?: AbortSignal
  ): Promise<void>;
  signalResource(
    stackName: string,
    logicalResourceId: string,
    uniqueId: string,
    status: 'SUCCESS' | 'FAILURE',
    signal?: AbortSignal
  ): Promise<void>;
  readParameter(name: string, signal?: AbortSignal): Promise<string | undefined>;
}

const ec2Xml = createAwsQueryXmlReader('http://ec2.amazonaws.com/doc/2016-11-15/', () => {
  throw new AwsRequestError(422, 'InvalidEc2Response');
});

/** Least-privilege EC2, CloudFormation, and SSM calls for Option B proxy boot/claim/reclaim. */
export function createProxyControlAws(input: {
  role: InstanceRole;
  identity: InstanceIdentity;
  fetch?: AwsFetch;
}): ProxyControlAws {
  const { region } = input.identity;
  async function ec2Query(
    action: string,
    parameters: Record<string, string>,
    signal?: AbortSignal
  ) {
    const client = createAwsClient({
      region,
      service: 'ec2',
      credentials: await input.role.credentials(),
      fetch: input.fetch,
    });
    const body = new URLSearchParams({ Action: action, Version: '2016-11-15', ...parameters });
    const response = await client.request(`https://ec2.${region}.amazonaws.com/`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded; charset=utf-8' },
      body: body.toString(),
      signal,
    });
    return ec2Xml.parse(await readAwsResponse(response, 512 * 1024), `${action}Response`);
  }
  return {
    async describeAddress(allocationId, signal) {
      const client = createAwsEc2Client({
        credentials: await input.role.credentials(),
        region,
        fetch: input.fetch,
      });
      return client.describeAddressDetails(allocationId, signal);
    },
    async describeNetworkInterfacesByPrivateIp(subnetId, privateIp, signal) {
      const root = await ec2Query(
        'DescribeNetworkInterfaces',
        {
          'Filter.1.Name': 'subnet-id',
          'Filter.1.Value.1': awsEc2SubnetIdSchema.parse(subnetId),
          'Filter.2.Name': 'addresses.private-ip-address',
          'Filter.2.Value.1': z.ipv4().parse(privateIp),
        },
        signal
      );
      return ec2Xml.items(root, 'networkInterfaceSet', 'item').map(row => {
        const attachment = ec2Xml.child(row, 'attachment');
        const privateIps = ec2Xml
          .items(row, 'privateIpAddressesSet', 'item')
          .map(item => ec2Xml.optionalScalar(item, 'privateIpAddress'))
          .filter((ip): ip is string => Boolean(ip));
        return {
          networkInterfaceId: awsEc2NetworkInterfaceIdSchema.parse(
            ec2Xml.scalar(row, 'networkInterfaceId')
          ),
          status: ec2Xml.optionalScalar(row, 'status'),
          attachmentInstanceId: attachment
            ? ec2Xml.optionalScalar(attachment, 'instanceId')
            : undefined,
          privateIps,
        };
      });
    },
    async assignPrivateIpAddress(networkInterfaceId, privateIp, allowReassignment, signal) {
      await ec2Query(
        'AssignPrivateIpAddresses',
        {
          NetworkInterfaceId: awsEc2NetworkInterfaceIdSchema.parse(networkInterfaceId),
          'PrivateIpAddress.1': z.ipv4().parse(privateIp),
          AllowReassignment: allowReassignment ? 'true' : 'false',
        },
        signal
      );
    },
    async unassignPrivateIpAddress(networkInterfaceId, privateIp, signal) {
      await ec2Query(
        'UnassignPrivateIpAddresses',
        {
          NetworkInterfaceId: awsEc2NetworkInterfaceIdSchema.parse(networkInterfaceId),
          'PrivateIpAddress.1': z.ipv4().parse(privateIp),
        },
        signal
      );
    },
    async associateAddress(
      allocationId,
      networkInterfaceId,
      privateIp,
      allowReassociation,
      signal
    ) {
      await ec2Query(
        'AssociateAddress',
        {
          AllocationId: awsEc2EgressAllocationIdSchema.parse(allocationId),
          NetworkInterfaceId: awsEc2NetworkInterfaceIdSchema.parse(networkInterfaceId),
          PrivateIpAddress: z.ipv4().parse(privateIp),
          AllowReassociation: allowReassociation ? 'true' : 'false',
        },
        signal
      );
    },
    async signalResource(stackName, logicalResourceId, uniqueId, status, signal) {
      const client = createAwsClient({
        region,
        service: 'cloudformation',
        credentials: await input.role.credentials(),
        fetch: input.fetch,
        // A completed stack rejects every signal with a ValidationError the caller must recognize.
        readErrorCode: cloudFormationErrorCode,
      });
      const body = new URLSearchParams({
        Action: 'SignalResource',
        Version: '2010-05-15',
        StackName: stackName,
        LogicalResourceId: logicalResourceId,
        UniqueId: uniqueId,
        Status: status,
      });
      const response = await client.request(`https://cloudformation.${region}.amazonaws.com/`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded; charset=utf-8' },
        body: body.toString(),
        signal,
      });
      await response.body?.cancel();
    },
    async readParameter(name, signal) {
      const client = createAwsClient({
        region,
        service: 'ssm',
        credentials: await input.role.credentials(),
        fetch: input.fetch,
        readErrorCode: ssmErrorCode,
      });
      try {
        const response = await client.request(`https://ssm.${region}.amazonaws.com/`, {
          method: 'POST',
          headers: {
            'content-type': 'application/x-amz-json-1.1',
            'x-amz-target': 'AmazonSSM.GetParameter',
          },
          body: JSON.stringify({ Name: name, WithDecryption: true }),
          signal,
        });
        const parsed = z
          .object({ Parameter: z.object({ Value: z.string() }) })
          .parse(JSON.parse(await readAwsResponse(response, 65_536)));
        return parsed.Parameter.Value;
      } catch (error) {
        if (error instanceof AwsRequestError && error.code === 'ParameterNotFound')
          return undefined;
        throw error;
      }
    },
  };
}
