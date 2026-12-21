import { describe, expect, test } from '@jest/globals';
import * as llmProxy from './[...path]/route';
import * as llmProxyV1beta from '../v1beta/[...path]/route';
import * as isolatedInference from './isolated/[...path]/route';
import * as audioTranscriptions from './audio/transcriptions/route';
import * as embeddingModels from './embedding-models/route';
import * as embeddings from './embeddings/route';
import * as fimCompletions from './fim/completions/route';
import * as modelsByProvider from './models-by-provider/route';
import * as modelEndpoints from './models/[provider]/[model]/endpoints/route';
import * as models from './models/route';
import * as modelValidation from './models/validate/route';
import * as organizationModels from './organizations/[id]/models/route';
import * as organizationModelValidation from './organizations/[id]/models/validate/route';
import * as profile from './profile/route';
import * as providers from './providers/route';
import * as systemOne from './systemone/route';
import * as transcriptionModels from './transcription-models/route';
import * as autoRoutingDeniedModels from './internal/auto-routing/denied-models/route';
import { handleAutoRoutingDeniedModelsRequest } from '@kilocode/web-shared/lib/ai-gateway/handlers/auto-routing-denied-models';
import { handleEmbeddingModelsRequest } from '@kilocode/web-shared/lib/ai-gateway/handlers/embedding-models';
import { handleEmbeddingsRequest } from '@kilocode/web-shared/lib/ai-gateway/handlers/embeddings';
import { handleFimCompletionsRequest } from '@kilocode/web-shared/lib/ai-gateway/handlers/fim-completions';
import { handleModelEndpointsRequest } from '@kilocode/web-shared/lib/ai-gateway/handlers/model-endpoints';
import { handleModelValidationRequest } from '@kilocode/web-shared/lib/ai-gateway/handlers/model-validation';
import { handleModelsByProviderRequest } from '@kilocode/web-shared/lib/ai-gateway/handlers/models-by-provider';
import { handleModelsRequest } from '@kilocode/web-shared/lib/ai-gateway/handlers/models';
import { handleOrganizationModelValidationRequest } from '@kilocode/web-shared/lib/ai-gateway/handlers/organization-model-validation';
import { handleOrganizationModelsRequest } from '@kilocode/web-shared/lib/ai-gateway/handlers/organization-models';
import { handleGatewayProfileRequest } from '@kilocode/web-shared/lib/ai-gateway/handlers/profile';
import { handleProvidersRequest } from '@kilocode/web-shared/lib/ai-gateway/handlers/providers';
import { handleTranscriptionModelsRequest } from '@kilocode/web-shared/lib/ai-gateway/handlers/transcription-models';
import { handleAudioTranscriptionsRequest } from '@kilocode/web-shared/lib/ai-gateway/handlers/audio-transcriptions';
import { handleLlmProxyRequest } from '@kilocode/web-shared/lib/ai-gateway/handlers/llm-proxy';
import {
  UPSTREAM_DURATION_BUDGET_MS,
  UPSTREAM_POST_RESPONSE_HEADROOM_MS,
} from '@kilocode/web-shared/lib/ai-gateway/providers/upstream-request';

describe('ai-gateway route facades', () => {
  test.each([
    ['embeddings', embeddings.POST, handleEmbeddingsRequest],
    ['embedding-models', embeddingModels.GET, handleEmbeddingModelsRequest],
    ['embedding-models HEAD', embeddingModels.HEAD, handleEmbeddingModelsRequest],
    ['models/[provider]/[model]/endpoints', modelEndpoints.GET, handleModelEndpointsRequest],
    ['models/[provider]/[model]/endpoints HEAD', modelEndpoints.HEAD, handleModelEndpointsRequest],
    ['models/validate', modelValidation.POST, handleModelValidationRequest],
    ['fim/completions', fimCompletions.POST, handleFimCompletionsRequest],
    ['organizations/[id]/models', organizationModels.GET, handleOrganizationModelsRequest],
    [
      'organizations/[id]/models/validate',
      organizationModelValidation.POST,
      handleOrganizationModelValidationRequest,
    ],
    [
      'internal/auto-routing/denied-models',
      autoRoutingDeniedModels.POST,
      handleAutoRoutingDeniedModelsRequest,
    ],
  ])('%s exports the implementation handler by identity', (_route, routeHandler, handler) => {
    expect(routeHandler).toBe(handler);
  });

  test.each<[string, unknown, unknown]>([
    ['[...path]', llmProxy.POST, handleLlmProxyRequest],
    ['v1beta/[...path]', llmProxyV1beta.POST, handleLlmProxyRequest],
    ['isolated/[...path]', isolatedInference.POST, handleLlmProxyRequest],
    ['audio/transcriptions', audioTranscriptions.POST, handleAudioTranscriptionsRequest],
    ['models', models.GET, handleModelsRequest],
    ['models HEAD', models.HEAD, handleModelsRequest],
    ['models-by-provider', modelsByProvider.GET, handleModelsByProviderRequest],
    ['models-by-provider HEAD', modelsByProvider.HEAD, handleModelsByProviderRequest],
    ['profile', profile.GET, handleGatewayProfileRequest],
    ['providers', providers.GET, handleProvidersRequest],
    ['providers HEAD', providers.HEAD, handleProvidersRequest],
    ['transcription-models', transcriptionModels.GET, handleTranscriptionModelsRequest],
    ['transcription-models HEAD', transcriptionModels.HEAD, handleTranscriptionModelsRequest],
  ])(
    '%s wraps the implementation handler with its timing pattern',
    (_route, routeHandler, handler) => {
      expect(typeof routeHandler).toBe('function');
      expect(routeHandler).not.toBe(handler);
    }
  );

  test.each([
    ['[...path]', llmProxy.maxDuration, 1800],
    ['v1beta/[...path]', llmProxyV1beta.maxDuration, 1800],
    ['isolated/[...path]', isolatedInference.maxDuration, 1800],
    ['audio/transcriptions', audioTranscriptions.maxDuration, 1800],
    ['embeddings', embeddings.maxDuration, 1800],
    ['fim/completions', fimCompletions.maxDuration, 1800],
    ['systemone', systemOne.maxDuration, 1800],
  ])('%s keeps its route duration limit', (_route, maxDuration, expected) => {
    expect(maxDuration).toBe(expected);
  });

  test.each([
    ['[...path]', llmProxy.maxDuration, UPSTREAM_DURATION_BUDGET_MS],
    ['v1beta/[...path]', llmProxyV1beta.maxDuration, UPSTREAM_DURATION_BUDGET_MS],
    ['isolated/[...path]', isolatedInference.maxDuration, UPSTREAM_DURATION_BUDGET_MS],
    ['audio/transcriptions', audioTranscriptions.maxDuration, UPSTREAM_DURATION_BUDGET_MS],
    ['embeddings', embeddings.maxDuration, UPSTREAM_DURATION_BUDGET_MS],
    ['fim/completions', fimCompletions.maxDuration, UPSTREAM_DURATION_BUDGET_MS],
    ['systemone', systemOne.maxDuration, UPSTREAM_DURATION_BUDGET_MS],
  ])(
    '%s leaves the post-response headroom after its upstream budget',
    (_route, maxDuration, upstreamBudgetMs) => {
      expect(upstreamBudgetMs + UPSTREAM_POST_RESPONSE_HEADROOM_MS).toBeLessThanOrEqual(
        maxDuration * 1000
      );
    }
  );

  test("ordinary and isolated inference facades refuse each other's paths", async () => {
    const plain = '/api/v1/chat/completions';
    const isolated = '/api/v1/isolated/chat/completions';
    const request = (path: string) =>
      new Request(`https://ai-gateway.kilo.ai${path}`, { method: 'POST' });
    expect((await llmProxy.POST(request(isolated))).status).toBe(400);
    expect((await isolatedInference.POST(request(plain))).status).toBe(400);
    expect((await isolatedInference.POST(request(`${isolated}?stream=true`))).status).toBe(400);
  });
});
