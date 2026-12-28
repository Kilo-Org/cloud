import 'server-only';
import {
  UTS_OPENAI_ISSUER,
  UTS_OPENAI_TOKEN_ENDPOINT,
  UTS_OPENAI_WEB_CONNECT_CALLBACK_PATH,
} from '@kilocode/uts-contracts';
import { z } from 'zod';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';

/**
 * OpenAI (Sign in with ChatGPT) OAuth/OIDC configuration.
 *
 * The authorization and JWKS endpoints are discovery-driven: the NextAuth
 * provider resolves them from `OPENAI_DISCOVERY_URL`, so a rotation on OpenAI's
 * side is picked up without a code change.
 *
 * The delegated ChatGPT token refresh is the exception. `OPENAI_TOKEN_ENDPOINT`
 * is an environment-overridable constant with a fixed default, and the refresh
 * code posts to it directly instead of reading the discovery document.
 */

export const OPENAI_ISSUER = UTS_OPENAI_ISSUER;

export const OPENAI_DISCOVERY_URL =
  getEnvVariable('OPENAI_DISCOVERY_URL') || `${OPENAI_ISSUER}/.well-known/openid-configuration`;

export const OPENAI_TOKEN_ENDPOINT =
  getEnvVariable('OPENAI_TOKEN_ENDPOINT') || UTS_OPENAI_TOKEN_ENDPOINT;

/**
 * The callback path registered with the OpenAI OAuth client. It is a fixed
 * part of the registration and must not be changed without re-registering.
 */
export const OPENAI_REDIRECT_PATH = UTS_OPENAI_WEB_CONNECT_CALLBACK_PATH;

/**
 * The exact `redirect_uri` sent to the authorization endpoint. Derived from
 * the application origin so the same registration works per environment.
 */
export const OPENAI_REDIRECT_URI = `${APP_URL}${OPENAI_REDIRECT_PATH}`;

/**
 * Fingerprint of the linking session that authorizes an OpenAI link or
 * connect intent. Account-linking sessions mint this as a lowercase SHA-256
 * hex digest, so any other shape is malformed continuation state.
 */
export const openAiLinkFingerprintSchema = z.string().regex(/^[0-9a-f]{64}$/);

/**
 * The stored link facts for a standalone OpenAI BYOK connect intent. Shared by
 * the standalone connect flow and the legacy browser attempt schema so both
 * validate the same contract.
 */
export const openAiConnectIntentSchema = z.strictObject({
  kind: z.literal('connect'),
  fingerprint: openAiLinkFingerprintSchema,
  intentId: z.uuid(),
});

// The scope sets and the API resource live in a client-safe module so the BYOK
// card can add the token-sharing scope without importing this server-only file.
export {
  OPENAI_IDENTITY_SCOPE,
  OPENAI_RESOURCE,
  OPENAI_TOKEN_SHARING_SCOPE,
  isOpenAiTokenSharingGrant,
} from './scopes';
