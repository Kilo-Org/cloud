declare const status: number;
declare const response: { status: number };
declare const upstream: { status: number };
declare const error: { status: number };

export function basicUpperBound(value: number) {
  return value >= 400 && value < 500 && value !== 429; // reported
}

export function upperBoundOnly(value: number) {
  return value < 500 && value !== 429; // reported
}

export function inclusiveUpperBound(value: number) {
  return value <= 499 && value !== 429; // reported
}

export function lowerBoundOnly(value: number) {
  return value >= 400 && value !== 429; // reported
}

export function exclusiveLowerBound(value: number) {
  return value > 399 && value !== 429; // reported
}

export function reversedOperator(value: number) {
  return 500 > value && value !== 429; // reported
}

export function reversedExclusion(value: number) {
  return value >= 400 && value < 500 && 429 !== value; // reported
}

export function looseInequality(value: number) {
  return value >= 400 && value < 500 && value != 429; // reported
}

export function castAndParenthesized(value: number) {
  return (value as number) >= 400 && (value as number) < 500 && (value as number) !== 429; // reported
}

export function typeAssertion(value: unknown) {
  return (value as number) < 500 && (value as number) !== 429; // reported
}

export function nestedMember() {
  return response.status !== 429 && response.status < 500; // reported
}

export function firstSubject() {
  return response.status < 500 && response.status !== 429; // reported
}

export function secondSubject() {
  return upstream.status < 500 && upstream.status !== 429; // reported
}

export function mixedConjunction() {
  return status >= 400 && status !== 429 && response.status < 500; // reported
}

export const unused = { status, error };
