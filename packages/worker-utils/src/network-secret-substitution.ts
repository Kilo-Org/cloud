import { Buffer } from 'node:buffer';
import { z } from 'zod';
import {
  isNetworkSecretAllowedTarget,
  NETWORK_SECRET_LIMITS,
  networkSecretKeyNameSchema,
  networkSecretPolicySchema,
} from './network-secrets';
import { CAPABILITY_FAMILY_PATTERN_SOURCE } from './scm-capability-contract';

const keySchema = networkSecretKeyNameSchema;

export const resolvedNetworkSecretSchema = networkSecretPolicySchema.extend({
  type: z.literal('network'),
  key: keySchema,
  value: z
    .string()
    .min(1)
    .max(8192)
    .refine(value => !/[\r\n\0]/.test(value)),
});
export type ResolvedNetworkSecret = z.infer<typeof resolvedNetworkSecretSchema>;

export const networkSecretDenialSchema = z.object({
  type: z.literal('network-denied'),
  key: keySchema,
  reason: z.enum(['host_mismatch', 'location_denied', 'policy_denied']),
});

export const networkSecretResolutionSchema = z.discriminatedUnion('type', [
  resolvedNetworkSecretSchema,
  networkSecretDenialSchema,
]);
export type NetworkSecretResolution = z.infer<typeof networkSecretResolutionSchema>;

export type NetworkSecretAudit = {
  credentialKey?: string;
  credentialDecision:
    | 'substituted'
    | 'denied_host_mismatch'
    | 'denied_unknown'
    | 'denied_location'
    | 'denied_policy'
    | 'unavailable';
};
export type NetworkSecretRouting =
  | { type: 'unmanaged' }
  | { type: 'rewritten'; request: Request; audit: NetworkSecretAudit[] }
  | { type: 'denied'; response: Response; audit: NetworkSecretAudit[] };

/**
 * The owner of the placeholder format says what an alias is. `build` marks a builder-scoped alias,
 * which gets its own refusal when it is presented outside its build.
 */
export type NetworkSecretAliasKind = 'runtime' | 'build';

export type NetworkSecretSubstitution = {
  classify(alias: string): NetworkSecretAliasKind | null;
  /**
   * Resolves one presented alias for this request. `null` means the alias is unknown here.
   * A throw means the resolver could not decide; a `retryable` property says whether to retry.
   */
  resolve(alias: string): Promise<unknown>;
};

const secretFamily = /kcp\d+\.[A-Za-z0-9_-]*\.secret\.[A-Za-z0-9._-]*/g;
const exactSecretAlias = /^kcp\d+\.[A-Za-z0-9_-]+\.secret\.[0-9a-f]{64}$/;
const exactSecretToken =
  /(?<![A-Za-z0-9._-])kcp\d+\.[A-Za-z0-9_-]+\.secret\.[0-9a-f]{64}(?![A-Za-z0-9._-])/g;
const capabilityFamily = new RegExp(CAPABILITY_FAMILY_PATTERN_SOURCE);
const controlCredentialPurpose = /kcp\d+\.[A-Za-z0-9_-]+\.([A-Za-z0-9_-]+)\./g;

function carriesManagedCredential(value: string): boolean {
  return (
    capabilityFamily.test(value) ||
    [...value.matchAll(controlCredentialPurpose)].some(match => match[1] !== 'secret')
  );
}

/** Anything shaped like a secret placeholder, valid or not. */
export function networkSecretAliases(value: string): string[] {
  return [...value.matchAll(secretFamily)].map(match => match[0]);
}

/** One well-formed placeholder. Only its issuer can say whether it names a secret. */
export function isNetworkSecretAlias(value: string): boolean {
  return exactSecretAlias.test(value);
}

function exactTokens(value: string): string[] {
  return [...value.matchAll(exactSecretToken)].map(match => match[0]);
}

function basicCredential(value: string): { username: string; password: string } | null {
  const encoded = /^Basic[ \t]+([A-Za-z0-9+/]+={0,2})$/i.exec(value)?.[1];
  if (!encoded) return null;
  const decoded = Buffer.from(encoded, 'base64');
  if (decoded.toString('base64') !== encoded) return null;
  const text = decoded.toString('utf8');
  const colon = text.indexOf(':');
  return colon === -1 ? null : { username: text.slice(0, colon), password: text.slice(colon + 1) };
}

function decodedUrl(url: string): string {
  try {
    return decodeURIComponent(url);
  } catch {
    return url;
  }
}

/**
 * Replaces secret placeholders in one request's headers or Basic password. Every egress path that
 * substitutes network secrets calls this, so the location, host and failure rules have one owner.
 */
export async function substituteNetworkSecrets(
  request: Request,
  deps: NetworkSecretSubstitution
): Promise<NetworkSecretRouting> {
  const url = new URL(request.url);
  const safeHost = /kcp\d+\./.test(url.hostname) ? '[redacted]' : url.hostname;
  const headers = [...request.headers];
  const basic = basicCredential(request.headers.get('authorization') ?? '');
  const headerText = headers.map(([, value]) => value).join(' ');
  const unsupported = `${decodedUrl(request.url)} ${basic?.username ?? ''} ${request.headers.get('host') ?? ''}`;
  const locations = `${headerText} ${basic?.password ?? ''} ${unsupported}`;
  const presented = [...new Set(networkSecretAliases(locations))];
  if (presented.length === 0) return { type: 'unmanaged' };
  const deny = (
    reason: 'host_mismatch' | 'unknown' | 'location_denied' | 'policy_denied',
    key?: string
  ): Extract<NetworkSecretRouting, { type: 'denied' }> => ({
    type: 'denied',
    response: Response.json(
      {
        error: `network_secret_${reason}`,
        ...(key ? { key } : {}),
        host: safeHost,
      },
      { status: 403 }
    ),
    audit: [
      {
        ...(key ? { credentialKey: key } : {}),
        credentialDecision:
          reason === 'location_denied'
            ? 'denied_location'
            : reason === 'policy_denied'
              ? 'denied_policy'
              : `denied_${reason}`,
      },
    ],
  });
  if (
    presented.length > NETWORK_SECRET_LIMITS.MAX_SECRETS ||
    carriesManagedCredential(locations) ||
    networkSecretAliases(unsupported).length > 0
  )
    return deny('location_denied');
  const tokens = new Set([
    ...headers.flatMap(([, value]) => exactTokens(value)),
    ...exactTokens(basic?.password ?? ''),
  ]);
  const aliasKinds = new Map<string, NetworkSecretAliasKind>();
  for (const alias of presented) {
    const kind = deps.classify(alias);
    if (kind === null) return deny('unknown');
    aliasKinds.set(alias, kind);
  }
  if (presented.some(alias => !tokens.has(alias))) return deny('location_denied');
  const resolutionOutcomes = await Promise.all(
    presented.map(async alias => {
      try {
        return { alias, ok: true as const, result: await deps.resolve(alias) };
      } catch (error) {
        return { alias, ok: false as const, error };
      }
    })
  );
  const resolved = new Map<string, ResolvedNetworkSecret>();
  const unavailable = (error: unknown): NetworkSecretRouting => ({
    type: 'denied',
    response: Response.json(
      {
        error: 'network_secret_unavailable',
        retryable: error instanceof Error && Reflect.get(error, 'retryable') === true,
        host: safeHost,
      },
      { status: 503 }
    ),
    audit: [{ credentialDecision: 'unavailable' }],
  });
  for (const outcome of resolutionOutcomes) {
    const { alias } = outcome;
    if (!outcome.ok) return unavailable(outcome.error);
    const result = outcome.result;
    const parsed = networkSecretResolutionSchema.safeParse(result);
    if (!parsed.success) {
      if (result !== null) return unavailable(undefined);
      if (aliasKinds.get(alias) === 'build') {
        return {
          ...deny('unknown'),
          response: Response.json(
            {
              error: 'network_secret_build_scope_denied',
              host: safeHost,
              message:
                'This build placeholder is not valid here. Reference the network-secret environment variable at runtime.',
            },
            { status: 403 }
          ),
        };
      }
      return deny('unknown');
    }
    const secret = parsed.data;
    if (secret.type === 'network-denied') return deny(secret.reason, secret.key);
    if (!isNetworkSecretAllowedTarget(url, secret.allowedHosts))
      return deny('host_mismatch', secret.key);
    if (!secret.locations.includes('header')) return deny('location_denied', secret.key);
    resolved.set(alias, secret);
  }
  const replace = (value: string) =>
    value.replace(exactSecretToken, alias => resolved.get(alias)?.value ?? alias);
  try {
    const rewritten = new Headers(request.headers);
    for (const [name, value] of headers) rewritten.set(name, replace(value));
    if (basic && networkSecretAliases(basic.password).length > 0)
      rewritten.set(
        'authorization',
        `Basic ${Buffer.from(`${basic.username}:${replace(basic.password)}`).toString('base64')}`
      );
    rewritten.set('host', url.host);
    return {
      type: 'rewritten',
      request: new Request(request, { headers: rewritten, redirect: 'manual' }),
      audit: [...resolved.values()].map(secret => ({
        credentialKey: secret.key,
        credentialDecision: 'substituted',
      })),
    };
  } catch {
    return deny('location_denied');
  }
}
