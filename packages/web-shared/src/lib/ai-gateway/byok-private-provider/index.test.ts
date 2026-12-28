import {
  BYOK_PRIVATE_PROVIDER_ID_PREFIX,
  BYOK_PRIVATE_PROVIDER_ID_SUFFIX_ALPHABET,
  BYOK_PRIVATE_PROVIDER_ID_SUFFIX_LENGTH,
  ByokPrivateProviderIdSchema,
  isByokPrivateProviderId,
} from '@kilocode/db/schema-types';
import { describe, expect, it } from '@jest/globals';
import { generateByokPrivateProviderId } from './index';

describe('generateByokPrivateProviderId', () => {
  it('generates ids that match the canonical schema format', () => {
    for (let i = 0; i < 100; i++) {
      const id = generateByokPrivateProviderId();
      expect(id.startsWith(BYOK_PRIVATE_PROVIDER_ID_PREFIX)).toBe(true);
      const suffix = id.slice(BYOK_PRIVATE_PROVIDER_ID_PREFIX.length);
      expect(suffix).toHaveLength(BYOK_PRIVATE_PROVIDER_ID_SUFFIX_LENGTH);
      for (const char of suffix) {
        expect(BYOK_PRIVATE_PROVIDER_ID_SUFFIX_ALPHABET).toContain(char);
      }
      expect(isByokPrivateProviderId(id)).toBe(true);
      expect(ByokPrivateProviderIdSchema.safeParse(id).success).toBe(true);
    }
  });
});
