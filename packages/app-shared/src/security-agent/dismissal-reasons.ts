import * as z from 'zod';

/**
 * The five GitHub dismissal reasons the Security Agent stores on findings and
 * audit events, in the order GitHub accepts them. Every reader, writer, schema,
 * and picker in the repository derives from this list.
 */
export const SECURITY_DISMISSAL_REASONS = [
  'fix_started',
  'no_bandwidth',
  'tolerable_risk',
  'inaccurate',
  'not_used',
] as const;

export type SecurityDismissalReason = (typeof SECURITY_DISMISSAL_REASONS)[number];

export const SecurityDismissalReasonSchema = z.enum(SECURITY_DISMISSAL_REASONS);

/** Narrows an untrusted stored or posted value to a known dismissal reason. */
export function isSecurityDismissalReason(value: string): value is SecurityDismissalReason {
  return (SECURITY_DISMISSAL_REASONS as readonly string[]).includes(value);
}
