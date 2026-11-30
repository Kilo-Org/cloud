import 'server-only';
import { cookies, headers } from 'next/headers';
import { createHash, randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { NEXTAUTH_SECRET } from '@kilocode/web-shared/lib/config.server';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { hashWebSessionId } from '@kilocode/web-shared/lib/admin/step-up-store';
import { browserSessionSetup } from '@kilocode/web-shared/lib/uts-bff/browser-session';
import {
  hasBrowserBinding,
  hasScopedBrowserAuthority,
  registerOpenAiConnectIntent,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { getUserFromSessionForCredentialIssuance } from '@kilocode/web-shared/lib/user/server';

const LINKING_COOKIE_NAME = 'account-linking-session';
const LINKING_COOKIE_MAX_AGE = 60 * 15; // 15 minutes
const LINKING_TOKEN_PURPOSE = 'account-linking';
const jwtSigningAlgorithm = 'HS256';

// The linking cookie is signed with the shared NextAuth secret, so the claims
// must carry their own purpose and pass a strict shape check before a callback
// may act on them.
//
// The link belongs to the browser session that started it: the cookie carries
// a hash of that session's id (the id itself never reaches the browser), and
// the callback completes the link only for the same session.
const claimsSchema = z
  .object({
    existingUserId: z.string().min(1),
    webSessionIdHash: z.string().regex(/^[0-9a-f]{64}$/),
    targetProvider: z.string().min(1),
    organizationId: z.uuid().optional(),
    chatGptScope: z.literal('shared_services').optional(),
    openAiIntent: z.enum(['link', 'connect']).optional(),
    openAiIntentId: z.uuid().optional(),
    createdAt: z.number().int().nonnegative(),
    tokenPurpose: z.literal(LINKING_TOKEN_PURPOSE),
    iat: z.number().int().nonnegative(),
    exp: z.number().int().positive(),
  })
  .strict();

type LinkingClaims = z.infer<typeof claimsSchema>;

export type AccountLinkingSession = Pick<
  LinkingClaims,
  | 'existingUserId'
  | 'webSessionIdHash'
  | 'targetProvider'
  | 'organizationId'
  | 'chatGptScope'
  | 'openAiIntent'
  | 'openAiIntentId'
  | 'createdAt'
>;

export async function createAccountLinkingSession(params: {
  existingUserId: string;
  /** The browser session that starts the link. */
  webSessionId: string;
  targetProvider: string;
  organizationId?: string;
  chatGptScope?: 'shared_services';
  openAiIntent?: AccountLinkingSession['openAiIntent'];
}): Promise<void> {
  const { existingUserId, targetProvider, organizationId, chatGptScope, openAiIntent } = params;
  const openAiIntentId = openAiIntent === 'connect' ? randomUUID() : undefined;
  const session: AccountLinkingSession = {
    existingUserId,
    webSessionIdHash: hashWebSessionId(params.webSessionId),
    targetProvider,
    ...(organizationId ? { organizationId } : {}),
    ...(chatGptScope ? { chatGptScope } : {}),
    ...(openAiIntent ? { openAiIntent } : {}),
    ...(openAiIntentId ? { openAiIntentId } : {}),
    createdAt: Date.now(),
  };

  const signedToken = jwt.sign(
    { ...session, tokenPurpose: LINKING_TOKEN_PURPOSE },
    await readServerSecret('NEXTAUTH_SECRET', NEXTAUTH_SECRET),
    {
      algorithm: jwtSigningAlgorithm,
      expiresIn: LINKING_COOKIE_MAX_AGE,
    }
  );

  const cookieStore = await cookies();
  if (openAiIntentId !== undefined) {
    const setup = browserSessionSetup();
    if (targetProvider !== 'openai' || setup === null)
      throw new Error('ChatGPT connect is unavailable');
    const secure = setup.appOrigin.startsWith('https://');
    const cookieHeader = (await headers()).get('cookie');
    let unboundSession: Parameters<typeof registerOpenAiConnectIntent>[0]['unboundSession'];
    if (!hasBrowserBinding(cookieHeader) && !hasScopedBrowserAuthority(cookieHeader)) {
      const auth = await getUserFromSessionForCredentialIssuance();
      if (auth.user?.id === existingUserId && auth.webSessionId === params.webSessionId) {
        unboundSession = {
          family: auth.browserSessionFamily ?? 'nextauth',
          userId: existingUserId,
          webSessionId: params.webSessionId,
          webSessionPepper: auth.webSessionPepper ?? null,
        };
      }
    }
    const binding = await registerOpenAiConnectIntent({
      intentId: openAiIntentId,
      userId: existingUserId,
      cookieHeader,
      secure,
      lifetimeSeconds: LINKING_COOKIE_MAX_AGE,
      unboundSession,
    }).catch(() => {
      throw new Error('ChatGPT connect authority unavailable');
    });
    if (binding !== null) {
      const { name, value, expires } = binding;
      cookieStore.set(name, value, { httpOnly: true, sameSite: 'lax', path: '/', secure, expires });
    }
  }
  // For OAuth round-trips we prefer SameSite=None; Secure so cookies are sent on cross-site redirects.
  // However, on local http development, browsers may drop Secure cookies. Fall back to lax in dev.
  const isDev = process.env.NODE_ENV === 'development';
  cookieStore.set(LINKING_COOKIE_NAME, signedToken, {
    httpOnly: true,
    secure: !isDev, // only mark Secure outside dev to ensure cookie is stored locally
    sameSite: isDev ? 'lax' : 'none',
    maxAge: LINKING_COOKIE_MAX_AGE,
    path: '/',
  });
}

export async function getAccountLinkingSession(
  expectedFingerprint?: string
): Promise<AccountLinkingSession | null> {
  const result = await readAccountLinkingSession(false, expectedFingerprint);
  // A scoped connect is authorized only by its stored, single-use intent.
  return result?.session.openAiIntentId === undefined ? (result?.session ?? null) : null;
}

export async function peekAccountLinkingSession() {
  const result = await readAccountLinkingSession(true);
  if (result?.fingerprint === undefined) return null;
  return { session: result.session, fingerprint: result.fingerprint };
}

async function readAccountLinkingSession(peek: boolean, expectedFingerprint?: string) {
  const cookieStore = await cookies();
  const sessionCookie = cookieStore.get(LINKING_COOKIE_NAME);

  if (!sessionCookie?.value) {
    return null;
  }
  const fingerprint =
    peek || expectedFingerprint !== undefined
      ? createHash('sha256').update(sessionCookie.value).digest('hex')
      : undefined;
  if (expectedFingerprint !== undefined && fingerprint !== expectedFingerprint) return null;
  if (!peek) await clearAccountLinkingSession();

  let payload: string | jwt.JwtPayload;
  try {
    payload = jwt.verify(
      sessionCookie.value,
      await readServerSecret('NEXTAUTH_SECRET', NEXTAUTH_SECRET),
      { algorithms: [jwtSigningAlgorithm] }
    );
  } catch (error) {
    console.error('[ACCOUNT-LINKING] Error verifying account linking session JWT:', error);
    return null;
  }

  // A token without this purpose, or with a claim of the wrong type, never
  // reaches a linking decision.
  const claims = claimsSchema.safeParse(payload);
  if (!claims.success) {
    console.error('[ACCOUNT-LINKING] Refused an account linking session with unexpected claims');
    return null;
  }
  if (claims.data.openAiIntentId !== undefined && claims.data.openAiIntent !== 'connect')
    return null;

  // Extra check beyond the JWT expiry: a linking session is spent quickly.
  if (Date.now() - claims.data.createdAt > LINKING_COOKIE_MAX_AGE * 1000) {
    return null;
  }

  const session: AccountLinkingSession = {
    existingUserId: claims.data.existingUserId,
    webSessionIdHash: claims.data.webSessionIdHash,
    targetProvider: claims.data.targetProvider,
    ...(claims.data.organizationId ? { organizationId: claims.data.organizationId } : {}),
    ...(claims.data.chatGptScope ? { chatGptScope: claims.data.chatGptScope } : {}),
    ...(claims.data.openAiIntent ? { openAiIntent: claims.data.openAiIntent } : {}),
    ...(claims.data.openAiIntentId ? { openAiIntentId: claims.data.openAiIntentId } : {}),
    createdAt: claims.data.createdAt,
  };
  return { session, fingerprint };
}

/** Whether the browser session is the one that started the link. */
export function isLinkingWebSession(
  session: Pick<AccountLinkingSession, 'webSessionIdHash'>,
  webSessionId: string | undefined
): boolean {
  return webSessionId !== undefined && hashWebSessionId(webSessionId) === session.webSessionIdHash;
}

async function clearAccountLinkingSession(): Promise<void> {
  const cookieStore = await cookies();
  cookieStore.delete(LINKING_COOKIE_NAME);
}
