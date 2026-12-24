/**
 * The usable first hop of a forwarding header, or null when the header is
 * absent or its first entry is empty.
 *
 * `Headers.get` answers `null` for an absent header, and a stub or a hand-built
 * header map can answer `undefined`; both mean "no hop".
 *
 * Each caller decides which headers it reads and in what order: audit
 * attribution, rate limits and abuse signals use {@link platformForwardedFor},
 * the firewall caller address prefers `x-vercel-forwarded-for` then
 * `x-real-ip`.
 */
export function firstForwardedHop(forwarded: string | null | undefined): string | null {
  if (forwarded === null || forwarded === undefined) return null;
  const first = forwarded.split(',')[0]?.trim();
  return first === undefined || first === '' ? null : first;
}

/**
 * The forwarding header value that carries the client address.
 *
 * `x-vercel-forwarded-for` is the address the platform observed. On Vercel it is the only source:
 * a client or a proxy in front of the platform can set `x-forwarded-for`, so an address read from
 * it must never key a limit, an abuse signal or an audit row there. `x-forwarded-for` is the
 * fallback only off the platform (local development).
 */
export function platformForwardedFor(
  headers: Pick<Headers, 'get'>,
  runtime: Readonly<Record<string, string | undefined>> = process.env
): string | null {
  const observed = headers.get('x-vercel-forwarded-for');
  if (firstForwardedHop(observed) !== null) return observed;
  return runtime.VERCEL === undefined ? headers.get('x-forwarded-for') : null;
}
