import { describe, expect, test } from '@jest/globals';
import {
  OpenRouterInferenceProviderIdSchema,
  openRouterToVercelInferenceProviderId,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';
import { normalizePublicInferenceProvider } from './public-inference-provider';

describe('normalizePublicInferenceProvider', () => {
  test.each([
    ['  future provider  ', 'futureprovider', 'Future Provider'],
    ['future-provider', 'futureprovider', 'Future Provider'],
    ['future_provider', 'futureprovider', 'Future Provider'],
    ['future--__provider', 'futureprovider', 'Future Provider'],
    ['__FUTURE-PROVIDER--', 'futureprovider', 'Future Provider'],
    ['DEEPINFRA', 'deepinfra', 'DeepInfra'],
    ['amazon-bedrock', 'bedrock', 'Amazon Bedrock'],
    ['together_ai', 'together', 'Together AI'],
    ['meituan', 'meituan', 'Meituan LongCat'],
    ['boundless', 'boundless', 'Boundless'],
    ['particle', 'particle', 'Particle AI'],
    ['runinfra', 'runinfra', 'RunInfra'],
    ['runware', 'runware', 'Runware'],
    ['xAI', 'xai', 'SpaceXSI'],
    ['x-ai', 'xai', 'SpaceXSI'],
    ['x_ai', 'xai', 'SpaceXSI'],
    ['X.AI', 'xai', 'SpaceXSI'],
    ['SpaceXAI', 'xai', 'SpaceXSI'],
  ])('normalizes %s to its provider key and display name', (provider, key, name) => {
    expect(normalizePublicInferenceProvider(provider)).toEqual({ key, name });
  });

  test.each([
    ['amazon-bedrock', 'bedrock'],
    ['bedrock', 'bedrock'],
    ['blackbox', 'blackbox'],
    ['claudeaws', 'claudeplatformonaws'],
    ['claude-on-aws', 'claudeplatformonaws'],
    ['custom', 'other'],
    ['direct-byok', 'other'],
    ['fireworks', 'fireworks'],
    ['friendli', 'friendli'],
    ['Google AI Studio', 'google'],
    ['google-vertex', 'google'],
    ['longcat', 'meituan'],
    ['martian', 'stealth'],
    ['novita', 'novita'],
    ['Particle AI', 'particle'],
    ['particle', 'particle'],
    ['sakana', 'sakana'],
    ['Sakana AI', 'sakana'],
    ['seed', 'bytedance'],
    ['SpaceXAI', 'xai'],
    ['SpaceXSI', 'xai'],
    ['togetherai', 'together'],
    ['unknown', 'other'],
    ['pareto-inference', 'pareto'],
    ['typesafe', 'typesafe'],
    ['typesafe-ai', 'typesafe'],
    ['vertex', 'google'],
    ['vertexAnthropic', 'google'],
    ['wandb', 'wandb'],
    ['x-ai', 'xai'],
  ])('deduplicates %s with its canonical display name', (provider, key) => {
    const normalized = normalizePublicInferenceProvider(provider);

    expect(normalized.key).toBe(key);
    expect(normalizePublicInferenceProvider(normalized.name)).toEqual(normalized);
  });

  test.each(OpenRouterInferenceProviderIdSchema.options)(
    'collapses the canonical pair for %s onto one public provider',
    openRouterId => {
      const vercelId = openRouterToVercelInferenceProviderId(openRouterId);
      const normalized = normalizePublicInferenceProvider(openRouterId);

      expect(normalizePublicInferenceProvider(vercelId)).toEqual(normalized);
      expect(normalizePublicInferenceProvider(normalized.name)).toEqual(normalized);
    }
  );

  test.each([
    ['ai21', 'AI21 Labs'],
    ['aionlabs', 'Aion Labs'],
    ['akashml', 'AkashML'],
    ['antdigital', 'Ant Digital'],
    ['arceeai', 'Arcee AI'],
    ['assemblyai', 'AssemblyAI'],
    ['atlascloud', 'Atlas Cloud'],
    ['bedrock', 'Amazon Bedrock'],
    ['blackbox', 'BLACKBOX AI'],
    ['blackforestlabs', 'Black Forest Labs'],
    ['bytedance', 'ByteDance'],
    ['byteplus', 'BytePlus'],
    ['claudeplatformonaws', 'Claude Platform on AWS'],
    ['corethink', 'CoreThink'],
    ['coreweave', 'CoreWeave'],
    ['deepinfra', 'DeepInfra'],
    ['deepseek', 'DeepSeek'],
    ['dekallm', 'Deka LLM'],
    ['digitalocean', 'DigitalOcean'],
    ['edenai', 'Eden AI'],
    ['fireworks', 'Fireworks AI'],
    ['friendli', 'FriendliAI'],
    ['genlabs', 'GenLabs'],
    ['gigapotato', 'Giga Potato'],
    ['gmicloud', 'GMI Cloud'],
    ['inferencenet', 'Inference.net'],
    ['ionet', 'io.net'],
    ['ionstream', 'ionstream'],
    ['mara', 'MARA'],
    ['meituan', 'Meituan LongCat'],
    ['minimax', 'MiniMax'],
    ['modelrun', 'ModelRun'],
    ['moonshotai', 'Moonshot AI'],
    ['ncompass', 'NCompass'],
    ['nearai', 'NEAR AI'],
    ['nexagi', 'Nex AGI'],
    ['nextbit', 'NextBit'],
    ['novita', 'Novita AI'],
    ['nvidia', 'NVIDIA'],
    ['openai', 'OpenAI'],
    ['openaichatgpt', 'OpenAI (ChatGPT)'],
    ['opencodego', 'OpenCode Go'],
    ['openinference', 'OpenInference'],
    ['openrouter', 'OpenRouter'],
    ['orcarouter', 'OrcaRouter'],
    ['pareto', 'Pareto'],
    ['particle', 'Particle AI'],
    ['primeintellect', 'Prime Intellect'],
    ['runinfra', 'RunInfra'],
    ['runware', 'Runware'],
    ['sailresearch', 'Sail Research'],
    ['sakana', 'Sakana AI'],
    ['sambanova', 'SambaNova'],
    ['scaledown', 'ScaleDown'],
    ['siliconflow', 'SiliconFlow'],
    ['stepfun', 'StepFun'],
    ['streamlake', 'StreamLake'],
    ['thinkingmachines', 'Thinking Machines'],
    ['together', 'Together AI'],
    ['typesafe', 'TypeSafe'],
    ['wandb', 'Weights & Biases'],
    ['xai', 'SpaceXSI'],
    ['zai', 'Z.ai'],
  ])('preserves the official capitalization of %s', (key, name) => {
    for (const provider of [key, name, name.toLowerCase(), name.toUpperCase()]) {
      expect(normalizePublicInferenceProvider(provider)).toEqual({ key, name });
    }
  });
});
