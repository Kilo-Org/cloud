/** The base URLs of a private provider definition, which its saved credentials are sent to. */
type PrivateProviderBaseUrls = {
  base_url: string;
  models: ReadonlyArray<{ base_url?: string | null }>;
};

/** The origin of a private provider base URL; null when it is not a URL. */
export function getPrivateProviderOrigin(baseUrl: string): string | null {
  try {
    const { origin } = new URL(baseUrl.trim());
    return origin === 'null' ? null : origin;
  } catch {
    return null;
  }
}

/**
 * Whether sending credentials stored for `storedBaseUrl` to `baseUrl` would reach another host.
 * An unparseable URL counts as another host.
 */
export function privateProviderOriginChanged(storedBaseUrl: string, baseUrl: string): boolean {
  const stored = getPrivateProviderOrigin(storedBaseUrl);
  return stored === null || stored !== getPrivateProviderOrigin(baseUrl);
}

/** Every base URL of `definition`: the private provider's own, then each model's. */
export function getPrivateProviderBaseUrls(definition: PrivateProviderBaseUrls): string[] {
  return [
    ...new Set(
      [definition.base_url, ...definition.models.map(model => model.base_url)].flatMap(url =>
        url?.trim() ? [url.trim()] : []
      )
    ),
  ];
}

/** The origins the saved credentials of `definition` may be sent to; unparseable URLs add none. */
export function getPrivateProviderOrigins(definition: PrivateProviderBaseUrls): Set<string> {
  return new Set(
    getPrivateProviderBaseUrls(definition).flatMap(url => getPrivateProviderOrigin(url) ?? [])
  );
}

/**
 * Whether `baseUrl` would send credentials saved for `stored` to a host none of its base URLs is
 * on. An unparseable URL counts as another host.
 */
export function isOutsidePrivateProviderOrigins(
  stored: PrivateProviderBaseUrls,
  baseUrl: string
): boolean {
  const origin = getPrivateProviderOrigin(baseUrl);
  return origin === null || !getPrivateProviderOrigins(stored).has(origin);
}

/**
 * The base URLs of `definition` that would send credentials saved for `stored` to another host,
 * so that keeping the saved credentials needs them entered again.
 */
export function findPrivateProviderOriginChanges(
  stored: PrivateProviderBaseUrls,
  definition: PrivateProviderBaseUrls
): string[] {
  return getPrivateProviderBaseUrls(definition).filter(url =>
    isOutsidePrivateProviderOrigins(stored, url)
  );
}
