declare const raw: string;
declare const input: string;

export const bareInt = Math.max(1, parseInt(raw, 10)); // reported
export const bareFloat = Math.min(1, parseFloat(raw)); // reported
export const numberInt = Math.max(0, Number.parseInt(raw, 10)); // reported
export const numberFloat = Math.min(1, Number.parseFloat(raw)); // reported
export const globalInt = Math.max(1, globalThis.parseInt(raw, 10)); // reported
export const globalNumber = Math.max(1, globalThis.Number.parseInt(raw, 10)); // reported
export const bracketGlobal = Math.min(1, globalThis['parseInt'](raw, 10)); // reported
export const bracketMath = Math['max'](1, parseInt(raw, 10)); // reported
export const nullishFallback = Math.max(1, parseInt(raw, 10) ?? 1); // reported
export const asserted = Math.max(1, parseInt(raw, 10) as number); // reported
export const nestedNullish = Math.min(59, Number(input) ?? parseInt(raw, 10)); // reported
export const orSecondParse = Math.max(1, parseInt(raw, 10) || parseInt(input, 10)); // reported
export const orLeftFalsy = Math.max(1, 0 || parseInt(raw, 10)); // reported
