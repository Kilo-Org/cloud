export function bounded4xx(status: number) {
  return status >= 400 && status < 500 && status !== 429; // reported
}

export function reversedOperands(response: Response) {
  return response.status !== 429 && response.status < 500; // reported
}

export function inclusiveUpperBound(statusCode: number) {
  return statusCode <= 499 && statusCode !== 429; // reported
}

export function looseInequality(status: number) {
  return status >= 400 && status < 500 && status != 429; // reported
}

export function reversedLiterals(status: number) {
  return 429 !== status && 500 > status; // reported
}

export function parenthesizedOperands(status: number) {
  // prettier-ignore
  return (status >= 400) && (status < 500) && (status !== 429); // reported
}

export function nestedAssociation(response: Response) {
  return response.status < 500 && response.status >= 400 && response.status !== 429; // reported
}

export function typeAssertedOperand(response: Response) {
  return (response.status as number) < 500 && (response.status as number) !== 429; // reported
}

export function nestedInOr(response: Response) {
  return response.redirected || (response.status !== 429 && response.status < 500); // reported
}

export function errorMemberStatus(error: { status: number }) {
  return error.status < 500 && error.status !== 429; // reported
}

export function computedStringStatusProperty(response: Response) {
  return response['status'] < 500 && response['status'] !== 429; // reported
}

export function computedTemplateStatusProperty(response: Response) {
  return response[`status`] < 500 && response[`status`] !== 429; // reported
}

export function statusSuffixOperand(error: { errorStatus: number }) {
  return error.errorStatus < 500 && error.errorStatus !== 429; // reported
}

export function reversedInclusiveUpperBound(status: number) {
  return 499 >= status && status !== 429; // reported
}

export function optionalChainStatus(response: Response) {
  return response?.status < 500 && response?.status !== 429; // reported
}

export function unrelatedNegatedConjunct(retryable: boolean, status: number) {
  return !retryable && status < 500 && status !== 429; // reported
}

export function retriesRateLimitAndServerErrors(status: number) {
  return status === 429 || status >= 500; // reported
}

export function retriesRateLimitAndServerErrorsReversed(response: Response) {
  return 429 === response.status || 500 <= response.status; // reported
}

export function retriesRateLimitAndServerErrorsLooseEquality(status: number) {
  return status == 429 || status > 499; // reported
}

export function retriesRateLimitAndServerErrorsReversedStrict(status: number) {
  return status === 429 || 499 < status; // reported
}

export function retriesRateLimitAndServerErrorsWrapped(response: Response) {
  return (response?.status as number) === 429 || (response?.status as number) >= 500; // reported
}

export function retriesRateLimitAndServerErrorsComputed(response: Response) {
  return response['status'] === 429 || response[`status`] >= 500; // reported
}

export function retriesRateLimitAndServerErrorsSuffix(error: { errorStatus: number }) {
  return error.errorStatus === 429 || error.errorStatus >= 500; // reported
}

export function retriesRateLimitAndServerErrorsNestedGroup(status: number) {
  return status === 429 || status >= 500 || status === 503; // reported
}

export function retriesRateLimitAndServerErrorsInsideConjunction(enabled: boolean, status: number) {
  return enabled && (status === 429 || status >= 500); // reported
}

export function retriesRateLimitAndServerErrorsWithNegated408Inequality(status: number) {
  return status === 429 || status >= 500 || status !== 408; // reported
}

export function retriesRateLimitAndServerErrorsWithNegated408Equality(status: number) {
  return status === 429 || status >= 500 || !(status === 408); // reported
}

export function retriesRateLimitAndServerErrorsWithNegated408InequalityOnly(status: number) {
  return status !== 408 || status >= 500; // reported
}

export function retriesRateLimitAndServerErrorsWithLooseNegated408InequalityOnly(status: number) {
  return status != 408 || status >= 500; // reported
}

export function retriesRateLimitAndServerErrorsWithNegated408EqualityOnly(status: number) {
  return !(status === 408) || status >= 500; // reported
}

export function retriesRateLimitAndServerErrorsWithDoubleNegated429Inequality(status: number) {
  return !(status !== 429) || status >= 500; // reported
}

export function retriesRateLimitAndServerErrorsWithLooseDoubleNegated429Inequality(status: number) {
  return !(status != 429) || status >= 500; // reported
}
