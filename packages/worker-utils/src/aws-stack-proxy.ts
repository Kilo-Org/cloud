import { z } from 'zod';
import { cloudAgentSandboxIdSchema } from '@kilocode/session-ingest-contracts';
import { awsRegionSchema } from './aws-byoc';
import {
  awsStackProxyInstallationIdSchema,
  awsStackProxyVersionSchema,
} from './aws-stack-proxy-env';
import { awsEc2AccountIdSchema, awsEc2InstanceIdSchema } from './aws-ec2';
import { egressDomainSchema } from './egress-allowlist';
import { EgressAuditRequestSchema } from './egress-audit';
import {
  awsNetworkSecretRefSchema,
  NETWORK_SECRET_LIMITS,
  networkSecretKeyNameSchema,
  networkSecretStoredPolicySchema,
} from './network-secrets';
import { MAX_GITHUB_LEGACY_GRAPHQL_BYTES, STANDARD_SCM_HOSTS } from './scm-capability-contract';
import { isNetworkSecretAlias } from './network-secret-substitution';
import {
  AWS_STACK_PROXY_VM_ADDRESS,
  AWS_STACK_PROXY_VM_PORT,
} from './aws-stack-proxy-constants.mjs';

export { AWS_STACK_PROXY_VM_ADDRESS, AWS_STACK_PROXY_VM_PORT };

export {
  AWS_STACK_PROXY_ENV_HEADER_PREFIX,
  awsStackProxyEnvFilePathSchema,
  awsStackProxyEnvKeySchemas,
  awsStackProxyEnvV1Schema,
  awsStackProxyEnvV2Schema,
  awsStackProxyEnvVersions,
  awsStackProxyInstallationIdSchema,
  awsStackProxyVersionSchema,
  type AwsStackProxyEnvKey,
  type AwsStackProxyEnvVersion,
} from './aws-stack-proxy-env';

/**
 * Link between the per-stack egress proxy and the Worker. The proxy opens one WebSocket, proves its
 * instance role, then mirrors the Worker's grants. The Worker owns the address-to-allocation map
 * and sends changes in order on that one socket, so the proxy applies them as a replica.
 */
export const AWS_STACK_PROXY_MIN_PROTOCOL_VERSION = 1;
/** Protocol 3 adds the signing-only `git_sign` message pair. */
export const AWS_STACK_PROXY_GIT_SIGN_MIN_PROTOCOL_VERSION = 3;
/** The first protocol that sends `egress_diagnostics`. Older proxies never send it. */
export const AWS_STACK_PROXY_EGRESS_DIAGNOSTICS_MIN_PROTOCOL_VERSION = 4;
/** Protocol 5 adds per-listener socket capacity metrics to `egress_diagnostics`. */
export const AWS_STACK_PROXY_EGRESS_CAPACITY_MIN_PROTOCOL_VERSION = 5;
export const AWS_STACK_PROXY_PROTOCOL_VERSION = 5;

/** The stack proxy's bounded egress failure reasons. Never carries payloads or identifiers. */
export const awsStackProxyEgressFailureReasonSchema = z.enum([
  'listener_max_connections',
  'tls_client_hello_timeout',
  'grant_connection_limit',
  'grant_unavailable',
  'audit_failed',
  'doh_resolution_failed',
  'upstream_connect_or_tls_failed',
  'tunnel_closed_before_response',
]);
/** The stack proxy's bounded destination host families. */
export const awsStackProxyEgressDestinationBucketSchema = z.enum([
  'kilo_worker',
  'models_dev',
  'scm',
  'other',
  'unknown',
]);
export const awsStackProxyEgressProtocolSchema = z.enum(['http', 'https']);
export const awsStackProxyEgressCountSchema = z
  .object({
    reason: awsStackProxyEgressFailureReasonSchema,
    destinationBucket: awsStackProxyEgressDestinationBucketSchema,
    protocol: awsStackProxyEgressProtocolSchema,
    count: z.number().int().min(1).max(1_000_000),
  })
  .strict();
export type AwsStackProxyEgressCount = z.infer<typeof awsStackProxyEgressCountSchema>;
export const awsStackProxyListenerCapacitySchema = z
  .object({
    protocol: awsStackProxyEgressProtocolSchema,
    limit: z.number().int().min(1).max(1_000_000),
    activeSockets: z.number().int().min(0).max(1_000_000),
    peakSockets: z.number().int().min(0).max(1_000_000),
    peakUtilization: z.number().min(0).max(1),
    rejected: z.number().int().min(0).max(1_000_000),
    sustainedHighUtilization: z.boolean(),
  })
  .strict();
export type AwsStackProxyListenerCapacity = z.infer<typeof awsStackProxyListenerCapacitySchema>;
export const awsStackProxyListenerCapacityListSchema = z
  .array(awsStackProxyListenerCapacitySchema)
  .max(2)
  .refine(
    entries => new Set(entries.map(entry => entry.protocol)).size === entries.length,
    'duplicate protocol'
  );
export const awsStackProxyEgressDiagnosticsSchema = z
  .object({
    intervalMs: z.number().int().min(1).max(3_600_000),
    endedAt: z.iso.datetime({ precision: 3 }),
    counts: z.array(awsStackProxyEgressCountSchema).max(64),
    /** Present from protocol 5; older proxies send only failure counts. */
    capacity: awsStackProxyListenerCapacityListSchema.optional(),
  })
  .strict();
export type AwsStackProxyEgressDiagnostics = z.infer<typeof awsStackProxyEgressDiagnosticsSchema>;
/** The proxy sends a heartbeat at this interval; each reply renews the grants. */
export const AWS_STACK_PROXY_HEARTBEAT_MS = 10_000;
/** A proxy without a renewal for this long drops every grant, so a lost link fails closed. */
export const AWS_STACK_PROXY_FRESHNESS_MS = 30_000;
/** One sandbox subnet holds at most this many instances. */
export const AWS_STACK_PROXY_MAX_GRANTS = 256;
export const AWS_STACK_PROXY_NONCE_HEADER = 'x-kilo-proxy-nonce';
/** Where a sandbox posts personal commit-signing bytes through its stack proxy. */
export function awsStackProxyGitSignUrl(): string {
  return `http://${AWS_STACK_PROXY_VM_ADDRESS}:${AWS_STACK_PROXY_VM_PORT}/git-sign`;
}
/** Request headers that can carry a managed SCM credential alias. Only these go to the Worker. */
export const AWS_STACK_PROXY_SCM_CREDENTIAL_HEADERS = ['authorization', 'private-token'] as const;
/** Request headers that can override an SCM request's HTTP method. Forward decisions clear them. */
export const AWS_STACK_PROXY_SCM_METHOD_OVERRIDE_HEADERS = [
  'x-http-method-override',
  'x-http-method',
  'x-method-override',
] as const;
/**
 * The largest GitHub GraphQL body the link carries with an SCM decision. The token service's
 * `kgh2` policy inspects that body, so the cap matches the one the managed forwarding path uses.
 */
export const AWS_STACK_PROXY_MAX_GRAPHQL_BODY_BYTES = MAX_GITHUB_LEGACY_GRAPHQL_BYTES;
/** Base64 turns three bytes into four characters, so the JSON wire form is bounded here. */
export const AWS_STACK_PROXY_MAX_GRAPHQL_BODY_BASE64_CHARS =
  Math.ceil(AWS_STACK_PROXY_MAX_GRAPHQL_BODY_BYTES / 3) * 4;
/** The largest raw commit object one signing request may carry. */
export const AWS_STACK_PROXY_MAX_GIT_SIGN_COMMIT_BYTES = 1_048_576;
/** Base64 turns three bytes into four characters, so the JSON wire form is bounded here. */
export const AWS_STACK_PROXY_MAX_GIT_SIGN_COMMIT_BASE64_CHARS =
  Math.ceil(AWS_STACK_PROXY_MAX_GIT_SIGN_COMMIT_BYTES / 3) * 4;
/** One SSHSIG armor for a commit object is far below this. */
export const AWS_STACK_PROXY_MAX_GIT_SIGN_SIGNATURE_CHARS = 16_384;

/** Whether a proxy at this protocol answers `git_sign`; older proxies fail closed. */
export function awsStackProxySupportsGitSigning(protocolVersion: number): boolean {
  return protocolVersion >= AWS_STACK_PROXY_GIT_SIGN_MIN_PROTOCOL_VERSION;
}

/** The one AWS stack identity contract shared by the proxy route, its DO, and its clients. */
export const awsStackProxyStackSchema = z
  .object({ region: awsRegionSchema, accountId: awsEc2AccountIdSchema })
  .strict();
export type AwsStackProxyStack = z.infer<typeof awsStackProxyStackSchema>;

/** The release-health route's wire payload, derived from the canonical stack identity. */
export const awsStackProxyReleaseHealthRequestSchema = z.object({
  installation: awsStackProxyInstallationIdSchema,
  account: awsStackProxyStackSchema.shape.accountId,
  region: awsStackProxyStackSchema.shape.region,
});
export type AwsStackProxyReleaseHealthRequest = z.infer<
  typeof awsStackProxyReleaseHealthRequestSchema
>;

/** The template gives the proxy instance role this name, so its STS identity is predictable. */
export function awsStackProxyRoleName(installationId: string): string {
  return `kilo-proxy-${awsStackProxyInstallationIdSchema.parse(installationId)}`;
}

const sandboxIdSchema = cloudAgentSandboxIdSchema;
const freshForMsSchema = z.number().int().positive().max(AWS_STACK_PROXY_FRESHNESS_MS);
const requestIdSchema = z.uuid();
const headerValueSchema = z
  .string()
  .max(16_384)
  .refine(value => !/[\r\n\0]/.test(value));
const headerNameSchema = z.string().regex(/^[a-z0-9-]{1,64}$/);
const secretKeySchema = networkSecretKeyNameSchema;

/** One sandbox instance's egress authority, selected by its primary private IPv4 address. */
export const awsStackProxyGrantSchema = z
  .object({
    address: z.ipv4(),
    instanceId: awsEc2InstanceIdSchema,
    sandboxId: sandboxIdSchema,
    allocationId: z.uuid(),
    allocationRef: z.string().min(1).max(512),
    allowlist: z.array(egressDomainSchema).max(256).optional(),
    audit: z.boolean(),
    interceptedHosts: z
      .array(egressDomainSchema)
      .max(32)
      .refine(hosts => hosts.every(host => STANDARD_SCM_HOSTS.includes(host))),
    /** The proxy terminates TLS for these hosts so it can replace network secret placeholders. */
    networkSecretHosts: z
      .array(egressDomainSchema)
      .max(NETWORK_SECRET_LIMITS.MAX_SECRETS * NETWORK_SECRET_LIMITS.MAX_HOSTS)
      .optional(),
    /** Set for an environment builder VM, so audit and SCM reach the build, not a session. */
    build: z.object({ environmentId: z.uuid(), buildId: z.uuid() }).strict().optional(),
  })
  .strict();
export type AwsStackProxyGrant = z.infer<typeof awsStackProxyGrantSchema>;

export const awsStackProxyProofSchema = z
  .object({
    nonce: z.string().regex(/^[A-Za-z0-9_-]{32,128}$/),
    date: z.string().regex(/^\d{8}T\d{6}Z$/),
    sessionToken: z.string().regex(/^[A-Za-z0-9+/=]{1,16384}$/),
    authorization: z.string().min(1).max(1024),
  })
  .strict();
export type AwsStackProxyProof = z.infer<typeof awsStackProxyProofSchema>;

export const awsStackProxyWorkerMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('challenge'), nonce: awsStackProxyProofSchema.shape.nonce }).strict(),
  /** First message after an accepted proof. It replaces every grant the proxy holds. */
  z
    .object({
      type: z.literal('snapshot'),
      grants: z.array(awsStackProxyGrantSchema).max(AWS_STACK_PROXY_MAX_GRANTS),
      freshForMs: freshForMsSchema,
    })
    .strict(),
  z.object({ type: z.literal('grant'), grant: awsStackProxyGrantSchema }).strict(),
  /** Names the allocation, so a late revoke cannot remove the next instance's grant on that IP. */
  z.object({ type: z.literal('revoke'), address: z.ipv4(), allocationId: z.uuid() }).strict(),
  z.object({ type: z.literal('renew'), freshForMs: freshForMsSchema }).strict(),
  z
    .object({ type: z.literal('audit_result'), id: requestIdSchema, accepted: z.boolean() })
    .strict(),
  /**
   * The Worker's decision for one SCM request. `forward` lists the headers that replace the
   * credential headers; the proxy then sends the request upstream itself. `deny` gives the status.
   */
  z
    .object({
      type: z.literal('scm_result'),
      id: requestIdSchema,
      result: z.discriminatedUnion('kind', [
        z
          .object({
            kind: z.literal('forward'),
            headers: z.array(z.tuple([headerNameSchema, headerValueSchema])).max(16),
          })
          .strict(),
        z.object({ kind: z.literal('deny'), status: z.number().int().min(400).max(599) }).strict(),
      ]),
    })
    .strict(),
  /**
   * The grant owner's decision for one network secret placeholder. `resolved` names the SSM
   * parameter version; the value never crosses the link.
   */
  z
    .object({
      type: z.literal('secret_result'),
      id: requestIdSchema,
      result: z.discriminatedUnion('kind', [
        z
          .object({
            kind: z.literal('resolved'),
            secret: networkSecretStoredPolicySchema
              .extend({ key: secretKeySchema, aws: awsNetworkSecretRefSchema })
              .strict(),
          })
          .strict(),
        z
          .object({
            kind: z.literal('denied'),
            key: secretKeySchema,
            reason: z.enum(['host_mismatch', 'location_denied', 'policy_denied']),
          })
          .strict(),
        z.object({ kind: z.literal('unknown') }).strict(),
        z.object({ kind: z.literal('unavailable'), retryable: z.boolean() }).strict(),
      ]),
    })
    .strict(),
  /** The SSHSIG armor for one admitted commit, or the status the sandbox shim reports. */
  z
    .object({
      type: z.literal('git_sign_result'),
      id: requestIdSchema,
      result: z.discriminatedUnion('kind', [
        z
          .object({
            kind: z.literal('signed'),
            signature: z.string().min(1).max(AWS_STACK_PROXY_MAX_GIT_SIGN_SIGNATURE_CHARS),
          })
          .strict(),
        z
          .object({
            kind: z.literal('deny'),
            status: z.union([
              z.literal(400),
              z.literal(401),
              z.literal(403),
              z.literal(429),
              z.literal(503),
            ]),
          })
          .strict(),
      ]),
    })
    .strict(),
]);
export type AwsStackProxyWorkerMessage = z.infer<typeof awsStackProxyWorkerMessageSchema>;

export const awsStackProxyMessageSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('proof'),
      protocolVersion: z
        .number()
        .int()
        .min(AWS_STACK_PROXY_MIN_PROTOCOL_VERSION)
        .max(AWS_STACK_PROXY_PROTOCOL_VERSION),
      proof: awsStackProxyProofSchema,
      proxyVersion: awsStackProxyVersionSchema.optional(),
      generation: z.uuid().optional(),
    })
    .strict(),
  z.object({ type: z.literal('heartbeat') }).strict(),
  /**
   * One interval of bounded egress failure counters. Distinct from the request/reply messages:
   * the Worker only logs it, and the proxy sends it only while a link is ready.
   */
  z
    .object({
      type: z.literal('egress_diagnostics'),
      diagnostics: awsStackProxyEgressDiagnosticsSchema,
    })
    .strict(),
  /**
   * Sent after every revoke, also when nothing matched, once the grant's connections have closed.
   * The Worker may reuse or terminate the address only after this, or after the link is stale.
   */
  z.object({ type: z.literal('revoked'), address: z.ipv4(), allocationId: z.uuid() }).strict(),
  z
    .object({
      type: z.literal('audit'),
      id: requestIdSchema,
      sandboxId: sandboxIdSchema,
      allocationId: z.uuid(),
      request: EgressAuditRequestSchema,
    })
    .strict(),
  /**
   * One intercepted SCM request. The credential headers and, for a GitHub GraphQL POST, the JSON
   * body the token service's `kgh2` policy inspects. No other body crosses the link.
   */
  z
    .object({
      type: z.literal('scm'),
      id: requestIdSchema,
      sandboxId: sandboxIdSchema,
      allocationId: z.uuid(),
      method: z.string().regex(/^[A-Z]{1,16}$/),
      url: z.url({ protocol: /^https$/ }).max(8192),
      headers: z
        .array(z.tuple([z.enum(AWS_STACK_PROXY_SCM_CREDENTIAL_HEADERS), headerValueSchema]))
        .max(2),
      /**
       * The GitHub GraphQL JSON body, base64-encoded, bounded to the policy cap. Absent for a
       * request whose policy reads no body, including one whose body exceeds the cap.
       */
      body: z
        .object({
          contentType: z
            .string()
            .min(1)
            .max(256)
            .refine(value => !/[\r\n\0]/.test(value)),
          base64: z.string().max(AWS_STACK_PROXY_MAX_GRAPHQL_BODY_BASE64_CHARS),
        })
        .strict()
        .optional(),
    })
    .strict(),
  /** One network secret placeholder in a request to a bound host. Only the alias and target go. */
  z
    .object({
      type: z.literal('secret'),
      id: requestIdSchema,
      sandboxId: sandboxIdSchema,
      allocationId: z.uuid(),
      credential: z.string().refine(isNetworkSecretAlias),
      method: z.string().regex(/^[A-Z]{1,16}$/),
      url: z.url({ protocol: /^https$/ }).max(8192),
    })
    .strict(),
  /**
   * One personal commit-signing request from a sandbox. It carries the sandbox's runtime handle
   * and the raw commit bytes; no key material crosses the link. The Worker answers with SSHSIG
   * armor or a fixed refusal status.
   */
  z
    .object({
      type: z.literal('git_sign'),
      id: requestIdSchema,
      sandboxId: sandboxIdSchema,
      allocationId: z.uuid(),
      handle: z
        .string()
        .min(1)
        .max(4096)
        .refine(value => !/[\r\n\0]/.test(value)),
      commit: z
        .object({
          base64: z.string().min(1).max(AWS_STACK_PROXY_MAX_GIT_SIGN_COMMIT_BASE64_CHARS),
        })
        .strict(),
    })
    .strict(),
]);
export type AwsStackProxyMessage = z.infer<typeof awsStackProxyMessageSchema>;
