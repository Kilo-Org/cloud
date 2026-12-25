import { z } from 'zod';
import { aadBoundGcpKmsEnvelopeSchema, gcpKmsEnvelopeSchema } from '@kilocode/encryption/gcp-kms';
import { egressDomainSchema } from './egress-allowlist';
import type { SandboxProviderId } from './sandbox-provider-capabilities';
import {
  GITHUB_CAPABILITY_HOSTS,
  BITBUCKET_API_ORIGIN,
  BITBUCKET_GIT_ORIGIN,
} from './scm-capability-contract';

export const NETWORK_SECRET_LIMITS = {
  MAX_SECRETS: 20,
  MAX_HOSTS: 10,
  MAX_KEY_LENGTH: 128,
  MAX_VALUE_LENGTH: 8192,
  MAX_HOST_LENGTH: 253,
} as const;

const { MAX_HOSTS, MAX_HOST_LENGTH, MAX_KEY_LENGTH, MAX_VALUE_LENGTH } = NETWORK_SECRET_LIMITS;
const hostList = <T extends z.ZodType>(schema: T) => z.array(schema).min(1).max(MAX_HOSTS);

export class NetworkSecretDestinationError extends Error {
  constructor() {
    super('Network secrets cannot target Kilo or managed SCM hosts');
    this.name = 'NetworkSecretDestinationError';
  }
}

const forbiddenHosts = new Set([
  ...GITHUB_CAPABILITY_HOSTS.filter(host => host !== 'npm.pkg.github.com'),
  new URL(BITBUCKET_API_ORIGIN).hostname,
  new URL(BITBUCKET_GIT_ORIGIN).hostname,
  'gitlab.com',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data.ec2.internal',
]);
const platformDomains = ['kilo.ai', 'kilocode.ai', 'kiloapps.io', 'kilosessions.ai'];
const privateSuffixes = ['localhost', 'local', 'internal', 'home.arpa'];

export const networkSecretHostSchema = egressDomainSchema.refine(
  host =>
    !forbiddenHosts.has(host) &&
    ![...platformDomains, ...privateSuffixes].some(
      domain => host === domain || host.endsWith(`.${domain}`)
    ),
  'Network secrets require a public domain outside Kilo and managed SCM hosts'
);

export const networkSecretStoredPolicySchema = z.object({
  allowedHosts: hostList(z.string().min(1).max(MAX_HOST_LENGTH)),
  locations: z.array(z.literal('header')).min(1).max(1).default(['header']),
});

export const networkSecretPolicySchema = networkSecretStoredPolicySchema.extend({
  allowedHosts: hostList(networkSecretHostSchema).transform(hosts => [...new Set(hosts)].sort()),
});

const scmEnvironmentKeys = new Set([
  'GH_TOKEN',
  'GITLAB_TOKEN',
  'GLAB_IS_OAUTH2',
  'GITLAB_HOST',
  'GITLAB_SUBFOLDER',
  'BITBUCKET_TOKEN',
]);

const rsaNetworkSecretEnvelopeSchema = z.object({
  encryptedData: z.string().min(1),
  encryptedDEK: z.string().min(1),
  algorithm: z.literal('rsa-aes-256-gcm'),
  version: z.literal(1),
});

export const networkSecretKeyNameSchema = z
  .string()
  .min(1)
  .max(MAX_KEY_LENGTH)
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/);

export const networkSecretValueSchema = z
  .string()
  .min(1)
  .max(MAX_VALUE_LENGTH)
  .refine(value => !/[\r\n\0]/.test(value), 'A network secret cannot contain a newline or NUL.');

export const networkSecretKeySchema = networkSecretKeyNameSchema.refine(
  key => !scmEnvironmentKeys.has(key),
  'This variable belongs to managed SCM. Use another name, such as NPM_TOKEN.'
);

/**
 * The envelope of a `{ network: <envelope> }` row and of a `put_secret` request: a legacy RSA
 * envelope or a GCP KMS envelope. Its AAD is the row's or request's identity, never a field.
 */
export const networkSecretEnvelopeSchema = z.union([
  rsaNetworkSecretEnvelopeSchema,
  gcpKmsEnvelopeSchema,
]);

/**
 * The envelope of a loaded network secret. A KMS envelope carries the row AAD its reader
 * derived, because a session snapshot or grant no longer knows the row it came from.
 */
export const boundNetworkSecretEnvelopeSchema = z.union([
  rsaNetworkSecretEnvelopeSchema,
  aadBoundGcpKmsEnvelopeSchema,
]);

/**
 * An EC2 stack keeps the value in its own SSM Parameter Store; Postgres keeps only this reference.
 * The parameter is stable for the secret's lifetime. Each edit adds a version, and a session pins
 * the version it started with.
 */
/** One secret's SSM parameter in its stack. Each secret keeps its name across value changes. */
export const awsNetworkSecretParameterSchema = z
  .string()
  .regex(/^\/kilo\/[0-9a-f-]{36}\/secrets\/[0-9a-f-]{36}$/);

export const awsNetworkSecretRefSchema = z
  .object({
    installation: z.uuid(),
    parameter: awsNetworkSecretParameterSchema,
    version: z.number().int().min(1),
  })
  .strict()
  .refine(ref => ref.parameter.startsWith(`/kilo/${ref.installation}/secrets/`));
export type AwsNetworkSecretRef = z.infer<typeof awsNetworkSecretRefSchema>;

const storedNetworkSecretSchema = z.union([
  networkSecretStoredPolicySchema.extend({ envelope: boundNetworkSecretEnvelopeSchema }),
  networkSecretStoredPolicySchema.extend({ aws: awsNetworkSecretRefSchema }),
]);
export type StoredNetworkSecret = z.infer<typeof storedNetworkSecretSchema>;

export const networkSecretsSchema = z
  .record(networkSecretKeyNameSchema, storedNetworkSecretSchema)
  .refine(
    secrets => Object.keys(secrets).length <= NETWORK_SECRET_LIMITS.MAX_SECRETS,
    `Maximum ${NETWORK_SECRET_LIMITS.MAX_SECRETS} network secrets allowed`
  );

export const networkSecretInputSchema = networkSecretPolicySchema.extend({
  key: networkSecretKeySchema,
  value: networkSecretValueSchema,
});

export const networkSecretChangeSchema = z.union([
  networkSecretInputSchema,
  z.object({ key: z.string().min(1).max(MAX_KEY_LENGTH), delete: z.literal(true) }),
]);

export type NetworkSecretPolicy = z.infer<typeof networkSecretPolicySchema>;
export type NetworkSecrets = z.infer<typeof networkSecretsSchema>;
export type NetworkSecretInput = z.infer<typeof networkSecretInputSchema>;
export type NetworkSecretChange = z.infer<typeof networkSecretChangeSchema>;

/** Where a sandbox provider reads network secret values: Worker-decrypted envelopes or its own SSM. */
export type NetworkSecretStore = 'envelope' | 'aws';

/**
 * The deliberate refusals that explain where a user must use their stored secrets.
 * Callers show these messages, so they are user-facing answers and not failures.
 */
export const NETWORK_SECRET_STORE_REJECTION_MESSAGES = {
  unsupported_provider: 'Network secrets require a Cloudflare or AWS EC2 sandbox',
  stored_by_kilo:
    'These network secrets are stored by Kilo. Save them again in an environment that uses your AWS compute.',
  stored_in_aws:
    'These network secrets are stored in your AWS account. Use them with your AWS compute.',
} as const;

const networkSecretStoreRejectionMessages: readonly string[] = Object.values(
  NETWORK_SECRET_STORE_REJECTION_MESSAGES
);

/** True when `message` is one of the refusals that tell the user where to use stored secrets. */
export function isNetworkSecretStoreRejectionMessage(message: string): boolean {
  return networkSecretStoreRejectionMessages.includes(message);
}

/**
 * The one rule for which stored secrets a sandbox can use. `null` means the provider cannot use
 * network secrets. Returns the reason to show, or null when every secret fits the store.
 */
/** Cloudflare containers decrypt envelopes in the Worker; an EC2 stack proxy reads its own SSM. */
export function networkSecretStoreFor(provider: SandboxProviderId): NetworkSecretStore | null {
  if (provider === 'cloudflare-containers') return 'envelope';
  if (provider === 'aws-ec2') return 'aws';
  return null;
}

/** Every save, session, allocation and grant gate asks this, so the provider rule has one owner. */
export function networkSecretProviderError(
  provider: SandboxProviderId,
  secrets: Readonly<Record<string, unknown>> | readonly unknown[] | undefined
): string | null {
  return networkSecretStoreError(networkSecretStoreFor(provider), secrets);
}

export function networkSecretStoreError(
  store: NetworkSecretStore | null,
  secrets: Readonly<Record<string, unknown>> | readonly unknown[] | undefined
): string | null {
  const values = Object.values(secrets ?? {});
  if (values.length === 0) return null;
  if (store === null) return NETWORK_SECRET_STORE_REJECTION_MESSAGES.unsupported_provider;
  const storedIn = (secret: unknown, field: NetworkSecretStore) =>
    typeof secret === 'object' && secret !== null && field in secret;
  if (store === 'aws' && values.some(secret => !storedIn(secret, 'aws')))
    return NETWORK_SECRET_STORE_REJECTION_MESSAGES.stored_by_kilo;
  if (store === 'envelope' && values.some(secret => !storedIn(secret, 'envelope')))
    return NETWORK_SECRET_STORE_REJECTION_MESSAGES.stored_in_aws;
  return null;
}

/** True when a target URL is HTTPS with no non-default port or userinfo and its host is allowed. */
export function isNetworkSecretAllowedTarget(url: URL, allowedHosts: readonly string[]): boolean {
  const { protocol, port, username, password, hostname } = url;
  return (
    protocol === 'https:' && !port && !username && !password && allowedHosts.includes(hostname)
  );
}

export function assertNetworkSecretDestinations(
  secrets: NetworkSecrets,
  excludedUrls: readonly string[]
): void {
  if (Object.keys(secrets).length === 0) return;
  const excluded = new Set(
    excludedUrls.map(url => new URL(url).hostname.toLowerCase().replace(/\.$/, ''))
  );
  for (const [key, secret] of Object.entries(secrets)) {
    networkSecretKeySchema.parse(key);
    const policy = networkSecretPolicySchema.parse(secret);
    if (policy.allowedHosts.some(host => excluded.has(host))) {
      throw new NetworkSecretDestinationError();
    }
  }
}
