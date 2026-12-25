declare const values: number[];
declare const maybeValues: number[] | undefined;
declare const key: string;
declare function toReversed(input: number[]): number[];
declare function findLast(
  input: number[],
  predicate: (value: number) => boolean
): number | undefined;

const copied = [...values];
copied.sort((left, right) => left - right);
copied.reverse();
copied.splice(0, 1);
values.find(value => value > 0);
values.findIndex(value => value > 0);
for (let index = values.length - 1; index >= 0; index -= 1) {
  values[index];
}

export const allowed = [
  toReversed(values),
  findLast(values, value => value > 0),
  copied,
  maybeValues?.find(value => value > 0),
  values.findLast,
  maybeValues?.findLastIndex,
  values.with,
  values[key],
];
