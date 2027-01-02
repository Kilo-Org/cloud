const LOOPBACK_HOSTNAME = 'localhost';

export function previewUpstreamUrl(pathname: string, search: string, port: number): string {
  return `http://${LOOPBACK_HOSTNAME}:${port}${pathname}${search}`;
}

export function previewUpstreamHost(port: number): string {
  return `${LOOPBACK_HOSTNAME}:${port}`;
}

export function previewUpstreamOrigin(port: number): string {
  return `http://${LOOPBACK_HOSTNAME}:${port}`;
}

export type PreviewUpstreamOriginMode = 'always' | 'if-present';

/** Sets the loopback Host and rewrites Origin according to the transport's contract. */
export function applyPreviewUpstreamHeaders(
  headers: Headers,
  port: number,
  originMode: PreviewUpstreamOriginMode
): void {
  headers.set('host', previewUpstreamHost(port));
  if (originMode === 'always' || headers.has('origin')) {
    headers.set('origin', previewUpstreamOrigin(port));
  }
}
