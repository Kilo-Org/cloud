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
// so the pattern is assembled from GLOB patterns over whitespace-normalized stderr.
const LEGACY_CATALOG_DIAGNOSTIC_PHRASES = [
  'failed to load the kilo model catalog',
  'failed to load the model catalog',
  'failed to load kilo model catalog',
  'failed to load model catalog',
  'no models are currently available',
] as const;

function sqlStringLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

/** One line-anchored CLI diagnostic body, with the known optional CLI prefixes. */
function legacyDiagnosticLineBodies(): string[] {
  const bodies: string[] = [];
  for (const phrase of LEGACY_CATALOG_DIAGNOSTIC_PHRASES) {
    bodies.push(phrase);
    for (const errorSpace of ['', ' ']) {
      bodies.push(`error:${errorSpace}${phrase}`);
    }
    for (const dotSpace of ['', ' ']) {
      bodies.push(`model not found:*.${dotSpace}${phrase}`);
      for (const errorSpace of ['', ' ']) {
        bodies.push(`error:${errorSpace}model not found:*.${dotSpace}${phrase}`);
      }
    }
  }
  return bodies;
}

const LEGACY_DIAGNOSTIC_LINE_BODIES = legacyDiagnosticLineBodies();

/** Collapse whitespace so the line GLOB patterns only need ''/' ' after prefixes. */
function normalizedStderrSql(alias: string): string {
  const stderr = `COALESCE(json_extract(${alias}.payload, '$.result.stderrTail'), '')`;
  let expression = `lower(replace(${stderr}, char(9), ' '))`;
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
 * unanchored substring that would misclassify wrapped provider text.
 */
function legacyCatalogLoadFailureSql(alias: string): string {
  const anchored = LEGACY_DIAGNOSTIC_LINE_BODIES.flatMap(body => {
    const pattern = `${body}*`;
    const literal = sqlStringLiteral(pattern);
    return [
      `ltrim(__stderr__, ' ' || char(9) || char(10) || char(13)) GLOB ${literal}`,
      `__stderr__ GLOB ('*' || char(10) || ${literal})`,
    ];
  }).join('\n      OR ');
  return `(
    COALESCE(json_extract(${alias}.payload, '$.result.inferenceAttempted'), 0) != 1
    AND COALESCE(json_extract(${alias}.payload, '$.result.text'), '') = ''
    AND COALESCE(json_extract(${alias}.payload, '$.result.costUsd'), 0) = 0
    AND COALESCE(json_extract(${alias}.payload, '$.result.timedOut'), 0) = 0
    AND (SELECT CASE WHEN (${anchored}) THEN 1 ELSE 0 END
      FROM (SELECT ${normalizedStderrSql(alias)} AS __stderr__))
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
