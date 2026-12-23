jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: {
    execute: jest.fn(),
  },
}));

jest.mock('@kilocode/web-shared/lib/tokens', () => ({
  readNextAuthSecret: jest.fn(),
}));

import { beforeEach, describe, expect, test } from '@jest/globals';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core/dialect';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  MAGIC_LINK_TOKEN_CLEANUP_BATCH_SIZE,
  MAGIC_LINK_TOKEN_CLEANUP_GRACE_MS,
  MAGIC_LINK_TOKEN_CLEANUP_MAX_BATCHES,
  cleanupExpiredMagicLinkTokens,
} from './purpose-email-code';

const mockExecute = jest.mocked(db.execute);

function lastExecutedQuery() {
  const query = mockExecute.mock.calls.at(-1)?.[0] as unknown as SQL;
  return new PgDialect().sqlToQuery(query);
}

describe('cleanupExpiredMagicLinkTokens', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('deletes expired tokens globally in indexed bounded batches without RETURNING', async () => {
    mockExecute.mockResolvedValueOnce({ rowCount: 3 } as never);
    const nowMs = Date.UTC(2026, 0, 1, 12, 0, 0);
    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(nowMs);

    try {
      const deleted = await cleanupExpiredMagicLinkTokens();

      expect(deleted).toBe(3);
      expect(mockExecute).toHaveBeenCalledTimes(1);
      const { sql, params } = lastExecutedQuery();
      expect(sql).toContain('DELETE FROM "magic_link_tokens"');
      expect(sql).toContain('token_hash = ANY (ARRAY(');
      expect(sql).toContain('expires_at <');
      expect(sql).toContain('ORDER BY expires_at ASC');
      expect(sql).toContain('LIMIT');
      expect(sql).toContain('FOR UPDATE SKIP LOCKED');
      expect(sql).not.toContain('RETURNING');
      expect(sql).not.toContain('purpose =');
      expect(sql).not.toContain('email =');
      expect(params).toContain(MAGIC_LINK_TOKEN_CLEANUP_BATCH_SIZE);
      expect(MAGIC_LINK_TOKEN_CLEANUP_GRACE_MS).toBeGreaterThanOrEqual(2 * 60 * 60 * 1000);

      const cutoff = Date.parse(String(params[0]));
      expect(cutoff).toBe(nowMs - MAGIC_LINK_TOKEN_CLEANUP_GRACE_MS);
    } finally {
      nowSpy.mockRestore();
    }
  });

  test('accumulates rowCount and stops after a partial batch', async () => {
    mockExecute
      .mockResolvedValueOnce({ rowCount: MAGIC_LINK_TOKEN_CLEANUP_BATCH_SIZE } as never)
      .mockResolvedValueOnce({ rowCount: 2 } as never);

    const deleted = await cleanupExpiredMagicLinkTokens();

    expect(deleted).toBe(MAGIC_LINK_TOKEN_CLEANUP_BATCH_SIZE + 2);
    expect(mockExecute).toHaveBeenCalledTimes(2);
  });

  test('stops at the maximum batch count when batches stay full', async () => {
    mockExecute.mockResolvedValue({ rowCount: MAGIC_LINK_TOKEN_CLEANUP_BATCH_SIZE } as never);

    const deleted = await cleanupExpiredMagicLinkTokens();

    expect(deleted).toBe(
      MAGIC_LINK_TOKEN_CLEANUP_BATCH_SIZE * MAGIC_LINK_TOKEN_CLEANUP_MAX_BATCHES
    );
    expect(mockExecute).toHaveBeenCalledTimes(MAGIC_LINK_TOKEN_CLEANUP_MAX_BATCHES);
  });
});
