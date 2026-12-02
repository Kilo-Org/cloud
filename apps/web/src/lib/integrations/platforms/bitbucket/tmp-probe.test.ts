import { jest, expect, it } from '@jest/globals';
import { db } from '@kilocode/web-shared/lib/drizzle';

jest.mock('./forge-token-mint', () => ({ mintForgeAccountToken: jest.fn() }));
import { mintForgeAccountToken } from './forge-token-mint';

it('probe', () => {
  console.log('PROBE2 isMock=', jest.isMockFunction(mintForgeAccountToken), typeof db);
  expect(true).toBe(true);
});
