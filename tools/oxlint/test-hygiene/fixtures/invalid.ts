declare const it: {
  (name: string, fn?: () => void): void;
  (name: string, opts: { timeout: number }, fn: () => void): void;
  each(cases: unknown[]): (name: string, fn: () => void) => void;
};
declare function test(name: string, fn?: () => void): void;
declare function expect(
  value: unknown,
  message?: string
): {
  toBe(expected: unknown): void;
  toEqual(expected: unknown): void;
  toStrictEqual(expected: unknown): void;
  toBeNull(): void;
  toBeUndefined(): void;
  toBeTruthy(): void;
  toBeFalsy(): void;
  not: { toBe(expected: unknown): void; toBeTruthy(): void; toBeFalsy(): void };
};

it('empty arrow body', () => {}); // reported:no-empty-test
test('empty function body', function () {}); // reported:no-empty-test
it('empty with options', { timeout: 1000 }, () => {}); // reported:no-empty-test
it.each([1, 2])('empty parameterized %s', () => {}); // reported:no-empty-test

it('tautological assertions', () => {
  const actual = 42;
  expect(true).toBe(true); // reported:no-tautological-expect
  expect(true, 'custom message').toBe(true); // reported:no-tautological-expect
  expect(42).toStrictEqual(42); // reported:no-tautological-expect
  expect(-1).toBe(-1); // reported:no-tautological-expect
  expect('same').toEqual('same'); // reported:no-tautological-expect
  expect(null).toBeNull(); // reported:no-tautological-expect
  expect(undefined).toBeUndefined(); // reported:no-tautological-expect
  expect(true).toBeTruthy(); // reported:no-tautological-expect
  expect(false).toBeFalsy(); // reported:no-tautological-expect
  expect(true).not.toBeFalsy(); // reported:no-tautological-expect
  expect(false).not.toBeTruthy(); // reported:no-tautological-expect
  expect(actual).toBe(actual); // reported:no-tautological-expect
});
