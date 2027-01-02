import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { RoutingUsageMetadataSchema } from '@kilocode/usage-contracts';
import {
  routingLookupCTEs,
  routingLookupFields,
} from '@kilocode/web-shared/lib/ai-gateway/routing-usage-lookups';

const defaults = RoutingUsageMetadataSchema.parse({});
describe('routing lookup keys', () => {
  test('preserves opaque identity and independent model-only/variant-only values', () => {
    expect(
      routingLookupFields({
        ...defaults,
        picked_model: ' Vendor/Case ',
        fresh_pick_variant: 'effort:high',
        routing_table_version: 'sha:123',
      })
    ).toEqual({
      picked_model: ' Vendor/Case ',
      picked_variant: null,
      fresh_pick_model: null,
      fresh_pick_variant: 'effort:high',
      routing_table_version: 'sha:123',
    });
  });
  test.each([
    'picked_model',
    'fresh_pick_model',
    'picked_variant',
    'fresh_pick_variant',
    'routing_table_version',
  ] as const)('nulls invalid %s independently without truncation', field => {
    const max = field.includes('variant') ? 128 : 512;
    expect(routingLookupFields({ ...defaults, [field]: '界'.repeat(max) })[field]).toBe(
      '界'.repeat(max)
    );
    for (const invalid of ['', 'x'.repeat(max + 1), 'bad\0key', '\ud800', '\udc00']) {
      expect(routingLookupFields({ ...defaults, [field]: invalid })[field]).toBeNull();
    }
  });
  test('deduplicates shared picked/fresh keys, binds values and orders misses', () => {
    const query = new PgDialect().sqlToQuery(
      routingLookupCTEs(sql`routing_model`, ["vendor/'opaque", "vendor/'opaque"])
    );
    expect(query.params).toEqual(["vendor/'opaque"]);
    expect(query.sql).not.toContain("vendor/'opaque");
    expect(query.sql).toContain('SELECT DISTINCT value');
    expect(query.sql).toContain('ORDER BY value COLLATE "C"');
    expect(query.sql).toContain('WHERE NOT EXISTS');
    expect(query.sql).toContain('ON CONFLICT');
    expect(query.sql).toContain('DO NOTHING');
    expect(query.sql).not.toContain('DO UPDATE');
  });
  test('null pairs emit only a typed empty routing dictionary relation without DML', () => {
    const query = new PgDialect().sqlToQuery(
      routingLookupCTEs(sql`routing_variant`, [null, null], [sql`routing_model`])
    );
    expect(query.params).toEqual([]);
    expect(query.sql).toContain('routing_variant_cte AS');
    expect(query.sql).toContain('SELECT NULL::integer AS id, NULL::text AS value WHERE false');
    expect(query.sql).not.toContain('INSERT INTO');
    expect(query.sql).not.toContain('VALUES');
    const version = new PgDialect().sqlToQuery(
      routingLookupCTEs(
        sql`routing_table_version`,
        ['v1'],
        [sql`routing_model`, sql`routing_variant`]
      )
    );
    // An empty intermediate variant pair cannot erase the model dependency.
    expect(version.sql).toContain('(SELECT count(*) FROM routing_model_cte) >= 0');
    expect(version.sql).toContain('(SELECT count(*) FROM routing_variant_cte) >= 0');
  });
});
