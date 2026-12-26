export const direct = AbortSignal.timeout(1_000); // reported
export const globalDirect = globalThis.AbortSignal.timeout(1_000); // reported
export const bracket = AbortSignal['timeout'](1_000); // reported
export const globalBracketObject = globalThis['AbortSignal'].timeout(1_000); // reported
export const bracketBoth = globalThis['AbortSignal']['timeout'](1_000); // reported
export const optionalProperty = AbortSignal?.timeout(1_000); // reported
export const optionalCall = AbortSignal.timeout?.(1_000); // reported
// prettier-ignore
export const parenthesizedObject = (AbortSignal).timeout(1_000); // reported
// prettier-ignore
export const parenthesizedCallee = (AbortSignal.timeout)(1_000); // reported
export const asObject = (AbortSignal as typeof AbortSignal).timeout(1_000); // reported
export const nonNullObject = AbortSignal!.timeout(1_000); // reported
export const satisfies = (AbortSignal satisfies typeof AbortSignal).timeout(1_000); // reported
export const globalAs = (globalThis as typeof globalThis).AbortSignal.timeout(1_000); // reported
export const chained = globalThis?.AbortSignal?.timeout?.(1_000); // reported
