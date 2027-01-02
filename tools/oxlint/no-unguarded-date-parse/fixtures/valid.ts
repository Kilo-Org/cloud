declare const raw: string;
declare const input: string;

const unused = Date.parse(raw);
export const stored = Date.parse(raw);
export const wrapped = Number(Date.parse(raw));
export const equality = Number.isNaN(Date.parse(raw));
export function readOnly(): number {
  return Date.parse(raw);
}

export const orArithmetic = (Date.parse(raw) || 0) - Date.now();
export const orComparison = (Date.parse(raw) || 0) < Date.now();
export const orTimer = setTimeout(() => {}, Date.parse(raw) || 0);
export const orChain = Date.parse(raw) || Date.parse(input) || 0;

export const directFiniteGuard = Number.isFinite(Date.parse(raw))
  ? Date.parse(raw) - Date.now()
  : 0;
export const directNanGuard = !Number.isNaN(Date.parse(raw)) ? Date.parse(raw) + 1 : 0;
export const directNegatedGuard = !Number.isFinite(Date.parse(raw))
  ? 0
  : Date.parse(raw) - Date.now();

export const aliasFiniteIf = () => {
  const value = Date.parse(raw);
  if (Number.isFinite(value)) return value - Date.now();
  return 0;
};

export const aliasEarlyReturn = () => {
  const value = Date.parse(raw);
  if (!Number.isFinite(value)) return 0;
  setTimeout(() => {}, value);
  return value - Date.now();
};

export const aliasGlobalFinite = () => {
  const value = Date.parse(raw);
  if (isFinite(value)) return value - Date.now();
  return 0;
};

export const aliasGlobalNan = () => {
  const value = Date.parse(raw);
  if (!isNaN(value)) return value * 2;
  return 0;
};

export const aliasGlobalThisNumber = () => {
  const value = Date.parse(raw);
  if (globalThis.Number.isFinite(value)) return value + 1;
  return 0;
};

export const aliasTernaryFinite = () => {
  const value = Date.parse(raw);
  return Number.isFinite(value) ? value - Date.now() : 0;
};

export const aliasTernaryNan = () => {
  const value = Date.parse(raw);
  return Number.isNaN(value) ? 0 : value - Date.now();
};

export const aliasLogicalAnd = () => {
  const value = Date.parse(raw);
  return Number.isFinite(value) && value > Date.now();
};

export const aliasLogicalOr = () => {
  const value = Date.parse(raw);
  return !Number.isFinite(value) || value > Date.now();
};

export const aliasFallback = () => {
  const value = Date.parse(raw) || 0;
  return value - Date.now();
};

export const aliasTernaryAssignment = () => {
  const value = Number.isFinite(Date.parse(raw)) ? Date.parse(raw) : 0;
  return value - Date.now();
};

export const nonNumericContexts = [Date.parse(raw) ?? 0, { value: Date.parse(raw) }];
