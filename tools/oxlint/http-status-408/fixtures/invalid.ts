declare const status: number;
declare const response: { status: number };

export function boundBeforeExclusion(): boolean {
  return status < 500 && status !== 429; // reported
}

export function reversedBound(): boolean {
  return 500 > status && status !== 429; // reported
}

export function lessOrEqualBound(): boolean {
  return status <= 499 && status != 429; // reported
}

export function reversedLessOrEqualBound(): boolean {
  return 499 >= status && 429 != status; // reported
}

export function exclusionBeforeBound(): boolean {
  return status !== 429 && status < 500; // reported
}

export function memberSubject(): boolean {
  return response.status < 500 && response.status !== 429; // reported
}

export function tsWrapper(): boolean {
  return (status as number) < 500 && (status as number) !== 429; // reported
}

export function nestedInOr(): boolean {
  return status >= 400 || (status < 500 && status !== 429); // reported
}

export function reversedExclusionOperand(): boolean {
  return status < 500 && 429 !== status; // reported
}

export function inequalityWithMemberBound(): boolean {
  return response.status !== 429 && response.status <= 499; // reported
}
