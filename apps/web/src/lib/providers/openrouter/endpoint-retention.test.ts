import { expect, test } from '@jest/globals';
import type { OpenRouterModel } from '@kilocode/db/schema-types';
import { openRouterRetention, openRouterZdrSource } from './endpoint-retention';

const id = 'openai/gpt-6.3-astra';
const provider = {
  slug: 'openai',
  name: 'OpenAI',
  displayName: 'OpenAI',
  dataPolicy: { training: false, retainsPrompts: true, canPublish: false },
};
const model: OpenRouterModel = {
  slug: id,
  name: 'Astra',
  author: 'openai',
  group: '',
  description: '',
  updated_at: null,
  context_length: 1,
  input_modalities: ['text'],
  output_modalities: ['text'],
  endpoint: {
    provider_display_name: 'OpenAI',
    variant: 'standard',
    is_free: false,
    pricing: { prompt: '1', completion: '2' },
    data_policy: { retainsPrompts: false, safetyRetention: false },
  },
};
const models = {
  [id]: {
    id,
    name: 'Astra',
    endpoints: [{ tag: 'openai' }, { tag: 'openai/fast' }, { tag: 'amazon-bedrock/global' }],
  },
};
const standard = { model_id: id, tag: 'openai', safety_retention: false };
const fast = { model_id: id, tag: 'openai/fast', safety_retention: true };

function inventory(...entries: unknown[]) {
  const others = Array.from({ length: 100 }, (_, i) => ({
    ...standard,
    model_id: `vendor/model-${i}`,
  }));
  return openRouterZdrSource.parse({ data: [...others, ...entries] });
}

test('uses every route of the provider, not just the ZDR card or another provider', () => {
  const routes = inventory(standard, fast);
  expect(openRouterRetention(model, provider, models, routes)).toEqual({
    retainsPrompts: false,
    safetyRetention: true,
  });
  const strict = inventory(standard, { ...fast, safety_retention: false });
  expect(openRouterRetention(model, provider, models, strict)).toEqual({ retainsPrompts: false });
});

test('one non-ZDR tag prevents a guarantee even if another variant covers the same tag', () => {
  const routes = inventory(standard, { ...fast, model_id: `${id}:free` });
  expect(openRouterRetention(model, provider, models, routes)).toEqual({ retainsPrompts: true });
});

test('falls back to the provider when the inventory or tag information is unavailable', () => {
  const routes = inventory(standard, fast);
  expect(openRouterRetention(model, provider, models, null)).toEqual({ retainsPrompts: true });
  expect(openRouterRetention(model, provider, {}, routes)).toEqual({ retainsPrompts: true });
  expect(
    openRouterRetention(
      model,
      provider,
      { [id]: { id, name: 'Astra', endpoints: [standard, {}] } },
      routes
    )
  ).toEqual({ retainsPrompts: true });
});

test('skips a malformed entry without granting its route ZDR or losing valid routes', () => {
  const routes = inventory(standard, { model_id: id, tag: 'openai/fast' });
  expect(routes.get(id)?.get('openai')).toBe('zdr');
  expect(openRouterRetention(model, provider, models, routes)).toEqual({ retainsPrompts: true });
});

test('normalizes casing and whitespace while preserving the full route tier', () => {
  const routes = inventory(
    { ...standard, model_id: id.toUpperCase() },
    { ...fast, tag: ' OpenAI/Fast ' }
  );
  const endpoints = [{ tag: 'OpenAI' }, { tag: 'OPENAI/fast ' }];
  expect(
    openRouterRetention(model, provider, { [id]: { id, name: 'Astra', endpoints } }, routes)
  ).toEqual({ retainsPrompts: false, safetyRetention: true });
});

test('rejects a truncated inventory even if it includes a valid route', () => {
  expect(() => openRouterZdrSource.parse({ data: [standard] })).toThrow(/fewer than/);
});
