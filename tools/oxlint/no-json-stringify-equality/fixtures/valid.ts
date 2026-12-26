declare const left: unknown;
declare const right: unknown;
declare const snapshot: string;
declare const custom: { stringify: (value: unknown) => string };
declare const otherJson: { stringify: (value: unknown) => string };
declare const nested: { stringify: (value: unknown) => { stringify: (value: unknown) => string } };

const stringify = (value: unknown) => String(value);

export const singleSidedRight = JSON.stringify(left) === snapshot;
export const singleSidedLeft = snapshot !== JSON.stringify(right);
export const literalComparison = JSON.stringify(left) == '{"key":"value"}';
export const computedSnapshot = snapshot != JSON.stringify(right);
export const nullComparison = JSON.stringify(left) === null;
export const customMethod = custom.stringify(left) === custom.stringify(right);
export const nonJsonGlobal =
  globalThis.JSONLike.stringify(left) === globalThis.JSONLike.stringify(right);
export const bracketMethod = otherJson['stringify'](left) === otherJson['stringify'](right);
export const nestedMethod =
  nested.stringify(left).stringify(right) === nested.stringify(left).stringify(right);
export const parsedComparison = JSON.parse(JSON.stringify(left)) === JSON.stringify(right);
export const standaloneCall = JSON.stringify(left);
export const nonEqualityOperator = JSON.stringify(left) + JSON.stringify(right);
export const relationalComparison = JSON.stringify(left) <= JSON.stringify(right);
export const identityComparison = stringify === JSON.stringify;
