function invalidCases(
  status: number,
  response: { status: number },
  error: { status: number },
  flag: boolean
) {
  const a = status >= 400 && status < 500 && status !== 429; // reported
  const b = response.status < 500 && response.status !== 429; // reported
  const c = response.status <= 499 && response.status != 429; // reported
  const d = 429 !== response.status && response.status < 500; // reported
  const e = 500 > status && status !== 429; // reported
  const f = 499 >= error.status && error.status !== 429; // reported
  const g = (status as number) < 500 && (status as number) !== 429; // reported
  const h = status < 500 && status !== 429 && status >= 400; // reported
  const i = status < 500 && status !== 429; // reported
  const j = !(status === 429) && status < 500; // reported
  const k = status < 500 && !(429 === status); // reported
  const l = error.status < 500 && !(error.status === 429); // reported
  const m = flag && status < 500 && status !== 429; // reported
  const n = status < 500 && status !== 429; // reported
  const o = flag && status < 500 && status !== 429; // reported
  const p = status < 500 && !(status === 429 || status === 403); // reported
  class Sample {
    status = 0;
    check() {
      return this.status < 500 && this.status !== 429; // reported
    }
  }
  void Sample;
  return [a, b, c, d, e, f, g, h, i, j, k, l, m, n, o, p];
}
void invalidCases;
