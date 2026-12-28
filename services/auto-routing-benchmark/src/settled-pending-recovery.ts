/**
 * Shared definitions for a settled run's durable pending output: how long recovery may hold
 * a generation open, whether a pending payload can ever be graded, and the one predicate
 * that decides whether live output keeps a generation open. Kept out of both the scheduler
 * and the paid case store so either can use it without an import cycle.
 */

/** How long a settled run's durable pending output may take to grade before its generation
 * is treated as orphaned (matches the stale-run window). */
export const SETTLED_PENDING_RECOVERY_WINDOW_MS = 6 * 60 * 60 * 1000;

/** The oldest start a settled run's generation may carry and still be recoverable. */
export function settledPendingRecoveryCutoffIso(now: number): string {
  return new Date(now - SETTLED_PENDING_RECOVERY_WINDOW_MS).toISOString();
}

// The legacy fallback mirrors the TypeScript classifier's known CLI catalog diagnostics:
// anchored to the start of a line, unbilled, empty, and non-timeout. SQLite has no regex,
// so stderr is normalized, stripped of ANSI CSI escapes, split into lines, and matched with
// GLOB patterns and string functions.
const LEGACY_CATALOG_DIAGNOSTIC_PHRASES = [
  'failed to load the kilo model catalog',
  'failed to load the model catalog',
  'failed to load kilo model catalog',
  'failed to load model catalog',
  'no models are currently available',
] as const;

const LEGACY_WHITESPACE_SQL = `' ' || char(9) || char(11) || char(12) || char(13)`;
const LEGACY_MODEL_NOT_FOUND_PREFIX = 'model not found:';

function sqlStringLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

/**
 * One condition per diagnostic phrase, anchored at the start of `valueSql`. The bounded
 * single-character GLOB check requires one non-word character, mirroring the classifier's
 * `\b`; callers append a sentinel so a phrase at end of input also satisfies it. Matching
 * the phrase with substr keeps each GLOB pattern far below D1's pattern-length limit.
 */
function legacyPhraseGlobConditions(valueSql: string): string {
  return LEGACY_CATALOG_DIAGNOSTIC_PHRASES.map(phrase => {
    const length = phrase.length;
    return `(substr(${valueSql}, 1, ${length}) = ${sqlStringLiteral(phrase)} AND substr(${valueSql}, ${length + 1}, 1) NOT GLOB '[A-Za-z0-9_]')`;
  }).join('\n        OR ');
}

/** Lowercase and collapse whitespace so line matching only needs single spaces. */
function normalizedStderrSql(alias: string): string {
  const stderr = `COALESCE(json_extract(${alias}.payload, '$.result.stderrTail'), '')`;
  let expression = `lower(${stderr})`;
  for (const code of [9, 11, 12]) {
    expression = `replace(${expression}, char(${code}), ' ')`;
  }
  expression = `replace(${expression}, char(13), '')`;
  // Each pass halves a whitespace run, so four passes collapse up to 16 spaces.
  for (let pass = 0; pass < 4; pass++) {
    expression = `replace(${expression}, '  ', ' ')`;
  }
  return `replace(${expression}, char(10) || ' ', char(10))`;
}

/**
 * Legacy rows written before the TypeScript classifier persisted its verdict carry no
 * marker. Match them with the same guards and anchored diagnostics instead of an
 * unanchored substring that would misclassify wrapped provider text. The model id before
 * the diagnostic is validated as a single whitespace-free token ending in `.`, so a
 * line like `Model not found: some detail. Failed ...` stays rejected.
 */
function legacyCatalogLoadFailureSql(alias: string): string {
  const modelPrefix = sqlStringLiteral(LEGACY_MODEL_NOT_FOUND_PREFIX);
  const modelPrefixLength = LEGACY_MODEL_NOT_FOUND_PREFIX.length;
  const simpleConditions = legacyPhraseGlobConditions('rest || char(1)');
  const modelConditions = legacyPhraseGlobConditions(
    `CASE WHEN rest = '' THEN suffix WHEN suffix = '' THEN rest ELSE rest || ' ' || suffix END || char(1)`
  );
  return `(
    COALESCE(json_extract(${alias}.payload, '$.result.inferenceAttempted'), 0) != 1
    AND COALESCE(json_extract(${alias}.payload, '$.result.text'), '') = ''
    AND COALESCE(json_extract(${alias}.payload, '$.result.costUsd'), 0) = 0
    AND COALESCE(json_extract(${alias}.payload, '$.result.timedOut'), 0) = 0
    AND EXISTS (
      WITH RECURSIVE
        __raw(value) AS (SELECT ${normalizedStderrSql(alias)}),
        __ansi(rest, out, state) AS (
          SELECT value, '', 0 FROM __raw WHERE instr(value, char(27)) > 0
          UNION ALL
          SELECT
            substr(rest, 2),
            CASE
              WHEN state = 0 AND substr(rest, 1, 1) = char(27) THEN out
              WHEN state = 0 THEN out || substr(rest, 1, 1)
              ELSE out
            END,
            CASE
              WHEN state = 0 AND substr(rest, 1, 1) = char(27) THEN 1
              WHEN state = 0 THEN 0
              WHEN state = 1 AND substr(rest, 1, 1) = '[' THEN 2
              WHEN state = 1 THEN 0
              WHEN state = 2 AND unicode(substr(rest, 1, 1)) BETWEEN 64 AND 126 THEN 0
              WHEN state = 2 THEN 2
              ELSE 0
            END
          FROM __ansi
          WHERE rest <> ''
        ),
        __source(value) AS (
          SELECT COALESCE((SELECT out FROM __ansi WHERE rest = ''), value)
          FROM __raw
        ),
        __lines(rest, line) AS (
          SELECT
            CASE WHEN instr(value, char(10)) = 0 THEN NULL
              ELSE substr(value, instr(value, char(10)) + 1) END,
            CASE WHEN instr(value, char(10)) = 0 THEN value
              ELSE substr(value, 1, instr(value, char(10)) - 1) END
          FROM __source
          UNION ALL
          SELECT
            CASE WHEN instr(rest, char(10)) = 0 THEN NULL
              ELSE substr(rest, instr(rest, char(10)) + 1) END,
            CASE WHEN instr(rest, char(10)) = 0 THEN rest
              ELSE substr(rest, 1, instr(rest, char(10)) - 1) END
          FROM __lines
          WHERE rest IS NOT NULL
        ),
        __trimmed(line) AS (
          SELECT ltrim(line, ${LEGACY_WHITESPACE_SQL}) FROM __lines
        ),
        __rest(rest) AS (
          SELECT ltrim(
            CASE WHEN substr(line, 1, 6) = 'error:' THEN substr(line, 7) ELSE line END,
            ${LEGACY_WHITESPACE_SQL}
          )
          FROM __trimmed
        ),
        __model(after) AS (
          SELECT ltrim(substr(rest, ${modelPrefixLength + 1}), ${LEGACY_WHITESPACE_SQL})
          FROM __rest
          WHERE substr(rest, 1, ${modelPrefixLength}) = ${modelPrefix}
        ),
        __tokens(after, token, suffix) AS (
          SELECT after,
            CASE WHEN instr(after, ' ') = 0 THEN after
              ELSE substr(after, 1, instr(after, ' ') - 1) END,
            CASE WHEN instr(after, ' ') = 0 THEN ''
              ELSE substr(after, instr(after, ' ') + 1) END
          FROM __model
        ),
        __dots(after, suffix, prefix, rest) AS (
          SELECT after, suffix, '', token FROM __tokens
          UNION ALL
          SELECT after, suffix,
            prefix || substr(rest, 1, instr(rest, '.')),
            substr(rest, instr(rest, '.') + 1)
          FROM __dots
          WHERE instr(rest, '.') > 0
        )
      SELECT 1 FROM __rest
      WHERE ${simpleConditions}
      UNION ALL
      SELECT 1 FROM __dots
      WHERE instr(rest, '.') = 0
        AND length(prefix) > 1
        AND (
          ${modelConditions}
        )
      LIMIT 1
    )
  )`;
}

/**
 * The payload condition under which recovery can ever grade a pending decider output. A
 * result naming an exact unavailable model is skipped without being deleted (only a
 * catalog-load failure stays recoverable), so counting it as live work would defer a paid
 * close forever. One definition, shared by the recovery scan and the terminal paid close.
 *
 * New rows carry the TypeScript classifier's verdict as an additive `catalogLoadFailure`
 * marker; when present it is authoritative. Rows written before the marker fall back to the
 * legacy SQL classification above.
 */
export function recoverablePendingOutputPayloadSql(alias: string): string {
  const marker = (path: string) => `json_type(${alias}.payload, '${path}')`;
  return `(
    json_extract(${alias}.payload, '$.result.unavailableModelId') IS NULL
    OR CASE
      WHEN ${marker('$.catalogLoadFailure')} = 'true' THEN 1
      WHEN ${marker('$.catalogLoadFailure')} = 'false' THEN 0
      WHEN ${marker('$.result.catalogLoadFailure')} = 'true' THEN 1
      WHEN ${marker('$.result.catalogLoadFailure')} = 'false' THEN 0
      ELSE ${legacyCatalogLoadFailureSql(alias)}
    END
  )`;
}

/**
 * The one "live recoverable pending output keeps a generation open" condition: the current
 * engine, either inside the recovery window or under an already-granted grading lease, and
 * a gradeable payload. Callers nest it in a query that joins `pending_decider_outputs`.
 */
export function livePendingRecoveryCondition(input: {
  caseRunAlias: string;
  pendingAlias: string;
  engineParam: string;
  cutoffParam: string;
  nowParam: string;
}): string {
  const { caseRunAlias, pendingAlias, engineParam, cutoffParam, nowParam } = input;
  return `${caseRunAlias}.engine_identity = ${engineParam}
        AND (COALESCE(${caseRunAlias}.started_at, ${caseRunAlias}.updated_at) > ${cutoffParam}
          OR (${pendingAlias}.grading_token IS NOT NULL
            AND ${pendingAlias}.grading_lease_until > ${nowParam}))
        AND ${recoverablePendingOutputPayloadSql(pendingAlias)}`;
}
