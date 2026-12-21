import type { User } from '@kilocode/db/schema';
import type { OrganizationSettings } from '@kilocode/db/schema-types';

/**
 * The "fall back to Kilo credits when BYOK cannot serve a request" setting.
 *
 * It belongs to whoever owns the BYOK configuration the request uses: the organization for an
 * organization request (`organizations.settings.byok_kilo_credits_fallback`, changed by owners
 * and admins), the user for a personal request (`kilocode_users.byok_kilo_credits_fallback`).
 *
 * A request counts as a BYOK request, and the setting applies, only when one of the owner's
 * enabled BYOK routes was configured for it and could not serve it: a key for the model's provider
 * or gateway that is unreadable or unusable, or whose upstream failed; a ChatGPT connection or
 * Claude billing link that exists for the request but cannot serve it. A request with no such
 * route (no key for the model, every key and connection for it turned off, no Claude link) is an
 * ordinary Kilo-credits request and is unaffected. See `get-provider.ts` for the exact cases.
 *
 * Off, such a request fails with an error that names the BYOK route and why it could not serve.
 * On, it continues on Kilo's own route, paid with Kilo credits under the normal balance checks.
 * Failover between the owner's own BYOK routes happens either way. An organization that never
 * stored a value is off.
 */
export type ByokKiloCreditsFallbackOwner =
  | {
      kind: 'organization';
      settings: Pick<OrganizationSettings, 'byok_kilo_credits_fallback'> | undefined;
    }
  | { kind: 'user'; user: Pick<User, 'byok_kilo_credits_fallback'> };

export function resolveByokKiloCreditsFallback(owner: ByokKiloCreditsFallbackOwner): boolean {
  if (owner.kind === 'user') return owner.user.byok_kilo_credits_fallback;
  return owner.settings?.byok_kilo_credits_fallback ?? false;
}
