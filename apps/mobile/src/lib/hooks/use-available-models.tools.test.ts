import { describe, expect, it, vi } from 'vitest';

import { OpenRouterModelsResponseSchema, toModelOptions } from './use-available-models';

vi.mock('expo-secure-store', () => ({}));
vi.mock('@tanstack/react-query', () => ({}));
vi.mock('@/lib/config', () => ({
  API_BASE_URL: 'https://api.example.com',
  WEB_BASE_URL: 'https://api.example.com',
}));
vi.mock('@/lib/storage-keys', () => ({
  ACTIVE_USER_ID_KEY: 'active-user-id',
  APP_UNLOCK_ENABLED_KEY: 'app-unlock-enabled',
  AUTH_TOKEN_KEY: 'mock-token',
  LIVE_ACTIVITY_KEY: 'live-activity-enabled',
  ORGANIZATION_STORAGE_KEY: 'organization',
}));

describe('toModelOptions tool support', () => {
  it('maps supported_parameters to supportsTools and leaves it undefined when omitted', () => {
    const options = toModelOptions(
      {
        data: [
          { id: 'with-tools', name: 'With Tools', supported_parameters: ['temperature', 'tools'] },
          { id: 'no-tools', name: 'No Tools', supported_parameters: ['temperature'] },
          { id: 'omitted', name: 'Omitted' },
        ],
      },
      'en'
    );
    const byId = new Map(options.map(option => [option.id, option]));
    expect(byId.get('with-tools')?.supportsTools).toBe(true);
    expect(byId.get('no-tools')?.supportsTools).toBe(false);
    expect(byId.get('omitted')?.supportsTools).toBeUndefined();
  });
});

describe('OpenRouterModelsResponseSchema supported_parameters', () => {
  it('parses optional supported_parameters without requiring it', () => {
    const parsed = OpenRouterModelsResponseSchema.parse({
      data: [
        { id: 'a', name: 'A', supported_parameters: ['tools', 'temperature'] },
        { id: 'b', name: 'B' },
      ],
    });
    expect(parsed.data.map(entry => entry.supported_parameters)).toEqual([
      ['tools', 'temperature'],
      undefined,
    ]);
  });
});
