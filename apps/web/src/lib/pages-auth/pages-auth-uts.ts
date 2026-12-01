import 'server-only';
import { waitUntil } from '@vercel/functions';
import { createVerifier, failureResponse, type Verifier } from '@kilocode/verify';
import { PAGES_DEV_AUDIENCE } from '@kilocode/worker-utils/internal-service-token-audiences';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { kiloApiBearerFamily } from '@kilocode/web-shared/lib/user/kilo-api-uts-transport';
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

type PagesDevToken =
  | { kind: 'legacy' }
  | { kind: 'refused'; response: Response }
  | { kind: 'user'; userId: string };

function refused(response: Response): PagesDevToken {
  return { kind: 'refused', response };
}

function unavailable(): PagesDevToken {
  return refused(
    Response.json(
      { error: 'temporarily_unavailable' },
      { status: 503, headers: { 'cache-control': 'no-store', 'retry-after': '60' } }
    )
  );
}

function invalidToken(): PagesDevToken {
  return refused(
    Response.json(
      { error: 'invalid_token' },
      {
        status: 401,
        headers: {
          'cache-control': 'no-store',
          'www-authenticate': 'Bearer error="invalid_token"',
        },
      }
    )
  );
}

function insufficientScope(): PagesDevToken {
  return refused(
    Response.json(
      { error: 'insufficient_scope', scope: PAGES_DEV_SCOPE },
      {
        status: 403,
        headers: {
          'cache-control': 'no-store',
          'www-authenticate': `Bearer error="insufficient_scope", scope="${PAGES_DEV_SCOPE}"`,
        },
      }
    )
  );
}

export async function verifyPagesDevUtsToken(token: string): Promise<PagesDevToken> {
  // This only routes the credential. A refused UTS credential never reaches the legacy verifier.
  if (kiloApiBearerFamily(token) === 'legacy') return { kind: 'legacy' };

  const config = utsEnvironmentTransport();
  if (config.status === 'unconfigured') return unavailable();
  const { transport } = config;
  // The hosted Pages-dev Worker uses production Kilo authority; Vercel previews and staging do not.
  if (
    transport.environment !== 'development' &&
    !(transport.environment === 'production' && APP_URL === 'https://app.kilo.ai')
  ) {
    return unavailable();
  }

  const result = await verifierFor(transport).verify(
    `Bearer ${token}`,
    { issuer: 'uts', scope: PAGES_DEV_SCOPE, requiresSession: true },
    { waitUntil }
  );
  if (!result.ok) {
    const response = failureResponse(result);
    const challenge = response.headers.get('www-authenticate');
    // Pages' metadata describes its own MCP OAuth, not this server-to-server UTS exchange.
    if (challenge !== null) {
      response.headers.set(
        'www-authenticate',
        challenge.replace(/(?:, )?resource_metadata="[^"]+"$/, '').trimEnd()
      );
    }
    return refused(response);
  }
  if (result.credential !== 'access_token' || result.caller.kind !== 'user') {
    return invalidToken();
  }
  const { caller, claims } = result;
  if (
    caller.clientId !== 'kilo-web' ||
    caller.org !== null ||
    caller.actor !== null ||
    claims.req !== undefined ||
    claims.bot_user !== undefined
  ) {
    return insufficientScope();
  }
  if (claims.exp - claims.iat > PAGES_DEV_MAX_LIFETIME_SECONDS || claims.exp <= Date.now() / 1000) {
    return invalidToken();
  }
  return { kind: 'user', userId: caller.subject };
}
