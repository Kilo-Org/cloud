import type { GatewayRequest } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';

export function isMuseModel(model: string) {
  return model.includes('muse-');
}

const MUSE_EMBER_1_1_FREE_ID = 'meta/muse-ember-1.1:free';

/**
 * Muse reasoning is mandatory, and Meta rejects a request that disables it with HTTP 400
 * (https://dev.meta.ai/docs/reasoning). This is limited to the OpenRouter model that failed this
 * way. Only the disabling settings are dropped, so the model reasons at its default effort; valid
 * efforts and the settings that only hide reasoning (`reasoning.exclude`, `include_reasoning`) are
 * kept.
 */
export function dropMuseEmberFreeReasoningDisable(request: GatewayRequest) {
  if (request.body.model?.toLowerCase() !== MUSE_EMBER_1_1_FREE_ID) {
    return;
  }
  switch (request.kind) {
    case 'chat_completions': {
      const { body } = request;
      if (body.reasoning_effort === 'none') {
        delete body.reasoning_effort;
      }
      if (body.reasoning) {
        if (body.reasoning.effort === 'none') {
          delete body.reasoning.effort;
        }
        if (body.reasoning.enabled === false) {
          delete body.reasoning.enabled;
        }
        // An empty object would still ask OpenRouter for reasoning at its own default effort.
        if (Object.keys(body.reasoning).length === 0) {
          delete body.reasoning;
        }
      }
      return;
    }
    case 'responses': {
      const { reasoning } = request.body;
      if (reasoning?.effort === 'none') {
        delete reasoning.effort;
      }
      // OpenRouter also accepts `enabled` here, which the OpenAI type does not declare. The
      // object is never left empty: `enableReasoningSummaries` has already set `summary`.
      if (reasoning && 'enabled' in reasoning && reasoning.enabled === false) {
        Reflect.deleteProperty(reasoning, 'enabled');
      }
      return;
    }
    case 'messages':
      if (request.body.thinking?.type === 'disabled') {
        delete request.body.thinking;
      }
      return;
  }
}
