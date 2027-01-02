import 'server-only';

import { OAuth2Client } from 'google-auth-library';
import { z } from 'zod';
import {
  GOOGLE_WORKSPACE_OAUTH_CLIENT_ID,
  GOOGLE_WORKSPACE_OAUTH_REDIRECT_URI,
} from '@kilocode/web-shared/lib/config.server';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import type { GoogleCapability } from '@/lib/integrations/google/capabilities';
import {
  GOOGLE_IDENTITY_SCOPES,
  hasRequiredScopesForCapabilities,
  parseGoogleScopeString,
  resolveGoogleScopesForCapabilities,
} from '@/lib/integrations/google/capabilities';

const GOOGLE_OAUTH_CALLBACK_PATH = '/api/integrations/google/callback';
const EXPECTED_GOOGLE_OAUTH_REDIRECT_URI = `${APP_URL}${GOOGLE_OAUTH_CALLBACK_PATH}`;
const GOOGLE_USERINFO_ENDPOINT = 'https://openidconnect.googleapis.com/v1/userinfo';
const GOOGLE_USERINFO_TIMEOUT_MS = 10_000;

const GoogleUserInfoSchema = z.object({
  sub: z.string().optional(),
  email: z.string().optional(),
  email_verified: z.boolean().optional(),
});

type GoogleOAuthExchangeResult = {
  refreshToken: string | null;
  grantedScopes: string[];
  googleSubject: string;
  googleEmail: string;
  expiresAt: string | null;
};

export class GoogleOAuthCapabilityScopesNotGrantedError extends Error {
  constructor() {
    super('Required Google capability scopes were not granted');
    this.name = 'GoogleOAuthCapabilityScopesNotGrantedError';
  }
}

export function resolveGoogleOAuthRedirectURI(): string {
  if (!GOOGLE_WORKSPACE_OAUTH_REDIRECT_URI) {
    throw new Error('GOOGLE_WORKSPACE_OAUTH_REDIRECT_URI is not configured');
  }

  if (GOOGLE_WORKSPACE_OAUTH_REDIRECT_URI !== EXPECTED_GOOGLE_OAUTH_REDIRECT_URI) {
    throw new Error(
      `GOOGLE_WORKSPACE_OAUTH_REDIRECT_URI must equal ${EXPECTED_GOOGLE_OAUTH_REDIRECT_URI}`
    );
  }

  return GOOGLE_WORKSPACE_OAUTH_REDIRECT_URI;
}

async function createGoogleOAuthClient(): Promise<OAuth2Client> {
  const clientSecret = await readServerSecret('GOOGLE_WORKSPACE_OAUTH_CLIENT_SECRET');
  if (!GOOGLE_WORKSPACE_OAUTH_CLIENT_ID || !clientSecret) {
    throw new Error('Google Workspace OAuth credentials are not configured');
  }

  const redirectUri = resolveGoogleOAuthRedirectURI();

  return new OAuth2Client({
    clientId: GOOGLE_WORKSPACE_OAUTH_CLIENT_ID,
    clientSecret,
    redirectUri,
  });
}

export async function buildGoogleOAuthUrl(
  state: string,
  capabilities: readonly GoogleCapability[]
): Promise<string> {
  const oauthClient = await createGoogleOAuthClient();
  const scopes = resolveGoogleScopesForCapabilities(capabilities);

  return oauthClient.generateAuthUrl({
    state,
    scope: scopes,
    access_type: 'offline',
    include_granted_scopes: false,
    prompt: 'consent',
  });
}

async function fetchGoogleUserInfo(accessToken: string) {
  const response = await fetch(GOOGLE_USERINFO_ENDPOINT, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
    },
    signal: AbortSignal.timeout(GOOGLE_USERINFO_TIMEOUT_MS),
  }).catch(() => {
    throw new Error('Google userinfo request failed');
  });

  if (!response.ok) {
    throw new Error(`Google userinfo request failed (${response.status})`);
  }

  const parsed = GoogleUserInfoSchema.safeParse(await response.json().catch(() => null));
  if (!parsed.success) throw new Error('Google userinfo returned invalid payload');
  return parsed.data;
}

export async function exchangeGoogleOAuthCode(
  code: string,
  requestedCapabilities: readonly GoogleCapability[]
): Promise<GoogleOAuthExchangeResult> {
  const oauthClient = await createGoogleOAuthClient();
  const tokenResponse = await oauthClient.getToken({ code }).catch(() => {
    throw new Error('Google Workspace OAuth token exchange failed');
  });
  const tokens = tokenResponse.tokens;

  if (!tokens.access_token) {
    throw new Error('Google OAuth response did not include an access token');
  }

  const grantedScopesFromToken = parseGoogleScopeString(tokens.scope);
  const grantedScopes =
    grantedScopesFromToken.length > 0
      ? grantedScopesFromToken
      : resolveGoogleScopesForCapabilities(requestedCapabilities);

  const grantedScopeSet = new Set(grantedScopes);
  if (!GOOGLE_IDENTITY_SCOPES.every(scope => grantedScopeSet.has(scope))) {
    throw new Error('Required Google identity scopes were not granted');
  }

  if (!hasRequiredScopesForCapabilities(grantedScopes, requestedCapabilities)) {
    throw new GoogleOAuthCapabilityScopesNotGrantedError();
  }

  const userInfo = await fetchGoogleUserInfo(tokens.access_token);
  if (!userInfo.sub || !userInfo.email) {
    throw new Error('Google userinfo response did not include account identity');
  }
  if (userInfo.email_verified === false) {
    throw new Error('Google account email is not verified');
  }

  return {
    refreshToken: tokens.refresh_token ?? null,
    grantedScopes,
    googleSubject: userInfo.sub,
    googleEmail: userInfo.email,
    expiresAt: tokens.expiry_date ? new Date(tokens.expiry_date).toISOString() : null,
  };
}
