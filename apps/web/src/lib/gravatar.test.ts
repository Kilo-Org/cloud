import { expect, it } from '@jest/globals';
import { getGravatarUrl } from './gravatar';

it('uses the Gravatar SHA-256 example for both admin and demo avatar URLs', () => {
  const hash = '84059b07d4be67b806386c0aad8070a23f18836bbaae342275dc0a83414c32ee';
  expect(getGravatarUrl(' MyEmailAddress@example.com ', 'mp')).toBe(
    `https://www.gravatar.com/avatar/${hash}?s=80&d=mp`
  );
  expect(getGravatarUrl('myemailaddress@example.com', 'identicon')).toBe(
    `https://www.gravatar.com/avatar/${hash}?s=80&d=identicon`
  );
});
