import { TRPCError } from '@trpc/server';
import { eq } from 'drizzle-orm';
import { organizations } from '@kilocode/db/schema';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { lockSsoDomainAuthorities } from '@kilocode/web-shared/lib/organizations/sso-domain-authority-lock';
import { runHeldWebAuthorityMutation } from '@kilocode/web-shared/lib/uts-bff/web-authority-hold';
import {
  WebOrganizationAuthorityHoldUnavailable,
  type OrganizationAuthorityEffect,
} from '@kilocode/web-shared/lib/uts-bff/web-organization-authority-hold';
import { lookupSso, type WorkosAuthority } from './workos-authority';

type SsoMutation<Result> = {
  organizationId: string;
  actor: string;
  targetDomain: string | null;
  mode: 'policy' | 'bootstrap' | 'delete';
  externalId?: string;
  changeProvider?: () => Promise<WorkosAuthority | void>;
  apply: (tx: DrizzleTransaction) => Promise<Result>;
};

export async function runHeldSsoMutation<Result>(input: SsoMutation<Result>) {
  try {
    let observed = input.mode === 'bootstrap' ? null : await lookupSso(input.organizationId);
    if (input.mode !== 'bootstrap' && !observed)
      throw new WebOrganizationAuthorityHoldUnavailable();
    if (input.externalId !== undefined && observed?.id !== input.externalId) {
      throw new WebOrganizationAuthorityHoldUnavailable();
    }
    const providerPredecessor = observed?.id ?? null;
    if (input.targetDomain && !observed?.verifiedDomains.includes(input.targetDomain)) {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: 'Verify the SSO domain before changing sign-in.',
      });
    }
    let effect: OrganizationAuthorityEffect;
    if (input.mode === 'bootstrap') {
      effect = { kind: 'bootstrap', actor: input.actor };
    } else {
      if (!observed) throw new WebOrganizationAuthorityHoldUnavailable();
      effect = {
        kind: 'sync',
        actor: input.actor,
        workos_organization_id: observed.id,
        workos_connection_ids: input.mode === 'delete' ? [] : observed.connectionIds,
        verified_domains: input.targetDomain ? [input.targetDomain] : [],
        enforcement: input.mode === 'delete' ? 'off' : input.targetDomain ? 'required' : 'optional',
      };
    }
    return await runHeldWebAuthorityMutation({
      organizationId: input.organizationId,
      async plan(tx) {
        const [source] = await tx
          .select({
            domain: organizations.sso_domain,
            parentId: organizations.parent_organization_id,
            deletedAt: organizations.deleted_at,
          })
          .from(organizations)
          .where(eq(organizations.id, input.organizationId))
          .for('update');
        if (
          !source ||
          source.parentId ||
          source.deletedAt ||
          (input.mode === 'bootstrap' && source.domain)
        ) {
          throw new WebOrganizationAuthorityHoldUnavailable();
        }
        const domains = [
          ...new Set([source.domain, input.targetDomain].filter(domain => domain !== null)),
        ].sort();
        await lockSsoDomainAuthorities(tx, domains);
        return {
          domains,
          effect,
          mutation: [
            input.mode,
            source.domain,
            input.targetDomain,
            providerPredecessor,
            input.actor,
          ],
        };
      },
      ...(input.changeProvider
        ? {
            async beforeApply() {
              if (!input.changeProvider) throw new WebOrganizationAuthorityHoldUnavailable();
              const replacement = await input.changeProvider();
              if (replacement) observed = replacement;
            },
          }
        : {}),
      async apply(tx) {
        if (
          !observed ||
          (effect.kind === 'bootstrap' &&
            (observed.connectionIds.length > 0 || observed.verifiedDomains.length > 0)) ||
          (input.targetDomain && !observed.verifiedDomains.includes(input.targetDomain))
        ) {
          throw new WebOrganizationAuthorityHoldUnavailable();
        }
        return {
          value: await input.apply(tx),
          effect,
          workosOrganizationId: observed.id,
        };
      },
    });
  } catch (cause) {
    if (cause instanceof WebOrganizationAuthorityHoldUnavailable) {
      throw new TRPCError({ code: 'SERVICE_UNAVAILABLE', message: cause.message, cause });
    }
    throw cause;
  }
}
