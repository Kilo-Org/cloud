import { exitCodeForOutcome } from '@/scripts/lib/script-outcome';

test('resolving nothing exits 0', () => {
  expect(exitCodeForOutcome(undefined)).toBe(0);
});

test.each([0, 1, 3, 255])('an exitCode of %p is used as is', exitCode => {
  expect(exitCodeForOutcome({ exitCode })).toBe(exitCode);
});

test.each([
  ['NaN', { exitCode: NaN }, 'NaN'],
  ['a fraction', { exitCode: 1.5 }, '1.5'],
  ['a negative code', { exitCode: -1 }, '-1'],
  ['a code above 255', { exitCode: 256 }, '256'],
  ['Infinity', { exitCode: Infinity }, 'Infinity'],
  ['a numeric string', { exitCode: '3' }, '3'],
  ['a non-object', 7, 'undefined'],
  ['null', null, 'undefined'],
  ['a missing field', {}, 'undefined'],
  ['an inherited field', Object.create({ exitCode: 3 }), 'undefined'],
])('%s is rejected', (_name, outcome, shown) => {
  expect(() => exitCodeForOutcome(outcome)).toThrow(`run() resolved invalid exitCode ${shown}`);
});
