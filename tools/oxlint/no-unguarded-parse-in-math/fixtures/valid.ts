declare const raw: string;
declare const input: string;
declare const values: number[];

const parsed = Number.parseInt(raw, 10);
const guarded = Number.isFinite(parsed) ? Math.max(1, parsed) : 1;
const other = { max: (...args: number[]) => args };

export const validCalls = () => [
  Math.max(1, parseInt(raw, 10) || 1),
  Math.min(59, Number.parseInt(raw, 10) || 1),
  Math.max(1, parseFloat(raw) || 0),
  Math.max(1, parseInt(raw, 10) || parseInt(input, 10) || 1),
  Math.max(1, globalThis.parseInt(raw, 10) || 1),
  guarded,
  Math.max(1, parsed),
  Math.max(...values),
  Math.max(1, Number(raw)),
  Math.min(Math.max(1, parseInt(raw, 10) || 1), 59),
  other.max(1, parseInt(raw, 10)),
  parseInt(raw, 10),
];
