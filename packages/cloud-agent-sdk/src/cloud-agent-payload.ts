import { normalizeLegacyAgentMode } from '@kilocode/app-shared/agent-profile';
import type { CloudAgentSendPayload, TransportSendPayload } from './transport';

/**
 * Normalize a transport send payload into the Cloud Agent wire payload.
 *
 * Shared by the SDK transport and both client prepare paths so prompt
 * validation, legacy mode aliases, and optional command overrides stay in one
 * place.
 */
export function normalizeCloudAgentPayload(payload: TransportSendPayload): CloudAgentSendPayload {
  if (payload.type === 'command') {
    if (payload.model && payload.model.providerID !== 'kilo') {
      throw new Error('Cloud Agent only supports Kilo models');
    }
    const mode = payload.mode ? normalizeLegacyAgentMode(payload.mode) : undefined;
    return {
      type: 'command',
      command: payload.command,
      arguments: payload.arguments,
      ...(mode ? { mode } : {}),
      ...(payload.model ? { model: payload.model.modelID } : {}),
      ...(payload.variant ? { variant: payload.variant } : {}),
    };
  }

  const mode = normalizeLegacyAgentMode(payload.mode);
  if (!mode) throw new Error('Cloud Agent mode is required');
  if (!payload.model) throw new Error('Cloud Agent model is required');
  if (payload.model.providerID !== 'kilo') {
    throw new Error('Cloud Agent only supports Kilo models');
  }

  return {
    type: 'prompt',
    prompt: payload.prompt,
    mode,
    model: payload.model.modelID,
    ...(payload.variant ? { variant: payload.variant } : {}),
  };
}
