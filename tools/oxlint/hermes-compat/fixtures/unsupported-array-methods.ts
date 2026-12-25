declare const items: string[];
declare const maybeItems: string[] | undefined;

export function unsupportedArrayMethods() {
  items.toReversed(); // reported
  items.toSorted(); // reported
  items.toSpliced(0, 1); // reported
  items.findLast(item => item === 'a'); // reported
  items.findLastIndex(item => item === 'a'); // reported
  items.with(0, 'b'); // reported

  maybeItems?.toReversed(); // reported
  maybeItems?.['toSorted'](); // reported
  items['toSpliced'](0, 1); // reported
  items['with'](0, 'b'); // reported

  (items as string[]).toReversed(); // reported
  (items satisfies string[]).findLast(item => item === 'a'); // reported
  items.findLastIndex(item => item === 'a'); // reported
  (items as unknown as string[]).with(0, 'b'); // reported

  Array.prototype.toReversed.call(items); // reported
  Array.prototype.toSorted.apply(items, []); // reported
  Array.prototype['findLast'].call(items, item => item === 'a'); // reported
  Array.prototype.with.call(items, 0, 'b'); // reported
  Array.prototype.with.apply(items, [0, 'b']); // reported
}
