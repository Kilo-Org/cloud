const ms = 1_000;

export const direct = AbortSignal.timeout(ms); // reported
export const globalDirect = globalThis.AbortSignal.timeout(ms); // reported
export const bracket = AbortSignal['timeout'](ms); // reported
export const globalBracket = globalThis.AbortSignal['timeout'](ms); // reported
export const aliasedGlobal = globalThis['AbortSignal'].timeout(ms); // reported
export const optional = AbortSignal?.timeout(ms); // reported
export const optionalGlobal = globalThis.AbortSignal?.timeout(ms); // reported
export const combined = AbortSignal.any([new AbortController().signal, AbortSignal.timeout(ms)]); // reported
