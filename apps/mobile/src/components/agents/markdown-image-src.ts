import { getFilename } from './tool-card-utils';

export type MarkdownImageKind = 'https' | 'http' | 'data' | null;

/**
 * Classifies an image URI into the only schemes the markdown surfaces accept.
 * Every image consumer shares this allowlist so rendering, gating, and HTML
 * conversion cannot drift.
 */
export function classifyMarkdownImageUri(uri: string): MarkdownImageKind {
  if (uri.startsWith('https://')) {
    return 'https';
  }
  if (uri.startsWith('http://')) {
    return 'http';
  }
  if (uri.startsWith('data:image/')) {
    return 'data';
  }
  return null;
}

/**
 * Resolves the final source URI for a confirmed markdown image. Today the URI
 * passes through unchanged; a later slice replaces the body with a privacy
 * proxy so the image load never touches the device directly.
 */
export function resolveMarkdownImageSrc(uri: string): string {
  return uri;
}

/**
 * The image viewer's header name: alt text, else the URL's file name, else the
 * catalog's localized "Image" fallback the caller passes in.
 */
export function markdownImageFilename(uri: string, alt: string, fallback: string): string {
  return alt || (uri.startsWith('http') ? getFilename(uri.split('?')[0] ?? '') : '') || fallback;
}
