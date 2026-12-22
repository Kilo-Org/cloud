import { beforeEach, describe, expect, jest, test } from '@jest/globals';
import type * as GatewayModelsCache from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import type * as LeaderboardModelModule from './leaderboard-model';

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache', () => ({
  resolveOpenRouterModelAlias: jest.fn(),
}));

// This repo's transform does not hoist `jest.mock` above the static imports, so
// the mocked module and the module under test are required here.
const { resolveOpenRouterModelAlias } = jest.requireMock<typeof GatewayModelsCache>(
  '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache'
);
const { normalizeLeaderboardModel, resolveLeaderboardModel } =
  jest.requireActual<typeof LeaderboardModelModule>('./leaderboard-model');

describe('normalizeLeaderboardModel', () => {
  test.each([
    ['anthropic/claude-sonnet-4.5', 'claude-sonnet-4.5'],
    ['vendor/anthropic/claude-sonnet-4.5', 'claude-sonnet-4.5'],
    ['claude-sonnet-4.5', 'claude-sonnet-4.5'],
    ['acme/model/', 'model'],
    [' acme/model ', 'model'],
    ['openrouter/auto', 'openrouter/auto'],
    ['openrouter/free', 'openrouter/free'],
    ['acme/model:free', 'model:free'],
    ['acme/model:nitro', 'model'],
    ['acme/model:exacto:free', 'model'],
    ['~deepseek/unresolved-latest', 'unresolved-latest'],
  ])('%s -> %s', (model, expected) => {
    expect(normalizeLeaderboardModel(model)).toBe(expected);
  });
});

describe('resolveLeaderboardModel', () => {
  beforeEach(() => {
    jest
      .mocked(resolveOpenRouterModelAlias)
      .mockReset()
      .mockImplementation(async model => model);
  });

  test.each([
    ['~openai/gpt-sol-latest', 'global.openai.gpt-6.2-sol', 'gpt-6.2-sol'],
    ['~x-ai/grok-latest', 'global.xai.grok-4.7', 'grok-4.7'],
    ['~anthropic/claude-haiku-latest', 'claude-haiku-5-5', 'claude-haiku-5.5'],
    ['~anthropic/claude-haiku-latest', 'claude-haiku-5-20260101', 'claude-haiku-5-20260101'],
    ['~z-ai/glm-flash-latest', 'zai-glm-5-3-flash', 'glm-5.3-flash'],
    ['~z-ai/glm-latest:free', 'zai/glm-5.3', 'glm-5.3:free'],
    ['~z-ai/glm-latest:free', 'z-ai/glm-5.3:free', 'glm-5.3:free'],
  ])('attributes %s served as %s to %s', async (alias, served, expected) => {
    await expect(resolveLeaderboardModel(alias, served)).resolves.toBe(expected);
  });

  test.each([undefined, '  ', ':nitro', '~vendor/model-latest'])(
    'uses the gateway target when the served ID is unusable: %s',
    async served => {
      jest.mocked(resolveOpenRouterModelAlias).mockResolvedValue('vendor/model-v2');
      await expect(resolveLeaderboardModel('~vendor/model-latest', served)).resolves.toBe(
        'model-v2'
      );
    }
  );

  test('falls back to the normalized requested alias when the served model normalizes to empty', async () => {
    await expect(resolveLeaderboardModel('~deepseek/unresolved-latest', ':nitro')).resolves.toBe(
      'unresolved-latest'
    );
  });
});
