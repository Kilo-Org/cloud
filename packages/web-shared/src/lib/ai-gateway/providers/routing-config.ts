import { createCachedFetch } from '@kilocode/web-shared/lib/cached-fetch';
import { GatewayRoutingConfigSchema } from '@kilocode/web-shared/lib/ai-gateway/gateway-config';
import { readGatewayConfig } from '@kilocode/web-shared/lib/ai-gateway/providers/ai-gateway-config-row';

/**
 * Gateway routing metadata failed to load before any successful fetch on this
 * process, so only the empty cold-start fallback is available. Kilo-paid routing
 * decisions must fail closed with a retryable 503 instead of silently diverting
 * active conversations to a different upstream provider.
 */
export class GatewayRoutingConfigUnavailableError extends Error {
  constructor(source?: string) {
    super(
      source
        ? `Gateway routing configuration (${source}) is temporarily unavailable`
        : 'Gateway routing configuration is temporarily unavailable'
    );
    this.name = 'GatewayRoutingConfigUnavailableError';
  }
}

export type RuntimeGatewayRoutingConfig = {
  vercelOptOutModels: ReadonlySet<string>;
};

const DEFAULT_RUNTIME_GATEWAY_ROUTING_CONFIG: RuntimeGatewayRoutingConfig = {
  vercelOptOutModels: new Set(),
};

export const getRuntimeGatewayRoutingConfig = createCachedFetch<RuntimeGatewayRoutingConfig>(
  async () => {
    const stored = await readGatewayConfig();
    if (!stored) return DEFAULT_RUNTIME_GATEWAY_ROUTING_CONFIG;

    const config = GatewayRoutingConfigSchema.parse(stored);
    return {
      vercelOptOutModels: new Set(config.vercel_routing_opt_out_models),
    };
  },
  60_000,
  DEFAULT_RUNTIME_GATEWAY_ROUTING_CONFIG,
  { name: 'runtimeGatewayRoutingConfig' }
);
