import { describe, expect, it } from 'vitest';
import {
  webSearchPreferenceSchema as sharedPreferenceSchema,
  webSearchProviderSchema as sharedProviderSchema,
  webSearchProviders as sharedProviders,
} from '@kilocode/app-shared/cloud-agent';
import { webSearchPreferenceSchema as profilePreferenceSchema } from '@kilocode/cloud-agent-profile';
import {
  webSearchPreferenceSchema,
  webSearchProviderSchema,
  webSearchProviders,
} from './web-search-provider.js';

describe('web search preference parity', () => {
  it('keeps the wrapper mirror aligned with the shared provider contract', () => {
    expect(webSearchProviderSchema.options).toEqual(sharedProviderSchema.options);
    expect(webSearchProviders).toEqual(sharedProviders);
  });

  it('accepts and rejects the same values on every side', () => {
    const cases: unknown[] = [
      'default',
      'off',
      ...sharedProviderSchema.options,
      'retired-provider',
      'Exa',
      '',
      undefined,
      null,
    ];
    for (const value of cases) {
      const shared = sharedPreferenceSchema.safeParse(value);
      const profile = profilePreferenceSchema.safeParse(value);
      const runtime = webSearchPreferenceSchema.safeParse(value);
      expect(profile.success).toBe(shared.success);
      expect(runtime.success).toBe(shared.success);
      if (shared.success && profile.success && runtime.success) {
        expect(profile.data).toBe(shared.data);
        expect(runtime.data).toBe(shared.data);
      }
    }
  });
});
