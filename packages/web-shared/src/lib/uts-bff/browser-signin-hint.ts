import { WorkosConnectionIdSchema } from '@kilocode/uts-contracts';
import * as z from 'zod';

/**
 * The SSO routing hint: where the browser asked to sign in (`sso=true` / `domain=` on the sign-in
 * page) and what the UTS sign-in page should show first. It is routing context only. It never
 * grants a session, changes the issuer, audience, organization or callback, or authorizes an
 * account; every boundary that carries it re-validates it.
 */
export type SignInRoutingHint = {
  sso: boolean;
  /** A lower-case DNS domain, or null when the hint named none (or named an invalid one). */
  domain: string | null;
};

const DOMAIN_PATTERN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/** A lower-case DNS domain, or null. Bad input is dropped, never forwarded or thrown. */
export function normalizeSignInDomain(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const domain = value.trim().toLowerCase().replace(/^@+/, '').replace(/\.+$/, '');
  return DOMAIN_PATTERN.test(domain) ? domain : null;
}

const QuerySchema = z.object({
  sso: z.literal('true').optional(),
  domain: z.string().max(320).optional(),
});

/**
 * A WorkOS connection id (`conn_…`) an IdP-initiated sign-in named, or null. Bad input is dropped,
 * never forwarded or thrown; the issuer checks whether its synced SSO authority serves it.
 */
export function normalizeConnectionId(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const parsed = WorkosConnectionIdSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/**
 * The validated hint of a sign-in page query, or null when there is none. Callers pass one value
 * per name (`single` answers undefined for a repeated parameter), so a duplicated or malformed
 * hint is dropped rather than forwarded.
 */
export function signInRoutingHint(query: {
  sso?: string;
  domain?: string;
}): SignInRoutingHint | null {
  const parsed = QuerySchema.safeParse(query);
  if (!parsed.success) return null;
  const domain = normalizeSignInDomain(parsed.data.domain);
  if (parsed.data.sso === undefined && domain === null) return null;
  return { sso: parsed.data.sso === 'true' || domain !== null, domain };
}

/** The validated hint of a page's search params; a repeated name is dropped. */
export function signInRoutingHintFromSearch(
  search: Readonly<Record<string, string | string[] | undefined>>
): SignInRoutingHint | null {
  const one = (value: string | string[] | undefined) =>
    typeof value === 'string' ? value : undefined;
  return signInRoutingHint({ sso: one(search.sso), domain: one(search.domain) });
}
