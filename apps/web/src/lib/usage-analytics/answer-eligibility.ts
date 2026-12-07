import { sql, type SQL } from 'drizzle-orm';

/** Legacy calls without a recorded API kind remain part of observed answer usage. */
export function isEligibleAnswer(isClassifier: SQL, apiKind: SQL): SQL<boolean> {
  return sql<boolean>`NOT ${isClassifier}
    AND coalesce(${apiKind} NOT IN ('embeddings', 'audio_transcriptions'), true)`;
}
