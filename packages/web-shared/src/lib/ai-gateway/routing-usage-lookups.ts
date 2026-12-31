import { sql, type SQL } from 'drizzle-orm';
import { RoutingUsageMetadataSchema, type RoutingUsageMetadata } from '@kilocode/usage-contracts';

/** Storage keys are bounded without truncating, trimming or otherwise changing identity. */
export function routingLookupFields(metadata: RoutingUsageMetadata) {
  const model = RoutingUsageMetadataSchema.shape.fresh_pick_model;
  const variant = RoutingUsageMetadataSchema.shape.fresh_pick_variant;
  return {
    picked_model: model.parse(metadata.picked_model),
    fresh_pick_model: model.parse(metadata.fresh_pick_model),
    picked_variant: variant.parse(metadata.picked_variant),
    fresh_pick_variant: variant.parse(metadata.fresh_pick_variant),
    routing_table_version: model.parse(metadata.routing_table_version),
  };
}

/**
 * One deduplicated insert per dictionary, including when picked and fresh keys match.
 * Existing keys are read without writing and a concurrent insert never updates a row;
 * callers resolve missing keys before the statement. C collation gives every request the
 * same lock order for misses. Each dictionary depends on every earlier dictionary, even
 * when an intermediate pair is empty.
 */
export function routingLookupCTEs(
  name: SQL,
  values: (string | null)[],
  previous: SQL[] = [],
  gate: SQL | null = null
): SQL {
  const keys = [...new Set(values.filter((value): value is string => value !== null))];
  if (keys.length === 0) {
    // No keys need no DML target. Later dictionaries reference this final relation by
    // name and also reference every earlier populated dictionary directly, so an empty
    // middle dictionary cannot erase the model -> variant -> version ordering.
    return sql`
    ${name}_cte AS (
      SELECT NULL::integer AS id, NULL::text AS value WHERE false
    )`;
  }
  const rows = sql.join(
    keys.map(value => sql`(${value}::text)`),
    sql`, `
  );
  return sql`
    ${name}_values AS (
      SELECT DISTINCT value FROM (VALUES ${rows}) v(value)
      WHERE value IS NOT NULL
      ${gate === null ? sql`` : sql`AND (${gate})`}
      ${sql.join(
        previous.map(dictionary => sql`AND (SELECT count(*) FROM ${dictionary}_cte) >= 0`),
        sql` `
      )}
    ),
    ${name}_existing AS (
      SELECT ${name}_id AS id, ${name} AS value FROM ${name}
      JOIN ${name}_values ON ${name} = value
    ),
    ${name}_ins AS (
      INSERT INTO ${name} (${name})
      SELECT value FROM ${name}_values v
      WHERE NOT EXISTS (SELECT 1 FROM ${name}_existing e WHERE e.value = v.value)
      ORDER BY value COLLATE "C"
      ON CONFLICT (${name}) DO NOTHING
      RETURNING ${name}_id AS id, ${name} AS value
    ),
    ${name}_cte AS (
      SELECT id, value FROM ${name}_existing
      UNION ALL
      SELECT id, value FROM ${name}_ins
    )`;
}

export function routingLookupId(name: SQL, value: string | null): SQL {
  return value === null
    ? sql`NULL::integer`
    : sql`(SELECT id FROM ${name}_cte WHERE value = ${value}::text)`;
}
