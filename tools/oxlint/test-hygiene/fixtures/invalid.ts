declare const it: {
  (name: string, fn?: () => void): void;
  (name: string, opts: { timeout: number }, fn: () => void): void;
  each(cases: unknown[]): (name: string, fn: () => void) => void;
};
declare function test(name: string, fn?: () => void): void;
declare function expect(value: unknown): {
  toBe(expected: unknown): void;
  toEqual(expected: unknown): void;
  toBeNull(): void;
  toBeUndefined(): void;
  toBeTruthy(): void;
  toBeFalsy(): void;
  not: { toBe(expected: unknown): void; toBeTruthy(): void; toBeFalsy(): void };
};

it('empty arrow body', () => {}); // reported
test('empty function body', function () {}); // reported
it('empty with options', { timeout: 1000 }, () => {}); // reported
it.each([1, 2])('empty parameterized %s', () => {}); // reported

it('tautological assertions', () => {
  const actual = 42;
  expect(true).toBe(true); // reported
  expect('same').toEqual('same'); // reported
  expect(null).toBeNull(); // reported
  expect(undefined).toBeUndefined(); // reported
  expect(true).toBeTruthy(); // reported
  expect(true).not.toBeFalsy(); // reported
  expect(false).not.toBeTruthy(); // reported
  expect(actual).toBe(actual); // reported
});
