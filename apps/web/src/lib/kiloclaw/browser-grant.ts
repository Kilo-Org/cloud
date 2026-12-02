import 'server-only';
import { TRPCError } from '@trpc/server';
import { createRemoteJWKSet, type JWTVerifyGetKey } from 'jose';
import {
  CLAW_STATUS_READ_SCOPE,
  LEGACY_SESSION_AMR,
  UTS_ENDPOINTS,
  type ClawBrowserGrantTarget,
  type UtsEnvironment,
} from '@kilocode/uts-contracts';
import { NEXTAUTH_URL } from '@kilocode/web-shared/lib/config.server';
import type { TRPCContext } from '@kilocode/web-shared/lib/trpc/init';
import {
  browserSessionSetup,
  decodeBrowserSessionCookie,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { isBrowserSessionBindingCurrent } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { verifyClawBrowserGrant } from '@kilocode/web-shared/lib/uts-bff/claw-browser-grant';
import { readBrowserAuthority } from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { ensureMemberOrganizationAccess } from '@kilocode/web-shared/routers/organizations/utils';
import {
  getActiveInstance,
  getActiveOrgInstance,
  isInstanceKeyed,
  type ActiveKiloClawInstance,
} from './instance-registry';
import { KILOCLAW_READ_SENDER_AUTH } from './kiloclaw-internal-client';

type ClawReadContext = Pick<
  TRPCContext,
  | 'user'
  | 'credential'
  | 'headersList'
  | 'scopedUtsBrowserSession'
  | 'webSessionId'
  | 'webSessionPepper'
>;

export const MAX_CLAW_BROWSER_LIST_STATUS = 8;

export function usesClawBrowserGrant(
  ctx: Pick<ClawReadContext, 'credential'>,
  allowBearer = true
): boolean {
  if (process.env.KILOCLAW_BROWSER_READ_GRANTS !== 'on') return false;
  // These callers authenticated with a bearer at the existing API boundary, not a browser session.
  return (
    !allowBearer ||
    (ctx.credential !== 'human_bearer' &&
      ctx.credential !== 'delegated_workload' &&
      ctx.credential !== 'service_assertion')
  );
}

const denied = () => new TRPCError({ code: 'FORBIDDEN', message: 'KiloClaw access denied' });
const unavailable = () =>
  new TRPCError({ code: 'SERVICE_UNAVAILABLE', message: 'KiloClaw authorization unavailable' });
const clawGrantKeys = new Map<UtsEnvironment, JWTVerifyGetKey>();

export async function prepareClawBrowserGrant(ctx: ClawReadContext, allowBearer = true) {
  if (!usesClawBrowserGrant(ctx, allowBearer)) return null;
  const { headersList, scopedUtsBrowserSession, webSessionId, webSessionPepper, user } = ctx;
  if (
    scopedUtsBrowserSession !== true ||
    !headersList ||
    headersList.has('authorization') ||
    !webSessionId ||
    webSessionPepper === undefined
  )
    throw denied();
  if (process.env[KILOCLAW_READ_SENDER_AUTH] !== 'sts') throw unavailable();
  const setup = browserSessionSetup(undefined, undefined, 'existing');
  if (!setup) throw unavailable();
  const authority = await readBrowserAuthority(
    headersList.get('cookie'),
    NEXTAUTH_URL.startsWith('https://')
  );
  if (authority.kind === 'unavailable') throw unavailable();
  if (
    authority.kind !== 'current' ||
    authority.authority.family !== 'uts' ||
    authority.authority.user_id !== user.id
  )
    throw denied();
  const credential = decodeBrowserSessionCookie(authority.credential);
  if (!credential || !isBrowserSessionBindingCurrent(credential.binding, webSessionPepper))
    throw denied();
  const { handle } = credential;

  return async (
    instance: ActiveKiloClawInstance,
    org: string | null,
    scope: ClawBrowserGrantTarget['scope']
  ): Promise<void> => {
    const canonicalOrg = org?.toLowerCase() ?? null;
    if (
      instance.userId !== user.id ||
      instance.organizationId !== canonicalOrg ||
      !isInstanceKeyed(instance)
    )
      throw denied();
    const target = {
      scope,
      claw_instance: instance.id,
      ...(canonicalOrg === null ? {} : { org: canonicalOrg }),
    };
    const minted = await setup.client.mintClawGrant(handle, target);
    if (minted.kind === 'invalid_session') throw denied();
    if (minted.kind !== 'ok') throw unavailable();
    let keys = clawGrantKeys.get(setup.environment);
    if (!keys) {
      keys = createRemoteJWKSet(new URL(UTS_ENDPOINTS[setup.environment].jwksUri));
      clawGrantKeys.set(setup.environment, keys);
    }
    const result = await verifyClawBrowserGrant(minted.value.access_token, keys, {
      ...target,
      issuer: setup.issuer,
      environment: setup.environment,
      actor: user.id,
      sessionId: webSessionId,
    });
    if (result === 'unavailable') throw unavailable();
    if (result === 'denied') throw denied();

    if (canonicalOrg !== null) await ensureMemberOrganizationAccess(user, canonicalOrg);
    const active =
      canonicalOrg === null
        ? await getActiveInstance(user.id)
        : await getActiveOrgInstance(user.id, canonicalOrg);
    if (
      active?.id !== instance.id ||
      active.organizationId !== canonicalOrg ||
      !isInstanceKeyed(active)
    )
      throw denied();

    const current = await setup.client.readSession(handle);
    if (current.kind === 'invalid_session') throw denied();
    if (current.kind !== 'ok') throw unavailable();
    if (
      current.value.session_id !== webSessionId ||
      current.value.subject !== user.id ||
      current.value.amr.includes(LEGACY_SESSION_AMR)
    )
      throw denied();
    if (result.expiresAt <= Math.floor(Date.now() / 1000)) throw denied();
  };
}

export async function requireClawBrowserGrant(
  ctx: ClawReadContext,
  instance: ActiveKiloClawInstance,
  org: string | null,
  scope: ClawBrowserGrantTarget['scope']
): Promise<void> {
  const admit = await prepareClawBrowserGrant(ctx, scope === CLAW_STATUS_READ_SCOPE);
  await admit?.(instance, org, scope);
}
