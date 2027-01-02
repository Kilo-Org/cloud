import 'server-only';

import { and, eq, inArray, sql } from 'drizzle-orm';
import {
  kilocode_users,
  organization_memberships,
  organizations,
  spend_alert_rule_state,
  spend_alert_rules,
  spend_alert_settings,
} from '@kilocode/db/schema';
import {
  canonicalOrganizationIdSchema,
  ORGANIZATION_SPEND_ALERT_RECIPIENT_ROLES,
  SPEND_ALERT_MIN_THRESHOLD_USD,
  SPEND_ALERT_RULE_KINDS,
  type SpendAlertRuleKind,
} from '@kilocode/app-shared/organizations';
import type { DrizzleTransaction, db as defaultDb } from '@kilocode/web-shared/lib/drizzle';
import {
  parseSpendAlertScopeKey as parseScopeKey,
  spendAlertScopeKey,
  type SpendAlertScope,
} from './scope';
import { readSpendTotals } from './spend';

/**
 * Storage unit of every money column in this feature: one US dollar is one
 * million microdollars.
 */
export const MICRODOLLARS_PER_USD = 1_000_000;

/**
 * Smallest USD threshold the wire accepts. `toStoredRule` rounds the USD value
 * to microdollars, so a smaller positive value would be stored as `0`: the rule
 * would then fire on any spend and its 95% hysteresis band would be zero, so it
 * could never clear. The web and mobile validators enforce the same floor.
 */
export const MIN_THRESHOLD_USD = SPEND_ALERT_MIN_THRESHOLD_USD;

export {
  personalScopeKey,
  organizationScopeKey,
  spendAlertScopeKey,
  parseSpendAlertScopeKey,
  type SpendAlertScope,
} from './scope';

export type { SpendAlertRuleKind };

/** Persisted configuration of one alert rule. */
export type SpendAlertRuleConfig = {
  kind: SpendAlertRuleKind;
  enabled: boolean;
  /** Rolling-window threshold in microdollars; threshold kind only. */
  thresholdMicrodollars: number | null;
  /** Rolling window in hours; threshold kind only. */
  windowHours: number | null;
  /** How far above the hourly baseline counts as an anomaly; anomaly kind only. */
  multiplierBasisPoints: number | null;
  emailEnabled: boolean;
  pushEnabled: boolean;
};

/** Liveness of one rule, maintained by the sweep. */
export type SpendAlertRuleState = {
  firing: boolean;
  conditionStartedAt: string | null;
  lastValueMicrodollars: number | null;
};

/** A configured rule plus its current state, as the settings surfaces read it. */
export type SpendAlertRuleView = SpendAlertRuleConfig & SpendAlertRuleState;

export type SpendAlertSpend = {
  /** Rolling spend over the trailing 24 hours, including the current partial hour. */
  spend24hMicrodollars: number;
  /** Rolling spend over the trailing 7 days, including the current partial hour. */
  spend7dMicrodollars: number;
  /**
   * p95 of the per-hour spend over the trailing 14 days, excluding the current
   * partial hour. `null` until the scope has 24 populated, complete buckets.
   */
  baselineHourlyMicrodollars: number | null;
};

export type SpendAlertSettings = {
  scopeKey: string;
  /** Whether the scope has a stored `spend_alert_settings` row, even with alerts off. */
  hasSettings: boolean;
  enabled: boolean;
  rules: SpendAlertRuleView[];
  spend: SpendAlertSpend;
};

export type SaveSpendAlertSettingsInput = {
  enabled: boolean;
  rules: SpendAlertRuleConfig[];
};

export type SpendAlertRecipients = {
  userIds: string[];
  emails: string[];
};

type Db = typeof defaultDb;
type DbOrTx = Db | DrizzleTransaction;

type DefaultRulesByKind = Record<SpendAlertRuleKind, SpendAlertRuleView>;

/** Schema defaults for a scope that has never saved settings (`enabled: false`). */
const DEFAULT_RULES: DefaultRulesByKind = {
  threshold: {
    kind: 'threshold',
    enabled: true,
    thresholdMicrodollars: null,
    windowHours: null,
    multiplierBasisPoints: null,
    emailEnabled: true,
    pushEnabled: false,
    firing: false,
    conditionStartedAt: null,
    lastValueMicrodollars: null,
  },
  anomaly: {
    kind: 'anomaly',
    enabled: true,
    thresholdMicrodollars: null,
    windowHours: null,
    multiplierBasisPoints: null,
    emailEnabled: true,
    pushEnabled: false,
    firing: false,
    conditionStartedAt: null,
    lastValueMicrodollars: null,
  },
};

const RULE_KIND_ORDER: readonly SpendAlertRuleKind[] = SPEND_ALERT_RULE_KINDS;

/** Shared select projection for a rule row left-joined with its live state. */
export const spendAlertRuleColumns = {
  kind: spend_alert_rules.kind,
  ruleEnabled: spend_alert_rules.enabled,
  thresholdMicrodollars: spend_alert_rules.threshold_microdollars,
  windowHours: spend_alert_rules.window_hours,
  multiplierBasisPoints: spend_alert_rules.multiplier_basis_points,
  emailEnabled: spend_alert_rules.email_enabled,
  pushEnabled: spend_alert_rules.push_enabled,
  firing: spend_alert_rule_state.firing,
  conditionStartedAt: spend_alert_rule_state.condition_started_at,
  lastValueMicrodollars: spend_alert_rule_state.last_value_microdollars,
};

export type SpendAlertRuleJoinRow = {
  kind: SpendAlertRuleKind | null;
  ruleEnabled: boolean | null;
  thresholdMicrodollars: number | null;
  windowHours: number | null;
  multiplierBasisPoints: number | null;
  emailEnabled: boolean | null;
  pushEnabled: boolean | null;
  firing: boolean | null;
  conditionStartedAt: string | null;
  lastValueMicrodollars: number | null;
};

/**
 * Maps a nullable left-joined rule/state row to a view, returning `null` when
 * the settings row has no rule. The rule columns are NOT NULL once `kind` is
 * present; the fallbacks only satisfy the left join's nullable type.
 */
export function mapSpendAlertRuleRow(row: SpendAlertRuleJoinRow): SpendAlertRuleView | null {
  const kind = row.kind;
  if (kind === null) return null;
  return {
    kind,
    enabled: row.ruleEnabled ?? true,
    thresholdMicrodollars: row.thresholdMicrodollars,
    windowHours: row.windowHours,
    multiplierBasisPoints: row.multiplierBasisPoints,
    emailEnabled: row.emailEnabled ?? true,
    pushEnabled: row.pushEnabled ?? false,
    firing: row.firing ?? false,
    conditionStartedAt: row.conditionStartedAt ?? null,
    lastValueMicrodollars: row.lastValueMicrodollars ?? null,
  };
}

export { effectivePushFor } from './push';

function isDatabase(database: DbOrTx): database is Db {
  // `drizzle()` attaches `$client` to database instances; transactions never have it.
  return typeof (database as { $client?: unknown }).$client !== 'undefined';
}

/** Runs `work` in its own transaction, or inline when given an open transaction. */
async function inTransaction<T>(
  database: DbOrTx,
  work: (tx: DrizzleTransaction) => Promise<T>
): Promise<T> {
  return isDatabase(database) ? database.transaction(work) : work(database);
}

function canonicalSpendAlertScope(scope: SpendAlertScope): SpendAlertScope {
  return scope.type === 'organization'
    ? { ...scope, organizationId: canonicalOrganizationId(scope.organizationId) }
    : scope;
}

/**
 * Reads everything the settings surfaces need for one scope in a single
 * transaction: the settings row, both rules and their state, and the rolling
 * spend plus the anomaly baseline. A scope with no settings row is the feature
 * off with schema defaults, not an error.
 */
export async function readSpendAlertSettings(
  database: DbOrTx,
  scope: SpendAlertScope
): Promise<SpendAlertSettings> {
  const canonicalScope = canonicalSpendAlertScope(scope);
  const scopeKey = spendAlertScopeKey(canonicalScope);

  return inTransaction(database, async tx => {
    // Bound the on-demand history read without changing a caller-owned transaction.
    if (isDatabase(database)) await tx.execute(sql`SET LOCAL statement_timeout = '10s'`);
    // One read for the whole metadata chain: the settings row, its rules and
    // their live state. A scope with no settings row yields one row with null
    // rule columns, so it takes the schema defaults below.
    const rows = await tx
      .select({
        settingsEnabled: spend_alert_settings.enabled,
        ruleId: spend_alert_rules.id,
        ...spendAlertRuleColumns,
      })
      .from(spend_alert_settings)
      .leftJoin(spend_alert_rules, eq(spend_alert_rules.settings_id, spend_alert_settings.id))
      .leftJoin(spend_alert_rule_state, eq(spend_alert_rule_state.rule_id, spend_alert_rules.id))
      .where(eq(spend_alert_settings.scope_key, scopeKey));

    const settingsRow = rows[0];
    const enabled = settingsRow?.settingsEnabled ?? false;

    const rulesByKind = new Map<SpendAlertRuleKind, SpendAlertRuleView>();
    for (const row of rows) {
      const rule = mapSpendAlertRuleRow(row);
      if (rule === null) continue;
      rulesByKind.set(rule.kind, rule);
    }

    // Always return both kinds in a stable order, filling a missing rule with
    // defaults so the surfaces never have to handle a half-configured scope.
    const rules = RULE_KIND_ORDER.map(kind => rulesByKind.get(kind) ?? { ...DEFAULT_RULES[kind] });

    const spend = await readSpend(tx, scopeKey);

    return {
      scopeKey,
      hasSettings: settingsRow !== undefined,
      enabled,
      rules,
      spend,
    };
  });
}

async function readSpend(tx: DrizzleTransaction, scopeKey: string): Promise<SpendAlertSpend> {
  const totals = (await readSpendTotals(tx, [scopeKey], new Date(), { source: 'settings' })).get(
    scopeKey
  );
  return {
    spend24hMicrodollars: totals?.windowMicrodollars[24] ?? 0,
    spend7dMicrodollars: totals?.windowMicrodollars[168] ?? 0,
    baselineHourlyMicrodollars: totals?.baselineHourlyMicrodollars ?? null,
  };
}

/**
 * Writes the settings row and both rules for this scope. Per-scope push rules
 * (`spend_alert_rules.push_enabled`) and the viewer-global notification
 * preference (`user_notification_preferences.spend_alerts_enabled`) are owned
 * independently: a save here never touches the user's notification preference.
 * Upserts are keyed on the unique indexes the schema declares, so a replayed
 * save is idempotent.
 */
export async function writeSpendAlertSettings(
  database: DbOrTx,
  scope: SpendAlertScope,
  input: SaveSpendAlertSettingsInput
): Promise<void> {
  const canonicalScope = canonicalSpendAlertScope(scope);
  const scopeKey = spendAlertScopeKey(canonicalScope);

  await inTransaction(database, async tx => {
    const [settingsRow] = await tx
      .insert(spend_alert_settings)
      .values({
        scope_key: scopeKey,
        kilo_user_id: canonicalScope.type === 'personal' ? canonicalScope.userId : null,
        organization_id:
          canonicalScope.type === 'organization' ? canonicalScope.organizationId : null,
        enabled: input.enabled,
      })
      .onConflictDoUpdate({
        target: spend_alert_settings.scope_key,
        set: { enabled: input.enabled, updated_at: sql`now()` },
      })
      .returning({ id: spend_alert_settings.id });

    for (const rule of input.rules) {
      await tx
        .insert(spend_alert_rules)
        .values({
          settings_id: settingsRow.id,
          kind: rule.kind,
          enabled: rule.enabled,
          threshold_microdollars: rule.thresholdMicrodollars,
          window_hours: rule.windowHours,
          multiplier_basis_points: rule.multiplierBasisPoints,
          email_enabled: rule.emailEnabled,
          push_enabled: rule.pushEnabled,
        })
        .onConflictDoUpdate({
          target: [spend_alert_rules.settings_id, spend_alert_rules.kind],
          set: {
            enabled: rule.enabled,
            threshold_microdollars: rule.thresholdMicrodollars,
            window_hours: rule.windowHours,
            multiplier_basis_points: rule.multiplierBasisPoints,
            email_enabled: rule.emailEnabled,
            push_enabled: rule.pushEnabled,
            updated_at: sql`now()`,
          },
        });
    }
  });
}

/**
 * Writes the settings and reads them back. Callers that also need other reads
 * can call {@link writeSpendAlertSettings} first and read the settings in
 * parallel with those reads after the write transaction commits.
 */
export async function saveSpendAlertSettings(
  database: DbOrTx,
  scope: SpendAlertScope,
  input: SaveSpendAlertSettingsInput
): Promise<SpendAlertSettings> {
  await writeSpendAlertSettings(database, scope, input);
  return readSpendAlertSettings(database, scope);
}

/**
 * The users authorized to receive this scope's spend alerts, and their email
 * addresses. Organization scope: the organization's owners and the members
 * holding a recipient role ({@link ORGANIZATION_SPEND_ALERT_RECIPIENT_ROLES}) —
 * an `admin` with no billing duty is excluded. An owner is matched either by
 * the `owner` membership role or by `organizations.created_by_kilo_user_id`
 * while that creator still holds a membership of the organization, so a
 * co-owner, and a creator whose membership is `member`, still receive the
 * alert, while a creator whose membership was removed does not. Personal scope:
 * the owner alone.
 *
 * The recipient ids come from one `IN (SELECT ... UNION SELECT ...)`: the
 * planner can resolve the union from the organization's own rows, then
 * nested-loop an index scan on the `kilocode_users` primary key, so the cost
 * follows the organization's membership rather than the total user count. A
 * user who is both the owner and a billing_manager is deduplicated by the
 * `UNION`, and the query is scoped to the one organization, so no other
 * owner's contacts can leak into the result.
 */
export async function authorizedBillingContacts(
  database: DbOrTx,
  scope: SpendAlertScope
): Promise<SpendAlertRecipients> {
  if (scope.type === 'personal') {
    const rows = await database
      .select({ userId: kilocode_users.id, email: kilocode_users.google_user_email })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, scope.userId));
    return {
      userIds: rows.map(row => row.userId),
      emails: rows.map(row => row.email),
    };
  }

  const organizationId = canonicalOrganizationId(scope.organizationId);
  const contacts = await authorizedBillingContactsForOrganizations(database, [organizationId]);
  return contacts.get(organizationId) ?? { userIds: [], emails: [] };
}

/**
 * Postgres returns `uuid` columns in canonical lowercase. Normalize valid UUID
 * inputs to the same casing for map keys and lookups, so an uppercase scope id
 * does not miss rows the database returned in lowercase.
 */
export function canonicalOrganizationId(organizationId: string): string {
  const parsed = canonicalOrganizationIdSchema.safeParse(organizationId);
  return parsed.success ? parsed.data : organizationId;
}

/**
 * Resolves {@link authorizedBillingContacts} for a batch of organization ids in
 * one query. The result is keyed by canonical organization id (valid UUIDs
 * lowercased), and every requested id maps to an entry (empty when the
 * organization has no authorized contacts), so the caller can look contacts up
 * without checking for a missing key. Ids that are not UUIDs are left empty
 * rather than sent to Postgres, where one malformed uuid in an `IN` list would
 * reject the whole batch.
 */
export async function authorizedBillingContactsForOrganizations(
  database: DbOrTx,
  organizationIds: string[]
): Promise<Map<string, SpendAlertRecipients>> {
  const contactsByOrganizationId = new Map<string, SpendAlertRecipients>();
  const validOrganizationIds = new Set<string>();
  for (const organizationId of organizationIds) {
    const parsed = canonicalOrganizationIdSchema.safeParse(organizationId);
    const canonicalId = parsed.success ? parsed.data : organizationId;
    if (parsed.success) validOrganizationIds.add(canonicalId);
    contactsByOrganizationId.set(canonicalId, { userIds: [], emails: [] });
  }

  if (validOrganizationIds.size === 0) return contactsByOrganizationId;
  const validOrganizationIdList = [...validOrganizationIds];

  const recipientUserIds = database
    .select({
      organizationId: organizations.id,
      userId: organizations.created_by_kilo_user_id,
    })
    .from(organizations)
    // The creator counts as an owner only while they hold a membership row of
    // this organization. `created_by_kilo_user_id` is history and is never
    // cleared, so a removed creator would otherwise keep receiving the
    // organization's spend; the row itself is the access
    // (`ensureOrganizationAccess` reads memberships only). The role is
    // deliberately not restricted here: the creator stays the organization's
    // billing owner even when their membership says `member`.
    .innerJoin(
      organization_memberships,
      and(
        eq(organization_memberships.organization_id, organizations.id),
        eq(organization_memberships.kilo_user_id, organizations.created_by_kilo_user_id)
      )
    )
    .where(inArray(organizations.id, validOrganizationIdList))
    .union(
      database
        .select({
          organizationId: organization_memberships.organization_id,
          userId: organization_memberships.kilo_user_id,
        })
        .from(organization_memberships)
        .where(
          and(
            inArray(organization_memberships.organization_id, validOrganizationIdList),
            inArray(organization_memberships.role, ORGANIZATION_SPEND_ALERT_RECIPIENT_ROLES)
          )
        )
    )
    .as('organization_billing_contacts');

  const rows = await database
    .select({
      organizationId: recipientUserIds.organizationId,
      userId: kilocode_users.id,
      email: kilocode_users.google_user_email,
    })
    .from(recipientUserIds)
    .innerJoin(kilocode_users, eq(kilocode_users.id, recipientUserIds.userId));

  for (const row of rows) {
    const contacts = contactsByOrganizationId.get(row.organizationId);
    if (!contacts) continue;
    contacts.userIds.push(row.userId);
    contacts.emails.push(row.email);
  }
  return contactsByOrganizationId;
}

/**
 * Resolves billing contacts for a batch of personal and organization scope
 * keys. Personal scopes resolve through one `kilocode_users` lookup and
 * organization scopes through one {@link authorizedBillingContactsForOrganizations}
 * lookup, run in parallel when both kinds are present. Unknown keys map to
 * `null` so the caller can omit their deliveries; valid scopes with no
 * authorized user map to empty recipients.
 */
export async function authorizedBillingContactsForScopes(
  database: DbOrTx,
  scopeKeys: string[]
): Promise<Map<string, SpendAlertRecipients | null>> {
  const contactsByScopeKey = new Map<string, SpendAlertRecipients | null>();
  const personalScopeKeysByUserId = new Map<string, string[]>();
  const organizationScopeKeysByCanonicalId = new Map<string, string[]>();
  const organizationIds = new Set<string>();

  for (const scopeKey of scopeKeys) {
    if (contactsByScopeKey.has(scopeKey)) continue;
    const scope = parseScopeKey(scopeKey);
    if (scope === null) {
      contactsByScopeKey.set(scopeKey, null);
      continue;
    }
    contactsByScopeKey.set(scopeKey, { userIds: [], emails: [] });
    if (scope.type === 'personal') {
      const keys = personalScopeKeysByUserId.get(scope.userId) ?? [];
      keys.push(scopeKey);
      personalScopeKeysByUserId.set(scope.userId, keys);
    } else {
      const canonicalId = canonicalOrganizationId(scope.organizationId);
      organizationIds.add(canonicalId);
      const keys = organizationScopeKeysByCanonicalId.get(canonicalId) ?? [];
      keys.push(scopeKey);
      organizationScopeKeysByCanonicalId.set(canonicalId, keys);
    }
  }

  const personalUserIds = [...personalScopeKeysByUserId.keys()];

  async function loadPersonalContacts(): Promise<void> {
    if (personalUserIds.length === 0) return;
    const rows = await database
      .select({ userId: kilocode_users.id, email: kilocode_users.google_user_email })
      .from(kilocode_users)
      .where(inArray(kilocode_users.id, personalUserIds));
    const rowsByUserId = new Map(rows.map(row => [row.userId, row]));
    for (const [userId, keys] of personalScopeKeysByUserId) {
      const row = rowsByUserId.get(userId);
      const contacts: SpendAlertRecipients = row
        ? { userIds: [row.userId], emails: [row.email] }
        : { userIds: [], emails: [] };
      for (const key of keys) contactsByScopeKey.set(key, contacts);
    }
  }

  async function loadOrganizationContacts(): Promise<void> {
    if (organizationIds.size === 0) return;
    const contactsByOrganizationId = await authorizedBillingContactsForOrganizations(database, [
      ...organizationIds,
    ]);
    for (const [canonicalId, keys] of organizationScopeKeysByCanonicalId) {
      const contacts = contactsByOrganizationId.get(canonicalId) ?? { userIds: [], emails: [] };
      for (const key of keys) contactsByScopeKey.set(key, contacts);
    }
  }

  await Promise.all([loadPersonalContacts(), loadOrganizationContacts()]);
  return contactsByScopeKey;
}
