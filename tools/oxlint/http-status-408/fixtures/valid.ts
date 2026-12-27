function validCases(
  status: number,
  response: { status: number },
  error: { status: number },
  upstream: { status: number }
) {
  const a = status < 500 && status !== 408 && status !== 429;
  const b = status >= 400 && status < 500 && status !== 408 && status !== 429;
  const c = status <= 499 && status != 408 && status != 429;
  const d = status < 500 && !(status === 408 || status === 429);
  const e = status < 500 && !(status === 429 || status === 408);
  const f = status < 500 && !(408 === status || 429 === status);
  const g = status < 500 && !(status === 408);
  const h = upstream.status >= 400 && upstream.status !== 429;
  const i = response.status < 500 && error.status !== 429;
  const j = status >= 400 && status < 600 && status !== 429;
  const k = status <= 500 && status !== 429;
  const l = status > 499 && status !== 429;
  const m = status !== 429;
  const n = status < 500;
  const o = status < 500 && status !== 408;
  const p = status < 500 && status !== 403 && status !== 404;
  const q = status < 500 && !(status === 408 || status === 429 || status === 503);
  const r = status < 500 && !(status === 408 && status === 429);
  const s = response.status !== 429 && error.status < 500;
  return [a, b, c, d, e, f, g, h, i, j, k, l, m, n, o, p, q, r, s];
}
void validCases;
