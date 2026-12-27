import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { expect, it, vi } from 'vitest';
import { taxonomyRouteKey } from '@kilocode/auto-routing-contracts';
import { DECIDER_CLI_TIMEOUT_MS } from '../cli-runner';
import { DECIDER_CASES, type DeciderCase } from '../datasets/decider-cases';
import type * as SweepModule from './sweep';
import { runOfflineSweep } from './offline-sweep';
import { OfflineSweepSchema, type OfflineSweep } from './schema';
import { caseSplitForId, selectSweepCases, summarizeSweep } from './sweep';

const sweepCasesOverride = vi.hoisted(() => ({
  cases: null as ReadonlyArray<DeciderCase> | null,
}));

vi.mock('./sweep', async importOriginal => {
  const actual = await importOriginal<typeof SweepModule>();
  return {
    ...actual,
    selectSweepCases: (...args: Parameters<typeof actual.selectSweepCases>) =>
      sweepCasesOverride.cases ?? actual.selectSweepCases(...args),
  };
});

function requestUrl(input: unknown): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  if (input instanceof Request) return input.url;
  return '';
}

it('requires a control token before starting agentic container cases', async () => {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    OPENROUTER_API_KEY: 'fixture-key',
    KILO_TOKEN: 'fixture-token',
    KILO_CLI_API_URL: 'https://api.example.test',
  };
  delete env.KILO_BENCHMARK_CONTROL_TOKEN;
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected fetch'));

  try {
    await expect(
      runOfflineSweep(
        [
          '--pairs',
          'pairs.json',
          '--catalog',
          'catalog.json',
          '--container-url',
          'https://container.example.test',
          '--max-usd',
          '0',
          '--out',
          'sweep.json',
        ],
        env
      )
    ).rejects.toThrow('KILO_BENCHMARK_CONTROL_TOKEN');
    expect(fetchSpy).not.toHaveBeenCalled();
  } finally {
    fetchSpy.mockRestore();
  }
});

it('persists the taxonomy route key for each swept result', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'sweep-route-keys-'));
  try {
    const pair = { model: 'fixture/model', variant: null };
    await writeFile(join(directory, 'pairs.json'), JSON.stringify([pair]));
    await writeFile(
      join(directory, 'catalog.json'),
      JSON.stringify({ data: [{ id: pair.model }] })
    );
    const body = [
      `data: ${JSON.stringify({ choices: [{ delta: { content: 'x' } }] })}`,
      '',
      `data: ${JSON.stringify({ usage: { cost: 1 } })}`,
      '',
      'data: [DONE]',
      '',
      '',
    ].join('\n');
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => new Response(body));
    try {
      await runOfflineSweep(
        [
          '--pairs',
          join(directory, 'pairs.json'),
          '--catalog',
          join(directory, 'catalog.json'),
          '--skip-agentic',
          '--concurrency',
          '1',
          '--reps',
          '1',
          '--max-usd',
          '10',
          '--out',
          join(directory, 'out.json'),
        ],
        { ...process.env, OPENROUTER_API_KEY: 'fixture-key' }
      );
    } finally {
      fetchSpy.mockRestore();
    }
    const saved = OfflineSweepSchema.parse(
      JSON.parse(await readFile(join(directory, 'out.json'), 'utf8'))
    );
    const results = saved.pairs[0].results;
    expect(results.length).toBeGreaterThan(0);
    for (const savedResult of results) {
      const benchCase = DECIDER_CASES.find(item => item.id === savedResult.caseId);
      if (!benchCase) throw new Error(`Unexpected case id: ${savedResult.caseId}`);
      expect(savedResult.routeKey).toBe(`${benchCase.taskType}/${benchCase.subtaskType}`);
    }
    expect(results.map(item => item.routeKey)).toContain('implementation/code_generation');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('rejects resuming a sweep whose result route key does not match the taxonomy', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'sweep-route-key-mismatch-'));
  try {
    const pair = { model: 'fixture/model', variant: null };
    const benchCase = selectSweepCases()[0];
    const sweep: OfflineSweep = {
      startedAt: '2026-01-01T00:00:00.000Z',
      suite: 'efficient',
      truncated: false,
      costUsd: 0,
      graderCostUsd: 0,
      pairs: [
        {
          ...pair,
          results: [
            {
              caseId: benchCase.id,
              rep: 0,
              routeKey: 'debugging/bug_fixing',
              split: caseSplitForId(benchCase.id),
              score: 1,
              costUsd: 0,
              graderCostUsd: 0,
              latencyMs: 1,
              ttftMs: null,
              error: null,
            },
          ],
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
    await expect(
      runOfflineSweep(
        [
          '--pairs',
          join(directory, 'pairs.json'),
          '--catalog',
          join(directory, 'catalog.json'),
          '--skip-agentic',
          '--reps',
          '1',
          '--max-usd',
          '10',
          '--resume',
          join(directory, 'resume.json'),
          '--out',
          join(directory, 'out.json'),
        ],
        { ...process.env, OPENROUTER_API_KEY: 'fixture-key' }
      )
    ).rejects.toThrow('Resume sweep has incompatible or duplicate case results');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('builds persisted route keys only through the shared taxonomy helper', async () => {
  const source = await readFile(
    fileURLToPath(new URL('./offline-sweep.ts', import.meta.url)),
    'utf8'
  );
  expect(source).not.toMatch(/\$\{[^}]*taskType[^}]*\}\/\$\{[^}]*subtaskType[^}]*\}/);
  expect(source).toContain('taxonomyRouteKey(');
});

it('sends the configured control token on agentic container runs', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'sweep-container-token-'));
  try {
    const pair = { model: 'fixture/model', variant: null };
    const cases = selectSweepCases();
    const completed = cases.filter(row => row.taskType !== 'agentic_execution');
    const sweep: OfflineSweep = {
      startedAt: '2026-01-01T00:00:00.000Z',
      suite: 'efficient',
      truncated: false,
      costUsd: 0,
      graderCostUsd: 0,
      pairs: [
        {
          ...pair,
          results: completed.map(row => ({
            caseId: row.id,
            rep: 0,
            routeKey: taxonomyRouteKey(row),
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
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        Response.json({ exitCode: 0, durationMs: 1, stdoutLines: [], stderrTail: '' })
      );
    try {
      await runOfflineSweep(
        [
          '--pairs',
          join(directory, 'pairs.json'),
          '--catalog',
          join(directory, 'catalog.json'),
          '--container-url',
          'https://container.example.test',
          '--reps',
          '1',
          '--max-usd',
          '100',
          '--resume',
          join(directory, 'resume.json'),
          '--out',
          join(directory, 'out.json'),
        ],
        {
          ...process.env,
          OPENROUTER_API_KEY: 'fixture-key',
          KILO_TOKEN: 'fixture-token',
          KILO_CLI_API_URL: 'https://api.example.test',
          KILO_ORG_ID: 'fixture-org',
          KILO_BENCHMARK_CONTROL_TOKEN: 'fixture-control-token',
        }
      );
      expect(fetchSpy).toHaveBeenCalledOnce();
      const [url, init] = fetchSpy.mock.calls[0];
      if (!init) throw new Error('expected container request options');
      if (!(url instanceof URL)) throw new Error('expected a URL request target');
      expect(url.href).toBe('https://container.example.test/run');
      expect(init.method).toBe('POST');
      expect(init.redirect).toBe('manual');
      expect(init.headers).toMatchObject({
        'Content-Type': 'application/json',
        'x-kilo-benchmark-control-token': 'fixture-control-token',
      });
      expect(JSON.parse(init.body as string)).toMatchObject({
        model: pair.model,
        orgId: 'fixture-org',
        timeoutMs: DECIDER_CLI_TIMEOUT_MS,
        variant: pair.variant,
      });
    } finally {
      fetchSpy.mockRestore();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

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
              routeKey: taxonomyRouteKey(row),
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
            routeKey: taxonomyRouteKey(row),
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
      routeKey: taxonomyRouteKey(benchCase),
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

it('forwards full catalog variant fragments in direct completion request bodies', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'offline-sweep-fragments-'));
  try {
    const pairsPath = join(directory, 'pairs.json');
    const catalogPath = join(directory, 'catalog.json');
    const outputPath = join(directory, 'sweep.json');
    const fragment = {
      reasoning: { effort: 'high' },
      temperature: 0.25,
      provider: { order: ['fixture-provider'] },
    };
    await writeFile(pairsPath, JSON.stringify([{ model: 'fixture/model', variant: 'high' }]));
    await writeFile(
      catalogPath,
      JSON.stringify({
        data: [{ id: 'fixture/model', opencode: { variants: { high: fragment } } }],
      })
    );
    const body = [
      `data: ${JSON.stringify({ choices: [{ delta: { content: 'x' } }] })}`,
      '',
      `data: ${JSON.stringify({ usage: { cost: 1 } })}`,
      '',
      'data: [DONE]',
      '',
      '',
    ].join('\n');
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => new Response(body));
    try {
      await runOfflineSweep(
        [
          '--pairs',
          pairsPath,
          '--catalog',
          catalogPath,
          '--skip-agentic',
          '--concurrency',
          '1',
          '--reps',
          '1',
          '--max-usd',
          '0.0001',
          '--out',
          outputPath,
        ],
        { ...process.env, OPENROUTER_API_KEY: 'fixture-key' }
      );
      const completionCall = fetchSpy.mock.calls.find(([url]) =>
        requestUrl(url).includes('/chat/completions')
      );
      expect(completionCall).toBeDefined();
      const completionBody = completionCall?.[1]?.body;
      expect(typeof completionBody).toBe('string');
      expect(JSON.parse(completionBody as string)).toMatchObject(fragment);
    } finally {
      fetchSpy.mockRestore();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('rejects malformed catalog reasoning variant values with the shared schema', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'offline-sweep-invalid-variant-'));
  try {
    const pairsPath = join(directory, 'pairs.json');
    const catalogPath = join(directory, 'catalog.json');
    await writeFile(pairsPath, JSON.stringify([{ model: 'fixture/model', variant: 'high' }]));
    await writeFile(
      catalogPath,
      JSON.stringify({
        data: [
          {
            id: 'fixture/model',
            opencode: { variants: { high: { reasoning: { effort: 'bogus' } } } },
          },
        ],
      })
    );
    await expect(
      runOfflineSweep(
        [
          '--pairs',
          pairsPath,
          '--catalog',
          catalogPath,
          '--skip-agentic',
          '--max-usd',
          '0',
          '--out',
          join(directory, 'sweep.json'),
        ],
        { ...process.env, OPENROUTER_API_KEY: 'fixture-key' }
      )
    ).rejects.toThrow();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('loads live catalogs through the shared platform catalog fetcher', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'offline-sweep-live-catalog-'));
  try {
    const pairsPath = join(directory, 'pairs.json');
    await writeFile(pairsPath, JSON.stringify([{ model: 'fixture/model', variant: null }]));
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify({ data: [{ id: 'fixture/model' }] })));
    try {
      await runOfflineSweep(
        [
          '--pairs',
          pairsPath,
          '--catalog',
          'live',
          '--skip-agentic',
          '--max-usd',
          '0',
          '--out',
          join(directory, 'sweep.json'),
        ],
        { ...process.env, OPENROUTER_API_KEY: 'fixture-key' }
      );
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const [catalogInput] = fetchSpy.mock.calls[0] ?? [];
      expect(catalogInput && requestUrl(catalogInput)).toBe(
        'https://app.kilo.ai/api/openrouter/models'
      );
      expect(fetchSpy.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
    } finally {
      fetchSpy.mockRestore();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('materializes long-context snapshots in agentic sweep requests', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'sweep-long-context-'));
  const benchCase: DeciderCase = {
    id: 'long-agentic-snapshot',
    taskType: 'agentic_execution',
    subtaskType: 'tool_usage',
    systemPrompt: 'Fixture system prompt.',
    userPrompt: 'Answer with the fixture value.',
    longContext: { generator: 'repo-v1', seed: 7, targetTokens: 1000 },
    check: { kind: 'exact', value: '42' },
  };
  sweepCasesOverride.cases = [benchCase];
  try {
    const pair = { model: 'fixture/model', variant: null };
    await writeFile(join(directory, 'pairs.json'), JSON.stringify([pair]));
    await writeFile(
      join(directory, 'catalog.json'),
      JSON.stringify({ data: [{ id: pair.model }] })
    );
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        Response.json({ exitCode: 0, durationMs: 1, stdoutLines: [], stderrTail: '' })
      );
    try {
      await runOfflineSweep(
        [
          '--pairs',
          join(directory, 'pairs.json'),
          '--catalog',
          join(directory, 'catalog.json'),
          '--container-url',
          'https://container.example.test',
          '--reps',
          '1',
          '--max-usd',
          '100',
          '--out',
          join(directory, 'out.json'),
        ],
        {
          ...process.env,
          OPENROUTER_API_KEY: 'fixture-key',
          KILO_TOKEN: 'fixture-token',
          KILO_CLI_API_URL: 'https://api.example.test',
          KILO_BENCHMARK_CONTROL_TOKEN: 'fixture-control-token',
        }
      );
      expect(fetchSpy).toHaveBeenCalledOnce();
      const [, init] = fetchSpy.mock.calls[0];
      if (!init) throw new Error('expected container request options');
      const body = JSON.parse(init.body as string);
      expect(body.prompt).toContain('BEGIN WORKSPACE SNAPSHOT');
      expect(body.prompt).toContain('END WORKSPACE SNAPSHOT');
      expect(body.prompt).toContain('Answer with the fixture value.');
      expect(body.prompt.length).toBeGreaterThan(benchCase.userPrompt.length * 10);
    } finally {
      sweepCasesOverride.cases = null;
      fetchSpy.mockRestore();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
