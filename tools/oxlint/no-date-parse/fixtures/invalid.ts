const iso = '2026-01-01T00:00:00Z';

export const parsed = Date.parse(iso); // reported
export const globalParsed = globalThis.Date.parse(iso); // reported
export const bracketParsed = Date['parse'](iso); // reported
export const globalBracketParsed = globalThis.Date['parse'](iso); // reported
export const compared = Date.parse(iso) > Date.now(); // reported
export const aliasedGlobal = globalThis['Date'].parse(iso); // reported

declare const props: { updatedAt: string | null };
declare const snapshot: { capturedAt: string };
declare const nextTimestamp: string;

export const u = new Date(props.updatedAt); // reported require-parse-timestamp
export const g = new globalThis.Date(snapshot.capturedAt); // reported require-parse-timestamp
export const fromString = (value: string) => new Date(value); // reported require-parse-timestamp
export const fromUnknown = (value: unknown) => new Date(value); // reported require-parse-timestamp
export const t = new Date(nextTimestamp); // reported require-parse-timestamp
export const d = new Date('2026-09-26'); // reported require-parse-timestamp
export const p = new Date('2026-03-16 15:21:40.957+00'); // reported require-parse-timestamp
export const w = new Date(`${nextTimestamp} 15:21:40`); // reported require-parse-timestamp
