import { getGoogleServiceAccountAccessToken } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/google-service-account';

/** The credential variants that authenticate with an upstream API key header. */
export type UpstreamApiKeyCredentials =
  | { type: 'api_key'; api_key: string }
  | { type: 'x-api-key'; api_key: string }
  | { type: 'service_account'; client_email: string; private_key: string };

export type UpstreamApiKeyAuth = { apiKey: string; apiKeyHeader: 'x-api-key' | null };

/**
 * Maps the api-key-shaped credential variants shared by custom LLMs and private providers to the
 * upstream key and header they send. A service account signs in for a short-lived access token.
 */
export async function resolveUpstreamApiKeyAuth(
  credentials: UpstreamApiKeyCredentials
): Promise<UpstreamApiKeyAuth> {
  if (credentials.type === 'api_key') return { apiKey: credentials.api_key, apiKeyHeader: null };
  if (credentials.type === 'x-api-key')
    return { apiKey: credentials.api_key, apiKeyHeader: 'x-api-key' };
  const apiKey = await getGoogleServiceAccountAccessToken({
    client_email: credentials.client_email,
    private_key: credentials.private_key,
  });
  return { apiKey, apiKeyHeader: null };
}
