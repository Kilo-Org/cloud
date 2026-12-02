import type pg from 'pg';

/**
 * Publishes a fresh readiness window through the fenced writer. The generation
 * is the statement's own microsecond clock, so each call is a new, monotone
 * generation even when tests run back to back.
 */
export async function renewReadiness(
  owner: pg.Client,
  environment: string,
  aheadMs = 10_000
): Promise<void> {
  await owner.query(
    `WITH now AS (SELECT floor(extract(epoch FROM clock_timestamp()) * 1000000)::bigint AS micros)
     SELECT uts.renew_web_authority_readiness($1, now.micros / 1000 + $2, now.micros) FROM now`,
    [environment, aheadMs]
  );
}
