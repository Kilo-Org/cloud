import { captureException } from '@sentry/nextjs';
import { hasExplicitDenyAll } from '@kilocode/app-shared/organizations/model-access';
import { classifyOrganizationEntitlement } from '@kilocode/organization-entitlement';
import { and, asc, eq, gt, isNull, sql } from 'drizzle-orm';
import pLimit from 'p-limit';
import type { Organization } from '@kilocode/db/schema';
import { organizations } from '@kilocode/db/schema';
import {
  billingOrganization,
  billingOrganizationJoin,
  latestBillingOrganizationSeatPurchaseStatus,
} from '@kilocode/db/organization-entitlement';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { hasActiveOrganizationModelPolicy } from '@kilocode/web-shared/lib/organizations/organization-auto-model-shared';
import { normalizeModelId } from '@kilocode/web-shared/lib/ai-gateway/model-utils';
import {
  normalizeInferenceProviderId,
  normalizeInferenceProviderIds,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/inference-provider-id';
import {
  MODEL_RESTRICTIONS_PLAN,
  hasEnforcedModelRestrictions,
} from '@kilocode/web-shared/lib/organizations/organization-model-allow-list';
import { getEffectiveModelRestrictions } from '@/lib/organizations/model-restrictions';
import { getEligibleProviderRoutes } from '@kilocode/web-shared/lib/model-allow.server';
import {
  createAuditLog,
  createAuditLogs,
} from '@kilocode/web-shared/lib/organizations/organization-audit-logs';
import type { SnapshotDiff } from '@/lib/providers/openrouter/snapshot-diff';

export type RelevantChanges = {
  /** providerSlug -> sorted list of normalized model ids newly accessible via that provider */
  addedByReasonProvider: Map<string, string[]>;
  /** providerSlug -> sorted list of newly reachable model ids blocked by the new-model policy */
  disabledByReasonProvider: Map<string, string[]>;
  /** normalized model ids removed from the catalog entirely (no provider offers them anymore) */
  removedFromCatalog: string[];
  /**
   * Normalized model ids still in the catalog but no longer offered by any provider
   * this org allows — effectively lost access even though the model still exists upstream.
   */
  removedFromAllowedProviders: string[];
};

/**
 * Provider reachability comes from `getEligibleProviderRoutes`, the same rule
 * `getEffectiveModelDecision` applies. Report the alphabetically-first
 * provider that both lists the model and has an eligible route, so a router admitted
 * through the `virtual` provider is labelled by the provider the snapshot lists it under.
 */
function getAdmittingProvider(
  providerSlugsForModel: ReadonlySet<string> | undefined,
  providerAllowSet: ReadonlySet<string> | undefined
): string | undefined {
  if (!providerSlugsForModel?.size) return undefined;

  // The snapshot keeps each provider's own slug, which may differ in case from the
  // catalog form, so both sides of the route rule are compared canonically and the
  // admitted route is reported under the snapshot's slug.
  const canonicalProviders = new Set(
    [...providerSlugsForModel].map(slug => normalizeInferenceProviderId(slug))
  );
  const routes = providerAllowSet
    ? getEligibleProviderRoutes(canonicalProviders, providerAllowSet)
    : canonicalProviders;

  return [...providerSlugsForModel]
    .filter(slug => routes.has(normalizeInferenceProviderId(slug)))
    .sort((a, b) => a.localeCompare(b))[0];
}

/**
 * Compare old and new provider reachability under the same organization policy. Report access
 * gained or lost, plus newly reachable models that the pinned policy blocks by default.
 */
export function computeRelevantChangesForOrg(
  organization: Organization,
  diff: SnapshotDiff
): RelevantChanges {
  const changes: RelevantChanges = {
    addedByReasonProvider: new Map(),
    disabledByReasonProvider: new Map(),
    removedFromCatalog: [],
    removedFromAllowedProviders: [],
  };
  const pinned =
    hasEnforcedModelRestrictions(organization) && organization.settings.disable_new_models === true;
  if (!pinned && hasExplicitDenyAll(organization.settings)) {
    return changes;
  }

  const restrictions = getEffectiveModelRestrictions(organization);
  const modelAllowSet = pinned ? restrictions.modelAllowList : undefined;
  const modelDenySet = new Set(restrictions.modelDenyList.map(normalizeModelId));
  const providerAllowSet = restrictions.providerAllowList
    ? new Set(normalizeInferenceProviderIds(restrictions.providerAllowList))
    : undefined;

  for (const modelId of diff.changedModelIds) {
    const explicitlyApproved = modelAllowSet?.has(modelId) === true;
    // An initialized approval overrides archived denials. Otherwise a recorded denial is silent.
    if (!explicitlyApproved && modelDenySet.has(modelId)) continue;

    const oldProviders = diff.oldModelProvidersIndex.get(modelId);
    const newProviders = diff.newModelProvidersIndex.get(modelId);
    // A missing pin inherits its previous catalog baseline until the next model-id change.
    const approved =
      !pinned || (modelAllowSet === undefined ? oldProviders !== undefined : explicitlyApproved);
    const before = getAdmittingProvider(oldProviders, providerAllowSet);
    const after = getAdmittingProvider(newProviders, providerAllowSet);

    if (before === undefined && after !== undefined) {
      const byProvider = approved
        ? changes.addedByReasonProvider
        : changes.disabledByReasonProvider;
      const list = byProvider.get(after);
      if (list) {
        list.push(modelId);
      } else {
        byProvider.set(after, [modelId]);
      }
    } else if (approved && before !== undefined && after === undefined) {
      if (!newProviders?.size) {
        changes.removedFromCatalog.push(modelId);
      } else {
        changes.removedFromAllowedProviders.push(modelId);
      }
    }
  }

  for (const list of changes.addedByReasonProvider.values()) {
    list.sort((a, b) => a.localeCompare(b));
  }
  for (const list of changes.disabledByReasonProvider.values()) {
    list.sort((a, b) => a.localeCompare(b));
  }
  changes.removedFromCatalog.sort((a, b) => a.localeCompare(b));
  changes.removedFromAllowedProviders.sort((a, b) => a.localeCompare(b));

  return changes;
}

export function relevantChangesIsEmpty(changes: RelevantChanges): boolean {
  return (
    changes.addedByReasonProvider.size === 0 &&
    changes.disabledByReasonProvider.size === 0 &&
    changes.removedFromCatalog.length === 0 &&
    changes.removedFromAllowedProviders.length === 0
  );
}

/** Build a deterministic audit message for one organization in one sync. */
export function buildAutoChangeMessage(changes: RelevantChanges): string {
  const segments: string[] = [];

  for (const [prefix, byProvider] of [
    ['Added models', changes.addedByReasonProvider],
    ['Disabled new models', changes.disabledByReasonProvider],
  ] as const) {
    const sortedProviders = [...byProvider].sort(([a], [b]) => a.localeCompare(b));
    for (const [providerSlug, models] of sortedProviders) {
      if (models.length > 0) {
        segments.push(`${prefix} from provider ${providerSlug}: ${models.join(', ')}`);
      }
    }
  }

  if (changes.removedFromCatalog.length > 0) {
    segments.push(`Removed models (no longer available): ${changes.removedFromCatalog.join(', ')}`);
  }

  if (changes.removedFromAllowedProviders.length > 0) {
    segments.push(
      `Removed models (no longer offered by any allowed provider): ${changes.removedFromAllowedProviders.join(', ')}`
    );
  }

  return segments.join('; ');
}

export type LogResult = {
  /** Organizations whose changes are audited. */
  orgCount: number;
  logCount: number;
};

export type OrganizationAutoModelAuditCandidate = {
  organization: Organization;
  billingOrganization: Organization | null;
  latestSeatPurchaseStatus: string | null;
};

/**
 * Shared eligibility rule for the catalog-change audit. Enterprise, non-deleted
 * organizations are audited while the new-model pin is enabled; otherwise they
 * need an active model policy and canonical entitlement from their billing
 * organization (itself or a live parent).
 */
export function isEligibleOrganizationForAutoModelAudit(
  {
    organization,
    billingOrganization: billingOrg,
    latestSeatPurchaseStatus,
  }: OrganizationAutoModelAuditCandidate,
  now: Date = new Date()
): boolean {
  if (!hasEnforcedModelRestrictions(organization) || organization.deleted_at !== null) return false;
  if (organization.settings.disable_new_models === true) return true;
  if (!hasActiveOrganizationModelPolicy(organization.settings)) return false;
  if (!billingOrg || !billingOrg.id || billingOrg.deleted_at !== null) return false;
  return classifyOrganizationEntitlement({
    organization: billingOrg,
    latestSeatPurchaseStatus,
    now,
  }).hasEntitlement;
}

function organizationCandidateSelection() {
  return {
    organization: organizations,
    billingOrganization,
    latestSeatPurchaseStatus: latestBillingOrganizationSeatPurchaseStatus(),
  };
}

function auditDetails(changes: RelevantChanges) {
  return {
    id: 'autoRouting.models' as const,
    // The mobile detail line reads these as enabled additions, so disabled ones are
    // left to the message.
    added: [...changes.addedByReasonProvider].map(([provider, models]) => ({ provider, models })),
    removed: [...changes.removedFromCatalog, ...changes.removedFromAllowedProviders],
  };
}

export function buildAutoChangeAuditEntry(organizationId: string, changes: RelevantChanges) {
  return {
    action: 'organization.settings.auto_change' as const,
    actor_id: null,
    actor_email: null,
    actor_name: null,
    details: auditDetails(changes),
    message: buildAutoChangeMessage(changes),
    organization_id: organizationId,
  };
}

async function logAutoModelChangesForOrg(organizationId: string, diff: SnapshotDiff) {
  return db.transaction(async tx => {
    // An admin can change the approval, provider policy or default after the page was read.
    const [candidate] = await tx
      .select(organizationCandidateSelection())
      .from(organizations)
      .leftJoin(billingOrganization, billingOrganizationJoin())
      .where(
        and(
          eq(organizations.id, organizationId),
          eq(organizations.plan, MODEL_RESTRICTIONS_PLAN),
          isNull(organizations.deleted_at)
        )
      )
      .for('no key update', { of: organizations });
    if (!candidate || !isEligibleOrganizationForAutoModelAudit(candidate, new Date())) return false;
    const { organization } = candidate;

    const changes = computeRelevantChangesForOrg(organization, diff);
    if (relevantChangesIsEmpty(changes)) return false;

    const defaultModel = organization.settings.default_model;
    if (typeof defaultModel === 'string' && changes.disabledByReasonProvider.size > 0) {
      const defaultModelId = normalizeModelId(defaultModel);
      const defaultWasDisabled = [...changes.disabledByReasonProvider.values()].some(models =>
        models.includes(defaultModelId)
      );
      if (defaultWasDisabled) {
        await tx
          .update(organizations)
          .set({ settings: sql`${organizations.settings} - 'default_model'` })
          .where(eq(organizations.id, organizationId));
      }
    }

    await createAuditLog({ ...buildAutoChangeAuditEntry(organizationId, changes), tx });
    return true;
  });
}

type OrganizationChanges = { organizationId: string; changes: RelevantChanges };

const SIMPLE_AUDIT_BATCH_SIZE = 100;
const GUARDED_TRANSACTION_CONCURRENCY = 8;

async function logSimpleOrganizationChanges(batch: OrganizationChanges[]): Promise<number> {
  try {
    await createAuditLogs(
      batch.map(({ organizationId, changes }) => buildAutoChangeAuditEntry(organizationId, changes))
    );
    return batch.length;
  } catch {
    // A bad row must not discard the rest of the batch: retry each row independently.
    let logCount = 0;
    for (const { organizationId, changes } of batch) {
      try {
        await createAuditLog(buildAutoChangeAuditEntry(organizationId, changes));
        logCount++;
      } catch (err) {
        reportOrganizationFailure(organizationId, err, buildAutoChangeMessage(changes));
      }
    }
    return logCount;
  }
}

function reportOrganizationFailure(organizationId: string, err: unknown, message: string) {
  console.error(
    `[auto-model-change-log] failed to audit catalog change for org ${organizationId}`,
    err
  );
  captureException(err, {
    tags: { component: 'auto-model-change-log' },
    extra: { organization_id: organizationId, message },
  });
}

const ORGANIZATION_PAGE_SIZE = 500;

/**
 * Write one audit log row per active enterprise organization with explicit
 * model/provider restrictions whose effective model availability changed.
 * Attributed to `System` via null actor fields.
 *
 * An enterprise organization with the `disable_new_models` advanced policy is
 * always included, whatever its restrictions or entitlement. Catalog changes do
 * not change its model approvals or denials. If the policy blocks a newly
 * reachable default model, clear the default in the same transaction as its audit.
 *
 * Safe to call from inside a background job; individual per-org failures are
 * reported to Sentry and do not break the rest of the loop.
 */
export async function logAutoModelChangesForAllOrgs(diff: SnapshotDiff): Promise<LogResult> {
  if (diff.changedModelIds.size === 0) {
    return { orgCount: 0, logCount: 0 };
  }

  let orgCount = 0;
  let logCount = 0;
  let afterId: string | null = null;
  for (;;) {
    const page = await db
      .select(organizationCandidateSelection())
      .from(organizations)
      .leftJoin(billingOrganization, billingOrganizationJoin())
      .where(
        and(
          eq(organizations.plan, MODEL_RESTRICTIONS_PLAN),
          isNull(organizations.deleted_at),
          afterId === null ? undefined : gt(organizations.id, afterId)
        )
      )
      .orderBy(asc(organizations.id))
      .limit(ORGANIZATION_PAGE_SIZE);
    if (page.length === 0) break;
    afterId = page[page.length - 1].organization.id;
    const now = new Date();
    const eligiblePage = page.filter(candidate =>
      isEligibleOrganizationForAutoModelAudit(candidate, now)
    );
    orgCount += eligiblePage.length;

    const simple: OrganizationChanges[] = [];
    const guarded: OrganizationChanges[] = [];
    for (const { organization } of eligiblePage) {
      const changes = computeRelevantChangesForOrg(organization, diff);
      if (relevantChangesIsEmpty(changes)) continue;
      const entry = { organizationId: organization.id, changes };
      if (changes.disabledByReasonProvider.size === 0) {
        simple.push(entry);
      } else {
        guarded.push(entry);
      }
    }

    for (let i = 0; i < simple.length; i += SIMPLE_AUDIT_BATCH_SIZE) {
      logCount += await logSimpleOrganizationChanges(simple.slice(i, i + SIMPLE_AUDIT_BATCH_SIZE));
    }

    if (guarded.length > 0) {
      const limit = pLimit(GUARDED_TRANSACTION_CONCURRENCY);
      const results = await Promise.all(
        guarded.map(({ organizationId, changes }) =>
          limit(async () => {
            try {
              return await logAutoModelChangesForOrg(organizationId, diff);
            } catch (err) {
              reportOrganizationFailure(organizationId, err, buildAutoChangeMessage(changes));
              return false;
            }
          })
        )
      );
      for (const result of results) {
        if (result) logCount++;
      }
    }
  }

  return { orgCount, logCount };
}
