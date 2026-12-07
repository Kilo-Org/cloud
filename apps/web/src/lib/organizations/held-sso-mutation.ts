import { TRPCError } from '@trpc/server';
import { eq } from 'drizzle-orm';
import { organization_sso_domains, organizations } from '@kilocode/db/schema';
import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import { lockSsoDomainAuthorities } from '@kilocode/web-shared/lib/organizations/sso-domain-authority-lock';
import { runHeldWebAuthorityMutation } from '@kilocode/web-shared/lib/uts-bff/web-authority-hold';
import {
  WebOrganizationAuthorityHoldUnavailable,
  lockOrganizationAuthorityBinding,
  readOrganizationAuthorityBinding,
  type OrganizationAuthorityEffect,
} from '@kilocode/web-shared/lib/uts-bff/web-organization-authority-hold';
import { lookupSso, type WorkosAuthority } from './workos-authority';

type SsoMutation<Result> = {
  organizationId: string;
  actor: string;
  mode: 'policy' | 'bootstrap' | 'delete';
  externalId?: string;
  changeProvider?: () => Promise<WorkosAuthority | void>;
  /** The complete SSO domain set the mutation should leave behind. */
  resolveTargetDomains: (sourceDomains: readonly string[]) => string[];
  apply: (tx: DrizzleTransaction) => Promise<Result>;
};

type SsoProviderPlan = {
  effect: OrganizationAuthorityEffect;
  providerPredecessor: string | null;
  localRelease: boolean;
};

/**
 * Decides the receiver effect from one provider observation and the durable
 * binding it must match. Pure so the refusal and release shapes are testable
 * without a provider.
 */
export function planSsoAuthorityEffect(input: {
  mode: 'policy' | 'bootstrap' | 'delete';
  actor: string;
  targetDomains: readonly string[];
  durableProvider: string | null;
  observed: WorkosAuthority | null;
  externalId?: string;
}): SsoProviderPlan {
  const { mode, actor, targetDomains, durableProvider, observed } = input;
  // A domain-only delete releases the recorded Web domain after its WorkOS
  // organization is already gone; the durable predecessor mapping is the exact
  // provider that was settled, so the local release is still tied to it.
  const localRelease = mode === 'delete' && !observed && durableProvider !== null;
  if (mode !== 'bootstrap' && !observed && !localRelease) {
    throw new WebOrganizationAuthorityHoldUnavailable();
  }
  // A provider delete/recreate that settled after the observation would carry a
  // different WorkOS organization into an older source version.
  if (observed && durableProvider !== null && observed.id !== durableProvider) {
    throw new WebOrganizationAuthorityHoldUnavailable();
  }
  if (input.externalId !== undefined && observed?.id !== input.externalId) {
    throw new WebOrganizationAuthorityHoldUnavailable();
  }
  if (
    targetDomains.length > 0 &&
    !targetDomains.every(domain => observed?.verifiedDomains.includes(domain))
  ) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Verify the SSO domain before changing sign-in.',
    });
  }
  if (mode === 'bootstrap') {
    return { effect: { kind: 'bootstrap', actor }, providerPredecessor: null, localRelease };
  }
  if (localRelease) {
    if (!durableProvider) throw new WebOrganizationAuthorityHoldUnavailable();
    return {
      effect: {
        kind: 'sync',
        actor,
        workos_organization_id: durableProvider,
        workos_connection_ids: [],
        verified_domains: [],
        enforcement: 'off',
      },
      providerPredecessor: durableProvider,
      localRelease,
    };
  }
  if (!observed) throw new WebOrganizationAuthorityHoldUnavailable();
  return {
    effect: {
      kind: 'sync',
      actor,
      workos_organization_id: observed.id,
      workos_connection_ids: mode === 'delete' ? [] : observed.connectionIds,
      verified_domains: [...targetDomains],
      enforcement: mode === 'delete' ? 'off' : targetDomains.length > 0 ? 'required' : 'optional',
    },
    providerPredecessor: observed.id,
    localRelease,
  };
}

export async function runHeldSsoMutation<Result>(input: SsoMutation<Result>) {
  try {
    // The provider observation is only meaningful for one source version and one
    // durable provider binding. Read both before contacting WorkOS, then require
    // them again under the lock, so a delete/recreate that settled meanwhile
    // cannot be reserved as the predecessor of the older observation.
    const binding = await readOrganizationAuthorityBinding(input.organizationId);
    if (!binding) throw new WebOrganizationAuthorityHoldUnavailable();
    const durableProvider = binding.workosOrganizationId;

    let observed = input.mode === 'bootstrap' ? null : await lookupSso(input.organizationId);
    let effect: OrganizationAuthorityEffect | undefined;
    let localRelease = false;
    return await runHeldWebAuthorityMutation({
      organizationId: input.organizationId,
      async plan(tx) {
        const [source] = await tx
          .select({
            parentId: organizations.parent_organization_id,
            deletedAt: organizations.deleted_at,
          })
          .from(organizations)
          .where(eq(organizations.id, input.organizationId))
          .for('update');
        const sourceDomains = (
          await tx
            .select({ domain: organization_sso_domains.domain })
            .from(organization_sso_domains)
            .where(eq(organization_sso_domains.organization_id, input.organizationId))
            .orderBy(organization_sso_domains.domain)
        ).map(row => row.domain);
        if (
          !source ||
          source.parentId ||
          source.deletedAt ||
          (input.mode === 'bootstrap' && sourceDomains.length > 0)
        ) {
          throw new WebOrganizationAuthorityHoldUnavailable();
        }
        const targetDomains = [...new Set(input.resolveTargetDomains(sourceDomains))].sort();
        const planned = planSsoAuthorityEffect({
          mode: input.mode,
          actor: input.actor,
          targetDomains,
          durableProvider,
          observed,
          externalId: input.externalId,
        });
        effect = planned.effect;
        localRelease = planned.localRelease;
        // The observation is bound to the version it was read for. This runs in
        // the reservation and again in the final transaction before apply.
        const version = await lockOrganizationAuthorityBinding(tx, input.organizationId);
        if (
          !version ||
          version.sourceVersion !== binding.sourceVersion ||
          version.workosOrganizationId !== durableProvider
        ) {
          throw new WebOrganizationAuthorityHoldUnavailable();
        }
        const domains = [...new Set([...sourceDomains, ...targetDomains])].sort();
        await lockSsoDomainAuthorities(tx, domains);
        return {
          domains,
          effect,
          mutation: [
            input.mode,
            [...sourceDomains].sort().join(','),
            targetDomains.join(','),
            planned.providerPredecessor,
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
        const workosOrganizationId = localRelease ? durableProvider : observed?.id;
        if (!workosOrganizationId || !effect) throw new WebOrganizationAuthorityHoldUnavailable();
        const observedAuthority = observed;
        if (
          !localRelease &&
          (!observedAuthority ||
            (effect.kind === 'bootstrap' &&
              (observedAuthority.connectionIds.length > 0 ||
                observedAuthority.verifiedDomains.length > 0)) ||
            (effect.kind === 'sync' &&
              !effect.verified_domains.every(domain =>
                observedAuthority.verifiedDomains.includes(domain)
              )))
        ) {
          throw new WebOrganizationAuthorityHoldUnavailable();
        }
        return {
          value: await input.apply(tx),
          effect,
          workosOrganizationId,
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
