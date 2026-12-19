import { describe, expect, it, vi } from 'vitest';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { resolveSecurityAgentModels } from '../types.js';
import {
  getSecurityFindingsByIds,
  parseSecurityConfig,
  reconcileStaleAnalysisQueueRows,
} from './queries.js';

function stubFindingSelectionDb(rows: readonly Record<string, unknown>[]) {
  let condition: SQL | undefined;
  const where = vi.fn(async (value: SQL) => {
    condition = value;
    return rows;
  });
  const from = vi.fn(() => ({ where }));
  const select = vi.fn(() => ({ from }));
  return {
    db: { select } as never,
    select,
    getCondition: () => condition,
  };
}

describe('getSecurityFindingsByIds', () => {
  it('returns an empty map without querying when given no ids', async () => {
    const harness = stubFindingSelectionDb([]);

    await expect(getSecurityFindingsByIds(harness.db, [])).resolves.toEqual(new Map());
    expect(harness.select).not.toHaveBeenCalled();
  });

  it('deduplicates ids and loads every finding in one query', async () => {
    const rows = [
      { id: 'finding-a', status: 'open' },
      { id: 'finding-b', status: 'open' },
    ];
    const harness = stubFindingSelectionDb(rows);

    const findings = await getSecurityFindingsByIds(harness.db, [
      'finding-a',
      'finding-b',
      'finding-a',
    ]);

    expect(harness.select).toHaveBeenCalledTimes(1);
    const rendered = new PgDialect().sqlToQuery(harness.getCondition()!);
    expect(rendered.sql).toMatch(/in \(\$\d+, \$\d+\)/i);
    expect(rendered.params).toEqual(['finding-a', 'finding-b']);
    expect(findings.get('finding-a')).toEqual(rows[0]);
    expect(findings.get('finding-b')).toEqual(rows[1]);
    expect(findings.size).toBe(2);
  });
});

describe('parseSecurityConfig', () => {
  it('preserves legacy model fallback when phase-specific models are absent', () => {
    const config = parseSecurityConfig({ model_slug: 'legacy/model' });

    expect(resolveSecurityAgentModels(config)).toEqual({
      triageModel: 'legacy/model',
      analysisModel: 'legacy/model',
      remediationModel: 'legacy/model',
    });
  });
});

describe('reconcileStaleAnalysisQueueRows', () => {
  it('reports requeued stale pending rows and failed stale running rows', async () => {
    const execute = vi
      .fn()
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ id: 'pending-row' }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ id: 'running-row' }, { id: 'running-row-2' }] });

    await expect(reconcileStaleAnalysisQueueRows({ execute } as never)).resolves.toEqual({
      requeuedPendingCount: 1,
      failedRunningCount: 2,
    });
    expect(execute).toHaveBeenCalledTimes(5);
  });

  it('leaves fresh rows untouched when reconciliation queries return no stale rows', async () => {
    const execute = vi
      .fn()
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] });

    await expect(reconcileStaleAnalysisQueueRows({ execute } as never)).resolves.toEqual({
      requeuedPendingCount: 0,
      failedRunningCount: 0,
    });
  });
});
