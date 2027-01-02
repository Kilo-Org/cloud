declare const a: unknown;
declare const b: unknown;
type S = string;

export const se = JSON.stringify(a) === JSON.stringify(b); // reported
export const sn = JSON.stringify(a) !== JSON.stringify(b); // reported
export const le = JSON.stringify(a) == JSON.stringify(b); // reported
export const ln = JSON.stringify(a) != JSON.stringify(b); // reported
export const gd = globalThis.JSON.stringify(a) === globalThis.JSON.stringify(b); // reported
export const bp = JSON['stringify'](a) !== JSON['stringify'](b); // reported
export const gb = JSON['stringify'](a) == globalThis['JSON']['stringify'](b); // reported
export const pa = JSON.stringify(a) != JSON.stringify(b); // reported
export const as = (JSON.stringify(a) as string) === (JSON.stringify(b) as string); // reported
export const nn = JSON.stringify(a)! !== JSON.stringify(b)!; // reported
export const na = (JSON.stringify(a) as unknown as S) === (JSON.stringify(b) as S); // reported
export const ab = <string>JSON.stringify(a) === <string>JSON.stringify(b); // reported

const base = JSON.stringify(a);
const other = JSON.stringify(b);
export const aliasLeft = base === JSON.stringify(b); // reported
export const aliasRight = JSON.stringify(a) === other; // reported
export const aliasBoth = base !== other; // reported

function withinClosure() {
  const snapshot = JSON.stringify(a);
  return () => JSON.stringify(b) === snapshot; // reported
}

const first = JSON.stringify(a);
const second = first;
export const chained = second == JSON.stringify(b); // reported

let stableLet = JSON.stringify(a);
export const letAlias = stableLet === JSON.stringify(b); // reported

const asserted = JSON.stringify(a) as unknown as string;
export const assertedAlias = asserted !== JSON.stringify(b); // reported

export const closure = withinClosure();
