import type { TRPCContext } from './types.js';
import { TRPCError } from '@trpc/server';

/**
 * The tenant a hosted CLI token is bound to: its verified organization, or `null` for the
 * caller's personal sessions. Membership in another organization never widens it.
 */
export type HostedTenant = { organizationId: string | null };

/**
 * Refuses a hosted CLI caller when an input or a resource belongs to another tenant than its
 * token. An absent organization means personal. Callers without a hosted tenant keep the
 * membership checks of each handler.
 */
export function assertHostedTenant(
  tenant: HostedTenant | undefined,
  organizationId: string | null | undefined
): void {
  if (tenant === undefined || (organizationId ?? null) === tenant.organizationId) return;
  throw new TRPCError({
    code: 'FORBIDDEN',
    message: 'Credential is bound to another organization',
  });
}

/**
 * The tenant a request is bound to, from whichever credential bound it: a
 * hosted CLI token's tenant, or a legacy control token's signed organization.
 * A genuinely unbound legacy credential stays unbound (undefined).
 */
export function effectiveHostedTenant(ctx: {
  hostedTenant?: HostedTenant;
  legacyTokenOrganizationId?: string;
}): HostedTenant | undefined {
  if (ctx.hostedTenant !== undefined) return ctx.hostedTenant;
  return ctx.legacyTokenOrganizationId === undefined
    ? undefined
    : { organizationId: ctx.legacyTokenOrganizationId };
}

export function expectedSessionOrganizationId(ctx: TRPCContext): string | null | undefined {
  if (ctx.personalRuntimeControl) return null;
  if (ctx.cloudAgentAuthority) return ctx.cloudAgentAuthority.organizationId;
  if (ctx.utsSessionReaderOrganizationId !== undefined) return ctx.utsSessionReaderOrganizationId;
  if (ctx.utsSessionReaderUserId !== undefined) return null;
  return effectiveHostedTenant(ctx)?.organizationId;
}
