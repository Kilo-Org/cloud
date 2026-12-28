declare const input: unknown;
declare const responseSchema: {
  safeParse(value: unknown): { success: true; data: unknown } | { success: false };
};
declare const other: { parse(value: unknown): unknown };
declare const builder: { build(): { parse(value: unknown): unknown } };
declare const dateParser: { parse(value: string): unknown };

export const safe = responseSchema.safeParse(input);
export const date = Date.parse('2026-01-01T00:00:00Z');
export const globalDate = globalThis.Date.parse('2026-01-01T00:00:00Z');
export const json = JSON.parse('{}');
export const url = URL.parse('https://example.test');
export const nonSchema = other.parse(input);
export const nonSchemaChain = builder.build().parse(input);
export const helper = dateParser.parse('2026-01-01');

export function guarded(segment: string) {
  try {
    return atob(segment);
  } catch {
    return '';
  }
}

export function guardedGlobal(segment: string) {
  try {
    return globalThis.atob(segment);
  } catch {
    return '';
  }
}
