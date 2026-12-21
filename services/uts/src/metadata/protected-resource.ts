import {
  OIDC_WIRE_SCOPES,
  type ProtectedResourceMetadata,
  UTS_BOT_KEYS_MANAGE_SCOPE,
  UTS_PATS_MANAGE_SCOPE,
} from '@kilocode/uts-contracts';
import type { UtsConfig } from '../env';

/**
 * RFC 9728 protected-resource metadata for the account API. UTS is both the resource and its own
 * authorization server; `/authorize` and `/token` use the issuer origin as the resource indicator.
 */
export function protectedResourceMetadata(config: UtsConfig): ProtectedResourceMetadata {
  return {
    resource: config.endpoints.issuer,
    authorization_servers: [config.endpoints.issuer],
    scopes_supported: [UTS_PATS_MANAGE_SCOPE, UTS_BOT_KEYS_MANAGE_SCOPE, ...OIDC_WIRE_SCOPES],
    bearer_methods_supported: ['header'],
    resource_name: 'Kilo account API',
  };
}
