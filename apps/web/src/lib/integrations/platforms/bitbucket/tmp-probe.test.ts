import { jest, expect, it } from '@jest/globals';

jest.mock('./forge-token-mint', () => ({ mintForgeAccountToken: jest.fn() }));
import { mintForgeAccountToken } from './forge-token-mint';

it('probe', () => {
  console.log('PROBE2 isMock=', jest.isMockFunction(mintForgeAccountToken), 'no-db');
  expect(true).toBe(true);
});
