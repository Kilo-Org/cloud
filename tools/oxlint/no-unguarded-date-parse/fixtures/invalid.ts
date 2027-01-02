declare const raw: string;
declare const input: string;

export const directArithmetic = Date.parse(raw) - Date.now(); // reported
export const directComparison = Date.parse(raw) < Date.now(); // reported
export const directAdd = Date.parse(raw) + 1000; // reported
export const directUnary = -Date.parse(raw); // reported
export const globalDate = globalThis.Date.parse(raw) - Date.now(); // reported
export const computedDate = Date['parse'](raw) - Date.now(); // reported
export const globalComputed = globalThis['Date'].parse(raw) - Date.now(); // reported
export const globalComputedBoth = globalThis['Date']['parse'](raw) - Date.now(); // reported
export const timerDirect = setTimeout(() => {}, Date.parse(raw)); // reported
export const intervalDirect = setInterval(() => {}, Date.parse(raw)); // reported

const alias = Date.parse(raw);
export const aliasArithmetic = alias - Date.now(); // reported
export const aliasComparison = alias > Date.now(); // reported
export const aliasTimer = setTimeout(() => {}, alias); // reported
const aliasCopy = alias;
export const chainedAlias = aliasCopy * 2; // reported

const nullishAlias = Date.parse(raw) ?? 0;
export const nullishArithmetic = nullishAlias - 1000; // reported
export const nullishTimer = setTimeout(() => {}, nullishAlias); // reported
export const directNullish = (Date.parse(raw) ?? 0) - Date.now(); // reported

export const wrongTernaryBranch = () => {
  const value = Date.parse(raw);
  return Number.isFinite(value) ? 0 : value - Date.now(); // reported
};

export const wrongIfBranch = () => {
  const value = Date.parse(raw);
  if (Number.isFinite(value)) {
    return 0;
  }
  return value - Date.now(); // reported
};

export const orRightTainted = Date.parse(raw) || Date.parse(input) - Date.now(); // reported
