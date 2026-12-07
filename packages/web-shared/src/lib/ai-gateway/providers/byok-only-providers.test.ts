import { describe, expect, it } from '@jest/globals';
import { ByokOnlyProvidersConfigSchema } from '@kilocode/db/schema-types';
import {
  byokOnlyProviderRulesFor,
  byokOnlyProvidersForModel,
  DEFAULT_BYOK_ONLY_PROVIDERS_CONFIG,
  resolveByokOnlyProviders,
} from '@kilocode/web-shared/lib/ai-gateway/providers/byok-only-providers';

describe('DEFAULT_BYOK_ONLY_PROVIDERS_CONFIG', () => {
  it('is a valid config', () => {
    expect(ByokOnlyProvidersConfigSchema.parse(DEFAULT_BYOK_ONLY_PROVIDERS_CONFIG)).toEqual(
      DEFAULT_BYOK_ONLY_PROVIDERS_CONFIG
    );
  });

  it.each([
    ['anthropic/claude-opus-5', false, ['anthropic']],
    ['anthropic/claude-opus-5', true, []],
    ['openai/gpt-5.5', false, ['amazon-bedrock']],
    ['openai/gpt-5.5', true, ['amazon-bedrock']],
    ['openai/o3', false, ['amazon-bedrock']],
    ['~openai/gpt-latest', true, ['amazon-bedrock']],
    ['openai/gpt-oss-120b', false, []],
    ['moonshotai/kimi-k3', false, []],
  ] as const)(
    'for %s with non-trial enterprise=%s ignores %j',
    (model, isNonTrialEnterprise, expected) => {
      expect(
        resolveByokOnlyProviders(DEFAULT_BYOK_ONLY_PROVIDERS_CONFIG, model, isNonTrialEnterprise)
      ).toEqual(expected);
    }
  );
});

describe('resolveByokOnlyProviders', () => {
  const config = {
    rules: [
      { includes: ['claude'], providers: ['anthropic', 'azure'], includePaidEnterprise: false },
      {
        includes: ['claude'],
        excludes: ['haiku'],
        providers: ['azure', 'google-vertex'],
        includePaidEnterprise: true,
      },
    ],
  };

  it('combines the providers of every matching rule', () => {
    expect(resolveByokOnlyProviders(config, 'anthropic/claude-opus-5', false)).toEqual([
      'anthropic',
      'azure',
      'google-vertex',
    ]);
  });

  it('applies only rules that include paid enterprise to non-trial enterprise organizations', () => {
    expect(resolveByokOnlyProviders(config, 'anthropic/claude-opus-5', true)).toEqual([
      'azure',
      'google-vertex',
    ]);
  });

  it('skips a rule whose excludes match', () => {
    expect(resolveByokOnlyProviders(config, 'anthropic/claude-haiku-5', true)).toEqual([]);
  });

  it('ignores nothing without rules', () => {
    expect(resolveByokOnlyProviders({ rules: [] }, 'anthropic/claude-opus-5', false)).toEqual([]);
  });
});

describe('byokOnlyProviderRulesFor', () => {
  it('drops includePaidEnterprise from the rules it keeps', () => {
    const rules = byokOnlyProviderRulesFor(DEFAULT_BYOK_ONLY_PROVIDERS_CONFIG, true);
    expect(rules).toEqual([
      { includes: ['openai', 'gpt'], excludes: ['gpt-oss'], providers: ['amazon-bedrock'] },
    ]);
    expect(byokOnlyProvidersForModel(rules, 'openai/gpt-5.5')).toEqual(['amazon-bedrock']);
  });
});
