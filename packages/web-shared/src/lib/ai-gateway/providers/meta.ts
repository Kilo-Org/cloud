import { isRecord } from '@kilocode/web-shared/lib/ai-gateway/providers/json-schema-traversal';
import type { GatewayRequest } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';

export function isMuseModel(model: string) {
  return model.includes('muse-');
}

/** The shapes a Muse request's `tool_choice` can have, for a bounded log label. */
function museToolChoiceLabel(toolChoice: unknown) {
  if (toolChoice === 'auto') return 'auto';
  if (toolChoice === 'none') return 'none';
  if (toolChoice === 'required') return 'required';
  if (isRecord(toolChoice) && toolChoice.type === 'function') return 'named';
  return 'other';
}

/**
 * Meta rejects every `tool_choice` other than `"auto"` with HTTP 400. A client that sends `"none"`
 * asks for no tool call, so the choice is dropped together with the tool definitions: dropping
 * only the choice would default it to `"auto"` and let the model call a tool the client ruled out.
 * Tool history in `messages` is kept, because it records calls that already happened. A
 * `"required"` or named choice is left as sent, since rewriting it to `"auto"` would relax a
 * restriction the client set. The caller decides that the model is Muse; only the request kind is
 * checked here. Returns true when the client asked for no tool call, so the caller can keep tools
 * out of the request after a provider transform.
 */
export function normalizeMuseToolChoice(request: GatewayRequest): boolean {
  if (request.kind !== 'chat_completions') {
    return false;
  }
  const { body } = request;
  const { tool_choice: toolChoice } = body;
  if (toolChoice === undefined) {
    return false;
  }
  const label = museToolChoiceLabel(toolChoice);
  if (label === 'auto') {
    return false;
  }
  const normalizes = label === 'none';
  const removedToolCount = normalizes && Array.isArray(body.tools) ? body.tools.length : 0;
  if (normalizes) {
    dropMuseTools(request);
  }
  // No model or provider id: a private provider route names the organization's provider in
  // `body.model`, and this line would carry it.
  console.debug('[normalizeMuseToolChoice] found an unsupported Muse tool choice', {
    toolChoice: label,
    normalized: normalizes,
    removedToolCount,
  });
  return normalizes;
}

/**
 * Removes the tool definitions and the choice from a Muse request whose client asked for no tool
 * call. A provider's own transform can add tools from its configuration, so the caller applies
 * this again after that transform.
 */
export function dropMuseTools(request: GatewayRequest) {
  if (request.kind !== 'chat_completions') {
    return;
  }
  delete request.body.tool_choice;
  delete request.body.tools;
}

/**
 * Muse reasoning is mandatory, and Meta rejects a request that disables it with HTTP 400
 * (https://dev.meta.ai/docs/reasoning). Only the disabling settings are dropped, so the model
 * reasons at its default effort; valid efforts and the settings that only hide reasoning
 * (`reasoning.exclude`, `include_reasoning`) are kept.
 */
export function dropMuseReasoningDisable(request: GatewayRequest) {
  if (!isMuseModel(request.body.model?.toLowerCase() ?? '')) {
    return;
  }
  let removedFields = 0;
  switch (request.kind) {
    case 'chat_completions': {
      const { body } = request;
      if (body.reasoning_effort === 'none') {
        delete body.reasoning_effort;
        removedFields++;
      }
      if (body.reasoning) {
        if (body.reasoning.effort === 'none') {
          delete body.reasoning.effort;
          removedFields++;
        }
        if (body.reasoning.enabled === false) {
          delete body.reasoning.enabled;
          removedFields++;
        }
        // An empty object would still ask OpenRouter for reasoning at its own default effort.
        if (Object.keys(body.reasoning).length === 0) {
          delete body.reasoning;
          removedFields++;
        }
      }
      break;
    }
    case 'responses': {
      const { reasoning } = request.body;
      if (reasoning?.effort === 'none') {
        delete reasoning.effort;
        removedFields++;
      }
      // OpenRouter also accepts `enabled` here, which the OpenAI type does not declare. The
      // object is never left empty: `enableReasoningSummaries` has already set `summary`.
      if (reasoning && 'enabled' in reasoning && reasoning.enabled === false) {
        Reflect.deleteProperty(reasoning, 'enabled');
        removedFields++;
      }
      break;
    }
    case 'messages':
      if (request.body.thinking?.type === 'disabled') {
        delete request.body.thinking;
        removedFields++;
      }
      break;
  }
  if (removedFields > 0) {
    console.debug('[dropMuseReasoningDisable] removed incompatible reasoning settings', {
      requestKind: request.kind,
      removedFields,
    });
  }
}
