import { signModernKiloToken } from '@kilocode/worker-utils/kilo-token-policy';
import {
  CLOUD_AGENT_NEXT_AUDIENCE,
  KILO_GATEWAY_AUDIENCE,
  SESSION_INGEST_ASSERTION_MAX_LIFETIME_SECONDS,
  SESSION_INGEST_AUDIENCE,
} from '@kilocode/worker-utils/internal-service-token-audiences';
import type { RuntimeEnvironment } from '@kilocode/worker-utils/runtime-authorization-contract';
import { SECURITY_AGENT_PLATFORM } from '@kilocode/worker-utils/security-auto-analysis-policy';

type TokenUser = {
  id: string;
  api_token_pepper: string | null;
};

const ONE_HOUR_SECONDS = 60 * 60;

export async function generateInternalServiceToken(
  userId: string,
  secret: string
): Promise<string> {
  const { token } = await signModernKiloToken({
    userId,
    secret,
    expiresInSeconds: SESSION_INGEST_ASSERTION_MAX_LIFETIME_SECONDS,
    audience: SESSION_INGEST_AUDIENCE,
    tokenPurpose: 'internal-service',
    credentialExchange: false,
  });
  return token;
}

export async function generateControlToken(
  user: TokenUser,
  secret: string,
  environment: RuntimeEnvironment,
  organizationId?: string
): Promise<string> {
  const { token } = await signModernKiloToken({
    userId: user.id,
    pepper: user.api_token_pepper,
    secret,
    expiresInSeconds: ONE_HOUR_SECONDS,
    env: environment,
    audience: CLOUD_AGENT_NEXT_AUDIENCE,
    tokenPurpose: 'internal-service',
    credentialExchange: false,
    extra: {
      internalApiUse: true,
      createdOnPlatform: SECURITY_AGENT_PLATFORM,
      organizationId,
      runtimeAdmission: {
        source: 'automation',
        authorizationUserId: user.id,
        authorizationPepper: user.api_token_pepper,
      },
    },
  });
  return token;
}

export async function generateTriageToken(
  user: TokenUser,
  secret: string,
  environment: RuntimeEnvironment,
  organizationId?: string
): Promise<string> {
  const { token } = await signModernKiloToken({
    userId: user.id,
    pepper: user.api_token_pepper,
    secret,
    expiresInSeconds: ONE_HOUR_SECONDS,
    env: environment,
    audience: KILO_GATEWAY_AUDIENCE,
    tokenPurpose: 'internal-service',
    credentialExchange: false,
    extra: {
      internalApiUse: true,
      createdOnPlatform: SECURITY_AGENT_PLATFORM,
      organizationId,
    },
  });
  return token;
}
