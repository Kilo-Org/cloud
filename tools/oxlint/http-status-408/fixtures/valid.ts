export function excludes408WithStrictInequality(status: number) {
  return status >= 400 && status < 500 && status !== 408 && status !== 429;
}

export function excludes408WithLooseInequality(status: number) {
  return status != 429 && status != 408 && status <= 499;
}

export function excludes408WithNegatedEquality(status: number) {
  return status < 500 && status !== 429 && !(status === 408);
}

export function excludes408WithNegatedLooseEquality(status: number) {
  return status < 500 && status != 429 && !(status == 408);
}

export function excludes408InNestedGroup(status: number) {
  // prettier-ignore
  return status !== 408 && (status < 500 && status !== 429);
}

export function excludes408WithTypeAssertion(response: Response) {
  return (
    (response.status as number) < 500 &&
    (response.status as number) !== 408 &&
    (response.status as number) !== 429
  );
}

export function unboundedStatusCheck(status: number) {
  return status >= 400 && status !== 429;
}

export function upperBoundIsNot4xx(status: number) {
  return status < 400 && status !== 429;
}

export function inclusiveUpperBoundBeyond4xx(status: number) {
  return status <= 500 && status !== 429;
}

export function differentOperands(left: { status: number }, right: { status: number }) {
  return left.status < 500 && right.status !== 429;
}

export function timeoutAndRateLimitOnDifferentOperands(
  left: { status: number },
  right: { status: number }
) {
  return left.status < 500 && left.status !== 408 && right.status !== 429;
}

export function nonStatusOperand(count: number) {
  return count < 500 && count !== 429;
}

export function nonStatusProperty(payload: { code: number }) {
  return payload.code < 500 && payload.code !== 429;
}

export function disjunction(status: number) {
  return status < 500 || status !== 429;
}

export function noRateLimitExclusion(status: number) {
  return status >= 400 && status < 500;
}

export function equalityInsteadOfInequality(status: number) {
  return status < 500 && status === 429;
}

export function upperStatusCodeBound(statusLength: number) {
  return statusLength < 500 && statusLength !== 429;
}

export function negatedInequalityIsNotExclusion(status: number) {
  return status < 500 && !(status !== 429);
}

export function disjunctionIncludes408(status: number) {
  return status === 429 || status === 408 || status >= 500;
}

export function disjunctionIncludes408WithLooseEquality(status: number) {
  return status == 408 || status == 429 || 500 <= status;
}

export function disjunctionWithoutServerRetryBound(status: number) {
  return status === 429 || status === 503;
}

export function disjunctionWithMismatchedOperands(
  left: { status: number },
  right: { status: number }
) {
  return left.status === 429 || right.status >= 500;
}

export function disjunctionWithNonStatusOperand(count: number) {
  return count === 429 || count >= 500;
}

export function disjunctionWithNonStatusProperty(payload: { code: number }) {
  return payload.code === 429 || payload.code >= 500;
}

export function disjunctionWithNegated429Inequality(status: number) {
  return status !== 429 || status >= 500;
}

export function disjunctionWithNegated429InequalityAnd408Exclusion(status: number) {
  return status !== 429 || status !== 408 || status >= 500;
}

export function disjunctionWithNegated429EqualityAnd408Exclusion(status: number) {
  return !(status === 429) || status !== 408 || status >= 500;
}

export function disjunctionWithDoubleNegated408Inequality(status: number) {
  return status === 429 || !(status !== 408) || status >= 500;
}

export function disjunctionWithDoubleNegated408LooseInequality(status: number) {
  return status === 429 || !(status != 408) || status >= 500;
}

export function disjunctionWith4xxBound(status: number) {
  return status === 429 || status <= 499;
}
