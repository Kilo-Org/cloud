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

/**
 * Reasons that mean a configured credential itself failed — it could not be
 * decrypted, its upstream rejected it, or its token refresh failed — as
 * opposed to owner or request configuration keeping it from serving.
 */
const CREDENTIAL_FAILURE_REASONS = new Set([
  'unreadable-credential',
  'unusable-credential',
  'refresh-failed',
  'reconnect',
]);

/**
 * Logs that a configured BYOK credential failed on a request whose owner
 * does not allow Kilo credits instead. Callers invoke this only on the
 * fail-closed decision (fallback off, which auto models never take), so in
 * healthy traffic it never fires: a working key produces no such reason,
 * and configuration-shaped reasons are filtered out above. Only the route
 * and reason are logged — no account or credential material.
 */
export function logByokCredentialFailure(
  reasons: readonly { route: string; reason: string }[]
): void {
  const failure = reasons.find(
    reason => reason.route !== 'claude-billing' && CREDENTIAL_FAILURE_REASONS.has(reason.reason)
  );
  if (failure === undefined) return;
  console.warn(
    JSON.stringify({
      event: 'gateway_byok_credential_failed',
      route: failure.route,
      reason: failure.reason,
    })
  );
}
