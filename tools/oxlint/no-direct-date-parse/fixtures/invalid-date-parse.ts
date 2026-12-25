export const direct = Date.parse('2026-03-16T15:21:40.957Z'); // reported
export const computed = Date['parse']('2026-03-16T15:21:40.957Z'); // reported
export const globalDirect = globalThis.Date.parse('2026-03-16T15:21:40.957Z'); // reported
export const globalComputed = globalThis.Date['parse']('2026-03-16T15:21:40.957Z'); // reported

export function readTimestamp(value: string): number {
  return Date.parse(value); // reported
}
