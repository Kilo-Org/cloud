declare const error: { name?: string };
declare const nonErrorLabel: string;
declare const fallback: string;
declare const ALLOWED: readonly string[];
declare const allowedSet: Set<string>;

export function earlyReturn(value: unknown): string {
  if (!(value instanceof Error)) return nonErrorLabel; // reported
  return ALLOWED.find(className => className === value.name) ?? fallback;
}

export function earlyReturnBlock(value: unknown): string {
  if (!(value instanceof Error)) {
    // reported
    return nonErrorLabel;
  }
  return allowedSet.has(value.name) ? value.name : fallback;
}

export const andGuard = error instanceof Error && ALLOWED.includes(error.name); // reported
export const andGuardReversed = ALLOWED.includes(error.name) && error instanceof Error; // reported
export const globalError = error instanceof globalThis.Error && allowedSet.has(error.name); // reported
export const ternaryGuard = error instanceof Error ? ALLOWED.includes(error.name) : false; // reported
export const ternaryBranchGuard =
  error instanceof Error // reported
    ? allowedSet.has(error.name)
    : false;
export const innerTernary = ALLOWED.find(
  className => className === (error instanceof Error ? error.name : '') // reported
);
export const innerTernaryReversed = allowedSet.has(
  error instanceof Error ? error.name : '' // reported
);
export const indexOfGuard = error instanceof Error && ALLOWED.indexOf(error.name) !== -1; // reported
export const someGuard =
  error instanceof Error && // reported
  ALLOWED.some(className => className === error.name);
export const ifBlockGuard = (() => {
  if (error instanceof Error) {
    // reported
    return allowedSet.has(error.name);
  }
  return false;
})();
export const callbackEarlyReturn = ALLOWED.find(className => {
  if (!(error instanceof Error)) return false; // reported
  return className === error.name;
});
