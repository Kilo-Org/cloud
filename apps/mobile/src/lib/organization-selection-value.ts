/**
 * The single decoder for the organization-selection tri-state stored under
 * `ORGANIZATION_STORAGE_KEY`. A plain value is an organization id, the reserved
 * sentinel is an explicit Personal choice, and absence (with no legacy marker)
 * is unset. Every reader — React context, background task, widget, widget
 * action — decodes through here so the Personal sentinel is never mistaken for
 * an organization id.
 *
 * The legacy `ORGANIZATION_PERSONAL_STORAGE_KEY` marker is honored only when
 * the canonical key holds nothing, so installations that stored their choice
 * before consolidation keep it until the next write or clear removes the
 * legacy key.
 */
export const PERSONAL_ORGANIZATION_SELECTION_MARKER = 'personal';

export type StoredOrganizationSelection =
  | { readonly kind: 'organization'; readonly organizationId: string }
  | { readonly kind: 'personal' }
  | { readonly kind: 'unset' };

export function decodeOrganizationSelection(
  stored: string | null | undefined,
  legacyPersonalMarker?: string | null
): StoredOrganizationSelection {
  if (stored === PERSONAL_ORGANIZATION_SELECTION_MARKER) {
    return { kind: 'personal' };
  }
  if (stored) {
    return { kind: 'organization', organizationId: stored };
  }
  if (legacyPersonalMarker === PERSONAL_ORGANIZATION_SELECTION_MARKER) {
    return { kind: 'personal' };
  }
  return { kind: 'unset' };
}

/**
 * The organization id a stored canonical value names, or null for Personal and
 * unset. Background readers that only need the scope use this so the sentinel
 * never leaks into a tRPC scope.
 */
export function organizationIdFromStoredSelection(
  stored: string | null | undefined
): string | null {
  const selection = decodeOrganizationSelection(stored);
  return selection.kind === 'organization' ? selection.organizationId : null;
}
