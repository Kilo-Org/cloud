import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { eq, inArray, sql } from 'drizzle-orm';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { createOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { spend_alert_rules, spend_alert_settings } from '@kilocode/db/schema';
import { organizationScopeKey, personalScopeKey } from './settings';

const MIGRATION_FILE = '0549_normalize_spend_alert_scope_keys.sql';

async function applyScopeKeyMigration() {
  const migration = readFileSync(
    resolve(process.cwd(), `../../packages/db/src/migrations/${MIGRATION_FILE}`),
    'utf8'
  );
  for (const statement of migration.split('--> statement-breakpoint')) {
    const trimmed = statement.trim();
    if (trimmed !== '') await db.execute(sql.raw(trimmed));
  }
}

describe('spend alert scope key normalization migration', () => {
  beforeEach(cleanupDbForTest);
  afterEach(cleanupDbForTest);

  it('rewrites legacy organization keys and keeps the most recently updated row on a collision', async () => {
    const user = await insertTestUser();
    const legacyOnly = await createOrganization('Scope key legacy only', user.id);
    const colliding = await createOrganization('Scope key collision', user.id);
    const canonical = await createOrganization('Scope key canonical', user.id);

    const [legacySettings] = await db
      .insert(spend_alert_settings)
      .values({
        scope_key: `org:${legacyOnly.id.toUpperCase()}`,
        organization_id: legacyOnly.id,
        enabled: true,
      })
      .returning();
    await db.insert(spend_alert_rules).values({
      settings_id: legacySettings.id,
      kind: 'threshold',
      threshold_microdollars: 5_000_000,
      window_hours: 24,
    });

    const [oldCanonical] = await db
      .insert(spend_alert_settings)
      .values({
        scope_key: organizationScopeKey(colliding.id),
        organization_id: colliding.id,
        enabled: false,
        updated_at: '2026-01-01T00:00:00.000Z',
      })
      .returning();
    await db.insert(spend_alert_rules).values({
      settings_id: oldCanonical.id,
      kind: 'threshold',
      threshold_microdollars: 1_000_000,
      window_hours: 24,
    });

    const [newMixedCase] = await db
      .insert(spend_alert_settings)
      .values({
        scope_key: `org:${colliding.id.toUpperCase()}`,
        organization_id: colliding.id,
        enabled: true,
        updated_at: '2026-02-01T00:00:00.000Z',
      })
      .returning();
    await db.insert(spend_alert_rules).values({
      settings_id: newMixedCase.id,
      kind: 'threshold',
      threshold_microdollars: 9_000_000,
      window_hours: 24,
    });

    const [canonicalSettings] = await db
      .insert(spend_alert_settings)
      .values({
        scope_key: organizationScopeKey(canonical.id),
        organization_id: canonical.id,
        enabled: true,
      })
      .returning();

    const [personalSettings] = await db
      .insert(spend_alert_settings)
      .values({
        scope_key: personalScopeKey(user.id),
        kilo_user_id: user.id,
        enabled: true,
      })
      .returning();

    const [nonUuidSettings] = await db
      .insert(spend_alert_settings)
      .values({
        scope_key: 'org:legacy-format',
        kilo_user_id: user.id,
        enabled: false,
      })
      .returning();

    await applyScopeKeyMigration();
    await applyScopeKeyMigration();

    const organizationRows = await db
      .select({
        id: spend_alert_settings.id,
        scopeKey: spend_alert_settings.scope_key,
        enabled: spend_alert_settings.enabled,
      })
      .from(spend_alert_settings)
      .where(
        inArray(spend_alert_settings.organization_id, [legacyOnly.id, colliding.id, canonical.id])
      );
    expect(organizationRows).toHaveLength(3);
    expect(organizationRows).toEqual(
      expect.arrayContaining([
        { id: legacySettings.id, scopeKey: `org:${legacyOnly.id}`, enabled: true },
        { id: newMixedCase.id, scopeKey: `org:${colliding.id}`, enabled: true },
        { id: canonicalSettings.id, scopeKey: `org:${canonical.id}`, enabled: true },
      ])
    );

    const keptRules = await db
      .select()
      .from(spend_alert_rules)
      .where(
        inArray(spend_alert_rules.settings_id, [
          legacySettings.id,
          newMixedCase.id,
          oldCanonical.id,
        ])
      );
    expect(keptRules.map(rule => rule.settings_id).sort()).toEqual(
      [legacySettings.id, newMixedCase.id].sort()
    );
    const threshold = keptRules.find(rule => rule.settings_id === newMixedCase.id);
    expect(threshold?.threshold_microdollars).toBe(9_000_000);

    const untouched = await db
      .select({ id: spend_alert_settings.id, scopeKey: spend_alert_settings.scope_key })
      .from(spend_alert_settings)
      .where(inArray(spend_alert_settings.id, [personalSettings.id, nonUuidSettings.id]));
    expect(untouched).toEqual(
      expect.arrayContaining([
        { id: personalSettings.id, scopeKey: personalScopeKey(user.id) },
        { id: nonUuidSettings.id, scopeKey: 'org:legacy-format' },
      ])
    );

    expect(
      await db
        .select({ id: spend_alert_settings.id })
        .from(spend_alert_settings)
        .where(eq(spend_alert_settings.organization_id, colliding.id))
    ).toHaveLength(1);
  });
});
