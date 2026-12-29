declare const it: ((name: string, fn?: () => void) => void) & {
  skip(name: string, fn?: () => void): void;
  todo(name: string): void;
  fixme(name: string, fn?: () => void): void;
};
declare function expect(value: unknown): {
  toBe(expected: unknown): void;
  toEqual(expected: unknown): void;
  not: { toBe(expected: unknown): void };
};

function compute(n: number): number {
  return n + 1;
}

it('asserts real computed output', () => {
  const actual = compute(1);
  const expected = 2;
  expect(actual).toBe(expected);
  expect(actual).not.toBe(1);
});

it.skip('skipped placeholder is allowed', () => {});
it.todo('todo placeholder is allowed');
it.fixme('fixme placeholder is allowed', () => {});
