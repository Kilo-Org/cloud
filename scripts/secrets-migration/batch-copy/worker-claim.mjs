import { DurableObject } from 'cloudflare:workers';

const CLAIM_KEY =
  /^batch-copy\/[a-z0-9]+(?:-[a-z0-9]+)*\/workers\/[a-z0-9]+(?:-[a-z0-9]+)*\/(production|staging)$/;
const MAX_WINDOW_MS = 3 * 60 * 60 * 1000;

// Supply `claim => claims.getByName(claim.key).createClaim(claim)` to runRuntimeAdmission.
// Every tick for a key must use the same SQLite-backed namespace, including after redeploy.
export class WorkerClaim extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS batch_copy_claim (
        claim_key TEXT PRIMARY KEY,
        claimed_at_ms INTEGER NOT NULL
      ) WITHOUT ROWID
    `);
  }

  async createClaim({ key, notBefore, expiresAt }) {
    if (
      typeof key !== 'string' ||
      !CLAIM_KEY.test(key) ||
      key !== this.ctx.id.name ||
      !Number.isSafeInteger(notBefore) ||
      !Number.isSafeInteger(expiresAt) ||
      notBefore < 0 ||
      expiresAt <= notBefore ||
      expiresAt - notBefore > MAX_WINDOW_MS
    ) {
      return 'refused';
    }

    const storage = this.ctx.storage;
    const inserted = storage.sql
      .exec(
        `WITH clock(now_ms) AS (SELECT CAST(round(unixepoch('subsec') * 1000) AS INTEGER))
         INSERT INTO batch_copy_claim (claim_key, claimed_at_ms)
         SELECT ?, now_ms FROM clock WHERE now_ms >= ? AND now_ms < ?
         ON CONFLICT (claim_key) DO NOTHING
         RETURNING 1`,
        key,
        notBefore,
        expiresAt
      )
      .toArray();
    if (inserted.length === 1) {
      await storage.sync();
      return 'created';
    }

    const { present } = storage.sql
      .exec('SELECT EXISTS (SELECT 1 FROM batch_copy_claim WHERE claim_key = ?) AS present', key)
      .one();
    if (present === 1) {
      await storage.sync();
      return 'exists';
    }
    return 'refused';
  }
}
