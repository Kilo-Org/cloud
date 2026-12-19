import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { DECIDER_CASES } from '../datasets/decider-cases';
import { runOfflineSweep } from './offline-sweep';
import { OfflineSweepSchema, type OfflineSweep } from './schema';
import { selectSweepCases, summarizeSweep } from './sweep';

it.each([1, 2])(
  'retains the unknown-cost stop when resuming with %i repetitions',
  async repetitions => {
    const directory = await mkdtemp(join(tmpdir(), 'sweep-resume-'));
    try {
      const pair = { model: 'fixture/model', variant: null };
      const cases = selectSweepCases().filter(row => row.taskType !== 'agentic_execution');
      const sweep: OfflineSweep = {
        startedAt: '2026-01-01T00:00:00.000Z',
        suite: 'efficient',
        truncated: false,
        costUsd: 0,
        graderCostUsd: 0,
        pairs: [
          {
            ...pair,
            results: cases.map((row, index) => ({
              caseId: row.id,
              rep: 0,
              routeKey: `${row.taskType}/${row.subtaskType}`,
              split:
                createHash('sha256').update(row.id).digest().readUInt8(0) % 2 === 0
                  ? 'train'
                  : 'heldOut',
              score: 0,
              costUsd: index === 0 ? null : 0,
              graderCostUsd: 0,
              latencyMs: 1,
              ttftMs: null,
              error: index === 0 ? 'usage_missing' : null,
            })),
          },
        ],
        summaries: [],
      };
      const egressMarker = join(directory, 'egress');
      await writeFile(join(directory, 'resume.json'), JSON.stringify(sweep));
      await writeFile(join(directory, 'pairs.json'), JSON.stringify([pair]));
      await writeFile(
        join(directory, 'catalog.json'),
        JSON.stringify({ data: [{ id: pair.model }] })
      );
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
        await writeFile(egressMarker, 'attempted');
        throw new Error('Unexpected network request');
      });
      try {
        await runOfflineSweep(
          [
            '--pairs',
            join(directory, 'pairs.json'),
            '--catalog',
            join(directory, 'catalog.json'),
            '--skip-agentic',
            '--reps',
            String(repetitions),
            '--max-usd',
            '1',
            '--resume',
            join(directory, 'resume.json'),
            '--out',
            join(directory, 'out.json'),
          ],
          { ...process.env, OPENROUTER_API_KEY: 'fixture-key' }
        );
      } finally {
        fetchSpy.mockRestore();
      }
      const resumed = OfflineSweepSchema.parse(
        JSON.parse(await readFile(join(directory, 'out.json'), 'utf8'))
      );
      expect(resumed.truncated).toBe(true);
      expect(resumed.pairs[0].results).toEqual(sweep.pairs[0].results);
      expect(await readdir(directory)).not.toContain('egress');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
);

it('persists refreshed summaries in an atomically formatted checkpoint', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'offline-sweep-summaries-'));
  try {
    const pair = { model: 'fixture/model', variant: null };
    const cases = selectSweepCases().filter(row => row.taskType !== 'agentic_execution');
    const sweep: OfflineSweep = {
      startedAt: '2026-01-01T00:00:00.000Z',
      suite: 'efficient',
      truncated: false,
      costUsd: 0,
      graderCostUsd: 0,
      pairs: [
        {
          ...pair,
          results: cases.map(row => ({
            caseId: row.id,
            rep: 0,
            routeKey: `${row.taskType}/${row.subtaskType}`,
            split:
              createHash('sha256').update(row.id).digest().readUInt8(0) % 2 === 0
                ? 'train'
                : 'heldOut',
            score: 1,
            costUsd: 0,
            graderCostUsd: 0,
            latencyMs: 1,
            ttftMs: null,
            error: null,
          })),
        },
      ],
      summaries: [],
    };
    const outputPath = join(directory, 'out.json');
    await writeFile(join(directory, 'resume.json'), JSON.stringify(sweep));
    await writeFile(join(directory, 'pairs.json'), JSON.stringify([pair]));
    await writeFile(
      join(directory, 'catalog.json'),
      JSON.stringify({ data: [{ id: pair.model }] })
    );
    await runOfflineSweep(
      [
        '--pairs',
        join(directory, 'pairs.json'),
        '--catalog',
        join(directory, 'catalog.json'),
        '--skip-agentic',
        '--reps',
        '1',
        '--max-usd',
        '0',
        '--resume',
        join(directory, 'resume.json'),
        '--out',
        outputPath,
      ],
      { ...process.env, OPENROUTER_API_KEY: 'fixture-key' }
    );
    const raw = await readFile(outputPath, 'utf8');
    const persisted = OfflineSweepSchema.parse(JSON.parse(raw));
    expect(persisted.summaries).toEqual(summarizeSweep(sweep.pairs));
    expect(persisted.summaries.length).toBeGreaterThan(0);
    expect(raw).toBe(`${JSON.stringify(persisted, null, 2)}\n`);
    expect(await readdir(directory)).not.toContain('out.json.partial');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('preserves distinct variants from a pairs file and resumes their results independently', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'offline-sweep-variants-'));
  try {
    const pairs = [
      { model: 'fixture/model', variant: 'low' },
      { model: 'fixture/model', variant: 'high' },
    ];
    const pairsPath = join(directory, 'pairs.json');
    const catalogPath = join(directory, 'catalog.json');
    const outputPath = join(directory, 'sweep.json');
    await writeFile(pairsPath, JSON.stringify(pairs));
    await writeFile(
      catalogPath,
      JSON.stringify({
        data: [{ id: 'fixture/model', opencode: { variants: { low: {}, high: {} } } }],
      })
    );
    const argv = [
      '--pairs',
      pairsPath,
      '--catalog',
      catalogPath,
      '--max-usd',
      '0',
      '--out',
      outputPath,
      '--skip-agentic',
    ];
    const env = { ...process.env, OPENROUTER_API_KEY: 'unused-zero-budget-key' };
    await runOfflineSweep(argv, env);
    const sweep = OfflineSweepSchema.parse(JSON.parse(await readFile(outputPath, 'utf8')));
    expect(sweep.pairs).toEqual(pairs.map(pair => ({ ...pair, results: [] })));
    const benchCase = DECIDER_CASES.find(item => item.taskType !== 'agentic_execution');
    if (!benchCase) throw new Error('Expected a non-agentic benchmark case');
    const result = {
      caseId: benchCase.id,
      rep: 0,
      routeKey: `${benchCase.taskType}/${benchCase.subtaskType}`,
      split:
        createHash('sha256').update(benchCase.id).digest().readUInt8(0) % 2 === 0
          ? ('train' as const)
          : ('heldOut' as const),
      score: 1,
      costUsd: 0,
      graderCostUsd: 0,
      latencyMs: 1,
      error: null,
    };
    sweep.pairs[0].results.push(result);
    await writeFile(outputPath, JSON.stringify(sweep));
    await writeFile(pairsPath, JSON.stringify([...pairs].reverse()));
    await runOfflineSweep([...argv, '--resume', outputPath], env);
    const resumed = OfflineSweepSchema.parse(JSON.parse(await readFile(outputPath, 'utf8')));
    expect(resumed.pairs).toEqual([
      { ...pairs[1], results: [] },
      { ...pairs[0], results: [result] },
    ]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('sends the configured control token on agentic container runs', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'offline-sweep-control-token-'));
  try {
    const pair = { model: 'fixture/model', variant: null };
    const cases = selectSweepCases('efficient');
    const target = cases.find(row => row.taskType === 'agentic_execution');
    if (!target) throw new Error('Expected an agentic benchmark case');
    const sweep: OfflineSweep = {
      startedAt: '2026-01-01T00:00:00.000Z',
      suite: 'efficient',
      truncated: false,
      costUsd: 0,
      graderCostUsd: 0,
      pairs: [
        {
          ...pair,
          results: cases
            .filter(row => row.id !== target.id)
            .map(row => ({
              caseId: row.id,
              rep: 0,
              routeKey: `${row.taskType}/${row.subtaskType}`,
              split:
                createHash('sha256').update(row.id).digest().readUInt8(0) % 2 === 0
                  ? 'train'
                  : 'heldOut',
              score: 1,
              costUsd: 0,
              graderCostUsd: 0,
              latencyMs: 1,
              ttftMs: null,
              error: null,
            })),
        },
      ],
      summaries: [],
    };
    await writeFile(join(directory, 'resume.json'), JSON.stringify(sweep));
    await writeFile(join(directory, 'pairs.json'), JSON.stringify([pair]));
    await writeFile(
      join(directory, 'catalog.json'),
      JSON.stringify({ data: [{ id: pair.model }] })
    );
    const requests: { url: string; headers: Headers }[] = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url =
        input instanceof URL ? input : new URL(typeof input === 'string' ? input : input.url);
      requests.push({ url: url.toString(), headers: new Headers(init?.headers) });
      if (url.pathname !== '/run') throw new Error(`Unexpected request to ${url.href}`);
      return Response.json({ exitCode: 0, durationMs: 1, stdoutLines: [] });
    });
    try {
      await runOfflineSweep(
        [
          '--pairs',
          join(directory, 'pairs.json'),
          '--catalog',
          join(directory, 'catalog.json'),
          '--reps',
          '1',
          '--max-usd',
          '1',
          '--container-url',
          'http://container.test',
          '--cli-api-url',
          'https://api.test',
          '--resume',
          join(directory, 'resume.json'),
          '--out',
          join(directory, 'out.json'),
        ],
        {
          ...process.env,
          OPENROUTER_API_KEY: 'fixture-key',
          KILO_TOKEN: 'fixture-kilo-token',
          BENCH_CONTROL_TOKEN: 'fixture-control-token',
        }
      );
    } finally {
      fetchSpy.mockRestore();
    }
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe('http://container.test/run');
    expect(requests[0].headers.get('x-benchmark-control-token')).toBe('fixture-control-token');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
