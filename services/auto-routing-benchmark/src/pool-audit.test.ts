import { describe, expect, it } from 'vitest';
import {
  ACCURACY_WEIGHT,
  LATENCY_TOTAL_WEIGHT,
  LATENCY_WEIGHT,
  type RoutingTable,
} from '@kilocode/auto-routing-contracts';
import {
  REQUIRED_AA_HEADERS,
  auditPlatformPools,
  computeAaSnapshotHash,
  computeArenaSnapshotHash,
  computeRankValueProxy,
  isWithinParetoBand,
  parseAaRows,
  validateAaSnapshot,
  validateArenaSnapshot,
  type ArenaRow,
  type PoolAuditCatalogSchema,
} from './pool-audit';
import type * as z from 'zod';

type Catalog = z.infer<typeof PoolAuditCatalogSchema>;

function makeSnapshot(rows: string[][]) {
  const headers = [...REQUIRED_AA_HEADERS];
  return {
    scrapedAt: '2026-12-19T00:00:00.000Z',
    headers,
    rows,
    sha256: computeAaSnapshotHash(headers, rows),
  };
}

function makeCatalog(): Catalog {
  return {
    data: [
      {
        id: 'expensive/flagship',
        supported_parameters: ['tools'],
        context_length: 1_000_000,
        pricing: { prompt: 15e-6, completion: 75e-6, input_cache_read: 1.5e-6 },
        architecture: { input_modalities: ['text', 'image', 'file'] },
      },
      {
        id: 'balanced/flagship',
        supported_parameters: ['tools'],
        context_length: 1_000_000,
        pricing: { prompt: 3e-6, completion: 15e-6, input_cache_read: 0.3e-6 },
        architecture: { input_modalities: ['text', 'image', 'file'] },
        opencode: { variants: { low: {}, high: {} } },
      },
      {
        id: 'concise/cached-mid',
        supported_parameters: ['tools'],
        context_length: 256_000,
        // Above old $1/M prompt cap, but strong 90% cache discount
        pricing: { prompt: 1.2e-6, completion: 4e-6, input_cache_read: 0.12e-6 },
        architecture: { input_modalities: ['text', 'image', 'file'] },
      },
      {
        id: 'dominated/cheap',
        supported_parameters: ['tools'],
        context_length: 128_000,
        // Higher cost and lower score than ultra/cheap
        pricing: { prompt: 0.9e-6, completion: 3e-6, input_cache_read: 0.9e-6 },
        architecture: { input_modalities: ['text'] },
      },
      {
        id: 'ultra/cheap',
        supported_parameters: ['tools'],
        context_length: 200_000,
        pricing: { prompt: 0.15e-6, completion: 0.6e-6, input_cache_read: 0.03e-6 },
        architecture: { input_modalities: ['text', 'image'] },
      },
      {
        id: 'tiny/context',
        supported_parameters: ['tools'],
        context_length: 16_000,
        pricing: { prompt: 0.1e-6, completion: 0.4e-6, input_cache_read: 0.01e-6 },
      },
      {
        id: 'free/model:free',
        supported_parameters: ['tools'],
        context_length: 200_000,
        pricing: { prompt: 0, completion: 0, input_cache_read: 0 },
      },
    ],
  };
}

describe('pool-audit', () => {
  it('reuses pre-validated snapshots without re-validating raw input', () => {
    const snapshot = makeSnapshot([
      ['Balanced Flagship High', '59', '$7.52', '21.3', '53.46', '1M'],
    ]);
    const parsed = parseAaRows(snapshot);
    const validatedAaSnapshot = validateAaSnapshot(snapshot, 1);
    const arenaRow: ArenaRow = {
      modelName: 'Balanced Flagship High',
      slug: 'balanced-flagship-high',
      eloScore: 1400,
      costPerTaskUsd: 7.52,
      timePerTaskMin: 21.3,
    };
    const arenaBase = {
      scrapedAt: '2026-12-19T00:00:00.000Z',
      source: 'arena-agent' as const,
      overall: [arenaRow],
      coding: [arenaRow],
      multimodal: [arenaRow],
    };
    const validatedArenaSnapshot = validateArenaSnapshot(
      { ...arenaBase, sha256: computeArenaSnapshotHash(arenaBase) },
      1
    );
    const result = auditPlatformPools({
      aaSnapshot: { invalid: true },
      validatedAaSnapshot,
      catalog: makeCatalog(),
      matchedCandidates: [{ kiloId: 'balanced/flagship', aaRow: parsed[0]! }],
      arenaSnapshot: { invalid: true },
      validatedArenaSnapshot,
      matchedArenaCandidates: [],
      efficientTable: null,
      frontierTable: null,
      currentEfficientModels: [],
      currentFrontierModels: [],
      options: { minAaRows: 1, minArenaRows: 1 },
    });

    expect(result.snapshotProvenance.sha256).toBe(validatedAaSnapshot.sha256);
    expect(result.arenaProvenance?.sha256).toBe(validatedArenaSnapshot.sha256);

    expect(() =>
      auditPlatformPools({
        aaSnapshot: { invalid: true },
        catalog: makeCatalog(),
        matchedCandidates: [],
        efficientTable: null,
        frontierTable: null,
        currentEfficientModels: [],
        currentFrontierModels: [],
        options: { minAaRows: 1 },
      })
    ).toThrow();
  });

  it('enforces effective row minimums and raw fallback for pre-validated snapshots', () => {
    const snapshot = makeSnapshot([['Model A', '50', '$2.00', '5.0', '1.2', '200k']]);
    const validatedAaSnapshot = validateAaSnapshot(snapshot, 1);
    const arenaRow: ArenaRow = {
      modelName: 'Model A',
      slug: 'model-a',
      eloScore: 1400,
      costPerTaskUsd: 2,
      timePerTaskMin: 5,
    };
    const arenaBase = {
      scrapedAt: '2026-12-19T00:00:00.000Z',
      source: 'arena-agent' as const,
      overall: [arenaRow],
      coding: [arenaRow],
      multimodal: [arenaRow],
    };
    const arenaSnapshot = { ...arenaBase, sha256: computeArenaSnapshotHash(arenaBase) };
    const validatedArenaSnapshot = validateArenaSnapshot(arenaSnapshot, 1);
    const base = {
      catalog: makeCatalog(),
      matchedCandidates: [],
      efficientTable: null,
      frontierTable: null,
      currentEfficientModels: [],
      currentFrontierModels: [],
    };

    expect(() =>
      auditPlatformPools({
        ...base,
        validatedAaSnapshot,
        options: { minAaRows: 100 },
      })
    ).toThrow(/truncated/i);

    expect(() =>
      auditPlatformPools({
        ...base,
        validatedAaSnapshot,
        validatedArenaSnapshot,
        options: { minAaRows: 1, minArenaRows: 10 },
      })
    ).toThrow(/below minimum/i);

    const result = auditPlatformPools({
      ...base,
      aaSnapshot: snapshot,
      validatedArenaSnapshot: null,
      arenaSnapshot,
      options: { minAaRows: 1, minArenaRows: 1 },
    });
    expect(result.arenaProvenance?.sha256).toBe(computeArenaSnapshotHash(arenaBase));
  });

  it('fails closed when required AA columns are missing or rows are truncated', () => {
    expect(() =>
      validateAaSnapshot({ scrapedAt: '2026-12-19T00:00:00Z', headers: ['Model'], rows: [] }, 1)
    ).toThrow(/missing required columns/i);

    const small = makeSnapshot([['Model A', '50', '$2.00', '5.0', '1.2', '200k']]);
    expect(() => validateAaSnapshot(small, 100)).toThrow(/truncated/i);
  });

  it('is scale-invariant under AA index rescaling and enforces frontier budget + efficient Pareto', () => {
    const baseRows = [
      ['Expensive Flagship Max', '62', '$32.63', '51.4', '263.28', '1M'],
      ['Balanced Flagship High', '59', '$7.52', '21.3', '53.46', '1M'],
      ['Concise Cached Mid', '50', '$2.10', '8.0', '4.0', '256k'],
      ['Dominated Cheap', '32', '$1.50', '10.0', '5.0', '128k'],
      ['Ultra Cheap', '35', '$0.40', '3.0', '1.1', '200k'],
      ['Tiny Context', '40', '$0.30', '2.0', '1.0', '16k'],
      ['Free Model', '45', '$0.00', '2.0', '1.0', '200k'],
    ];

    const run = (scale: number) => {
      const rows = baseRows.map(r => [r[0], String(Number(r[1]) * scale), ...r.slice(2)]);
      const snapshot = makeSnapshot(rows);
      const parsed = parseAaRows(snapshot);
      const ids = [
        'expensive/flagship',
        'balanced/flagship',
        'concise/cached-mid',
        'dominated/cheap',
        'ultra/cheap',
        'tiny/context',
        'free/model:free',
      ];
      return auditPlatformPools({
        aaSnapshot: snapshot,
        catalog: makeCatalog(),
        matchedCandidates: ids.map((kiloId, i) => ({ kiloId, aaRow: parsed[i]! })),
        efficientTable: null,
        frontierTable: null,
        currentEfficientModels: ['dominated/cheap'],
        currentFrontierModels: ['balanced/flagship'],
        options: { minAaRows: 1, frontierMaxCostPerTaskUsd: 15.0 },
      });
    };

    const r1 = run(1);
    const r2 = run(1.5);

    // Frontier excludes $32.63/task model despite top AA score, keeps balanced flagship + Pareto mid
    expect(r1.frontier.selected.map(c => c.kiloId)).toEqual([
      'balanced/flagship',
      'concise/cached-mid',
    ]);
    // Efficient admits concise cached model (> $1/M prompt) and ultra/cheap, prunes dominated/cheap
    // and excludes unbounded top-right Pareto flagships ($32.63/task)
    expect(r1.efficient.selected.map(c => c.kiloId)).toContain('concise/cached-mid');
    expect(r1.efficient.selected.map(c => c.kiloId)).toContain('ultra/cheap');
    expect(r1.efficient.selected.map(c => c.kiloId)).not.toContain('dominated/cheap');
    expect(r1.efficient.selected.map(c => c.kiloId)).not.toContain('expensive/flagship');

    // Excluded gates
    expect(r1.excluded).toEqual(
      expect.arrayContaining([
        { kiloId: 'tiny/context', reason: 'context_too_small' },
        { kiloId: 'free/model:free', reason: 'free_or_unpriced' },
      ])
    );

    // Scale-invariance: rescaling all AA scores by 1.5x produces identical pool membership
    expect(r2.efficient.selected.map(c => c.kiloId)).toEqual(
      r1.efficient.selected.map(c => c.kiloId)
    );
    expect(r2.frontier.selected.map(c => c.kiloId)).toEqual(
      r1.frontier.selected.map(c => c.kiloId)
    );
  });

  it('flags zero-route incumbents from live routing table', () => {
    const rows = [['Balanced Flagship High', '59', '$7.52', '21.3', '53.46', '1M']];
    const snapshot = makeSnapshot(rows);
    const parsed = parseAaRows(snapshot);
    const table = {
      version: 'v1',
      generatedAt: '2026-12-19T00:00:00Z',
      minAccuracy: 0.7,
      switchCostFactor: 3,
      bestAccuracySwitchThreshold: 0.05,
      source: 'benchmark',
      routes: {
        'implementation/code_generation': [
          {
            model: 'balanced/flagship',
            accuracy: 0.9,
            avgCostUsd: 0.01,
            meetsThreshold: true,
          },
        ],
      },
    } as unknown as RoutingTable;

    const result = auditPlatformPools({
      aaSnapshot: snapshot,
      catalog: makeCatalog(),
      matchedCandidates: [{ kiloId: 'balanced/flagship', aaRow: parsed[0]! }],
      efficientTable: null,
      frontierTable: table,
      currentEfficientModels: [],
      currentFrontierModels: ['balanced/flagship', 'unused/incumbent'],
      options: { minAaRows: 1 },
    });

    expect(result.frontier.incumbentUsage).toEqual([
      { model: 'balanced/flagship', winsCount: 1, top3Count: 1, zeroRouteCandidate: false },
      { model: 'unused/incumbent', winsCount: 0, top3Count: 0, zeroRouteCandidate: true },
    ]);
  });

  it('parses AA rows by validated header index even when columns are reordered', () => {
    const reorderedHeaders = [
      'Rank',
      'Model',
      'Context Window',
      'First Answer Token (s)',
      'Cost per Task USD',
      'Time per Task Minutes',
      'Artificial Analysis Intelligence Index',
    ];
    const rows = [['1', 'Balanced Flagship High', '1M', '53.46', '$7.52', '21.3', '59']];
    const parsed = parseAaRows({
      scrapedAt: '2026-12-19T00:00:00.000Z',
      headers: reorderedHeaders,
      rows,
    });
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toMatchObject({
      modelName: 'Balanced Flagship High',
      aaScore: 59,
      costPerTaskUsd: 7.52,
      timePerTaskMin: 21.3,
      ttftSec: 53.46,
      contextWindowTokens: 1_000_000,
    });
  });

  it('enforces frontierBudgetMultiplier against live frontier reference cost', () => {
    const rows = [
      ['Balanced Flagship High', '59', '$7.52', '21.3', '53.46', '1M'],
      ['Concise Cached Mid', '50', '$2.10', '8.0', '4.0', '256k'],
    ];
    const snapshot = makeSnapshot(rows);
    const parsed = parseAaRows(snapshot);
    const table = {
      version: 'v1',
      generatedAt: '2026-12-19T00:00:00Z',
      minAccuracy: 0.7,
      switchCostFactor: 3,
      bestAccuracySwitchThreshold: 0.05,
      source: 'benchmark',
      routes: {
        'implementation/code_generation': [
          {
            model: 'concise/cached-mid',
            accuracy: 0.9,
            avgCostUsd: 0.02,
            estimatedRequestCostUsd: 0.02,
            meetsThreshold: true,
          },
        ],
      },
    } as unknown as RoutingTable;

    const runWithMultiplier = (frontierBudgetMultiplier: number) =>
      auditPlatformPools({
        aaSnapshot: snapshot,
        catalog: makeCatalog(),
        matchedCandidates: [
          { kiloId: 'balanced/flagship', aaRow: parsed[0]! },
          { kiloId: 'concise/cached-mid', aaRow: parsed[1]! },
        ],
        efficientTable: null,
        frontierTable: table,
        currentEfficientModels: [],
        currentFrontierModels: [],
        // balanced/flagship prod cost is ~$0.048: excluded at 2.0x ($0.04), included at 3.0x ($0.06)
        options: { minAaRows: 1, frontierBudgetMultiplier },
      });

    const tight = runWithMultiplier(2.0);
    expect(tight.frontier.effectiveProdCostCapUsd).toBeCloseTo(0.04);
    expect(tight.frontier.selected.map(c => c.kiloId)).toEqual(['concise/cached-mid']);

    const defaultCap = runWithMultiplier(3.0);
    expect(defaultCap.frontier.effectiveProdCostCapUsd).toBeCloseTo(0.06);
    expect(defaultCap.frontier.selected.map(c => c.kiloId)).toEqual([
      'balanced/flagship',
      'concise/cached-mid',
    ]);
  });

  it('resolves aliased incumbents, deduplicates top3Count per route, and rejects negative metrics', () => {
    const catalog: Catalog = {
      data: [
        ...makeCatalog().data,
        {
          id: '~balanced/flagship-latest',
          alias_target: 'balanced/flagship',
        },
      ],
    };
    const rows = [
      ['Balanced Flagship High', '59', '$7.52', '21.3', '53.46', '1M'],
      ['Bad Negative Row', '-5', '$1.00', '1.0', '1.0', '1M'],
    ];
    const snapshot = makeSnapshot(rows);
    const parsed = parseAaRows(snapshot);
    expect(parsed).toHaveLength(1);

    const table = {
      version: 'v1',
      generatedAt: '2026-12-19T00:00:00Z',
      minAccuracy: 0.7,
      switchCostFactor: 3,
      bestAccuracySwitchThreshold: 0.05,
      source: 'benchmark',
      routes: {
        'implementation/code_generation': [
          {
            model: 'balanced/flagship',
            variant: 'high',
            accuracy: 0.9,
            avgCostUsd: 0.01,
            meetsThreshold: true,
          },
          {
            model: 'balanced/flagship',
            variant: 'low',
            accuracy: 0.85,
            avgCostUsd: 0.008,
            meetsThreshold: true,
          },
        ],
      },
    } as unknown as RoutingTable;

    const result = auditPlatformPools({
      aaSnapshot: snapshot,
      catalog,
      matchedCandidates: [{ kiloId: '~balanced/flagship-latest', aaRow: parsed[0]! }],
      efficientTable: null,
      frontierTable: table,
      currentEfficientModels: [],
      currentFrontierModels: ['~balanced/flagship-latest'],
      options: { minAaRows: 1 },
    });

    expect(result.frontier.incumbentUsage).toEqual([
      {
        model: '~balanced/flagship-latest',
        winsCount: 1,
        top3Count: 1,
        zeroRouteCandidate: false,
      },
    ]);
  });

  it('preserves epsilon-Pareto tolerance while rejecting equal-cost dominance at epsilon=1', () => {
    const items = [
      { score: 51, cost: 1.0 },
      { score: 50, cost: 1.1 },
      { score: 50, cost: 1.0 },
    ];
    // At epsilon=1.25, 50/$1.10 stays within 1.25x of 51/$1.00 (1.0 * 1.25 = 1.25 > 1.10)
    expect(
      isWithinParetoBand(
        items[1]!,
        items,
        x => x.score,
        x => x.cost,
        1.25
      )
    ).toBe(true);
    // At epsilon=1.0, equal-cost lower-score 50/$1.00 is strictly dominated by 51/$1.00
    expect(
      isWithinParetoBand(
        items[2]!,
        items,
        x => x.score,
        x => x.cost,
        1.0
      )
    ).toBe(false);
  });

  it('validates Arena snapshots fail-closed and unions AA + Arena Pareto sets with Elo shift invariance', () => {
    const makeArenaSnap = (eloOffset: number) => {
      const overall: ArenaRow[] = [
        {
          // Cheaper on Overall ($11.01) but $22.70 on Coding — must NOT board-shop past the $15 cap
          modelName: 'Expensive Flagship (Max)',
          slug: 'expensive-flagship-max',
          eloScore: 1448 + eloOffset,
          costPerTaskUsd: 11.01,
          timePerTaskMin: 25.0,
        },
        {
          modelName: 'Balanced Flagship (Max)',
          slug: 'balanced-flagship-max',
          eloScore: 1428 + eloOffset,
          costPerTaskUsd: 8.23,
          timePerTaskMin: 20.7,
        },
        {
          modelName: 'Balanced Flagship (Medium)',
          slug: 'balanced-flagship-medium',
          eloScore: 1367 + eloOffset,
          costPerTaskUsd: 1.59,
          timePerTaskMin: 4.1,
        },
        {
          modelName: 'Arena Only Specialist (High)',
          slug: 'arena-only-high',
          eloScore: 1320 + eloOffset,
          costPerTaskUsd: 1.4,
          timePerTaskMin: null,
        },
        {
          modelName: 'Ultra Cheap (Max)',
          slug: 'ultra-cheap-max',
          eloScore: 1113 + eloOffset,
          costPerTaskUsd: 0.04,
          timePerTaskMin: 1.0,
        },
      ];
      const coding: ArenaRow[] = overall.map(r =>
        r.slug === 'expensive-flagship-max'
          ? { ...r, eloScore: 1492 + eloOffset, costPerTaskUsd: 22.7, timePerTaskMin: 46.9 }
          : r
      );
      const multimodal = [overall[0]!, overall[1]!, overall[2]!];
      return {
        scrapedAt: '2026-12-19T00:00:00.000Z',
        source: 'arena-agent' as const,
        overall,
        coding,
        multimodal,
        sha256: computeArenaSnapshotHash({ overall, coding, multimodal }),
      };
    };

    const arena1 = makeArenaSnap(0);
    // Fail-closed on sha256 mismatch, truncated boards, and duplicate slugs; key-order invariant
    expect(() => validateArenaSnapshot({ ...arena1, sha256: 'bad' }, 1)).toThrow(/sha256 mismatch/);
    expect(() => validateArenaSnapshot(arena1, 10)).toThrow(/below minimum/);
    expect(() =>
      validateArenaSnapshot({ ...arena1, overall: [arena1.overall[0]!, arena1.overall[0]!] }, 1)
    ).toThrow(/duplicate slug/);
    const reorderedOverall = arena1.overall.map(r => ({
      timePerTaskMin: r.timePerTaskMin,
      slug: r.slug,
      costPerTaskUsd: r.costPerTaskUsd,
      modelName: r.modelName,
      eloScore: r.eloScore,
    }));
    expect(
      computeArenaSnapshotHash({
        overall: reorderedOverall,
        coding: arena1.coding,
        multimodal: arena1.multimodal,
      })
    ).toBe(arena1.sha256);

    const aaRows = [
      ['Expensive Flagship Max', '62', '$32.63', '51.4', '263.28', '1M'],
      ['Balanced Flagship Max', '59', '$8.06', '21.3', '53.46', '1M'],
      ['Ultra Cheap Max', '37', '$0.09', '1.9', '2.44', '256k'],
    ];
    const aaSnap = makeSnapshot(aaRows);
    const parsedAa = parseAaRows(aaSnap);
    const matchedAa = [
      { kiloId: 'expensive/flagship', aaRow: parsedAa[0]! },
      { kiloId: 'balanced/flagship', aaRow: parsedAa[1]! },
      { kiloId: 'ultra/cheap', aaRow: parsedAa[2]! },
    ];

    const runWithOffset = (offset: number, arenaMultimodalTopN = 15) => {
      const snap = makeArenaSnap(offset);
      const matchedArena = (['overall', 'coding', 'multimodal'] as const).flatMap(board =>
        snap[board].map(arenaRow => ({
          kiloId: arenaRow.slug.startsWith('expensive')
            ? 'expensive/flagship'
            : arenaRow.slug.startsWith('balanced')
              ? 'balanced/flagship'
              : arenaRow.slug.startsWith('arena-only')
                ? 'concise/cached-mid'
                : 'ultra/cheap',
          board,
          arenaRow,
        }))
      );
      return auditPlatformPools({
        aaSnapshot: aaSnap,
        arenaSnapshot: snap,
        catalog: makeCatalog(),
        matchedCandidates: matchedAa,
        matchedArenaCandidates: matchedArena,
        efficientTable: null,
        frontierTable: null,
        currentEfficientModels: [],
        currentFrontierModels: [],
        options: { minAaRows: 1, minArenaRows: 1, arenaMultimodalTopN },
      });
    };

    const r1 = runWithOffset(0);
    const r2 = runWithOffset(200);

    // Balanced Flagship was excluded from AA efficient ($8.06/task), but Arena Medium ($1.59/task) admits it with Arena cost!
    const effBalanced = r1.efficient.selected.find(c => c.kiloId === 'balanced/flagship');
    expect(effBalanced).toBeDefined();
    expect(effBalanced?.admittedBy).toContain('arena-coding');
    expect(effBalanced?.costPerTaskUsd).toBe(1.59);
    // Arena-only model (concise/cached-mid, absent from matchedAa, null time) is admitted to both pools!
    expect(r1.efficient.selected.map(c => c.kiloId)).toContain('concise/cached-mid');
    expect(r1.frontier.selected.map(c => c.kiloId)).toContain('concise/cached-mid');
    // Expensive Flagship ($11.01 on Overall, $22.70 on Coding) remains excluded from BOTH pools (no board-shopping)
    expect(r1.efficient.selected.map(c => c.kiloId)).not.toContain('expensive/flagship');
    expect(r1.frontier.selected.map(c => c.kiloId)).not.toContain('expensive/flagship');
    // Multimodal top-N quality check passes at top-15 and warns at top-1 (rank-1 expensive/flagship is excluded)
    expect(r1.efficient.capabilityCoverage.arenaTopMultimodal).toBe(true);
    expect(r1.frontier.capabilityCoverage.arenaTopMultimodal).toBe(true);
    const strictMm = runWithOffset(0, 1);
    expect(strictMm.efficient.capabilityCoverage.arenaTopMultimodal).toBe(false);
    expect(strictMm.efficient.warnings).toContain(
      'efficient pool has no top-ranked Arena Multimodal Index model'
    );
    // Elo shift invariance (+200 Elo across all rows produces identical pools AND identical sort order, including Arena-only!)
    expect(r2.efficient.selected.map(c => c.kiloId)).toEqual(
      r1.efficient.selected.map(c => c.kiloId)
    );
    expect(r2.frontier.selected.map(c => c.kiloId)).toEqual(
      r1.frontier.selected.map(c => c.kiloId)
    );
  });

  it('excludes catalog entries without tool or text-output support', () => {
    const snapshot = makeSnapshot([['Candidate', '50', '$2.00', '5.0', '1.2', '200k']]);
    const aaRow = parseAaRows(snapshot)[0]!;
    const catalog: Catalog = {
      data: [
        {
          id: 'cap/legacy',
          pricing: { prompt: 0.000001, completion: 0.000002 },
        },
        {
          id: 'cap/text-image',
          supported_parameters: ['tools'],
          pricing: { prompt: 0.000001, completion: 0.000002 },
          architecture: { output_modalities: ['text', 'image'] },
        },
        {
          id: 'cap/no-tools',
          supported_parameters: ['temperature'],
          pricing: { prompt: 0.000001, completion: 0.000002 },
        },
        {
          id: 'cap/empty-tools',
          supported_parameters: [],
          pricing: { prompt: 0.000001, completion: 0.000002 },
        },
        {
          id: 'cap/image',
          supported_parameters: ['tools'],
          pricing: { prompt: 0.000001, completion: 0.000002 },
          architecture: { output_modalities: ['image'] },
        },
        {
          id: 'cap/audio',
          supported_parameters: ['tools'],
          pricing: { prompt: 0.000001, completion: 0.000002 },
          architecture: { output_modalities: ['audio'] },
        },
      ],
    };
    const result = auditPlatformPools({
      aaSnapshot: snapshot,
      catalog,
      matchedCandidates: catalog.data.map(model => ({ kiloId: model.id, aaRow })),
      efficientTable: null,
      frontierTable: null,
      currentEfficientModels: [],
      currentFrontierModels: [],
      options: { minAaRows: 1 },
    });
    expect(result.excluded).toEqual(
      expect.arrayContaining([
        { kiloId: 'cap/no-tools', reason: 'no_tool_support' },
        { kiloId: 'cap/empty-tools', reason: 'no_tool_support' },
        { kiloId: 'cap/image', reason: 'no_text_output' },
        { kiloId: 'cap/audio', reason: 'no_text_output' },
      ])
    );
    const exclusions = result.excluded.map(entry => entry.kiloId);
    expect(exclusions).not.toContain('cap/legacy');
    expect(exclusions).not.toContain('cap/text-image');
  });

  it('scores the ranking proxy from the canonical routing policy weights', () => {
    const params = {
      prodWeightedCostUsd: 2.5,
      ttftSec: 0.2,
      timePerTaskMin: 1,
      aaScore: 60,
      topScore: 100,
    };
    const accuracy = Math.max(0.01, Math.min(1, params.aaScore / params.topScore));
    const totalSec = Math.max(0.1, params.timePerTaskMin * 60);
    const effectiveLatencySec = Math.max(0.1, params.ttftSec + LATENCY_TOTAL_WEIGHT * totalSec);
    const expected =
      (params.prodWeightedCostUsd * effectiveLatencySec ** LATENCY_WEIGHT) /
      accuracy ** ACCURACY_WEIGHT;
    expect(computeRankValueProxy(params)).toBe(expected);
  });
});
