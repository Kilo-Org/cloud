import { describe, expect, test } from '@jest/globals';
import { normalizeLeaderboardModel, resolveLeaderboardModel } from './leaderboard-model';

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
  test.each([
    ['~typesafe/jev-latest', 'typesafe/jev-1.14-20261014', 'jev-1.14'],
    ['~typesafe/jev-latest', 'typesafe/jev-1.16-20261216', 'jev-1.16'],
    ['~typesafe/jev-latest', 'typesafe-ai/jev-1.16.0', 'jev-1.16'],
    ['~typesafe/jev-latest', 'typesafe-ai/jev-1.16.1', 'jev-1.16.1'],
    ['~liquid/d1-ultra-latest', 'liquid/d1.3-ultra-20261130', 'd1.3-ultra'],
    ['~google/gemini-decision-latest', 'google/gemini-decision-2-20261215', 'gemini-decision-2'],
    [
      '~perplexity/guardian-decider-latest',
      'perplexity/guardian-1-decider-20261216',
      'guardian-1-decider',
    ],
    ['~recursive/flint-latest:free', 'recursive/flint-v1.1-20261202:free', 'flint-v1.1:free'],
    ['~moonshotai/kimi-pro-latest', 'moonshotai/kimi-k3.1-pro-20261023', 'kimi-k3.1-pro'],
    [
      '~deepseek/deepseek-flash-latest',
      'deepseek-ai/DeepSeek-V4.1-Flash-1214',
      'deepseek-v4.1-flash-1214',
    ],
    ['~deepseek/deepseek-flash-latest', 'deepseek-flash', 'deepseek-flash'],
    ['~openai/gpt-mini-latest', 'gpt-5.4-mini-2026-03-17', 'gpt-5.4-mini'],
    ['~openai/gpt-sol-latest', 'global.openai.gpt-6.2-sol', 'gpt-6.2-sol'],
    ['~x-ai/grok-latest', 'global.xai.grok-4.7', 'grok-4.7'],
    ['~anthropic/claude-haiku-latest', 'claude-haiku-5-5', 'claude-haiku-5.5'],
    ['~anthropic/claude-haiku-latest', 'claude-haiku-5-20260101', 'claude-haiku-5-20260101'],
    ['~z-ai/glm-flash-latest', 'zai-glm-5-3-flash', 'glm-5.3-flash'],
    ['~z-ai/glm-latest:free', 'zai/glm-5.3', 'glm-5.3:free'],
    ['~z-ai/glm-latest:free', 'z-ai/glm-5.3:free', 'glm-5.3:free'],
    ['~z-ai/glm-latest:free', 'z-ai/glm-5.3-20260816:free', 'glm-5.3:free'],
    ['~z-ai/glm-latest:free', 'zai-org/GLM-5.3', 'glm-5.3:free'],
    ['vendor/model-20261014', 'vendor/model', 'model-20261014'],
  ])('attributes %s served as %s to %s', (alias, served, expected) => {
    expect(resolveLeaderboardModel(alias, served)).toBe(expected);
  });

  test.each([null, '  ', ':nitro', 'unknown', '~vendor/model-latest', '~vendor/other-latest'])(
    'keeps the original alias when the served ID is unusable: %s',
    served => {
      expect(resolveLeaderboardModel('~vendor/model-latest:free', served)).toBe(
        'model-latest:free'
      );
    }
  );
});
