import type { User } from '@kilocode/db/schema';
import type { OrganizationSettings } from '@kilocode/db/schema-types';

/**
 * The "fall back to Kilo credits when BYOK cannot serve a request" setting.
 *
 * It belongs to whoever owns the BYOK configuration the request uses: the organization for an
 * organization request (`organizations.settings.byok_kilo_credits_fallback`, changed by owners
 * and admins), the user for a personal request (`kilocode_users.byok_kilo_credits_fallback`).
 *
 * An unset organization value means off. For when the setting applies, see
 * packages/web-shared/AGENTS.md, “BYOK fallback to Kilo credits”.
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
