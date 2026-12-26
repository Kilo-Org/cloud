const ms = 1_000;

export const direct = AbortSignal.timeout(ms); // reported
export const computed = AbortSignal['timeout'](ms); // reported
export const globalDirect = globalThis.AbortSignal.timeout(ms); // reported
export const globalComputed = globalThis['AbortSignal']['timeout'](ms); // reported
// oxfmt-ignore
export const parenthesized = (AbortSignal.timeout)(ms); // reported
export const optionalChain = AbortSignal?.timeout(ms); // reported
export const optionalCall = AbortSignal.timeout?.(ms); // reported
export const typeAsserted = (AbortSignal.timeout as (value: number) => AbortSignal)(ms); // reported
export const globalOptional = globalThis?.AbortSignal.timeout(ms); // reported
