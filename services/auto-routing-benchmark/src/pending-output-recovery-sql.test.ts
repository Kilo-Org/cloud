import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applyBenchmarkMigrations, sqliteD1 } from '../test/sqlite-d1';
import type { CliRunResult } from './cli-runner';
import { listPendingOutputRecoveries, savePendingDeciderOutput } from './db';

const ENGINE = 'efficient:test';
const D1_MAX_GLOB_PATTERN_LENGTH = 50;
const SQL_STRING_LITERAL = /'((?:''|[^'])*)'/g;
const SQL_GLOB_PATTERN = /GLOB\s*(?:\(\s*)?((?:'(?:''|[^'])*'\s*(?:\|\|\s*)?)+)\)?/gi;

function assertD1GlobPatternLengths(sqlText: string) {
  for (const match of sqlText.matchAll(SQL_GLOB_PATTERN)) {
    const pattern = [...match[1].matchAll(SQL_STRING_LITERAL)]
      .map(part => part[1].replaceAll("''", "'"))
      .join('');
    if (pattern.length > D1_MAX_GLOB_PATTERN_LENGTH) {
      throw new Error('D1_ERROR: LIKE or GLOB pattern too complex');
    }
  }
}

describe('pending output recovery sweep (production migrations and real SQLite)', () => {
  let sqlite: DatabaseSync;

  beforeEach(() => {
    sqlite = new DatabaseSync(':memory:');
    applyBenchmarkMigrations(sqlite);
    sqlite
      .prepare(`
        INSERT INTO benchmark_runs (
          id, router, kind, purpose, status, started_at, completed_at, min_accuracy,
          switch_cost_factor, max_concurrency, repetitions, engine_identity
        ) VALUES ('terminal', 'efficient', 'decider', 'user', 'completed',
          '2026-10-20T00:00:00.000Z', '2026-10-20T01:00:00.000Z', 0.7, 3, 0, 1, ?)
      `)
      .run(ENGINE);
  });

  afterEach(() => sqlite.close());

  function insertPending(
    caseId: string,
    result: Record<string, unknown>,
    extra: Record<string, unknown> = {}
  ) {
    sqlite
      .prepare(`
        INSERT INTO pending_decider_outputs (run_id, model, variant, case_id, rep, payload)
        VALUES ('terminal', 'vendor/model', '', ?, 0, ?)
      `)
      .run(
        caseId,
        JSON.stringify({
          result: {
            text: '',
            costUsd: null,
            latencyMs: 1,
            exitCode: 1,
            eventCount: 0,
            lastEventTypes: [],
            timedOut: false,
            ...result,
          },
          retried: false,
          ...extra,
        })
      );
  }

  function recoveryKeys(limit = 10) {
    return listPendingOutputRecoveries(sqliteD1(sqlite), 'efficient', ENGINE, limit);
  }

  function d1WithGlobPatternLimit(): D1Database {
    const db = sqliteD1(sqlite);
    return {
      ...db,
      prepare(sqlText: string) {
        assertD1GlobPatternLengths(sqlText);
        return db.prepare(sqlText);
      },
    } as D1Database;
  }

  it('does not let retained unavailable-model outputs fill the bounded recovery page', async () => {
    for (const caseId of ['a', 'b', 'c']) {
      insertPending(`${caseId}-unavailable`, {
        stderrTail: 'Error: Model not found: kilo/vendor/model.',
        unavailableModelId: 'vendor/model',
      });
    }
    insertPending('d-catalog', {
      stderrTail:
        'Model not found: kilo/vendor/model. Failed to load the Kilo model catalog (network).',
      unavailableModelId: 'vendor/model',
    });
    insertPending('e-output', { text: 'answer', exitCode: 0, stderrTail: '' });

    const keys = await listPendingOutputRecoveries(sqliteD1(sqlite), 'efficient', ENGINE, 2);

    expect(keys.map(key => key.case_id)).toEqual(['d-catalog', 'e-output']);
  });

  it('does not treat an inference-attempted output as recoverable catalog output', async () => {
    insertPending('a-spoofed-inference', {
      stderrTail: 'Failed to load the Kilo model catalog (network).',
      unavailableModelId: 'vendor/model',
      inferenceAttempted: true,
    });
    insertPending('b-catalog', {
      stderrTail: 'Failed to load the Kilo model catalog (network).',
      unavailableModelId: 'vendor/model',
    });

    const keys = await listPendingOutputRecoveries(sqliteD1(sqlite), 'efficient', ENGINE, 10);

    expect(keys.map(key => key.case_id)).toEqual(['b-catalog']);
  });

  it('anchors legacy diagnostics to a line start and accepts the empty-catalog diagnostic', async () => {
    insertPending('a-wrapped-provider', {
      stderrTail: 'Provider error: Failed to load the Kilo model catalog (network).',
      unavailableModelId: 'vendor/model',
    });
    insertPending('b-error-upstream', {
      stderrTail: 'Error: upstream said failed to load the model catalog',
      unavailableModelId: 'vendor/model',
    });
    insertPending('c-line-start', {
      stderrTail: 'boot log\n  Error: Failed to load the model catalog (HTTP 500).',
      unavailableModelId: 'vendor/model',
    });
    insertPending('d-empty-catalog', {
      stderrTail: 'Error: No models are currently available',
      unavailableModelId: 'vendor/model',
    });

    const keys = await recoveryKeys();

    expect(keys.map(key => key.case_id).sort()).toEqual(['c-line-start', 'd-empty-catalog']);
  });

  it('mirrors the classifier for legacy model ids, word boundaries, and ANSI prefixes', async () => {
    insertPending('a-wrapped-model-id', {
      stderrTail: 'Model not found: some detail. Failed to load the model catalog',
      unavailableModelId: 'vendor/model',
    });
    insertPending('b-dot-on-next-line', {
      stderrTail: 'Model not found: kilo/vendor/model\n. Failed to load the model catalog',
      unavailableModelId: 'vendor/model',
    });
    insertPending('c-plural-catalog', {
      stderrTail: 'Failed to load the model catalogs',
      unavailableModelId: 'vendor/model',
    });
    insertPending('d-model-plural-catalog', {
      stderrTail: 'Model not found: kilo/vendor/model. Failed to load the model catalogs',
      unavailableModelId: 'vendor/model',
    });
    insertPending('e-ansi-catalog', {
      stderrTail: '\u001b[31mError: Failed to load the Kilo model catalog (HTTP 503).\u001b[0m',
      unavailableModelId: 'vendor/model',
    });
    insertPending('f-ansi-model', {
      stderrTail:
        '\u001b[31mModel not found: kilo/vendor/model. Failed to load the Kilo model catalog (network).\u001b[0m',
      unavailableModelId: 'vendor/model',
    });
    insertPending('g-ansi-midline', {
      stderrTail: '\u001b[31mError:\u001b[0m Failed to load the Kilo model catalog (HTTP 503).',
      unavailableModelId: 'vendor/model',
    });
    insertPending('h-dotted-model-id', {
      stderrTail: 'Model not found: kilo/vendor/model.v1. Failed to load the model catalog.',
      unavailableModelId: 'vendor/model',
    });

    const keys = await recoveryKeys();

    expect(keys.map(key => key.case_id).sort()).toEqual([
      'e-ansi-catalog',
      'f-ansi-model',
      'g-ansi-midline',
      'h-dotted-model-id',
    ]);
  });

  it('requires legacy catalog output to be unbilled, empty, and not timed out', async () => {
    insertPending('a-answer', {
      text: 'answer',
      stderrTail: 'Failed to load the model catalog (network).',
      unavailableModelId: 'vendor/model',
    });
    insertPending('b-billed', {
      costUsd: 0.01,
      stderrTail: 'Failed to load the model catalog (network).',
      unavailableModelId: 'vendor/model',
    });
    insertPending('c-timed-out', {
      timedOut: true,
      stderrTail: 'Failed to load the model catalog (network).',
      unavailableModelId: 'vendor/model',
    });
    insertPending('d-unbilled', {
      stderrTail: 'Failed to load the model catalog (network).',
      unavailableModelId: 'vendor/model',
    });

    const keys = await recoveryKeys();

    expect(keys.map(key => key.case_id)).toEqual(['d-unbilled']);
  });

  it('classifies legacy catalog diagnostics under the D1 GLOB pattern length limit', async () => {
    insertPending('a-longest-match', {
      stderrTail: 'Error: Failed to load the Kilo model catalog (network).',
      unavailableModelId: 'vendor/model',
    });
    insertPending('b-prefix-word', {
      stderrTail: 'Failed to load the Kilo model catalogx',
      unavailableModelId: 'vendor/model',
    });
    insertPending('c-wrapped', {
      stderrTail: 'Provider error: Failed to load the Kilo model catalog (network).',
      unavailableModelId: 'vendor/model',
    });
    insertPending('d-empty-match', {
      stderrTail: 'No models are currently available',
      unavailableModelId: 'vendor/model',
    });

    const keys = await listPendingOutputRecoveries(
      d1WithGlobPatternLimit(),
      'efficient',
      ENGINE,
      10
    );

    expect(keys.map(key => key.case_id).sort()).toEqual(['a-longest-match', 'd-empty-match']);
  });

  it('treats an explicit catalog-load marker as authoritative over stderr text', async () => {
    insertPending(
      'a-marked-catalog',
      {
        stderrTail: 'Provider error: wrapped provider text',
        unavailableModelId: 'vendor/model',
      },
      { catalogLoadFailure: true }
    );
    insertPending(
      'b-marked-not-catalog',
      {
        stderrTail: 'Failed to load the Kilo model catalog (network).',
        unavailableModelId: 'vendor/model',
      },
      { catalogLoadFailure: false }
    );
    insertPending(
      'c-gradeable',
      { stderrTail: 'Provider error: wrapped provider text', unavailableModelId: null },
      { catalogLoadFailure: false }
    );

    const keys = await recoveryKeys();

    expect(keys.map(key => key.case_id).sort()).toEqual(['a-marked-catalog', 'c-gradeable']);
  });

  it('persists the TypeScript catalog-load verdict on saved pending outputs', async () => {
    const baseResult: CliRunResult = {
      text: '',
      costUsd: 0,
      inputTokens: null,
      cachedInputTokens: null,
      outputTokens: null,
      reasoningTokens: null,
      latencyMs: 1,
      exitCode: 1,
      stderrTail: '',
      eventCount: 0,
      lastEventTypes: [],
      tools: { calls: 0, names: [], steps: 0, finalFinishReason: null },
      timedOut: false,
    };
    const cases = [
      {
        caseId: 'catalog',
        result: {
          ...baseResult,
          stderrTail: 'Error: Failed to load the Kilo model catalog (HTTP 503).',
        },
        expected: true,
      },
      {
        caseId: 'empty',
        result: { ...baseResult, stderrTail: 'No models are currently available' },
        expected: true,
      },
      {
        caseId: 'wrapped',
        result: {
          ...baseResult,
          stderrTail: 'Provider error: Failed to load the model catalog.',
          unavailableModelId: 'vendor/model',
        },
        expected: false,
      },
      {
        caseId: 'inference',
        result: {
          ...baseResult,
          stderrTail: 'Failed to load the model catalog.',
          inferenceAttempted: true,
        },
        expected: false,
      },
    ];

    for (const entry of cases) {
      await savePendingDeciderOutput(
        sqliteD1(sqlite),
        { run_id: 'terminal', model: 'vendor/model', variant: '', case_id: entry.caseId, rep: 0 },
        { result: entry.result, retried: false, promptRevision: 1 }
      );
    }

    for (const entry of cases) {
      const row = sqlite
        .prepare('SELECT payload FROM pending_decider_outputs WHERE case_id = ?')
        .get(entry.caseId) as { payload: string };
      expect(JSON.parse(row.payload).catalogLoadFailure).toBe(entry.expected);
    }
  });
});
