/** A `no-store` JSON error body, optionally with extra headers such as `Retry-After`. */
export function jsonError(
  error: string,
  status: number,
  headers: Record<string, string> = {}
): Response {
  return Response.json({ error }, { status, headers: { 'Cache-Control': 'no-store', ...headers } });
}
