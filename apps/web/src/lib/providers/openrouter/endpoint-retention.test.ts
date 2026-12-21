import { expect, test } from '@jest/globals';
import type { OpenRouterModel } from '@kilocode/db/schema-types';
import { openRouterModelPolicy, openRouterZdrSource, type ZdrRoutes } from './endpoint-retention';
import type { GatewayModelMap } from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-model-metadata';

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

function retention(routes: ZdrRoutes | null, inventory: GatewayModelMap = models) {
  return openRouterModelPolicy(id, [model], provider, inventory, routes).retention;
}

test('uses every route of the provider, not just the ZDR card or another provider', () => {
  const routes = inventory(standard, fast);
  expect(retention(routes)).toEqual({
    retainsPrompts: false,
    safetyRetention: true,
  });
  const strict = inventory(standard, { ...fast, safety_retention: false });
  expect(retention(strict)).toEqual({ retainsPrompts: false });
});

test('one non-ZDR tag prevents a guarantee even if another variant covers the same tag', () => {
  const routes = inventory(standard, { ...fast, model_id: `${id}:free` });
  expect(retention(routes)).toEqual({ retainsPrompts: true });
});

test('falls back to the provider when the inventory or tag information is unavailable', () => {
  const routes = inventory(standard, fast);
  expect(retention(null)).toEqual({ retainsPrompts: true });
  expect(retention(routes, {})).toEqual({ retainsPrompts: true });
  expect(retention(routes, { [id]: { id, name: 'Astra', endpoints: [standard, {}] } })).toEqual({
    retainsPrompts: true,
  });
});

test('skips a malformed entry without granting its route ZDR or losing valid routes', () => {
  const routes = inventory(standard, { model_id: id, tag: 'openai/fast' });
  expect(routes.get(id)?.get('openai')).toBe('zdr');
  expect(retention(routes)).toEqual({ retainsPrompts: true });
});

test('normalizes casing and whitespace while preserving the full route tier', () => {
  const routes = inventory(
    { ...standard, model_id: id.toUpperCase() },
    { ...fast, tag: ' OpenAI/Fast ' }
  );
  const endpoints = [{ tag: 'OpenAI' }, { tag: 'OPENAI/fast ' }];
  expect(retention(routes, { [id]: { id, name: 'Astra', endpoints } })).toEqual({
    retainsPrompts: false,
    safetyRetention: true,
  });
});

test('rejects a truncated inventory even if it includes a valid route', () => {
  expect(() => openRouterZdrSource.parse({ data: [standard] })).toThrow(/fewer than/);
});
