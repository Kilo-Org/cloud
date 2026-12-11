import { reportCompatHack } from '@kilocode/web-shared/lib/ai-gateway/compat-hack-log';
import type { GatewayRequest } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/types';

export function isKimiModel(model: string) {
  return model.includes('kimi');
}

/**
 * Runs for Kimi models only; the caller gates on `isKimiModel`. Moonshot rejects the temperature
 * parameter, so it is deleted. `top_p` is dropped rather than forwarded because Kimi accepts no value
 * other than 0.95, and any other value fails the request with a 400.
 */
export function applyMoonshotModelSettings(requestToMutate: GatewayRequest) {
  const removed: string[] = [];
  if (requestToMutate.kind === 'generate_content') {
    const config = requestToMutate.body.generationConfig;
    if (config?.temperature !== undefined) removed.push('generationConfig.temperature');
    if (config?.topP !== undefined) removed.push('generationConfig.topP');
    delete config?.temperature;
    delete config?.topP;
  } else {
    if (requestToMutate.body.temperature !== undefined) removed.push('temperature');
    if (requestToMutate.body.top_p !== undefined) removed.push('top_p');
    delete requestToMutate.body.temperature;
    delete requestToMutate.body.top_p;
  }
  if (removed.length > 0) {
    reportCompatHack('kimi-sampling-params-removed', {
      model: requestToMutate.body.model,
      kind: requestToMutate.kind,
      removed,
    });
  }
}
