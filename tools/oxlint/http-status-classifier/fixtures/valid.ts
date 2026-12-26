declare const status: number;
declare const otherStatus: number;
declare const response: { status: number };
declare const upstream: { status: number };

export function excludesBoth(value: number) {
  return value >= 400 && value < 500 && value !== 429 && value !== 408;
}

export function implicitLowerBound(value: number) {
  return value !== 429 && value !== 408 && value < 500;
}

export function disjunction(value: number) {
  return value === 408 || value === 429 || value >= 500;
}

export function disjunctionWithComparison(value: number) {
  return value === 408 || value === 429 || value >= 500;
}

export function non403Check(value: number) {
  return value !== 403 && value !== 429;
}

export function differentSubjects() {
  return response.status < 500 && upstream.status !== 429;
}

export function sameSubjectDifferentSpelling() {
  return response.status < 500 && upstream.status !== 429 && response.headers !== undefined;
}

export function non4xxRange(value: number) {
  return value > 500 && value !== 429;
}

export function upper500Inclusive(value: number) {
  return value <= 500 && value !== 429;
}

export function lower399Inclusive(value: number) {
  return value >= 399 && value !== 429;
}

export function equalityOnly(value: number) {
  return value === 429 && value < 500;
}

export function noRangeBound(value: number) {
  return value !== 429 && value >= 200;
}

export function rangeWithoutExclusion(value: number) {
  return value >= 400 && value < 500;
}

declare const headers: { [key: string]: unknown };
export const unused = { status, otherStatus, response, upstream, headers };
