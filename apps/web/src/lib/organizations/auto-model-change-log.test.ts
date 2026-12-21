/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires -- @swc/jest does not hoist `jest.mock` above imports, so the mocked module and the module under test are required after the mock registers. */
import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';
import type { AuditLog, Organization } from '@kilocode/db/schema';
import type * as AuditLogsModule from '@kilocode/web-shared/lib/organizations/organization-audit-logs';
import type * as Subject from '@/lib/organizations/auto-model-change-log';
import type {
  NormalizedOpenRouterResponse,
  NormalizedProvider,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/openrouter-types';
import { computeSnapshotDiff } from '@/lib/providers/openrouter/snapshot-diff';

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/organizations/organization-audit-logs', () => ({
  createAuditLog: jest.fn(),
  createAuditLogs: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: { select: jest.fn(), transaction: jest.fn() },
  readDb: { select: jest.fn() },
}));

const {
  captureException,
}: {
  captureException: jest.Mock<(err: unknown, context?: unknown) => void>;
} = require('@sentry/nextjs');
const {
  db,
}: {
  db: {
    select: jest.Mock<() => unknown>;
    transaction: jest.Mock<(run: (tx: unknown) => Promise<boolean>) => Promise<boolean>>;
  };
} = require('@kilocode/web-shared/lib/drizzle');
const {
  createAuditLog,
  createAuditLogs,
}: {
  createAuditLog: jest.MockedFunction<typeof AuditLogsModule.createAuditLog>;
  createAuditLogs: jest.MockedFunction<typeof AuditLogsModule.createAuditLogs>;
} = require('@kilocode/web-shared/lib/organizations/organization-audit-logs');

const {
  buildAutoChangeMessage,
  computeRelevantChangesForOrg,
  isEligibleOrganizationForAutoModelAudit,
  logAutoModelChangesForAllOrgs,
  relevantChangesIsEmpty,
} = require('@/lib/organizations/auto-model-change-log') as typeof Subject;

function buildSnapshot(
  providers: Array<{ slug: string; models: string[] }>
): NormalizedOpenRouterResponse {
  const mapped: NormalizedProvider[] = providers.map(({ slug, models }) => ({
    name: slug,
    displayName: slug,
    slug,
    dataPolicy: { training: false, retainsPrompts: false, canPublish: false },
    models: models.map(modelSlug => ({
      slug: modelSlug,
      name: modelSlug,
      author: slug,
      description: '',
      context_length: 0,
      input_modalities: [],
      output_modalities: [],
      group: 'other',
      updated_at: '',
      endpoint: {
        provider_display_name: slug,
        is_free: false,
        pricing: { prompt: '0', completion: '0' },
      },
    })),
  }));

  return {
    providers: mapped,
    total_providers: mapped.length,
    total_models: mapped.reduce((sum, p) => sum + p.models.length, 0),
    generated_at: '2026-01-01T00:00:00Z',
  };
}

function buildEnterpriseOrg(overrides: Partial<Organization> = {}): Organization {
  return {
    id: `org-${Math.random()}`,
    name: 'Test Enterprise Org',
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    microdollars_used: 0,
    microdollars_balance: 0,
    total_microdollars_acquired: 0,
    next_credit_expiration_at: null,
    stripe_customer_id: null,
    auto_top_up_enabled: false,
    settings: {},
    seat_count: 0,
    require_seats: false,
    created_by_kilo_user_id: null,
    deleted_at: null,
    sso_domain: null,
    parent_organization_id: null,
    plan: 'enterprise',
    free_trial_end_at: null,
    company_domain: null,
    directory_id: null,
    directory_group_id: null,
    directory_idp_id: null,
    directory_adopted_at: null,
    external_org_id: null,
    anthropic_user_profile_id: null,
    organization_numeric_id: 1,
    ...overrides,
  } satisfies Organization;
}

type CandidateRow = {
  organization: Organization;
  billingOrganization: Organization | null;
  latestSeatPurchaseStatus: string | null;
};

function toCandidateRow(
  organization: Organization,
  overrides: Partial<Omit<CandidateRow, 'organization'>> = {}
): CandidateRow {
  return {
    organization,
    billingOrganization: organization,
    latestSeatPurchaseStatus: null,
    ...overrides,
  };
}

describe('computeRelevantChangesForOrg', () => {
  test('allow-list mode: new model from already-allowed provider is relevant', () => {
    const org = buildEnterpriseOrg({
      settings: {
        provider_allow_list: ['z-ai'],
      },
    });
    const oldSnapshot = buildSnapshot([{ slug: 'z-ai', models: ['z-ai/glm-5'] }]);
    const newSnapshot = buildSnapshot([{ slug: 'z-ai', models: ['z-ai/glm-5', 'z-ai/glm-5.1'] }]);

    const diff = computeSnapshotDiff(oldSnapshot, newSnapshot);
    const changes = computeRelevantChangesForOrg(org, diff);

    expect(changes.addedByReasonProvider.get('z-ai')).toEqual(['z-ai/glm-5.1']);
    expect(changes.removedFromCatalog).toEqual([]);
    expect(changes.removedFromAllowedProviders).toEqual([]);
  });

  test('allow-list mode: a stored mixed-case slug names the same provider as the catalog', () => {
    const org = buildEnterpriseOrg({
      settings: {
        provider_allow_list: ['Z-AI'],
      },
    });
    const oldSnapshot = buildSnapshot([{ slug: 'z-ai', models: ['z-ai/glm-5'] }]);
    const newSnapshot = buildSnapshot([{ slug: 'z-ai', models: ['z-ai/glm-5', 'z-ai/glm-5.1'] }]);

    const diff = computeSnapshotDiff(oldSnapshot, newSnapshot);
    const changes = computeRelevantChangesForOrg(org, diff);

    expect(changes.addedByReasonProvider.get('z-ai')).toEqual(['z-ai/glm-5.1']);
    expect(relevantChangesIsEmpty(changes)).toBe(false);
  });

  test('allow-list mode: a snapshot provider slug in another case still matches the allow list', () => {
    const org = buildEnterpriseOrg({
      settings: {
        provider_allow_list: ['z-ai'],
      },
    });
    const oldSnapshot = buildSnapshot([{ slug: 'Z-AI', models: ['z-ai/glm-5'] }]);
    const newSnapshot = buildSnapshot([{ slug: 'Z-AI', models: ['z-ai/glm-5', 'z-ai/glm-5.1'] }]);

    const diff = computeSnapshotDiff(oldSnapshot, newSnapshot);
    const changes = computeRelevantChangesForOrg(org, diff);

    expect(changes.addedByReasonProvider.get('Z-AI')).toEqual(['z-ai/glm-5.1']);
    expect(relevantChangesIsEmpty(changes)).toBe(false);
  });

  test('allow-list mode: new model from non-allowed provider is NOT relevant', () => {
    const org = buildEnterpriseOrg({
      settings: {
        provider_allow_list: ['z-ai'],
      },
    });
    const oldSnapshot = buildSnapshot([{ slug: 'z-ai', models: ['z-ai/glm-5'] }]);
    const newSnapshot = buildSnapshot([
      { slug: 'z-ai', models: ['z-ai/glm-5'] },
      { slug: 'openai', models: ['openai/gpt-4o'] },
    ]);

    const diff = computeSnapshotDiff(oldSnapshot, newSnapshot);
    const changes = computeRelevantChangesForOrg(org, diff);

    expect(relevantChangesIsEmpty(changes)).toBe(true);
  });

  test('allow-list mode: brand-new provider with new model is NOT relevant', () => {
    const org = buildEnterpriseOrg({
      settings: {
        provider_allow_list: ['z-ai'],
      },
    });
    const oldSnapshot = buildSnapshot([{ slug: 'z-ai', models: ['z-ai/glm-5'] }]);
    const newSnapshot = buildSnapshot([
      { slug: 'z-ai', models: ['z-ai/glm-5'] },
      { slug: 'new-provider', models: ['new-provider/foo'] },
    ]);

    const diff = computeSnapshotDiff(oldSnapshot, newSnapshot);
    const changes = computeRelevantChangesForOrg(org, diff);

    expect(relevantChangesIsEmpty(changes)).toBe(true);
  });

  test('allow-list mode: new model on the deny list is NOT relevant', () => {
    const org = buildEnterpriseOrg({
      settings: {
        provider_allow_list: ['z-ai'],
        model_deny_list: ['z-ai/glm-5.1'],
      },
    });
    const oldSnapshot = buildSnapshot([{ slug: 'z-ai', models: ['z-ai/glm-5'] }]);
    const newSnapshot = buildSnapshot([{ slug: 'z-ai', models: ['z-ai/glm-5', 'z-ai/glm-5.1'] }]);

    const diff = computeSnapshotDiff(oldSnapshot, newSnapshot);
    const changes = computeRelevantChangesForOrg(org, diff);

    expect(relevantChangesIsEmpty(changes)).toBe(true);
  });

  test('no allow list: new model from any provider is relevant', () => {
    const org = buildEnterpriseOrg({ settings: {} });
    const oldSnapshot = buildSnapshot([{ slug: 'z-ai', models: ['z-ai/glm-5'] }]);
    const newSnapshot = buildSnapshot([
      { slug: 'z-ai', models: ['z-ai/glm-5'] },
      { slug: 'new-provider', models: ['new-provider/foo'] },
    ]);

    const diff = computeSnapshotDiff(oldSnapshot, newSnapshot);
    const changes = computeRelevantChangesForOrg(org, diff);

    expect(changes.addedByReasonProvider.get('new-provider')).toEqual(['new-provider/foo']);
  });

  test('removed from catalog: model that was accessible is recorded', () => {
    const org = buildEnterpriseOrg({
      settings: {
        provider_allow_list: ['z-ai'],
      },
    });
    const oldSnapshot = buildSnapshot([{ slug: 'z-ai', models: ['z-ai/glm-4.0', 'z-ai/glm-5'] }]);
    const newSnapshot = buildSnapshot([{ slug: 'z-ai', models: ['z-ai/glm-5'] }]);

    const diff = computeSnapshotDiff(oldSnapshot, newSnapshot);
    const changes = computeRelevantChangesForOrg(org, diff);

    expect(changes.removedFromCatalog).toEqual(['z-ai/glm-4.0']);
    expect(changes.removedFromAllowedProviders).toEqual([]);
  });

  test('removed from allowed providers: model still in catalog but only via denied providers', () => {
    const org = buildEnterpriseOrg({
      settings: {
        provider_allow_list: ['openai'],
      },
    });
    const oldSnapshot = buildSnapshot([
      { slug: 'openai', models: ['openai/gpt-4o'] },
      { slug: 'baidu', models: ['openai/gpt-4o'] },
    ]);
    const newSnapshot = buildSnapshot([
      { slug: 'openai', models: [] },
      { slug: 'baidu', models: ['openai/gpt-4o'] },
    ]);

    const diff = computeSnapshotDiff(oldSnapshot, newSnapshot);
    const changes = computeRelevantChangesForOrg(org, diff);

    expect(changes.removedFromCatalog).toEqual([]);
    expect(changes.removedFromAllowedProviders).toEqual(['openai/gpt-4o']);
  });

  test('removed model that was denied is NOT relevant', () => {
    const org = buildEnterpriseOrg({
      settings: {
        provider_allow_list: ['z-ai'],
        model_deny_list: ['z-ai/glm-4.0'],
      },
    });
    const oldSnapshot = buildSnapshot([{ slug: 'z-ai', models: ['z-ai/glm-4.0', 'z-ai/glm-5'] }]);
    const newSnapshot = buildSnapshot([{ slug: 'z-ai', models: ['z-ai/glm-5'] }]);

    const diff = computeSnapshotDiff(oldSnapshot, newSnapshot);
    const changes = computeRelevantChangesForOrg(org, diff);

    expect(relevantChangesIsEmpty(changes)).toBe(true);
  });

  test('removed model still offered by another allowed provider is NOT relevant', () => {
    const org = buildEnterpriseOrg({
      settings: {
        provider_allow_list: ['openai', 'azure'],
      },
    });
    const oldSnapshot = buildSnapshot([
      { slug: 'openai', models: ['openai/gpt-4o'] },
      { slug: 'azure', models: ['openai/gpt-4o'] },
    ]);
    const newSnapshot = buildSnapshot([
      { slug: 'openai', models: [] },
      { slug: 'azure', models: ['openai/gpt-4o'] },
    ]);

    const diff = computeSnapshotDiff(oldSnapshot, newSnapshot);
    const changes = computeRelevantChangesForOrg(org, diff);

    expect(relevantChangesIsEmpty(changes)).toBe(true);
  });

  test('deterministic reason provider: picks first alphabetical allowed provider', () => {
    const org = buildEnterpriseOrg({
      settings: {
        provider_allow_list: ['azure', 'openai'],
      },
    });
    const oldSnapshot = buildSnapshot([{ slug: 'azure', models: [] }]);
    const newSnapshot = buildSnapshot([
      { slug: 'azure', models: ['openai/gpt-5'] },
      { slug: 'openai', models: ['openai/gpt-5'] },
    ]);

    const diff = computeSnapshotDiff(oldSnapshot, newSnapshot);
    const changes = computeRelevantChangesForOrg(org, diff);

    expect(changes.addedByReasonProvider.get('azure')).toEqual(['openai/gpt-5']);
    expect(changes.addedByReasonProvider.has('openai')).toBe(false);
  });

  test('allow-list mode: virtual-only router under a virtual-only allow list is NOT accessible', () => {
    const org = buildEnterpriseOrg({
      settings: {
        provider_allow_list: ['virtual'],
      },
    });
    const oldSnapshot = buildSnapshot([{ slug: 'virtual', models: [] }]);
    const newSnapshot = buildSnapshot([{ slug: 'virtual', models: ['router/auto'] }]);

    const diff = computeSnapshotDiff(oldSnapshot, newSnapshot);
    const changes = computeRelevantChangesForOrg(org, diff);

    expect(relevantChangesIsEmpty(changes)).toBe(true);
  });

  test('allow-list mode: virtual router keeps the virtual provider label when the allow list also names a real provider', () => {
    const org = buildEnterpriseOrg({
      settings: {
        provider_allow_list: ['virtual', 'openai'],
      },
    });
    const oldSnapshot = buildSnapshot([{ slug: 'virtual', models: [] }]);
    const newSnapshot = buildSnapshot([{ slug: 'virtual', models: ['router/auto'] }]);

    const diff = computeSnapshotDiff(oldSnapshot, newSnapshot);
    const changes = computeRelevantChangesForOrg(org, diff);

    expect(changes.addedByReasonProvider.get('virtual')).toEqual(['router/auto']);
    expect(changes.addedByReasonProvider.has('openai')).toBe(false);
  });

  test('pinned mode: catalog returns are added alongside newly disabled models and approved removals', () => {
    const org = buildEnterpriseOrg({
      settings: {
        disable_new_models: true,
        provider_allow_list: ['z-ai'],
        model_allow_list: ['z-ai/returns:free', 'z-ai/removed'],
        model_deny_list: ['z-ai/returns:exacto', 'z-ai/archived:free', 'z-ai/removed'],
      },
    });
    const before = buildSnapshot([{ slug: 'z-ai', models: ['z-ai/removed', 'z-ai/unapproved'] }]);
    const after = buildSnapshot([
      { slug: 'z-ai', models: ['z-ai/returns', 'z-ai/fresh', 'z-ai/archived'] },
      { slug: 'other', models: ['other/unreachable'] },
    ]);

    const changes = computeRelevantChangesForOrg(org, computeSnapshotDiff(before, after));

    expect(changes.addedByReasonProvider).toEqual(new Map([['z-ai', ['z-ai/returns']]]));
    expect(changes.disabledByReasonProvider).toEqual(new Map([['z-ai', ['z-ai/fresh']]]));
    expect(changes.removedFromCatalog).toEqual(['z-ai/removed']);
    expect(changes.removedFromAllowedProviders).toEqual([]);
    expect(buildAutoChangeMessage(changes)).toBe(
      'Added models from provider z-ai: z-ai/returns; Disabled new models from provider z-ai: z-ai/fresh; Removed models (no longer available): z-ai/removed'
    );
  });

  test('pinned mode: an approved model regains access when an allowed provider returns', () => {
    const org = buildEnterpriseOrg({
      settings: {
        disable_new_models: true,
        provider_allow_list: ['openai'],
        model_allow_list: ['openai/gpt-4o'],
      },
    });
    const before = buildSnapshot([{ slug: 'azure', models: ['openai/gpt-4o'] }]);
    const after = buildSnapshot([
      { slug: 'azure', models: ['openai/gpt-4o'] },
      { slug: 'openai', models: ['openai/gpt-4o'] },
    ]);

    const changes = computeRelevantChangesForOrg(org, computeSnapshotDiff(before, after));

    expect(buildAutoChangeMessage(changes)).toBe(
      'Added models from provider openai: openai/gpt-4o'
    );
    expect(changes.disabledByReasonProvider.size).toBe(0);
  });

  test('pinned mode: an initialized empty list never treats previous catalog models as approved', () => {
    const org = buildEnterpriseOrg({
      settings: { disable_new_models: true, model_allow_list: [] },
    });
    const before = buildSnapshot([{ slug: 'z-ai', models: ['z-ai/old'] }]);
    const after = buildSnapshot([{ slug: 'z-ai', models: ['z-ai/new'] }]);

    const changes = computeRelevantChangesForOrg(org, computeSnapshotDiff(before, after));

    expect(buildAutoChangeMessage(changes)).toBe(
      'Disabled new models from provider z-ai: z-ai/new'
    );
    expect(changes.removedFromCatalog).toEqual([]);
  });

  test('pinned mode: a missing list uses the old catalog minus recorded denials for audit', () => {
    const org = buildEnterpriseOrg({
      settings: { disable_new_models: true, model_deny_list: ['z-ai/denied:free'] },
    });
    const before = buildSnapshot([{ slug: 'z-ai', models: ['z-ai/old', 'z-ai/denied'] }]);
    const after = buildSnapshot([{ slug: 'z-ai', models: ['z-ai/new'] }]);

    const changes = computeRelevantChangesForOrg(org, computeSnapshotDiff(before, after));

    expect(buildAutoChangeMessage(changes)).toBe(
      'Disabled new models from provider z-ai: z-ai/new; Removed models (no longer available): z-ai/old'
    );
  });

  test('inherited mode: an explicit deny-all baseline produces no audit', () => {
    const org = buildEnterpriseOrg({ settings: { model_allow_list: [] } });
    const before = buildSnapshot([{ slug: 'z-ai', models: ['z-ai/old'] }]);
    const after = buildSnapshot([{ slug: 'z-ai', models: ['z-ai/new'] }]);

    const changes = computeRelevantChangesForOrg(org, computeSnapshotDiff(before, after));

    expect(relevantChangesIsEmpty(changes)).toBe(true);
  });
});

describe('buildAutoChangeMessage', () => {
  test('only additions: formats one segment per provider', () => {
    const message = buildAutoChangeMessage({
      addedByReasonProvider: new Map([['z-ai', ['z-ai/glm-5.1', 'z-ai/glm-5.1-air']]]),
      disabledByReasonProvider: new Map(),
      removedFromCatalog: [],
      removedFromAllowedProviders: [],
    });

    expect(message).toBe('Added models from provider z-ai: z-ai/glm-5.1, z-ai/glm-5.1-air');
  });

  test('only catalog removals: formats one catalog-removal segment', () => {
    const message = buildAutoChangeMessage({
      addedByReasonProvider: new Map(),
      disabledByReasonProvider: new Map(),
      removedFromCatalog: ['z-ai/glm-4.0'],
      removedFromAllowedProviders: [],
    });

    expect(message).toBe('Removed models (no longer available): z-ai/glm-4.0');
  });

  test('only allowed-provider removals: formats one allowed-provider-removal segment', () => {
    const message = buildAutoChangeMessage({
      addedByReasonProvider: new Map(),
      disabledByReasonProvider: new Map(),
      removedFromCatalog: [],
      removedFromAllowedProviders: ['openai/gpt-4o'],
    });

    expect(message).toBe(
      'Removed models (no longer offered by any allowed provider): openai/gpt-4o'
    );
  });

  test('mixed additions and both removal kinds: providers sorted alphabetically', () => {
    const message = buildAutoChangeMessage({
      addedByReasonProvider: new Map([
        ['z-ai', ['z-ai/glm-5.1']],
        ['anthropic', ['anthropic/claude-4.6-haiku']],
      ]),
      disabledByReasonProvider: new Map(),
      removedFromCatalog: ['z-ai/glm-4.0'],
      removedFromAllowedProviders: ['openai/gpt-4o'],
    });

    expect(message).toBe(
      'Added models from provider anthropic: anthropic/claude-4.6-haiku; Added models from provider z-ai: z-ai/glm-5.1; Removed models (no longer available): z-ai/glm-4.0; Removed models (no longer offered by any allowed provider): openai/gpt-4o'
    );
  });

  test('disabled additions are sorted by provider', () => {
    const message = buildAutoChangeMessage({
      addedByReasonProvider: new Map(),
      disabledByReasonProvider: new Map([
        ['z-ai', ['z-ai/glm-5.1', 'z-ai/glm-5.1-air']],
        ['anthropic', ['anthropic/claude-4.6-haiku']],
      ]),
      removedFromCatalog: [],
      removedFromAllowedProviders: [],
    });

    expect(message).toBe(
      'Disabled new models from provider anthropic: anthropic/claude-4.6-haiku; Disabled new models from provider z-ai: z-ai/glm-5.1, z-ai/glm-5.1-air'
    );
  });

  test('removals keep their wording alongside disabled additions', () => {
    const message = buildAutoChangeMessage({
      addedByReasonProvider: new Map(),
      disabledByReasonProvider: new Map([['z-ai', ['z-ai/glm-5.1']]]),
      removedFromCatalog: ['z-ai/glm-4.0'],
      removedFromAllowedProviders: ['openai/gpt-4o'],
    });

    expect(message).toBe(
      'Disabled new models from provider z-ai: z-ai/glm-5.1; Removed models (no longer available): z-ai/glm-4.0; Removed models (no longer offered by any allowed provider): openai/gpt-4o'
    );
  });

  test('empty input returns empty string', () => {
    const message = buildAutoChangeMessage({
      addedByReasonProvider: new Map(),
      disabledByReasonProvider: new Map(),
      removedFromCatalog: [],
      removedFromAllowedProviders: [],
    });

    expect(message).toBe('');
  });
});

describe('isEligibleOrganizationForAutoModelAudit', () => {
  const now = new Date('2026-06-15T12:00:00.000Z');

  function restrictedOrg(overrides: Partial<Organization> = {}) {
    return buildEnterpriseOrg({
      require_seats: true,
      created_at: '2026-01-01T00:00:00.000Z',
      free_trial_end_at: '2026-06-01T00:00:00.000Z',
      settings: { provider_allow_list: ['z-ai'] },
      ...overrides,
    });
  }

  test('uses the billing parent resolved for entitlement instead of the child organization', () => {
    const child = restrictedOrg();
    const parent = buildEnterpriseOrg({
      id: 'billing-parent',
      require_seats: false,
      settings: {},
    });

    expect(
      isEligibleOrganizationForAutoModelAudit(
        toCandidateRow(child, { billingOrganization: parent }),
        now
      )
    ).toBe(true);
  });

  test('treats a missing or deleted billing organization as lacking entitlement', () => {
    const entitledChild = buildEnterpriseOrg({
      require_seats: false,
      settings: { provider_allow_list: ['z-ai'] },
    });
    const deletedBillingOrg = buildEnterpriseOrg({
      deleted_at: '2026-06-01T00:00:00.000Z',
      require_seats: false,
      settings: {},
    });

    for (const billingOrg of [null, deletedBillingOrg]) {
      expect(
        isEligibleOrganizationForAutoModelAudit(
          toCandidateRow(entitledChild, { billingOrganization: billingOrg }),
          now
        )
      ).toBe(false);
    }
  });

  test.each(['canceled', 'unpaid'] as const)(
    'does not treat %s seat status as paying entitlement',
    latestSeatPurchaseStatus => {
      expect(
        isEligibleOrganizationForAutoModelAudit(
          toCandidateRow(restrictedOrg(), { latestSeatPurchaseStatus }),
          now
        )
      ).toBe(false);
    }
  );

  test.each(['active', 'trialing', 'past_due'] as const)(
    'treats %s seat status as paying entitlement',
    latestSeatPurchaseStatus => {
      expect(
        isEligibleOrganizationForAutoModelAudit(
          toCandidateRow(restrictedOrg(), { latestSeatPurchaseStatus }),
          now
        )
      ).toBe(true);
    }
  );

  test('applies trial grace from the billing organization', () => {
    const child = restrictedOrg({ free_trial_end_at: '2026-05-01T00:00:00.000Z' });
    const parentInGrace = buildEnterpriseOrg({
      id: 'grace-parent',
      created_at: '2026-06-01T00:00:00.000Z',
      free_trial_end_at: '2026-06-13T12:00:00.000Z',
      require_seats: true,
      settings: {},
    });
    const parentHardExpired = buildEnterpriseOrg({
      id: 'expired-parent',
      created_at: '2026-06-01T00:00:00.000Z',
      free_trial_end_at: '2026-06-11T12:00:00.000Z',
      require_seats: true,
      settings: {},
    });

    expect(
      isEligibleOrganizationForAutoModelAudit(
        toCandidateRow(child, { billingOrganization: parentInGrace }),
        now
      )
    ).toBe(true);
    expect(
      isEligibleOrganizationForAutoModelAudit(
        toCandidateRow(child, { billingOrganization: parentHardExpired }),
        now
      )
    ).toBe(false);
  });

  test('uses provider restrictions as an active model policy', () => {
    const org = restrictedOrg({
      require_seats: false,
      settings: { provider_allow_list: ['z-ai'] },
    });

    expect(isEligibleOrganizationForAutoModelAudit(toCandidateRow(org), now)).toBe(true);
  });

  test('treats an explicit deny-all allow list as an active model policy', () => {
    const org = restrictedOrg({
      require_seats: false,
      settings: { model_allow_list: [] },
    });

    expect(isEligibleOrganizationForAutoModelAudit(toCandidateRow(org), now)).toBe(true);
  });

  test('ignores denials fully overridden by allow-list approvals when deciding policy activity', () => {
    const org = restrictedOrg({
      require_seats: false,
      settings: {
        model_allow_list: ['z-ai/glm-5'],
        model_deny_list: ['z-ai/glm-5:free'],
      },
    });

    expect(isEligibleOrganizationForAutoModelAudit(toCandidateRow(org), now)).toBe(false);
  });

  test('always includes disable_new_models organizations regardless of entitlement', () => {
    const org = restrictedOrg({
      free_trial_end_at: '2020-01-01T00:00:00.000Z',
      settings: { disable_new_models: true },
    });

    expect(
      isEligibleOrganizationForAutoModelAudit(
        toCandidateRow(org, { billingOrganization: null }),
        now
      )
    ).toBe(true);
  });

  test('excludes non-enterprise and soft-deleted organizations', () => {
    const org = restrictedOrg({ require_seats: false });

    expect(
      isEligibleOrganizationForAutoModelAudit(toCandidateRow({ ...org, plan: 'teams' }), now)
    ).toBe(false);
    expect(
      isEligibleOrganizationForAutoModelAudit(
        toCandidateRow({ ...org, deleted_at: '2026-06-01T00:00:00.000Z' }),
        now
      )
    ).toBe(false);
  });
});

describe('logAutoModelChangesForAllOrgs batching', () => {
  const oldSnapshot = buildSnapshot([{ slug: 'z-ai', models: ['z-ai/glm-5'] }]);
  const newSnapshot = buildSnapshot([{ slug: 'z-ai', models: ['z-ai/glm-5', 'z-ai/glm-5.1'] }]);
  const diff = computeSnapshotDiff(oldSnapshot, newSnapshot);
  const selectMock = db.select;
  const transactionMock = db.transaction;
  const createAuditLogMock = createAuditLog;
  const createAuditLogsMock = createAuditLogs;
  const captureExceptionMock = captureException;

  function mockOrganizationPages(pages: Array<Array<Organization | CandidateRow>>) {
    let call = 0;
    selectMock.mockImplementation(() => {
      const rawPage = pages[call++] ?? [];
      const page = rawPage.map(row => ('organization' in row ? row : toCandidateRow(row)));
      const chain = {
        from: () => chain,
        leftJoin: () => chain,
        where: () => chain,
        orderBy: () => chain,
        limit: jest.fn(async () => page),
      };
      return chain;
    });
  }

  function simpleOrg(id: string) {
    return buildEnterpriseOrg({
      id,
      settings: { provider_allow_list: ['z-ai'] },
    });
  }

  function guardedOrg(id: string) {
    return buildEnterpriseOrg({
      id,
      settings: { disable_new_models: true },
    });
  }

  beforeEach(() => {
    jest.clearAllMocks();
    createAuditLogMock.mockResolvedValue({} as AuditLog);
    createAuditLogsMock.mockResolvedValue([]);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('batches simple-org audit writes through createAuditLogs', async () => {
    mockOrganizationPages([[simpleOrg('org-simple-1'), simpleOrg('org-simple-2')]]);

    const result = await logAutoModelChangesForAllOrgs(diff);

    expect(result).toEqual({ orgCount: 2, logCount: 2 });
    expect(createAuditLogMock).not.toHaveBeenCalled();
    expect(createAuditLogsMock).toHaveBeenCalledTimes(1);
    const entries = createAuditLogsMock.mock.calls[0][0];
    expect(entries).toHaveLength(2);
    expect(entries.map(entry => entry.organization_id).sort()).toEqual([
      'org-simple-1',
      'org-simple-2',
    ]);
    expect(entries[0]).toMatchObject({
      action: 'organization.settings.auto_change',
      actor_id: null,
      actor_email: null,
      actor_name: null,
      message: 'Added models from provider z-ai: z-ai/glm-5.1',
      details: {
        id: 'autoRouting.models',
        added: [{ provider: 'z-ai', models: ['z-ai/glm-5.1'] }],
        removed: [],
      },
    });
  });

  test('falls back to per-org inserts when a simple batch fails and reports only failing orgs', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    mockOrganizationPages([[simpleOrg('org-ok'), simpleOrg('org-bad')]]);
    createAuditLogsMock.mockRejectedValueOnce(new Error('batch insert failed'));
    createAuditLogMock.mockImplementation(async entry => {
      if (entry.organization_id === 'org-bad') throw new Error('row insert failed');
      return {} as AuditLog;
    });

    const result = await logAutoModelChangesForAllOrgs(diff);

    expect(result).toEqual({ orgCount: 2, logCount: 1 });
    expect(createAuditLogMock).toHaveBeenCalledTimes(2);
    expect(captureExceptionMock).toHaveBeenCalledTimes(1);
    expect(captureExceptionMock.mock.calls[0][1]).toMatchObject({
      extra: { organization_id: 'org-bad' },
    });
  });

  test('runs guarded policy rechecks with bounded concurrency', async () => {
    const orgs = Array.from({ length: 12 }, (_, index) => guardedOrg(`org-guarded-${index}`));
    mockOrganizationPages([orgs]);
    const guardedTemplate = guardedOrg('org-recheck');
    let active = 0;
    let maxActive = 0;
    transactionMock.mockImplementation(async run => {
      active++;
      maxActive = Math.max(maxActive, active);
      try {
        await new Promise(resolve => setTimeout(resolve, 20));
        const tx = {
          select: () => ({
            from: () => ({
              leftJoin: () => ({
                where: () => ({
                  for: async () => [toCandidateRow(guardedTemplate)],
                }),
              }),
            }),
          }),
          update: () => ({ set: () => ({ where: async () => {} }) }),
        };
        return await run(tx);
      } finally {
        active--;
      }
    });

    const result = await logAutoModelChangesForAllOrgs(diff);

    expect(result).toEqual({ orgCount: 12, logCount: 12 });
    expect(createAuditLogsMock).not.toHaveBeenCalled();
    expect(createAuditLogMock).toHaveBeenCalledTimes(12);
    expect(maxActive).toBeGreaterThan(1);
    expect(maxActive).toBeLessThan(orgs.length);
  });

  test('counts only eligible organizations and pages past ineligible rows', async () => {
    const expiredOrg = buildEnterpriseOrg({
      id: 'org-expired',
      require_seats: true,
      free_trial_end_at: '2020-01-01T00:00:00.000Z',
      settings: { provider_allow_list: ['z-ai'] },
    });
    const denyAllOrg = buildEnterpriseOrg({
      id: 'org-deny-all',
      require_seats: false,
      settings: { model_allow_list: [] },
    });
    mockOrganizationPages([[expiredOrg, denyAllOrg], [simpleOrg('org-eligible')]]);

    const result = await logAutoModelChangesForAllOrgs(diff);

    expect(result).toEqual({ orgCount: 2, logCount: 1 });
    const entries = createAuditLogsMock.mock.calls[0][0];
    expect(entries.map(entry => entry.organization_id)).toEqual(['org-eligible']);
  });

  test('accounts for mixed simple and guarded organizations on the same page', async () => {
    mockOrganizationPages([[simpleOrg('org-mixed-simple'), guardedOrg('org-mixed-guarded')]]);
    const guardedTemplate = guardedOrg('org-recheck');
    transactionMock.mockImplementation(async run => {
      const tx = {
        select: () => ({
          from: () => ({
            leftJoin: () => ({
              where: () => ({
                for: async () => [toCandidateRow(guardedTemplate)],
              }),
            }),
          }),
        }),
        update: () => ({ set: () => ({ where: async () => {} }) }),
      };
      return run(tx);
    });

    const result = await logAutoModelChangesForAllOrgs(diff);

    expect(result).toEqual({ orgCount: 2, logCount: 2 });
    expect(createAuditLogsMock).toHaveBeenCalledTimes(1);
    expect(createAuditLogMock).toHaveBeenCalledTimes(1);
    expect(createAuditLogsMock.mock.calls[0][0]).toHaveLength(1);
  });
});

describe('relevantChangesIsEmpty', () => {
  test('true when all buckets are empty', () => {
    expect(
      relevantChangesIsEmpty({
        addedByReasonProvider: new Map(),
        disabledByReasonProvider: new Map(),
        removedFromCatalog: [],
        removedFromAllowedProviders: [],
      })
    ).toBe(true);
  });

  test('false when additions present', () => {
    expect(
      relevantChangesIsEmpty({
        addedByReasonProvider: new Map([['z-ai', ['z-ai/glm-5']]]),
        disabledByReasonProvider: new Map(),
        removedFromCatalog: [],
        removedFromAllowedProviders: [],
      })
    ).toBe(false);
  });

  test('false when disabled additions present', () => {
    expect(
      relevantChangesIsEmpty({
        addedByReasonProvider: new Map(),
        disabledByReasonProvider: new Map([['z-ai', ['z-ai/glm-5']]]),
        removedFromCatalog: [],
        removedFromAllowedProviders: [],
      })
    ).toBe(false);
  });

  test('false when catalog removals present', () => {
    expect(
      relevantChangesIsEmpty({
        addedByReasonProvider: new Map(),
        disabledByReasonProvider: new Map(),
        removedFromCatalog: ['z-ai/glm-4.0'],
        removedFromAllowedProviders: [],
      })
    ).toBe(false);
  });

  test('false when allowed-provider removals present', () => {
    expect(
      relevantChangesIsEmpty({
        addedByReasonProvider: new Map(),
        disabledByReasonProvider: new Map(),
        removedFromCatalog: [],
        removedFromAllowedProviders: ['openai/gpt-4o'],
      })
    ).toBe(false);
  });
});
