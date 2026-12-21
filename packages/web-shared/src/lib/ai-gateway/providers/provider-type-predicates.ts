import { CLAUDE_BILLING_PROVIDER_ID } from '@kilocode/web-shared/lib/ai-gateway/claude-billing/provider-id';
import { OPENAI_CHATGPT_PROVIDER_ID } from '@kilocode/web-shared/lib/ai-gateway/openai-chatgpt/provider-id';
import type { ProviderType } from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import type { DirectByokProviderId } from '@kilocode/worker-utils/direct-byok-model';

const subscriptionProviders: ReadonlySet<string> = new Set([
  'alibaba-token-plan',
  'byteplus-coding',
  'kimi-coding',
  'opencode-go',
  'xiaomi-token-plan-ams',
  'xiaomi-token-plan-sgp',
  'zai-coding',
] satisfies DirectByokProviderId[]);

/** Use the credential's ID, not the model or inference provider shared with pay-as-you-go keys. */
export function isLikelySubscription(providerId: string, managedCodingPlan = false): boolean {
  return (
    managedCodingPlan ||
    providerId === OPENAI_CHATGPT_PROVIDER_ID ||
    subscriptionProviders.has(providerId)
  );
}

export function isDelegatedBillingProvider(provider: ProviderType): boolean {
  return provider === OPENAI_CHATGPT_PROVIDER_ID || provider === CLAUDE_BILLING_PROVIDER_ID;
}

export function isGatewayBackend(provider: ProviderType): boolean {
  return provider === 'openrouter' || provider === 'vercel';
}

/** Match the BYOK model table: gateway quotes or metered direct-key rates, never subscriptions. */
export function tracksByokCost(provider: ProviderType, hasPricing: boolean): boolean {
  return isGatewayBackend(provider) || (provider === 'direct-byok' && hasPricing);
}

export function isPromotionalModelProvider(provider: ProviderType): boolean {
  return provider === 'custom' || provider === 'custom-public';
}
