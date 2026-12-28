import { generateMock } from '@anatine/zod-mock';
import type { OpenRouterProvider } from '@/components/models/util';
import type { OpenRouterModel } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/openrouter-types';
import { OpenRouterModel as OpenRouterModelSchema } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/openrouter-types';
import { mockDataRng as rng, randomChoice, randomBoolean, randomInt } from './random';
import {
  MODELS,
  PROVIDER_DESCRIPTION_ADJECTIVES,
  PROVIDER_HEADQUARTERS,
  PROVIDERS,
} from './constants';

function toDisplayName(slug: string): string {
  if (!slug) return slug;
  return slug.charAt(0).toUpperCase() + slug.slice(1);
}

function generateModel(): OpenRouterModel {
  const base = generateMock(OpenRouterModelSchema) as Partial<OpenRouterModel> | null | undefined;
  const modelName = randomChoice(rng, MODELS);

  // Ensure all required fields have defaults
  const inputModalities =
    Array.isArray(base?.input_modalities) && base.input_modalities.length > 0
      ? base.input_modalities
      : ['text'];
  const outputModalities =
    Array.isArray(base?.output_modalities) && base.output_modalities.length > 0
      ? base.output_modalities
      : ['text'];

  return {
    slug: base?.slug ?? `${randomChoice(rng, PROVIDERS)}/${modelName}`,
    name: modelName,
    author: toDisplayName(randomChoice(rng, PROVIDERS)),
    description:
      base?.description ?? `A ${randomChoice(rng, PROVIDER_DESCRIPTION_ADJECTIVES)} AI model`,
    context_length: base?.context_length ?? 100000,
    input_modalities: inputModalities,
    output_modalities: outputModalities,
    group: base?.group ?? 'default',
    updated_at: base?.updated_at ?? new Date().toISOString(),
    endpoint: base?.endpoint ?? null,
  };
}

export function generateProvider(): OpenRouterProvider {
  const slug = randomChoice(rng, PROVIDERS);
  const providerName = toDisplayName(slug);
  const noTraining = !randomBoolean(rng);
  // Draw even when training rules out ZDR, so later mock values do not shift.
  const retainsPrompts = randomBoolean(rng);

  return {
    name: providerName,
    displayName: providerName,
    slug,
    dataPolicy: {
      noTraining,
      zdr: noTraining && !retainsPrompts,
      canPublish: randomBoolean(rng),
    },
    headquarters: randomChoice(rng, PROVIDER_HEADQUARTERS),
    models: Array.from({ length: randomInt(rng, 1, 3) }, generateModel),
  };
}

export function generateAnthropicProvider(): OpenRouterProvider {
  const provider = generateProvider();

  return {
    ...provider,
    name: 'Anthropic',
    displayName: 'Anthropic',
    slug: 'anthropic',
    dataPolicy: {
      noTraining: true,
      zdr: false,
      canPublish: false,
    },
    headquarters: 'US',
    models: Array.from({ length: randomInt(rng, 2, 3) }, generateModel),
  };
}

export const mockAnthropicProvider = generateAnthropicProvider();
