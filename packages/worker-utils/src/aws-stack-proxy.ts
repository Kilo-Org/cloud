import { z } from 'zod';
import { awsEc2InstanceIdSchema } from './aws-ec2';
import { egressDomainSchema } from './egress-allowlist';
import { EgressAuditRequestSchema } from './egress-audit';
import {
  awsNetworkSecretRefSchema,
  NETWORK_SECRET_LIMITS,
  networkSecretStoredPolicySchema,
} from './network-secrets';
import { MAX_GITHUB_LEGACY_GRAPHQL_BYTES, STANDARD_SCM_HOSTS } from './scm-capability-contract';

/**
 * Link between the per-stack egress proxy and the Worker. The proxy opens one WebSocket, proves its
 * instance role, then mirrors the Worker's grants. The Worker owns the address-to-allocation map
 * and sends changes in order on that one socket, so the proxy applies them as a replica.
 */
export const AWS_STACK_PROXY_MIN_PROTOCOL_VERSION = 1;
export const AWS_STACK_PROXY_PROTOCOL_VERSION = 2;
export const awsStackProxyVersionSchema = z.string().regex(/^[A-Za-z0-9._-]{1,64}$/);
/** The proxy sends a heartbeat at this interval; each reply renews the grants. */
export const AWS_STACK_PROXY_HEARTBEAT_MS = 10_000;
/** A proxy without a renewal for this long drops every grant, so a lost link fails closed. */
export const AWS_STACK_PROXY_FRESHNESS_MS = 30_000;
/** One sandbox subnet holds at most this many instances. */
export const AWS_STACK_PROXY_MAX_GRANTS = 256;
export const AWS_STACK_PROXY_NONCE_HEADER = 'x-kilo-proxy-nonce';
/** Sandbox VMs reach the proxy's plain HTTP endpoints (`/ca.pem`, `/launch`, `/stopped`) on this port. */
export const AWS_STACK_PROXY_VM_PORT = 3129;
/** Request headers that can carry a managed SCM credential alias. Only these go to the Worker. */
export const AWS_STACK_PROXY_SCM_CREDENTIAL_HEADERS = ['authorization', 'private-token'] as const;
/**
 * The largest GitHub GraphQL body the link carries with an SCM decision. The token service's
 * `kgh2` policy inspects that body, so the cap matches the one the managed forwarding path uses.
 */
export const AWS_STACK_PROXY_MAX_GRAPHQL_BODY_BYTES = MAX_GITHUB_LEGACY_GRAPHQL_BYTES;
/** Base64 turns three bytes into four characters, so the JSON wire form is bounded here. */
export const AWS_STACK_PROXY_MAX_GRAPHQL_BODY_BASE64_CHARS =
  Math.ceil(AWS_STACK_PROXY_MAX_GRAPHQL_BODY_BYTES / 3) * 4;

export const awsStackProxyInstallationIdSchema = z.uuid();

/** The template gives the proxy instance role this name, so its STS identity is predictable. */
export function awsStackProxyRoleName(installationId: string): string {
  return `kilo-proxy-${awsStackProxyInstallationIdSchema.parse(installationId)}`;
}

const sandboxIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,256}$/);
const freshForMsSchema = z.number().int().positive().max(AWS_STACK_PROXY_FRESHNESS_MS);
const requestIdSchema = z.uuid();
const headerValueSchema = z
  .string()
  .max(16_384)
  .refine(value => !/[\r\n\0]/.test(value));
const headerNameSchema = z.string().regex(/^[a-z0-9-]{1,64}$/);
const secretKeySchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/);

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
      credential: z.string().regex(/^kcp\d+\.[A-Za-z0-9_-]{1,256}\.secret\.[0-9a-f]{64}$/),
      method: z.string().regex(/^[A-Z]{1,16}$/),
      url: z.url({ protocol: /^https$/ }).max(8192),
    })
    .strict(),
]);
export type AwsStackProxyMessage = z.infer<typeof awsStackProxyMessageSchema>;
