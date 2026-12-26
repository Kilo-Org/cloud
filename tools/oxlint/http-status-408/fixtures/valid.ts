declare const status: number;
declare const response: { status: number };

export function excludesBoth(): boolean {
  return status < 500 && status !== 429 && status !== 408;
}

export function excludesBothReversed(): boolean {
  return status <= 499 && 408 !== status && status != 429;
}

export function standalone429(): boolean {
  return status !== 429;
}

export function orChain(): boolean {
  return status !== 429 || status < 500;
}

export function mismatchedSubjects(): boolean {
  return status < 500 && response.status !== 429;
}

export function lowerBoundOnly(): boolean {
  return status >= 400 && status < 500;
}

export function priorEqualityGuard(): string {
  if (status === 408) return 'retry';
  if (status < 500 && status !== 429) return 'reject';
  return 'retry';
}

export function elseIfGuard(): string {
  if (status === 408) {
    return 'retry';
  } else if (status < 500 && status !== 429) {
    return 'reject';
  }
  return 'retry';
}

export function reversedEqualityGuard(): string {
  if (408 === status) throw new Error('timeout');
  if (status <= 499 && status !== 429) return 'reject';
  return 'retry';
}

export function memberEqualityGuardInsideBlock(): string {
  if (response.status == 408) {
    return 'retry';
  }
  if (response.status < 500 && response.status !== 429) return 'reject';
  return 'retry';
}
