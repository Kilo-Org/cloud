import { parseHttpUrlAuthority } from '@/lib/url-authority';

export type PreviewCopyCacheInput = {
  partId: string;
  url: string;
  epoch: number;
  untrusted: boolean;
};

/**
 * Canonical identity of a remote preview URL: origin + pathname, dropping the
 * presigned query and fragment so a renewed signature reuses the same copy.
 */
export function canonicalPreviewUrl(url: string): string | undefined {
  const authority = parseHttpUrlAuthority(url);
  if (authority === null || authority.hasUserInfo) {
    return undefined;
  }
  const schemeEnd = url.indexOf('://');
  const remainder = url.slice(schemeEnd + 3);
  const authorityEnd = remainder.search(/[/?#\\]/);
  let path = authorityEnd === -1 ? '' : remainder.slice(authorityEnd);
  const pathEnd = path.search(/[?#]/);
  if (pathEnd !== -1) {
    path = path.slice(0, pathEnd);
  }
  if (path === '') {
    path = '/';
  }
  const port =
    authority.port === '' ||
    (authority.protocol === 'https' && authority.port === '443') ||
    (authority.protocol === 'http' && authority.port === '80')
      ? ''
      : `:${authority.port}`;
  return `${authority.protocol}://${authority.hostname}${port}${path}`;
}

export function previewCopyCacheKey(input: PreviewCopyCacheInput): string | undefined {
  const canonical = canonicalPreviewUrl(input.url);
  if (canonical === undefined) {
    return undefined;
  }
  return JSON.stringify([
    input.epoch,
    input.untrusted ? 'public' : 'private',
    input.partId,
    canonical,
  ]);
}

/* oxlint-disable unicorn/number-literal-case -- oxfmt writes lowercase hex */
/** Stable filename-safe hash of a canonical preview URL. */
function previewUrlHash(canonicalUrl: string): string {
  let first = 0x811c9dc5;
  let second = 0x9e3779b9;
  const modulus = 2 ** 32;
  for (const character of canonicalUrl) {
    const code = character.codePointAt(0) ?? 0;
    first = (first * 65599 + code) % modulus;
    second = (second * 65537 + code) % modulus;
  }
  const high = first.toString(16).padStart(8, '0');
  const low = second.toString(16).padStart(8, '0');
  return `${high}${low}`;
}
/* oxlint-enable unicorn/number-literal-case */

export type PreviewCopyFilenameScope = {
  untrusted: boolean;
  canonicalUrl?: string;
};

/**
 * Cache filename id with an isolated prefix for public transcripts and, for
 * remote URLs, a hash of the canonical URL so distinct URLs for the same part
 * never overwrite each other's cached copy. The third argument accepts either
 * the boolean public-transcript flag or a scope carrying the canonical URL.
 */
export function previewCopyFilenameId(
  partId: string,
  epoch: number,
  scope: boolean | PreviewCopyFilenameScope
): string {
  if (scope === true || scope === false) {
    return `${scope ? 'public-' : ''}${partId}-${epoch}`;
  }
  const base = `${scope.untrusted ? 'public-' : ''}${partId}-${epoch}`;
  return scope.canonicalUrl === undefined ? base : `${base}-${previewUrlHash(scope.canonicalUrl)}`;
}
