/** OpenRouter endpoint slugs keep their variant, region and tier suffixes; provider slugs do not. */
export function normalizeOpenRouterEndpointSlug(slug: string): string {
  return slug.trim().toLowerCase();
}

export function isOpenRouterSpecificEndpointSlug(slug: string): boolean {
  return normalizeOpenRouterEndpointSlug(slug).includes('/');
}

const openRouterTierSlugSuffixes = new Set([
  'fast',
  'flex',
  'highspeed',
  'prime',
  'priority',
  'turbo',
  'ultrafast',
]);

export function canonicalOpenRouterEndpointSlug(slug: string): string {
  const segments = normalizeOpenRouterEndpointSlug(slug).split('/');
  const lastSegment = segments.at(-1);
  if (lastSegment === 'fast') segments[segments.length - 1] = 'priority';
  return segments.join('/');
}

/**
 * Whether a requested OpenRouter endpoint slug can name a concrete endpoint tag. Variant and region
 * prefixes match their more specific endpoints, but dropping the tier never matches a tier endpoint.
 * Base-provider slugs keep their existing broad matching behavior here; OpenRouter remains the
 * arbiter of the tier endpoints it includes in the default routing pool.
 */
export function openRouterEndpointSlugMatches(requestedSlug: string, endpointTag: string): boolean {
  const requested = normalizeOpenRouterEndpointSlug(requestedSlug);
  const endpoint = normalizeOpenRouterEndpointSlug(endpointTag);
  if (canonicalOpenRouterEndpointSlug(requested) === canonicalOpenRouterEndpointSlug(endpoint)) {
    return true;
  }
  if (!endpoint.startsWith(`${requested}/`)) return false;
  if (!requested.includes('/')) return true;

  const endpointSegments = endpoint.split('/');
  const requestedSegmentCount = requested.split('/').length;
  const unmatchedSuffix = endpointSegments.slice(requestedSegmentCount).at(-1);
  return !unmatchedSuffix || !openRouterTierSlugSuffixes.has(unmatchedSuffix);
}
