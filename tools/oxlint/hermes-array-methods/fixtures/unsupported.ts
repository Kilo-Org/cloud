declare const values: number[];
declare const key: string;

const reversed = values.toReversed(); // reported
const reversedOptional = values?.toReversed(); // reported
const reversedComputed = values['toReversed'](); // reported
const reversedOptionalComputed = values?.['toReversed'](); // reported
const reversedOptionalCall = values.toReversed?.(); // reported
const sorted = values.toSorted(); // reported
const sortedOptional = values?.toSorted(); // reported
const sortedComputed = values['toSorted'](); // reported
const spliced = values.toSpliced(0, 1); // reported
const splicedComputed = values['toSpliced'](0, 1); // reported
const withValue = values.with(0, 1); // reported
const withOptional = values?.with(0, 1); // reported
const withComputed = values['with'](0, 1); // reported
const withOptionalComputed = values?.['with'](0, 1); // reported

export {
  reversed,
  reversedOptional,
  reversedComputed,
  reversedOptionalComputed,
  reversedOptionalCall,
  sorted,
  sortedOptional,
  sortedComputed,
  spliced,
  splicedComputed,
  withValue,
  withOptional,
  withComputed,
  withOptionalComputed,
  key,
};
