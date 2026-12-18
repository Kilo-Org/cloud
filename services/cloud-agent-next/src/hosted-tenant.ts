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
  if (tenant === undefined) return;
  const expected = tenant.organizationId === null ? null : tenant.organizationId.toLowerCase();
  const requested =
    organizationId === null || organizationId === undefined
      ? null
      : organizationId.toLowerCase();
  if (requested === expected) return;
  throw new TRPCError({
    code: 'FORBIDDEN',
    message: 'Credential is bound to another organization',
  });
}

function assertBoundTenantInput(ctx: TRPCContext, rawInput: unknown): void {
  const tenant = effectiveHostedTenant(ctx);
  if (tenant === undefined) return;
  if (typeof rawInput !== 'object' || rawInput === null || Array.isArray(rawInput)) return;
  const input = rawInput as Record<string, unknown>;
  const candidates: unknown[] = [];
  for (const key of ['organizationId', 'kilocodeOrganizationId']) {
    if (Object.hasOwn(input, key) && input[key] !== undefined) candidates.push(input[key]);
  }
  const options = input.options;
  if (typeof options === 'object' && options !== null && !Array.isArray(options)) {
    const record = options as Record<string, unknown>;
    if (
      Object.hasOwn(record, 'kilocodeOrganizationId') &&
      record.kilocodeOrganizationId !== undefined
    )
      candidates.push(record.kilocodeOrganizationId);
  }
  for (const value of candidates) {
    assertHostedTenant(tenant, typeof value === 'string' ? value : null);
  }
}

export function assertHostedTenantInput(ctx: TRPCContext, rawInput: unknown): void {
  assertBoundTenantInput(ctx, rawInput);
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
  if (ctx.personalRuntimeControl || ctx.utsPersonalSessionReader === true) return null;
  if (ctx.cloudAgentAuthority) return ctx.cloudAgentAuthority.organizationId;
  if (ctx.utsSessionReaderOrganizationId !== undefined) return ctx.utsSessionReaderOrganizationId;
  return effectiveHostedTenant(ctx)?.organizationId;
}
