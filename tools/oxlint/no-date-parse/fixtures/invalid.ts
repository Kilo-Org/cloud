const iso = '2026-01-01T00:00:00Z';

export const parsed = Date.parse(iso); // reported
export const globalParsed = globalThis.Date.parse(iso); // reported
export const bracketParsed = Date['parse'](iso); // reported
export const globalBracketParsed = globalThis.Date['parse'](iso); // reported
export const compared = Date.parse(iso) > Date.now(); // reported
export const aliasedGlobal = globalThis['Date'].parse(iso); // reported
