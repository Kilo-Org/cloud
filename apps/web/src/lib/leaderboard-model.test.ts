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

  test('falls back to the normalized requested alias when the served model normalizes to empty', async () => {
    await expect(resolveLeaderboardModel('~deepseek/unresolved-latest', ':nitro')).resolves.toBe(
      'unresolved-latest'
    );
  });
});
