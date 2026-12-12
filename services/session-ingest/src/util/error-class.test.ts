import { createRequire } from 'node:module';
import { expect, it } from 'vitest';
import { errorClass } from './error-class';

it('classifies a pg DatabaseError whose protocol name is error', () => {
  const requireFromDb = createRequire(import.meta.resolve('@kilocode/db/client'));
  const requireFromPg = createRequire(requireFromDb.resolve('pg'));
  const {
    DatabaseError,
  }: {
    DatabaseError: new (message: string, length: number, name: 'error') => Error;
  } = requireFromPg('pg-protocol');
  const error = Object.assign(new DatabaseError('fixture database failure', 0, 'error'), {
    code: '57P01',
  });

  expect(errorClass(error)).toBe('DatabaseError');
});
