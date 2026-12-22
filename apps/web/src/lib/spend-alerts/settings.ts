import 'server-only';

import { eq, inArray, sql } from 'drizzle-orm';
import {
  kilocode_users,
  spend_alert_rule_state,
  spend_alert_rules,
  spend_alert_settings,
} from '@kilocode/db/schema';
import { ORGANIZATION_SPEND_ALERT_RECIPIENT_ROLES } from '@kilocode/app-shared/organizations';
import type { DrizzleTransaction, db as defaultDb } from '@kilocode/web-shared/lib/drizzle';
import {
  organizationScopeKey,
  personalScopeKey,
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
export const MIN_THRESHOLD_USD = 0.000_001;

export {
  personalScopeKey,
  organizationScopeKey,
  spendAlertScopeKey,
  parseSpendAlertScopeKey,
  type SpendAlertScope,
} from './scope';

export type SpendAlertRuleKind = 'threshold' | 'anomaly';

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

const RULE_KIND_ORDER: SpendAlertRuleKind[] = ['threshold', 'anomaly'];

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
  const scopeKey = spendAlertScopeKey(scope);

  return inTransaction(database, async tx => {
    // Bound the on-demand history read without changing a caller-owned transaction.
    if (isDatabase(database)) await tx.execute(sql`SET LOCAL statement_timeout = '10s'`);
    const [settingsRow] = await tx
      .select({ id: spend_alert_settings.id, enabled: spend_alert_settings.enabled })
      .from(spend_alert_settings)
      .where(eq(spend_alert_settings.scope_key, scopeKey))
      .limit(1);

    const rules = settingsRow
      ? await readRules(tx, settingsRow.id)
      : RULE_KIND_ORDER.map(kind => ({ ...DEFAULT_RULES[kind] }));

    const spend = await readSpend(tx, scopeKey);

    return {
      scopeKey,
      enabled: settingsRow?.enabled ?? false,
      rules,
      spend,
    };
  });
}

async function readRules(
  tx: DrizzleTransaction,
  settingsId: string
): Promise<SpendAlertRuleView[]> {
  const ruleRows = await tx
    .select({
      id: spend_alert_rules.id,
      kind: spend_alert_rules.kind,
      enabled: spend_alert_rules.enabled,
      thresholdMicrodollars: spend_alert_rules.threshold_microdollars,
      windowHours: spend_alert_rules.window_hours,
      multiplierBasisPoints: spend_alert_rules.multiplier_basis_points,
      emailEnabled: spend_alert_rules.email_enabled,
      pushEnabled: spend_alert_rules.push_enabled,
    })
    .from(spend_alert_rules)
    .where(eq(spend_alert_rules.settings_id, settingsId));

  const stateByRuleId = new Map<string, SpendAlertRuleState>();
  if (ruleRows.length > 0) {
    const stateRows = await tx
      .select({
        ruleId: spend_alert_rule_state.rule_id,
        firing: spend_alert_rule_state.firing,
        conditionStartedAt: spend_alert_rule_state.condition_started_at,
        lastValueMicrodollars: spend_alert_rule_state.last_value_microdollars,
      })
      .from(spend_alert_rule_state)
      .where(
        inArray(
          spend_alert_rule_state.rule_id,
          ruleRows.map(rule => rule.id)
        )
      );
    for (const state of stateRows) {
      stateByRuleId.set(state.ruleId, {
        firing: state.firing,
        conditionStartedAt: state.conditionStartedAt,
        lastValueMicrodollars: state.lastValueMicrodollars,
      });
    }
  }

  const rulesByKind = new Map<SpendAlertRuleKind, SpendAlertRuleView>();
  for (const rule of ruleRows) {
    rulesByKind.set(rule.kind, {
      kind: rule.kind,
      enabled: rule.enabled,
      thresholdMicrodollars: rule.thresholdMicrodollars,
      windowHours: rule.windowHours,
      multiplierBasisPoints: rule.multiplierBasisPoints,
      emailEnabled: rule.emailEnabled,
      pushEnabled: rule.pushEnabled,
      ...(stateByRuleId.get(rule.id) ?? {
        firing: false,
        conditionStartedAt: null,
        lastValueMicrodollars: null,
      }),
    });
  }

  // Always return both kinds in a stable order, filling a missing rule with
  // defaults so the surfaces never have to handle a half-configured scope.
  return RULE_KIND_ORDER.map(kind => rulesByKind.get(kind) ?? { ...DEFAULT_RULES[kind] });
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
  const scopeKey = spendAlertScopeKey(scope);

  await inTransaction(database, async tx => {
    const [settingsRow] = await tx
      .insert(spend_alert_settings)
      .values({
        scope_key: scopeKey,
        kilo_user_id: scope.type === 'personal' ? scope.userId : null,
        organization_id: scope.type === 'organization' ? scope.organizationId : null,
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
 * The recipient ids come from one query whose `UNION` resolves the creator and
 * recipient-role members from the organization's own membership rows before
 * joining `kilocode_users`, so the cost follows the organization's membership
 * rather than the total user count. A user who is both the owner and a
 * billing_manager is deduplicated by the `UNION`, and the query is scoped to
 * the requested organization ids, so no other organization's contacts can leak
 * into the result.
 */
export async function authorizedBillingContacts(
  database: DbOrTx,
  scope: SpendAlertScope
): Promise<SpendAlertRecipients> {
  const contacts = await authorizedBillingContactsByScope(database, [scope]);
  return contacts.get(spendAlertScopeKey(scope)) ?? { userIds: [], emails: [] };
}

/**
 * Resolves the authorized billing contacts for a batch of scopes in at most two
 * queries: one for all personal scopes and one for all organization scopes.
 * Every valid scope has an entry, with empty arrays when it resolves to no
 * users. The organization query's `UNION` deduplicates recipients per
 * organization and is filtered to the requested ids, so no other organization's
 * contacts can leak in.
 */
export async function authorizedBillingContactsByScope(
  database: DbOrTx,
  scopes: SpendAlertScope[]
): Promise<Map<string, SpendAlertRecipients>> {
  const contactsByScope = new Map<string, SpendAlertRecipients>();
  const personalUserIds: string[] = [];
  const organizationIds: string[] = [];

  for (const scope of scopes) {
    const scopeKey = spendAlertScopeKey(scope);
    if (contactsByScope.has(scopeKey)) continue;
    contactsByScope.set(scopeKey, { userIds: [], emails: [] });
    if (scope.type === 'personal') personalUserIds.push(scope.userId);
    else organizationIds.push(scope.organizationId);
  }

  const readPersonal = async (): Promise<void> => {
    if (personalUserIds.length === 0) return;
    const rows = await database
      .select({ userId: kilocode_users.id, email: kilocode_users.google_user_email })
      .from(kilocode_users)
      .where(inArray(kilocode_users.id, personalUserIds));
    const byUserId = new Map(rows.map(row => [row.userId, row]));
    for (const scope of scopes) {
      if (scope.type !== 'personal') continue;
      const row = byUserId.get(scope.userId);
      if (row === undefined) continue;
      contactsByScope.set(personalScopeKey(scope.userId), {
        userIds: [row.userId],
        emails: [row.email],
      });
    }
  };

  const readOrganizations = async (): Promise<void> => {
    if (organizationIds.length === 0) return;
    const rows = await database.execute<{
      organization_id: string;
      user_id: string;
      email: string;
    }>(sql`
      SELECT recipients.organization_id, recipients.user_id, u.google_user_email AS email
      FROM (
        SELECT o.id AS organization_id, o.created_by_kilo_user_id AS user_id
        FROM organizations o
        INNER JOIN organization_memberships creator
          ON creator.organization_id = o.id
         AND creator.kilo_user_id = o.created_by_kilo_user_id
        WHERE o.id = ANY(${sql.param(organizationIds)}::uuid[])
        UNION
        SELECT membership.organization_id, membership.kilo_user_id AS user_id
        FROM organization_memberships membership
        WHERE membership.organization_id = ANY(${sql.param(organizationIds)}::uuid[])
          AND membership.role = ANY(
            ${sql.param([...ORGANIZATION_SPEND_ALERT_RECIPIENT_ROLES])}::text[]
          )
      ) recipients
      INNER JOIN kilocode_users u ON u.id = recipients.user_id
    `);

    for (const row of rows.rows) {
      const contacts = contactsByScope.get(organizationScopeKey(row.organization_id));
      if (contacts === undefined) continue;
      contacts.userIds.push(row.user_id);
      contacts.emails.push(row.email);
    }
  };

  // Pool queries are independent and can overlap; a transaction shares one
  // connection, so run them in order there.
  if (isDatabase(database)) {
    await Promise.all([readPersonal(), readOrganizations()]);
  } else {
    await readPersonal();
    await readOrganizations();
  }

  return contactsByScope;
}
