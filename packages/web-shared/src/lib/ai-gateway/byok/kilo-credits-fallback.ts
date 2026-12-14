import type { User } from '@kilocode/db/schema';
import type { OrganizationSettings } from '@kilocode/db/schema-types';

/**
 * The "fall back to Kilo credits when BYOK cannot serve a request" setting.
 *
 * It belongs to whoever owns the BYOK configuration the request uses: the organization for an
 * organization request (`organizations.settings.byok_kilo_credits_fallback`, changed by owners
 * and admins), the user for a personal request (`kilocode_users.byok_kilo_credits_fallback`).
 *
 * The setting applies when an enabled, policy-allowed route (key, ChatGPT connection or Claude
 * link) cannot serve the request, including an unsupported API. If a catalog outage prevents
 * ruling out a configured route, try known owner routes first and treat switching to Kilo as
 * fallback. Disabled routes and confirmed catalog misses do not count. See `get-provider.ts`.
 *
 * Off, such a request fails with an error that names the BYOK route and why it could not serve.
 * On, it continues on Kilo's own route, paid with Kilo credits under the normal balance checks.
 * Failover between the owner's own BYOK routes happens either way. Auto models always allow
 * fallback. An organization that never stored a value is off.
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
