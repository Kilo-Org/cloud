import {
  EGRESS_MODES,
  egressModeSchema,
  type EgressMode,
} from '@kilocode/session-ingest-contracts';
import { z } from 'zod';

export { EGRESS_MODES, egressModeSchema, type EgressMode };

/**
 * IPv4/IPv6 public-address classification shared with `@kilocode/app-shared`.
 * Re-exported from this existing subpath so Node-bundled egress consumers do
 * not pull the worker-utils root barrel into their artifacts.
 */
export { isIpAddress, isPrivateHostname, isPublicIp } from '@kilocode/app-shared/utils';

export function isCanonicalEgressHostname(value: string): boolean {
  if (value.length > 253) return false;
  const labels = value.split('.');
  if (
    labels.length < 2 ||
    labels.some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
  ) {
    return false;
  }
  try {
    const hostname = new URL(`https://${value}`).hostname;
    return hostname === value && !/^\d+\.\d+\.\d+\.\d+$/.test(hostname);
  } catch {
    return false;
  }
}

export const egressDomainSchema = z
  .string()
  .max(254)
  .regex(/^[A-Za-z0-9.-]+$/)
  .transform(value => value.toLowerCase().replace(/\.$/, ''))
  .refine(
    isCanonicalEgressHostname,
    'Expected an exact ASCII DNS hostname, not a URL, wildcard, or IP address'
  );

export const egressAllowlistSchema = z
  .array(egressDomainSchema)
  .max(100)
  .transform(domains => [...new Set(domains)].sort());

export const egressPolicySchema = z
  .object({
    egressMode: egressModeSchema
      .optional()
      .describe(
        'Defaults to unrestricted when omitted. The allowlist mode permits the Kilo/Git baseline plus optional egressAllowlist domains.'
      ),
    egressAllowlist: egressAllowlistSchema
      .optional()
      .describe('Additional exact DNS hostnames; requires explicit allowlist mode.'),
    egressAudit: z.boolean().optional().describe('Opt in to egress auditing in any egress mode.'),
  })
  .refine(data => data.egressAllowlist === undefined || data.egressMode === 'allowlist', {
    message: 'egressAllowlist requires egressMode to be allowlist',
    path: ['egressAllowlist'],
  });

/** The shared egress check: http or https, the default port, no userinfo, an exact listed host. */
export function isAllowedEgressUrl(url: URL, allowlist: readonly string[]): boolean {
  if (
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    url.port !== '' ||
    url.username !== '' ||
    url.password !== ''
  ) {
    return false;
  }
  const hostname = egressDomainSchema.safeParse(url.hostname);
  return hostname.success && allowlist.includes(hostname.data);
}
