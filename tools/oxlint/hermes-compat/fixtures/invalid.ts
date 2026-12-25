declare const values: number[];
declare const maybeValues: number[] | undefined;

export const flagged = [
  values.toSorted(), // reported
  values.toReversed(), // reported
  values.toSpliced(0, 1), // reported
  values.with(0, 1), // reported
  values.findLast(value => value > 0), // reported
  values.findLastIndex(value => value > 0), // reported
  maybeValues?.toReversed(), // reported
  values['toSorted'](), // reported
  values?.['findLastIndex'](value => value > 0), // reported
  (values as readonly number[]).toReversed(), // reported
];
