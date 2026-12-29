declare const it: ((name: string, fn?: () => void) => void) & {
  skip(name: string, fn?: () => void): void;
  todo(name: string): void;
  fixme(name: string, fn?: () => void): void;
  each(cases: unknown[]): (name: string, fn: () => void) => void;
};
declare const test: {
  describe(name: string, fn: () => void): void;
  step(name: string, fn: () => void): void;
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
test.describe('non-test member call is ignored', () => {});
test.step('playwright step is ignored', () => {});
it.each([1])('parameterized with body is allowed', () => {
  expect(compute(1)).toBe(2);
});
