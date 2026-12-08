import { TRPCError } from '@trpc/server';
import { decodeJwt } from 'jose';
import { z } from 'zod';
import {
  KILO_WEB_CLIENT_ID,
  UTS_KEYS_REVOKE_KID_SCOPE,
  UtsAccessTokenClaimsSchema,
  UtsTokenKidSchema,
  audienceOfScope,
} from '@kilocode/uts-contracts';
import { assertPrivilegedPermission } from '@/lib/admin/require-privileged-actor';
import {
  addAdminAuditMetadata,
  inputFieldTarget,
  redactEmailAddressesInAuditText,
  setAdminAuditTarget,
} from '@kilocode/web-shared/lib/admin/admin-action-audit';
import { NEXTAUTH_URL } from '@kilocode/web-shared/lib/config.server';
import { adminProcedure, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import {
  browserSessionSetup,
  decodeBrowserSessionCookie,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { isBrowserSessionBindingCurrent } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { utsSigningKeyOperator } from '@kilocode/web-shared/lib/uts-bff/signing-key-operator';
import {
  browserReservationIsLive,
  readBrowserAuthority,
} from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';

const SECURE_BROWSER = NEXTAUTH_URL.startsWith('https://');

function staleBrowserSession(): TRPCError {
  return new TRPCError({ code: 'UNAUTHORIZED', message: 'Browser session is no longer current' });
}

function signingKeyUnavailable(): TRPCError {
  return new TRPCError({
    code: 'SERVICE_UNAVAILABLE',
    message: 'UTS did not confirm the signing-key revocation. Retrying is safe.',
  });
}

function accessTokenClaims(token: string) {
  try {
    // UTS returned this over its pinned transport; the checks below are shape and binding.
    return UtsAccessTokenClaimsSchema.safeParse(decodeJwt(token)).data;
  } catch {
    return undefined;
  }
}

type OperatorBrowserContext = {
  user: { id: string };
  headersList?: Headers;
  webSessionId?: string;
  webSessionPepper?: string | null;
};

/**
 * The approving operator's own `uts:keys.revoke-kid` token, minted only from the browser
 * session this request authenticated with: the scoped authority cookie must name this admin,
 * its pepper binding must still be current, and the live UTS session behind the handle must
 * be the very session (`webSessionId`) and account the admin guard stepped up. Any mismatch
 * is a stale browser session, never a fallback to another credential.
 */
async function mintOperatorSigningKeyRevokeToken(ctx: OperatorBrowserContext): Promise<string> {
  const setup = browserSessionSetup(undefined, undefined, 'existing');
  // The STS grant and the staff token both exist only for the production issuer.
  if (setup === null || setup.environment !== 'production') throw signingKeyUnavailable();
  if (
    !ctx.headersList ||
    ctx.headersList.has('authorization') ||
    ctx.webSessionId === undefined ||
    ctx.webSessionPepper === undefined
  ) {
    throw staleBrowserSession();
  }
  const selected = await readBrowserAuthority(ctx.headersList.get('cookie'), SECURE_BROWSER);
  if (selected.kind === 'unavailable') throw signingKeyUnavailable();
  if (
    selected.kind !== 'current' ||
    selected.authority.family !== 'uts' ||
    browserReservationIsLive(selected.authority) ||
    selected.authority.user_id !== ctx.user.id
  ) {
    throw staleBrowserSession();
  }
  const credential = decodeBrowserSessionCookie(selected.credential);
  if (!credential || !isBrowserSessionBindingCurrent(credential.binding, ctx.webSessionPepper)) {
    throw staleBrowserSession();
  }
  const read = await setup.client.readSession(credential.handle);
  if (read.kind === 'invalid_session') throw staleBrowserSession();
  if (read.kind !== 'ok') throw signingKeyUnavailable();
  if (read.value.session_id !== ctx.webSessionId || read.value.subject !== ctx.user.id) {
    throw staleBrowserSession();
  }
  const mint = await setup.client.mintAccountToken(credential.handle, {
    scope: UTS_KEYS_REVOKE_KID_SCOPE,
  });
  if (mint.kind === 'invalid_session') throw staleBrowserSession();
  if (mint.kind === 'retryable') throw signingKeyUnavailable();
  if (mint.kind !== 'ok') {
    if (mint.httpStatus === 403) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'UTS refused the signing-key revocation scope for this browser session.',
      });
    }
    throw signingKeyUnavailable();
  }
  const claims = accessTokenClaims(mint.value);
  if (
    claims?.iss !== setup.issuer ||
    claims.env !== setup.environment ||
    claims.client_id !== KILO_WEB_CLIENT_ID ||
    claims.aud !== audienceOfScope(UTS_KEYS_REVOKE_KID_SCOPE) ||
    claims.scope !== UTS_KEYS_REVOKE_KID_SCOPE ||
    claims.sid !== ctx.webSessionId ||
    claims.sub !== ctx.user.id ||
    claims.act !== undefined ||
    claims.req !== undefined ||
    claims.bot_user !== undefined
  ) {
    throw new TRPCError({ code: 'BAD_GATEWAY', message: 'Invalid UTS staff token' });
  }
  return mint.value;
}

const refuseCode = (httpStatus: number) => {
  switch (httpStatus) {
    case 400:
      return 'BAD_REQUEST' as const;
    case 401:
      return 'UNAUTHORIZED' as const;
    case 403:
      return 'FORBIDDEN' as const;
    case 404:
      return 'NOT_FOUND' as const;
    default:
      return 'CONFLICT' as const;
  }
};

// The base guard binds the operation step-up proof to the requested `kid` before this role check.
const signingKeyProcedure = adminProcedure.use(async ({ ctx, next }) => {
  assertPrivilegedPermission('superadmin', ctx.user);
  return next();
});

export const adminUtsSigningKeysRouter = createTRPCRouter({
  revoke: signingKeyProcedure
    .meta({
      adminAudit: {
        kind: 'declarative',
        action: 'uts.signing_key.revoke',
        target: inputFieldTarget('other', 'kid'),
      },
    })
    .input(
      z.strictObject({
        kid: UtsTokenKidSchema,
        reason: z.string().trim().min(1).max(500),
      })
    )
    .mutation(async ({ ctx, input }) => {
      setAdminAuditTarget({ type: 'other', id: input.kid });
      addAdminAuditMetadata({
        kid: input.kid,
        reason: redactEmailAddressesInAuditText(input.reason),
      });
      const staffAccessToken = await mintOperatorSigningKeyRevokeToken(ctx);
      const result = await utsSigningKeyOperator.revokeKid({
        kid: input.kid,
        staffAccessToken,
      });
      switch (result.outcome) {
        case 'revoked':
          return {
            outcome: 'revoked' as const,
            kid: result.answer.kid,
            signer: result.answer.signer,
            revokeUntil: result.answer.revokeUntil,
          };
        case 'refused':
          throw new TRPCError({
            code: refuseCode(result.httpStatus),
            message: `UTS refused the signing-key revocation: ${result.error}.`,
          });
        case 'unavailable':
          throw signingKeyUnavailable();
      }
    }),
});
