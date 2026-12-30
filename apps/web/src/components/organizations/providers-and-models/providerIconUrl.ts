import { CATALOG_PROVIDER_ICON_SOURCES, isVercelLogoUrl } from '@/lib/providers/vercel-logo-url';

const OPENROUTER_ORIGIN = CATALOG_PROVIDER_ICON_SOURCES[0];

const ALLOWED_ICON_SOURCES = CATALOG_PROVIDER_ICON_SOURCES.map(source => new URL(source));

/**
 * Resolves a catalog provider icon to an HTTPS URL on a known catalog host.
 * Returns `null` when the value cannot be trusted, so the caller renders a
 * placeholder rather than pointing the viewer's browser at an arbitrary origin.
 */
export function normalizeProviderIconUrl(rawUrl: string | null | undefined): string | null {
  const trimmed = rawUrl?.trim();
  if (!trimmed || trimmed.startsWith('//')) return null;
  if (isVercelLogoUrl(trimmed)) return trimmed;

  let url: URL;
  try {
    url = new URL(trimmed, `${OPENROUTER_ORIGIN}/`);
  } catch {
    return null;
  }

  if (url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  const allowed = ALLOWED_ICON_SOURCES.some(
    source =>
      url.origin === source.origin && (source.pathname === '/' || url.pathname === source.pathname)
  );
  if (!allowed) return null;
  return url.toString();
}
