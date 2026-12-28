export const VERCEL_LOGO_BASE =
  'https://7nyt0uhk7sse4zvn.public.blob.vercel-storage.com/docs-assets/static/docs/ai-gateway/logos/';

/** Keep the asset path and optional cache version, never arbitrary catalog URLs. */
export function isVercelLogoUrl(url: string): boolean {
  return (
    url.startsWith(VERCEL_LOGO_BASE) &&
    /^(?:[\w.-]|%20)+\.png(?:\?v=\d+)?$/.test(url.slice(VERCEL_LOGO_BASE.length))
  );
}

export function providerInitialsUrl(providerId: string): string {
  const initials = encodeURIComponent(providerId.slice(0, 2).toUpperCase());
  return `https://placehold.co/100?text=${initials}&font=roboto`;
}
