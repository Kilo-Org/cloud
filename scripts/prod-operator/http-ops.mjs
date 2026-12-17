/**
 * Allowlist of unified HTTP production operator routes (`POST /api/internal/operator/<op>`).
 *
 * Unlike legacy DB-lease scripts in `registry.mjs`, these operations run inside `apps/web`
 * (which already holds Postgres and external API credentials). GitHub Actions only paces
 * cursor batches using short-lived STS tokens (`web:operator.read` / `web:operator.write`).
 */
export const HTTP_OP_IDS = [
  'health-check',
  'backfill-workos-display-names',
  'backfill-org-bot-keys',
];

export const HTTP_OPS = Object.freeze({
  'health-check': Object.freeze({
    allowApply: false,
  }),
  'backfill-workos-display-names': Object.freeze({
    allowApply: true,
  }),
  'backfill-org-bot-keys': Object.freeze({
    allowApply: true,
  }),
});
