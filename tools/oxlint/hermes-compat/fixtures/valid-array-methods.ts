declare const items: string[];
declare const toReversed: (value: string[]) => string[];
declare const builder: { with: (value: string) => string };

type Reversed = ReturnType<typeof toReversed>;

export function validArrayMethods() {
  items.reverse();
  items.sort();
  items.splice(0, 1);
  items.slice().reverse();
  items.find(item => item === 'a');
  items.findIndex(item => item === 'a');
  items.at(-1);

  const property = items.toReversed;
  const computedProperty = items['toSorted'];

  toReversed(items);
  builder.with('segment');
  items.with(0);
  Array.prototype.with.call(items, 0);
  Array.prototype.with.apply(items, [0]);
  Array.prototype.toReversed;
  const typeOnly: readonly string[] = items;

  return [property, computedProperty, typeOnly] satisfies readonly unknown[];
}
