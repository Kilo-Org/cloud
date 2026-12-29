declare function it(name: string, fn?: () => void): void;
declare function test(name: string, fn?: () => void): void;
declare function expect(value: unknown): {
  toBe(expected: unknown): void;
  toEqual(expected: unknown): void;
  toBeNull(): void;
  toBeUndefined(): void;
  toBeTruthy(): void;
  not: { toBe(expected: unknown): void };
};

it('empty arrow body', () => {}); // reported
test('empty function body', function () {}); // reported

it('tautological assertions', () => {
  const actual = 42;
  expect(true).toBe(true); // reported
  expect('same').toEqual('same'); // reported
  expect(null).toBeNull(); // reported
  expect(undefined).toBeUndefined(); // reported
  expect(true).toBeTruthy(); // reported
  expect(actual).toBe(actual); // reported
});
