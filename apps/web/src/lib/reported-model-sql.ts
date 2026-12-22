import { sql, type SQL } from 'drizzle-orm';
import {
  LATEST_MODEL_PREFIX,
  MODEL_REWRITE_EXEMPT_MODELS,
  ROUTER_MODEL_PREFIX,
} from '@kilocode/web-shared/lib/ai-gateway/model-rewrite-exempt';
import {
  SERVED_MODEL_RULES,
  SERVED_SNAPSHOT,
} from '@kilocode/web-shared/lib/ai-gateway/reported-model';
import { KILO_AUTO_MODEL_PREFIX } from '@kilocode/web-shared/lib/ai-gateway/model-utils';

/** The public reports can trust aliases and routers on different routes. */
export function routedModelSql(
  model: SQL,
  options: { aliasAllowed?: SQL; routerAllowed?: SQL } = {}
): SQL {
  const alias = sql`starts_with(${model}, ${LATEST_MODEL_PREFIX})`;
  const router = sql`(starts_with(${model}, ${ROUTER_MODEL_PREFIX}) OR ${model} = ANY(${sql.param([...MODEL_REWRITE_EXEMPT_MODELS])}::text[]))`;
  return sql`(${options.aliasAllowed ? sql`(${options.aliasAllowed} AND ${alias})` : alias} OR ${options.routerAllowed ? sql`(${options.routerAllowed} AND ${router})` : router})`;
}

/** Compile the gateway's served-ID rules for grouped labels and lookup values. */
function normalizeServedModelSql(value: SQL): SQL {
  const rules = SERVED_MODEL_RULES.map(([pattern, replacement]) => {
    const pgReplacement = replacement.replaceAll('$', '\\');
    return sql`WHEN lower(name) ~ ${pattern.source} THEN regexp_replace(lower(name), ${pattern.source}, ${pgReplacement})`;
  });
  const qualified = sql`CASE ${sql.join(rules, sql` `)} ELSE name END`;
  return sql`(SELECT regexp_replace(${qualified}, ${SERVED_SNAPSHOT.source}, ${'\\1\\2'}) || substr(id, length(name) + 1)
    FROM (SELECT ${value} AS id, split_part(${value}, ':', 1) AS name) AS parts)`;
}

/**
 * Return a Usage label, or test that same label against an include list. For
 * rollup filters, run text operations on the small lookup table and compare
 * integer IDs in the scan. Live rows need no lookup (new IDs may not exist yet).
 */
export function usageModelSql(
  requested: SQL,
  served: SQL,
  filter?: { values: readonly string[]; byId: boolean }
): SQL {
  const test = (column: SQL, predicate: (value: SQL) => SQL) =>
    filter?.byId
      ? sql`${column} IN (SELECT usage_model_id FROM usage_model WHERE ${predicate(sql`usage_model`)})`
      : predicate(column);
  const output = (column: SQL, transform: (value: SQL) => SQL = value => value) => {
    if (!filter) return transform(column);
    const matches = test(
      column,
      value => sql`${transform(value)} = ANY(${sql.param([...filter.values])}::text[])`
    );
    // NULL IN an empty lookup is false, not null. Test absence explicitly.
    return filter.values.includes('unknown')
      ? sql`(${column} IS NULL OR ${matches})`
      : sql`(${column} IS NOT NULL AND ${matches})`;
  };
  const trim = (value: SQL) => sql`btrim(${value}, E' \\t\\n\\r\\f\\013')`;
  const usable = test(
    served,
    value =>
      sql`${trim(value)} NOT IN ('', 'unknown') AND left(${trim(value)}, 1) NOT IN (${LATEST_MODEL_PREFIX}, ':')`
  );
  const routed = test(requested, value => routedModelSql(value));
  const free = test(requested, value => sql`right(${value}, 5) = ':free'`);
  const normalize = (value: SQL) => normalizeServedModelSql(trim(value));
  // A free alias can only match a :free filter. Skip the second lookup scan
  // entirely for filters that do not include any free model.
  const matchesFree =
    filter?.byId && filter.values.some(id => id.endsWith(':free'))
      ? output(served, value => sql`regexp_replace(${normalize(value)}, '(:free)?$', ':free')`)
      : sql`false`;
  const normalized = filter?.byId
    ? sql`CASE WHEN ${free} THEN ${matchesFree} ELSE ${output(served, normalize)} END`
    : output(
        served,
        value =>
          sql`${normalize(value)} || CASE WHEN ${free} AND right(${trim(value)}, 5) != ':free' THEN ':free' ELSE '' END`
      );
  // Auto inference records its resolved ID. Synthetic rows such as classifier
  // overhead retain kilo-auto/ as the request and report the billed model.
  return sql`(CASE
    WHEN ${requested} IS NULL OR ${test(requested, value => sql`starts_with(${value}, ${KILO_AUTO_MODEL_PREFIX})`)}
      THEN ${output(sql`COALESCE(${served}, ${requested})`)}
    WHEN ${routed} AND ${usable} THEN ${normalized}
    ELSE ${output(requested)}
  END)`;
}
