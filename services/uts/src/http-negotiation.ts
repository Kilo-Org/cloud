// Whether a request is a browser navigation that must get a styled HTML page instead of a JSON
// error (the `/authorize` pre-trust errors and the global 404). A navigation is
// `Sec-Fetch-Mode: navigate`, or an `Accept` header with an explicit `text/html` range at
// q > 0 whose quality is at least the resolved `application/json` quality. JSON resolves from its
// most specific matching range (`application/json` over `application/*` over `*/*`), while HTML
// requires an explicit `text/html` range so a wildcard alone stays JSON. Everything else — an
// absent `Accept`, or JSON preferred — stays on JSON, so existing API callers never change shape.
export function prefersHtml(request: Request): boolean {
  if (request.headers.get('Sec-Fetch-Mode')?.trim().toLowerCase() === 'navigate') return true;
  const accept = request.headers.get('Accept');
  if (accept === null) return false;
  let htmlExact: number | undefined;
  let jsonExact: number | undefined;
  let jsonTypeWildcard: number | undefined;
  let wildcard: number | undefined;
  const raise = (current: number | undefined, quality: number): number =>
    current === undefined ? quality : Math.max(current, quality);
  for (const entry of accept.split(',')) {
    const [media, ...params] = entry.split(';');
    const type = media?.trim().toLowerCase();
    let quality = 1;
    for (const param of params) {
      const [name, value] = param.split('=');
      if (name?.trim().toLowerCase() === 'q') {
        const parsed = Number.parseFloat(value?.trim() ?? '');
        quality = Number.isNaN(parsed) ? 0 : parsed;
      }
    }
    if (type === 'text/html') htmlExact = raise(htmlExact, quality);
    else if (type === 'application/json') jsonExact = raise(jsonExact, quality);
    else if (type === 'application/*') jsonTypeWildcard = raise(jsonTypeWildcard, quality);
    else if (type === '*/*') wildcard = raise(wildcard, quality);
  }
  if (htmlExact === undefined || htmlExact <= 0) return false;
  const json = jsonExact ?? jsonTypeWildcard ?? wildcard ?? 0;
  return htmlExact >= json;
}
