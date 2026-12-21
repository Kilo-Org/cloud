import 'server-only';
import { waitUntil } from '@vercel/functions';
import { createVerifier, type Verifier } from '@kilocode/verify';
import { PAGES_DEV_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { kiloApiBearerFamily } from '@kilocode/web-shared/lib/user/kilo-api-bearer-family';
import {
  utsEnvironmentTransport,
  type UtsEnvironmentTransport,
} from '@kilocode/web-shared/lib/user/uts-environment-transport';

const PAGES_DEV_SCOPE = 'pages-dev:tools.use';
const PAGES_DEV_MAX_LIFETIME_SECONDS = 300;

let cached: { transport: UtsEnvironmentTransport; verifier: Verifier<false> } | undefined;

function verifierFor(transport: UtsEnvironmentTransport): Verifier<false> {
  if (cached?.transport === transport) return cached.verifier;
  const verifier = createVerifier({
    audience: PAGES_DEV_AUDIENCE,
    environment: transport.environment,
    resourceMetadataUrl: 'https://pages-dev.kiloapps.io/.well-known/oauth-protected-resource',
    uts: transport,
  });
  cached = { transport, verifier };
  return verifier;
}

const DEFAULT_RETRY_AFTER_SECONDS = 60;

/**
 * What the UTS check concluded, not an HTTP answer. The exchange route owns its status contract,
 * where 401 always means the Pages client secret was wrong, so a refused token is `invalid` here
 * and the route answers it as it answers any other token it refuses.
 */
type PagesDevToken =
  | { kind: 'legacy' }
  | { kind: 'invalid' }
  | { kind: 'unavailable'; retryAfterSeconds: number }
  | {
      kind: 'user';
      userId: string;
      utsInteractiveSso: {
        amr: readonly string[] | undefined;
        ssoOrganizationId?: string;
      };
    };

const INVALID: PagesDevToken = { kind: 'invalid' };

export async function verifyPagesDevUtsToken(token: string): Promise<PagesDevToken> {
  // This only routes the credential. A refused UTS credential never reaches the legacy verifier.
  if (kiloApiBearerFamily(token) === 'legacy') return { kind: 'legacy' };

  const unconfigured: PagesDevToken = {
    kind: 'unavailable',
    retryAfterSeconds: DEFAULT_RETRY_AFTER_SECONDS,
  };
  const config = utsEnvironmentTransport();
  if (config.status === 'unconfigured') return unconfigured;
  const { transport } = config;
  // The hosted Pages-dev Worker uses production Kilo authority; Vercel previews and staging do not.
  if (
    transport.environment !== 'development' &&
    !(transport.environment === 'production' && APP_URL === 'https://app.kilo.ai')
  ) {
    return unconfigured;
  }

  const result = await verifierFor(transport).verify(
    `Bearer ${token}`,
    { issuer: 'uts', scope: PAGES_DEV_SCOPE, requiresSession: true },
    { waitUntil }
  );
  if (!result.ok) {
    // 429 and 503 are the verifier's transient answers; every other failure refuses the token.
    if (result.status !== 429 && result.status !== 503) return INVALID;
    const retryAfter = Number(result.headers['retry-after']);
    return {
      kind: 'unavailable',
      retryAfterSeconds:
        Number.isSafeInteger(retryAfter) && retryAfter > 0
          ? retryAfter
          : DEFAULT_RETRY_AFTER_SECONDS,
    };
  }
  if (result.credential !== 'access_token' || result.caller.kind !== 'user') return INVALID;
  const { caller, claims } = result;
  if (
    caller.clientId !== 'kilo-web' ||
    caller.org !== null ||
    caller.actor !== null ||
    claims.req !== undefined ||
    claims.bot_user !== undefined
  ) {
    return INVALID;
  }
  if (claims.exp - claims.iat > PAGES_DEV_MAX_LIFETIME_SECONDS || claims.exp <= Date.now() / 1000) {
    return INVALID;
  }
  return {
    kind: 'user',
    userId: caller.subject,
    utsInteractiveSso: {
      amr: claims.amr,
      ...(claims.sso_org !== undefined && { ssoOrganizationId: claims.sso_org }),
    },
  };
}
