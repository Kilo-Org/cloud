declare const values: number[];
declare const key: 'toReversed';

const reversed = [...values].reverse();
const sorted = [...values].sort((left, right) => left - right);
const spliced = [...values].splice(0, 1);
const withValue = [...values].map((value, index) => (index === 0 ? 1 : value));
const lastIndex = values.findLastIndex(value => value > 0);
const last = values.at(-1);
const includes = values.includes;
const keyed = values[key]();
const text = 'values.toReversed(); values.toSorted(); values.with(0, 1);';
// values.toReversed() in a comment is not a call.
const isMethod = 'toReversed' in values;
const toReversed = () => values;
const local = toReversed();

export {
  reversed,
  sorted,
  spliced,
  withValue,
  lastIndex,
  last,
  includes,
  keyed,
  text,
  isMethod,
  local,
};
