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

/**
 * Encode one organization id as a URL path segment. Empty and dot-only ids are
 * refused because they would address the collection root or another API path.
 */
function organizationPathSegment(organizationId: string): string {
  if (organizationId.length === 0 || organizationId === '.' || organizationId === '..') {
    throw new Error('Invalid organization id');
  }
  return encodeURIComponent(organizationId);
}

/** Path of the organization model list endpoint for `audience`. */
export function organizationModelsPath(
  organizationId: string,
  audience: OrganizationModelAudience
): string {
  const path = `/api/organizations/${organizationPathSegment(organizationId)}/models`;
  return audience === 'member' ? path : `${path}?audience=${audience}`;
}
