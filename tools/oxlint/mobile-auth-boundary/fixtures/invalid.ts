declare const input: unknown;
declare const aSchema: { parse(value: unknown): unknown };
declare const contracts: { TokenResponseSchema: { parse(value: unknown): unknown } };
declare const chainedSchema: {
  refine(check: (value: unknown) => boolean): { parse(value: unknown): unknown };
};
declare const z: {
  object(shape: Record<string, unknown>): { parse(value: unknown): unknown };
};

export const parsed = aSchema.parse(input); // reported
export const computed = aSchema['parse'](input); // reported
export const asserted = (aSchema as { parse(value: unknown): unknown }).parse(input); // reported
export const member = contracts.TokenResponseSchema.parse(input); // reported
export const memberComputed = contracts['TokenResponseSchema']['parse'](input); // reported
export const chained = chainedSchema.refine(() => true).parse(input); // reported
export const zodChain = z.object({}).parse(input); // reported

export function decode(segment: string) {
  const first = atob(segment); // reported
  const second = globalThis.atob(segment); // reported
  return [first, second];
}

export function nestedCallback(segment: string) {
  try {
    return [1].map(() => atob(segment)); // reported
  } catch {
    return [];
  }
}

export function inCatch(segment: string) {
  try {
    return '';
  } catch {
    return atob(segment); // reported
  }
}
