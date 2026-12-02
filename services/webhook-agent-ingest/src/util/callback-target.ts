import { deriveCallbackToken } from '@kilocode/worker-utils';
import { readSecret } from '../secrets';
import {
  CALLBACK_CAPABILITY_HEADER,
  REQUEST_LIFETIME_CAPABILITY,
  issueCallbackCapability,
} from './callback-capability';
import { allowsCapabilityOnlyCallbackTarget } from './callback-sts';
import type { WebhookDeliveryMessage } from './queue';

export async function prepareExecutionCallbackTarget(env: Env, resource: WebhookDeliveryMessage) {
  const { namespace, triggerId, requestId } = resource;
  const url = `${env.WEBHOOK_AGENT_URL}/api/callbacks/execution`;
  const mode = env.EXECUTION_CALLBACK_TARGET_AUTH;
  const capabilityOnly = mode === 'sts';
  if (capabilityOnly) {
    if (!allowsCapabilityOnlyCallbackTarget(env, url)) {
      throw new Error('Capability-only callback targets require the canonical dual STS receiver');
    }
  } else if (mode !== undefined && mode !== '' && mode !== 'legacy') {
    throw new Error('Invalid execution callback target credential mode');
  }

  const legacySecret = capabilityOnly ? null : await readSecret(env, 'CALLBACK_TOKEN_SECRET');
  const capability = await issueCallbackCapability();
  const headers: Record<string, string> = {
    [CALLBACK_CAPABILITY_HEADER]: capability.value,
    'x-webhook-namespace': namespace,
    'x-webhook-trigger-id': triggerId,
    'x-webhook-request-id': requestId,
  };
  if (legacySecret !== null) {
    headers['X-Callback-Token'] = await deriveCallbackToken({
      secret: legacySecret,
      scope: 'webhook-execution-callback',
      resourceParts: [namespace, triggerId, requestId],
    });
  }
  return {
    target: { url, headers },
    capabilityHash: capability.hash,
    capabilityExpiresAt: capabilityOnly ? REQUEST_LIFETIME_CAPABILITY : capability.expiresAt,
  };
}
