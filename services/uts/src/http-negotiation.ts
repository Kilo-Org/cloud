/**
 * Whether a request is a browser navigation that must get a styled HTML page instead of a JSON
 * error (the `/authorize` pre-trust errors and the global 404). A navigation is
 * `Sec-Fetch-Mode: navigate`, or an `Accept` header that lists `text/html` at a quality at least
 * as high as `application/json`. Everything else — an absent `Accept`, a wildcard alone, or JSON
 * preferred over HTML — stays on JSON, so existing API callers never change shape.
 */
export function prefersHtml(request: Request): boolean {
  if (request.headers.get('Sec-Fetch-Mode')?.trim().toLowerCase() === 'navigate') return true;
  const accept = request.headers.get('Accept');
  if (accept === null) return false;
  let html = 0;
  let json = 0;
  for (const entry of accept.split(',')) {
    const [media, ...params] = entry.split(';');
    const type = media?.trim().toLowerCase();
    if (type !== 'text/html' && type !== 'application/json') continue;
    let quality = 1;
    for (const param of params) {
      const [name, value] = param.split('=');
      if (name?.trim().toLowerCase() === 'q') {
        const parsed = Number.parseFloat(value?.trim() ?? '');
        quality = Number.isNaN(parsed) ? 0 : parsed;
      }
    }
    if (type === 'text/html') html = Math.max(html, quality);
    else json = Math.max(json, quality);
  }
  return html > 0 && html >= json;
}
