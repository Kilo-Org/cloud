import type { BrokerProofOptions, ServiceTokenRequest } from '@kilocode/service-token-client';
import { LLM_USAGE_WRITE_PATH, type UsageRecordRequest } from '@kilocode/usage-contracts';
import { recordLlmUsage, type LlmUsageWriteOutcome } from './usage-writer-client';
import {
  resolveWebInternalCredential,
  webInternalSender,
  type WebInternalAuthEnv,
} from './web-internal-credential';

export async function writeWebInternalLlmUsage(
  env: WebInternalAuthEnv & { KILO_WEB_API_BASE_URL: string; STS_ENVIRONMENT?: string },
  usage: UsageRecordRequest,
  options: {
    scope: ServiceTokenRequest;
    readSecret: () => Promise<string | null | undefined>;
    brokerProof: () => BrokerProofOptions;
  }
): Promise<LlmUsageWriteOutcome> {
  const url = new URL(LLM_USAGE_WRITE_PATH, env.KILO_WEB_API_BASE_URL).href;
  const credential = await resolveWebInternalCredential(
    webInternalSender(env, env.STS_ENVIRONMENT === 'production'),
    options.scope,
    options.readSecret,
    url,
    { brokerProof: options.brokerProof }
  );
  if (credential.kind === 'unavailable') return { kind: 'unavailable', reason: 'missing_config' };
  return recordLlmUsage(
    usage,
    credential.kind === 'sts'
      ? { url, serviceToken: credential.token }
      : { url, secret: credential.secret }
  );
}
