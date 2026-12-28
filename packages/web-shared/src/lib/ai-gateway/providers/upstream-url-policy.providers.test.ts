import { ByokPrivateBedrockEndpointSchema } from '@kilocode/db/schema-types';
import { AWS_BEDROCK_ENDPOINTS } from '@kilocode/web-shared/lib/ai-gateway/byok-private-provider/bedrock';
import { OPENAI_CHATGPT_API_URL } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/upstream';
import { OPENROUTER } from '@kilocode/web-shared/lib/ai-gateway/providers/definitions/openrouter';
import { VERCEL_AI_GATEWAY } from '@kilocode/web-shared/lib/ai-gateway/providers/definitions/vercel';
import DIRECT_BYOK_PROVIDERS from '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok/direct-byok-definitions';
import type { ProviderApiUrlOverrides } from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import {
  clearUpstreamUrlPolicyCache,
  findUpstreamUrlViolation,
} from '@kilocode/web-shared/lib/ai-gateway/providers/upstream-url-policy';

function urlsOf(name: string, apiUrl: string, overrides: ProviderApiUrlOverrides) {
  return [
    [name, apiUrl],
    ...Object.entries(overrides).map(([chatApi, url]) => [`${name} (${chatApi})`, url]),
  ];
}

// Every upstream URL hard-coded in the gateway's chat providers. Custom LLM
// URLs come from the database, and the local fake LLM only runs in development.
const PROVIDER_URLS = [
  ...urlsOf(OPENROUTER.type, OPENROUTER.apiUrl, OPENROUTER.apiUrlOverrides),
  ...urlsOf(VERCEL_AI_GATEWAY.type, VERCEL_AI_GATEWAY.apiUrl, VERCEL_AI_GATEWAY.apiUrlOverrides),
  ['openai-chatgpt', OPENAI_CHATGPT_API_URL],
];

async function expectPassesUpstreamUrlPolicy(url: string) {
  clearUpstreamUrlPolicyCache();
  const resolvedHosts: string[] = [];
  const violation = await findUpstreamUrlViolation(url, {
    resolveHostAddresses: async hostname => {
      resolvedHosts.push(hostname);
      return ['104.18.2.115'];
    },
  });

  expect(violation).toEqual({
    allowed: true,
    hostname: new URL(url).hostname,
    addresses: ['104.18.2.115'],
    expiresAt: expect.any(Number),
  });
  expect(resolvedHosts).toHaveLength(1);
}

describe('hard-coded provider URLs', () => {
  // DNS answers are not part of the code, so the resolver reports a public
  // address; this checks the scheme and host each URL is written with.
  it.each(PROVIDER_URLS)('%s (%s) passes the upstream URL policy', async (_name, url) => {
    await expectPassesUpstreamUrlPolicy(url);
  });

  it.each(DIRECT_BYOK_PROVIDERS.map(provider => [provider.id, provider] as const))(
    'direct-byok %s passes the upstream URL policy',
    async (id, provider) => {
      const upstream = await provider.resolveUpstream({
        credential: 'test-credential',
        model: { id: 'test-model' },
        stream: false,
      });
      for (const [, url] of urlsOf(id, upstream.apiUrl, upstream.apiUrlOverrides)) {
        await expectPassesUpstreamUrlPolicy(url);
      }
    }
  );

  // The models.dev import writes these into private provider definitions.
  it.each(ByokPrivateBedrockEndpointSchema.options)(
    'the Amazon Bedrock %s endpoint passes the upstream URL policy',
    async endpoint => {
      await expectPassesUpstreamUrlPolicy(AWS_BEDROCK_ENDPOINTS[endpoint].url('us-east-1'));
    }
  );
});
