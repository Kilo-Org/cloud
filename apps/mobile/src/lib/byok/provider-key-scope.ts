import {
  canManageOrganization,
  canManageOrganizationBilling,
  type OrganizationRole,
} from '@kilocode/app-shared/organizations';
import { type Href } from 'expo-router';
import { z } from 'zod';

/** The value form's route: the provider, the key it replaces, and the organization. */
export const providerKeyNewParams = z.object({
  provider: z.string().min(1),
  id: z.uuid().optional(),
  org: z.uuid().optional(),
});

/**
 * Whose provider keys a screen shows: the caller's own, or one organization's.
 *
 * The byok router takes the same two shapes — no `organizationId` means the
 * caller's own keys, one means that organization's — so this scope is the one
 * value that selects both the query and the mutation input.
 */
export type ProviderKeyScope =
  | { readonly kind: 'personal' }
  | { readonly kind: 'organization'; readonly organizationId: string };

const PROVIDER_KEYS_PATH = '/(app)/(tabs)/(3_profile)/provider-keys';
const PROVIDER_KEY_ADD_PATH = '/(app)/(tabs)/(3_profile)/provider-key-add';
const PROVIDER_KEY_NEW_PATH = '/(app)/(tabs)/(3_profile)/provider-key-new';

/** The scope a route's `org` parameter selects. */
export function providerKeyScope(organizationId: string | undefined): ProviderKeyScope {
  return organizationId ? { kind: 'organization', organizationId } : { kind: 'personal' };
}

/** The byok procedures' input for this scope. */
export function providerKeyScopeInput(scope: ProviderKeyScope): { organizationId?: string } {
  return scope.kind === 'organization' ? { organizationId: scope.organizationId } : {};
}

export type ProviderKeyPermissions = Readonly<{
  /**
   * Adding, replacing, toggling, testing and deleting an organization key all
   * take `ORGANIZATION_BILLING_ROLES` on the server; a personal key is always
   * the caller's own.
   */
  canEdit: boolean;
  /**
   * Reordering takes `ORGANIZATION_MANAGE_ROLES` on the server, so a billing
   * manager can edit organization keys without being offered priority controls.
   */
  canReorder: boolean;
}>;

/**
 * Whether this role may change the scope's keys, mirroring the byok router's
 * write rule. Reading is not decided here: the list itself answers membership,
 * and the organization boundary owns a list that failed to load.
 */
export function providerKeyPermissions(
  scope: ProviderKeyScope,
  role: OrganizationRole | undefined
): ProviderKeyPermissions {
  if (scope.kind === 'personal') {
    return { canEdit: true, canReorder: true };
  }
  return {
    canEdit: canManageOrganizationBilling(role),
    canReorder: canManageOrganization(role),
  };
}

/**
 * Whether this role may change an organization's fall-back-to-Kilo-credits
 * setting. The server admits only `ORGANIZATION_MANAGE_ROLES`, so billing
 * managers and members read the setting without being offered the switch.
 */
export function canEditKiloCreditsFallback(role: OrganizationRole | undefined): boolean {
  return canManageOrganization(role);
}

/** The rows-and-definitions screen for this scope. */
export function providerKeysHref(scope: ProviderKeyScope): Href {
  return scope.kind === 'organization'
    ? { pathname: PROVIDER_KEYS_PATH, params: { org: scope.organizationId } }
    : PROVIDER_KEYS_PATH;
}

/** The provider picker for a new key in this scope. */
export function providerKeyAddHref(scope: ProviderKeyScope): Href {
  return scope.kind === 'organization'
    ? { pathname: PROVIDER_KEY_ADD_PATH, params: { org: scope.organizationId } }
    : PROVIDER_KEY_ADD_PATH;
}

/**
 * The value form for one provider. `keyId` opens the form to replace an
 * existing key's credential, which the server never returns, so the form starts
 * empty and the reader enters a new value.
 */
export function providerKeyNewHref(
  scope: ProviderKeyScope,
  providerId: string,
  keyId?: string
): Href {
  const params = {
    provider: providerId,
    ...(keyId === undefined ? {} : { id: keyId }),
    ...(scope.kind === 'organization' ? { org: scope.organizationId } : {}),
  };
  return { pathname: PROVIDER_KEY_NEW_PATH, params };
}
