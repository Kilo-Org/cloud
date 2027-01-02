import { expect, it } from '@jest/globals';
import { headquartersOptions, matchesHeadquarters } from './ProviderCountry';

it('offers and matches provider headquarters by country code', () => {
  expect(
    headquartersOptions([
      { headquarters: 'us' },
      { headquarters: 'DE' },
      { headquarters: 'US' },
      { headquarters: 'kp' },
      {},
    ])
  ).toEqual(['DE', 'KP', 'US']);
  expect(matchesHeadquarters({ headquarters: 'us' }, ['US'])).toBe(true);
  expect(matchesHeadquarters({ headquarters: 'kp' }, ['KP'])).toBe(true);
  expect(matchesHeadquarters({ headquarters: 'US' }, ['DE'])).toBe(false);
  expect(matchesHeadquarters({}, ['DE'])).toBe(false);
  expect(matchesHeadquarters({}, [])).toBe(true);
});
