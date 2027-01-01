const trimTrailingSlash = (value: string): string => value.replace(/\/+$/, '');

/**
 * Resolves a Vite env URL override with the extension's shared precedence:
 * non-blank override trimmed and stripped of trailing slashes, then the local
 * serve fallback when COMMAND is serve, then the production fallback.
 */
export const resolveConfiguredUrl = (
  configuredUrl: string | undefined,
  localFallback: string,
  productionFallback: string
): string => {
  if (configuredUrl !== undefined && configuredUrl.trim().length > 0) {
    return trimTrailingSlash(configuredUrl.trim());
  }

  if (import.meta.env.COMMAND === 'serve') {
    return localFallback;
  }

  return productionFallback;
};
