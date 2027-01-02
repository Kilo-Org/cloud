import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import {
  invalidatedProfilesCteSql,
  isUsableGradedResult,
  minimumPromptRevisionFloorSql,
  minimumPromptRevisionsCteSql,
  profileInvalidationFenceSql,
  reusablePendingOutputPayloadSql,
  usableGradedResultSql,
} from './case-reuse-predicates';

describe('usable graded-result predicate parity', () => {
  it('matches the SQL predicate for every error, timeout, and exit-code shape', () => {
    const sqlite = new DatabaseSync(':memory:');
    try {
      sqlite.exec('CREATE TABLE graded (error TEXT, timed_out INTEGER, exit_code INTEGER)');
      const select = sqlite.prepare(
        `SELECT (${usableGradedResultSql('graded')}) AS usable FROM graded`
      );

      for (const error of [null, '', 'failed'] as const) {
        for (const timedOut of [0, 1] as const) {
          for (const exitCode of [0, 1, null] as const) {
            sqlite.exec('DELETE FROM graded');
            sqlite
              .prepare('INSERT INTO graded (error, timed_out, exit_code) VALUES (?, ?, ?)')
              .run(error, timedOut, exitCode);
            const row = select.get() as { usable: number };
            expect(Boolean(row.usable)).toBe(
              isUsableGradedResult({ error, timed_out: timedOut, exit_code: exitCode })
            );
          }
        }
      }
    } finally {
      sqlite.close();
    }
  });
});

describe('reusable pending-output payload predicate', () => {
  it('accepts only a clean successful result with exact JSON types', () => {
    const sqlite = new DatabaseSync(':memory:');
    try {
      sqlite.exec('CREATE TABLE pending (payload TEXT NOT NULL)');
      const insert = sqlite.prepare('INSERT INTO pending (payload) VALUES (?)');
      const select = sqlite.prepare(
        `SELECT (${reusablePendingOutputPayloadSql('pending')}) AS reusable FROM pending`
      );
      const cases: Array<[string, boolean]> = [
        ['{"result":{"exitCode":0,"timedOut":false}}', true],
        ['{"result":{"exitCode":-0,"timedOut":false}}', true],
        ['{"result":{"exitCode":0,"timedOut":false,"unavailableModelId":null}}', true],
        ['{invalid', false],
        ['{"other":true}', false],
        ['{}', false],
        ['[]', false],
        ['"text"', false],
        ['{"result":null}', false],
        ['{"result":{"exitCode":1,"timedOut":false}}', false],
        ['{"result":{"exitCode":0.0,"timedOut":false,"unavailableModelId":null}}', false],
        ['{"result":{"exitCode":"0","timedOut":false}}', false],
        ['{"result":{"exitCode":false,"timedOut":false}}', false],
        ['{"result":{"timedOut":false}}', false],
        ['{"result":{"exitCode":0,"timedOut":true}}', false],
        ['{"result":{"exitCode":0,"timedOut":0}}', false],
        ['{"result":{"exitCode":0,"timedOut":null}}', false],
        ['{"result":{"exitCode":0}}', false],
        ['{"result":{"exitCode":0,"timedOut":false,"unavailableModelId":"vendor/model"}}', false],
        ['{"result":{"exitCode":0,"timedOut":false,"unavailableModelId":false}}', false],
      ];

      for (const [payload, expected] of cases) {
        sqlite.exec('DELETE FROM pending');
        insert.run(payload);
        const row = select.get() as { reusable: unknown };
        expect(Boolean(row.reusable), payload).toBe(expected);
      }
    } finally {
      sqlite.close();
    }
  });

  it('parses each pending payload once without json_type calls', () => {
    const predicate = reusablePendingOutputPayloadSql('source');
    expect(predicate.match(/\bjson_valid\s*\(/g) ?? []).toHaveLength(1);
    expect(predicate.match(/\bjson_extract\s*\(/g) ?? []).toHaveLength(1);
    expect(predicate).not.toContain('json_type');
  });

  it('references a materialized revision-map CTE instead of expanding json_each per row', () => {
    const floor = minimumPromptRevisionFloorSql({
      sourceCaseIdSql: 'source.case_id',
      sourcePromptRevisionSql: 'source.prompt_revision',
    });
    expect(floor).toContain('minimum_prompt_revisions');
    expect(floor).not.toContain('json_each');

    const cte = minimumPromptRevisionsCteSql();
    expect(cte).toContain('minimum_prompt_revisions AS MATERIALIZED');
    expect(cte.match(/\bjson_each\s*\(/g) ?? []).toHaveLength(1);
    expect(minimumPromptRevisionsCteSql('?1')).toContain('json_each(?1)');
  });
});

describe('profile invalidation fence', () => {
  it('keeps the default table probe and accepts a materialized CTE table', () => {
    const input = {
      routerSql: 'run.router',
      engineIdentitySql: 'run.engine_identity',
      sourceModelSql: 'source.model',
      sourceVariantSql: 'source.variant',
    };
    expect(profileInvalidationFenceSql(input)).toContain('FROM benchmark_profiles AS profile');
    expect(
      profileInvalidationFenceSql({ ...input, profileTableSql: 'invalidated_profiles' })
    ).toContain('FROM invalidated_profiles AS profile');
    const cte = invalidatedProfilesCteSql({
      routerSql: '?3',
      engineIdentitySql: '?4',
      modelSql: '?6',
      variantSql: '?7',
    });
    expect(cte).toContain('invalidated_profiles AS MATERIALIZED');
    expect(cte).toContain('invalidated_at IS NOT NULL');
  });

  it('materializes only the exact primary-key prefix and matches direct probes', () => {
    const sqlite = new DatabaseSync(':memory:');
    try {
      sqlite.exec(`
        CREATE TABLE benchmark_profiles (
          router TEXT NOT NULL, model TEXT NOT NULL, variant TEXT NOT NULL,
          engine_identity TEXT NOT NULL, repetitions INTEGER NOT NULL,
          invalidated_at TEXT,
          PRIMARY KEY (router, model, variant, engine_identity, repetitions)
        );
        CREATE TABLE runs (
          id TEXT PRIMARY KEY, router TEXT NOT NULL, model TEXT NOT NULL,
          variant TEXT NOT NULL, engine_identity TEXT NOT NULL,
          repetitions INTEGER NOT NULL, started_at TEXT NOT NULL
        );
      `);
      const routers = ['efficient', 'frontier'];
      const models = ['vendor/a', 'vendor/b'];
      const variants = ['', 'high'];
      const engines = ['engine-a', 'engine-b'];
      const repetitions = [1, 2, 3];
      const invalidatedAt = [null, '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z'];
      const startedAt = [
        '2026-01-01T00:00:00.000Z',
        '2026-01-01T12:00:00.000Z',
        '2026-01-02T00:00:00.000Z',
      ];
      const scopeSeed = (router: string, model: string, variant: string, engine: string) =>
        routers.indexOf(router) +
        models.indexOf(model) +
        variants.indexOf(variant) +
        engines.indexOf(engine);
      const invalidationFor = (
        router: string,
        model: string,
        variant: string,
        engine: string,
        rep: number
      ) =>
        invalidatedAt[
          (scopeSeed(router, model, variant, engine) + repetitions.indexOf(rep)) %
            invalidatedAt.length
        ];
      const insertProfile = sqlite.prepare(
        `INSERT INTO benchmark_profiles
          (router, model, variant, engine_identity, repetitions, invalidated_at)
          VALUES (?, ?, ?, ?, ?, ?)`
      );
      for (const router of routers) {
        for (const model of models) {
          for (const variant of variants) {
            for (const engine of engines) {
              for (const rep of repetitions) {
                insertProfile.run(
                  router,
                  model,
                  variant,
                  engine,
                  rep,
                  invalidationFor(router, model, variant, engine, rep)
                );
              }
            }
          }
        }
      }
      const insertRun = sqlite.prepare(
        `INSERT INTO runs
          (id, router, model, variant, engine_identity, repetitions, started_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)`
      );
      for (const router of routers) {
        for (const model of models) {
          for (const variant of variants) {
            for (const engine of engines) {
              for (const rep of repetitions) {
                for (const started of startedAt) {
                  insertRun.run(
                    `${router}|${model}|${variant}|${engine}|${rep}|${started}`,
                    router,
                    model,
                    variant,
                    engine,
                    rep,
                    started
                  );
                }
              }
            }
          }
        }
      }

      const directFence = profileInvalidationFenceSql({
        routerSql: 'run.router',
        engineIdentitySql: 'run.engine_identity',
        sourceModelSql: 'run.model',
        sourceVariantSql: 'run.variant',
      });
      const cte = invalidatedProfilesCteSql({
        routerSql: '?1',
        modelSql: '?2',
        variantSql: '?3',
        engineIdentitySql: '?4',
      });
      const cteFence = profileInvalidationFenceSql({
        profileTableSql: 'invalidated_profiles',
        routerSql: 'run.router',
        engineIdentitySql: 'run.engine_identity',
        sourceModelSql: 'run.model',
        sourceVariantSql: 'run.variant',
      });
      const scopeWhere = `WHERE run.router = ?1 AND run.model = ?2
        AND run.variant = ?3 AND run.engine_identity = ?4`;
      const direct = sqlite.prepare(
        `SELECT run.id, (${directFence}) AS eligible FROM runs AS run
          ${scopeWhere} ORDER BY run.id`
      );
      const viaCte = sqlite.prepare(
        `WITH ${cte}
          SELECT run.id, (${cteFence}) AS eligible FROM runs AS run
          ${scopeWhere} ORDER BY run.id`
      );
      const materialized = sqlite.prepare(
        `WITH ${cte}
          SELECT router, model, variant, engine_identity, repetitions, invalidated_at
          FROM invalidated_profiles ORDER BY repetitions`
      );

      for (const router of routers) {
        for (const model of models) {
          for (const variant of variants) {
            for (const engine of engines) {
              const scope = [router, model, variant, engine] as const;
              expect(materialized.all(...scope)).toEqual(
                repetitions.flatMap(rep => {
                  const invalidated = invalidationFor(router, model, variant, engine, rep);
                  return invalidated === null
                    ? []
                    : [
                        {
                          router,
                          model,
                          variant,
                          engine_identity: engine,
                          repetitions: rep,
                          invalidated_at: invalidated,
                        },
                      ];
                })
              );
              expect(viaCte.all(...scope)).toEqual(direct.all(...scope));
            }
          }
        }
      }
    } finally {
      sqlite.close();
    }
  });
});
