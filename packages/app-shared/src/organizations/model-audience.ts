/**
 * Who runs the models an organization model list is offered for.
 *
 * - `member`: the viewing member runs them, as in a new cloud agent session.
 * - `shared_services`: a platform service runs them for the organization, as
 *   for code review, webhook triggers and the Discord
 *   bot. Such a run cannot use a member's own ChatGPT connection, so the list
 *   marks a model BYOK-available only for an organization BYOK key or the
 *   organization's shared-services ChatGPT connection.
 */
export const ORGANIZATION_MODEL_AUDIENCES = ['member', 'shared_services'] as const;
export type OrganizationModelAudience = (typeof ORGANIZATION_MODEL_AUDIENCES)[number];

/** Replaces unpaired UTF-16 surrogates so `encodeURIComponent` cannot throw `URIError`. */
function toWellFormed(value: string): string {
  return value.replaceAll(/[\uD800-\uDBFF][\uDC00-\uDFFF]|[\uD800-\uDFFF]/g, match =>
    match.length === 1 ? '\uFFFD' : match
  );
}

/**
 * Percent-encodes an organization id as one URL path segment. Empty ids and
 * dot-segments are rejected because URL normalization would collapse them and
 * resolve a literal `.` or `..` (or its `%2e` form) as a relative directory
 * reference.
 */
export function encodeOrganizationPathSegment(organizationId: string): string {
  if (organizationId.length === 0 || organizationId === '.' || organizationId === '..') {
    throw new Error('Organization id must be one non-empty, non-dot URL path segment');
  }
  return encodeURIComponent(toWellFormed(organizationId))
    .replaceAll('!', '%21')
    .replaceAll("'", '%27')
    .replaceAll('(', '%28')
    .replaceAll(')', '%29')
    .replaceAll('*', '%2A');
}

/** Path of the organization model list endpoint for `audience`. */
export function organizationModelsPath(
  organizationId: string,
  audience: OrganizationModelAudience
): string {
  const path = `/api/organizations/${encodeOrganizationPathSegment(organizationId)}/models`;
  return audience === 'member' ? path : `${path}?audience=${audience}`;
}
