import { createHash } from 'node:crypto';
import * as z from 'zod';
import {
  ACCURACY_WEIGHT,
  LATENCY_TOTAL_WEIGHT,
  LATENCY_WEIGHT,
  getReasoningVariantKeys,
  type CandidatePricing,
  type ProductionTokenProfile,
  type RoutingTable,
} from '@kilocode/auto-routing-contracts';
import {
  BenchmarkModelCatalogSchema,
  MIN_BENCHMARK_INPUT_TOKENS,
  catalogModelInputRoom,
  catalogModelSupportsTools,
  type CatalogModel,
} from './platform-models';

export const REQUIRED_AA_HEADERS = [
  'Model',
  'Artificial Analysis Intelligence Index',
  'Cost per Task USD',
  'Time per Task Minutes',
  'First Answer Token (s)',
  'Context Window',
] as const;

export const AaSnapshotSchema = z.object({
  scrapedAt: z.string().min(1),
  headers: z.array(z.string()),
  rows: z.array(z.array(z.string())),
  sha256: z.string().min(1).optional(),
});
export type AaSnapshot = z.infer<typeof AaSnapshotSchema>;

export const ArenaRowSchema = z.object({
  modelName: z.string().min(1),
  slug: z.string().min(1),
  eloScore: z.number().finite().positive(),
  costPerTaskUsd: z.number().finite().nonnegative(),
  timePerTaskMin: z.number().finite().nonnegative().nullable(),
});
export type ArenaRow = z.infer<typeof ArenaRowSchema>;

export const ArenaSnapshotSchema = z.object({
  scrapedAt: z.string().min(1),
  source: z.literal('arena-agent'),
  overall: z.array(ArenaRowSchema),
  coding: z.array(ArenaRowSchema),
  multimodal: z.array(ArenaRowSchema),
  sha256: z.string().min(1).optional(),
});
export type ArenaSnapshot = z.infer<typeof ArenaSnapshotSchema>;

export type AdmissionSource = 'aa' | 'arena-overall' | 'arena-coding';

export type ValidatedAaSnapshot = { snapshot: AaSnapshot; sha256: string };

export type ValidatedArenaSnapshot = { snapshot: ArenaSnapshot; sha256: string };

export type MatchedArenaCandidateInput = {
  kiloId: string;
  board: 'overall' | 'coding' | 'multimodal';
  arenaRow: ArenaRow;
};

export type ParsedAaRow = {
  modelName: string;
  baseModelKey: string;
  aaScore: number;
  costPerTaskUsd: number;
  timePerTaskMin: number;
  ttftSec: number;
  contextWindowTokens: number | null;
};

export type PoolAuditCatalogModel = CatalogModel & {
  architecture?: {
    input_modalities?: string[];
    output_modalities?: string[];
  };
};

export const PoolAuditCatalogSchema = z.object({
  data: z.array(
    BenchmarkModelCatalogSchema.shape.data.element.extend({
      architecture: z
        .object({
          input_modalities: z.array(z.string()).optional(),
          output_modalities: z.array(z.string()).optional(),
        })
        .optional(),
    })
  ),
});

export type PoolCandidateReport = {
  kiloId: string;
  resolvedTarget: string;
  aaModelName: string;
  aaScore: number;
  costPerTaskUsd: number;
  ttftSec: number;
  timePerTaskMin: number;
  prodWeightedCostUsd: number;
  rankValueProxy: number;
  variantCount: number;
  contextLength: number | null;
  supportsImage: boolean;
  supportsFile: boolean;
  paretoOptimal: boolean;
  admittedBy: AdmissionSource[];
  arenaBestRow?: {
    board: 'overall' | 'coding';
    modelName: string;
    eloScore: number;
    costPerTaskUsd: number;
    timePerTaskMin: number | null;
  };
  reasons: string[];
};

export type IncumbentUsage = {
  model: string;
  winsCount: number;
  top3Count: number;
  zeroRouteCandidate: boolean;
};

export type CapabilityCoverage = {
  image: boolean;
  file: boolean;
  longContext200k: boolean;
  arenaTopMultimodal?: boolean;
};

export type PoolAuditResult = {
  snapshotProvenance: {
    scrapedAt: string;
    rowCount: number;
    sha256: string;
    topPaidAaScore: number;
  };
  arenaProvenance: {
    scrapedAt: string;
    sha256: string;
    overallCount: number;
    codingCount: number;
    multimodalCount: number;
    topOverallElo: number;
    topCodingElo: number;
  } | null;
  efficient: {
    selected: PoolCandidateReport[];
    capabilityCoverage: CapabilityCoverage;
    incumbentUsage: IncumbentUsage[];
    warnings: string[];
  };
  frontier: {
    selected: PoolCandidateReport[];
    budgetCapPerTaskUsd: number;
    effectiveProdCostCapUsd: number | null;
    capabilityCoverage: CapabilityCoverage;
    incumbentUsage: IncumbentUsage[];
    warnings: string[];
  };
  excluded: Array<{
    kiloId: string;
    reason: string;
  }>;
};

export type PoolAuditOptions = {
  /** Minimum AA rows required to guard against truncated DOM scrapes (default 100). */
  minAaRows?: number;
  /** Frontier-relative floor for efficient pool as a fraction of topPaidAaScore (default 0.45). */
  efficientMinScoreRatio?: number;
  /** Frontier-relative floor for frontier pool as a fraction of topPaidAaScore (default 0.72). */
  frontierMinScoreRatio?: number;
  /** Frontier flagship band as a fraction of topPaidAaScore (default 0.88). */
  frontierFlagshipRatio?: number;
  /** Epsilon multiplier for efficient Pareto band (default 1.25). */
  efficientParetoEpsilon?: number;
  /** Max AA cost per task USD for efficient pool to prevent unbounded top-right Pareto flagships (default 5.0). */
  efficientMaxCostPerTaskUsd?: number;
  /** Explicit max AA cost per task USD for frontier budget envelope (default 15.0). */
  frontierMaxCostPerTaskUsd?: number;
  /** Max multiplier over live frontier reference request cost (default 3.0). */
  frontierBudgetMultiplier?: number;
  /** Minimum rows per Arena board to guard against truncated scrapes (default 10). */
  minArenaRows?: number;
  /** Max Elo gap below top Arena score for efficient pool eligibility (default 450). */
  arenaEfficientMinEloGap?: number;
  /** Max Arena $/task for efficient pool (default 2.0). */
  arenaEfficientMaxCostPerTaskUsd?: number;
  /** Max Elo gap below top Arena score for frontier pool eligibility (default 220). */
  arenaFrontierMinEloGap?: number;
  /** Max Elo gap below top Arena score for frontier flagship band (default 170). */
  arenaFrontierFlagshipEloGap?: number;
  /** Max Arena $/task for frontier budget envelope (default 15.0). */
  arenaFrontierMaxCostPerTaskUsd?: number;
  /** Top-N Arena Multimodal models required for pool multimodal quality check (default 15). */
  arenaMultimodalTopN?: number;
};

function canonicalArenaRow(row: ArenaRow) {
  return {
    costPerTaskUsd: row.costPerTaskUsd,
    eloScore: row.eloScore,
    modelName: row.modelName,
    slug: row.slug,
    timePerTaskMin: row.timePerTaskMin,
  };
}

export function computeArenaSnapshotHash(
  boards: Pick<ArenaSnapshot, 'overall' | 'coding' | 'multimodal'>
): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        overall: boards.overall.map(canonicalArenaRow),
        coding: boards.coding.map(canonicalArenaRow),
        multimodal: boards.multimodal.map(canonicalArenaRow),
      })
    )
    .digest('hex');
}

function assertArenaRowMinimums(snapshot: ArenaSnapshot, minArenaRows: number): void {
  for (const [board, rows] of [
    ['overall', snapshot.overall],
    ['coding', snapshot.coding],
    ['multimodal', snapshot.multimodal],
  ] as const) {
    if (rows.length < minArenaRows) {
      throw new Error(
        `Arena snapshot board '${board}' has ${rows.length} rows, below minimum ${minArenaRows} (possible truncated scrape)`
      );
    }
  }
}

function assertAaRowMinimum(snapshot: AaSnapshot, minRows: number): void {
  if (snapshot.rows.length < minRows) {
    throw new Error(
      `AA snapshot truncated: expected at least ${minRows} rows, got ${snapshot.rows.length}`
    );
  }
}

export function validateArenaSnapshot(raw: unknown, minArenaRows = 10): ValidatedArenaSnapshot {
  const parsed = ArenaSnapshotSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`Invalid Arena snapshot schema: ${parsed.error.message}`);
  }
  const snapshot = parsed.data;
  assertArenaRowMinimums(snapshot, minArenaRows);
  for (const [board, rows] of [
    ['overall', snapshot.overall],
    ['coding', snapshot.coding],
    ['multimodal', snapshot.multimodal],
  ] as const) {
    const seenSlugs = new Set<string>();
    for (const row of rows) {
      if (seenSlugs.has(row.slug)) {
        throw new Error(`Arena snapshot board '${board}' has duplicate slug: ${row.slug}`);
      }
      seenSlugs.add(row.slug);
    }
  }
  const sha256 = computeArenaSnapshotHash(snapshot);
  if (snapshot.sha256 && snapshot.sha256 !== sha256) {
    throw new Error(
      `Arena snapshot sha256 mismatch: expected ${snapshot.sha256}, computed ${sha256}`
    );
  }
  return { snapshot, sha256 };
}

export function computeAaSnapshotHash(
  headers: readonly string[],
  rows: readonly (readonly string[])[]
): string {
  return createHash('sha256').update(JSON.stringify({ headers, rows })).digest('hex');
}

export function validateAaSnapshot(raw: unknown, minRows = 100): ValidatedAaSnapshot {
  const snapshot = AaSnapshotSchema.parse(raw);
  const missingHeaders = REQUIRED_AA_HEADERS.filter(h => !snapshot.headers.includes(h));
  if (missingHeaders.length > 0) {
    throw new Error(
      `AA snapshot schema mismatch: missing required columns: ${missingHeaders.join(', ')}`
    );
  }
  assertAaRowMinimum(snapshot, minRows);
  const sha256 = computeAaSnapshotHash(snapshot.headers, snapshot.rows);
  if (snapshot.sha256 && snapshot.sha256 !== sha256) {
    throw new Error(`AA snapshot hash mismatch: expected ${snapshot.sha256}, computed ${sha256}`);
  }
  return { snapshot, sha256 };
}

function parseNumber(raw: string): number | null {
  const cleaned = raw.replace(/[$,%\s,]/g, '');
  if (!cleaned || cleaned === '-' || cleaned === 'N/A') return null;
  const n = Number(cleaned);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function parseContextTokens(raw: string): number | null {
  const m = raw.trim().match(/^(\d+(?:\.\d+)?)\s*([kKmM])$/);
  if (!m) return parseNumber(raw);
  const value = Number(m[1]);
  const unit = m[2]?.toLowerCase();
  if (!Number.isFinite(value)) return null;
  return unit === 'm' ? Math.round(value * 1_000_000) : Math.round(value * 1_000);
}

const EFFORT_SUFFIX_RE =
  /\b(?:max|xhigh|high|medium|low|minimal|none|reasoning|non-reasoning|adaptive|default fallback)\b/gi;

export function normalizeBaseModelKey(name: string): string {
  return name
    .replace(/,.*$/, '')
    .replace(/\([^)]*\)/g, ' ')
    .replace(EFFORT_SUFFIX_RE, ' ')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function resolveAaColumnIndices(
  headers: readonly string[],
  rowWidth: number
): {
  model: number;
  score: number;
  costPerTask: number;
  timePerTask: number;
  ttft: number;
  contextWindow: number;
  minLength: number;
} {
  // AA's table has a two-row thead (group headers + leaf headers), so headers.length
  // can exceed rowWidth; the trailing rowWidth headers align 1:1 with row cells.
  const leafHeaders =
    rowWidth > 0 && headers.length > rowWidth ? headers.slice(headers.length - rowWidth) : headers;
  const idx = (name: (typeof REQUIRED_AA_HEADERS)[number]) => {
    const i = leafHeaders.indexOf(name);
    if (i < 0) throw new Error(`AA snapshot missing required leaf column: ${name}`);
    return i;
  };
  const model = idx('Model');
  const score = idx('Artificial Analysis Intelligence Index');
  const costPerTask = idx('Cost per Task USD');
  const timePerTask = idx('Time per Task Minutes');
  const ttft = idx('First Answer Token (s)');
  const contextWindow = idx('Context Window');
  const minLength = Math.max(model, score, costPerTask, timePerTask, ttft, contextWindow) + 1;
  return { model, score, costPerTask, timePerTask, ttft, contextWindow, minLength };
}

function modalRowWidth(rows: readonly (readonly string[])[]): number {
  const counts = new Map<number, number>();
  for (const r of rows) {
    if (r.length < REQUIRED_AA_HEADERS.length) continue;
    counts.set(r.length, (counts.get(r.length) ?? 0) + 1);
  }
  let bestWidth = rows[0]?.length ?? 0;
  let bestCount = -1;
  for (const [width, count] of counts) {
    if (count > bestCount || (count === bestCount && width > bestWidth)) {
      bestWidth = width;
      bestCount = count;
    }
  }
  return bestWidth;
}

export function parseAaRows(snapshot: AaSnapshot): ParsedAaRow[] {
  const rowWidth = modalRowWidth(snapshot.rows);
  const cols = resolveAaColumnIndices(snapshot.headers, rowWidth);
  const parsed: ParsedAaRow[] = [];
  for (const cells of snapshot.rows) {
    if (cells.length < cols.minLength) continue;
    const modelName = cells[cols.model]?.trim() ?? '';
    const aaScore = parseNumber(cells[cols.score] ?? '');
    const costPerTaskUsd = parseNumber(cells[cols.costPerTask] ?? '');
    const timePerTaskMin = parseNumber(cells[cols.timePerTask] ?? '');
    const ttftSec = parseNumber(cells[cols.ttft] ?? '');
    const contextWindowTokens = parseContextTokens(cells[cols.contextWindow] ?? '');
    if (
      !modelName ||
      aaScore === null ||
      costPerTaskUsd === null ||
      timePerTaskMin === null ||
      ttftSec === null
    ) {
      continue;
    }
    parsed.push({
      modelName,
      baseModelKey: normalizeBaseModelKey(modelName),
      aaScore,
      costPerTaskUsd,
      timePerTaskMin,
      ttftSec,
      contextWindowTokens,
    });
  }
  if (snapshot.rows.length > 0 && parsed.length === 0) {
    throw new Error(`AA snapshot parsed 0 valid rows from ${snapshot.rows.length} input rows`);
  }
  return parsed;
}

const DEFAULT_OUTPUT_TOKENS = 1_500;
const DEFAULT_TOKEN_PROFILE: ProductionTokenProfile = {
  uncachedInputTokens: 6_000,
  cachedInputTokens: 24_000,
};

export function computeProdWeightedCostUsd(
  pricing: CandidatePricing,
  profile: ProductionTokenProfile | null,
  outputTokens = DEFAULT_OUTPUT_TOKENS
): number {
  const p = profile ?? DEFAULT_TOKEN_PROFILE;
  const cacheRate = pricing.cacheReadUsdPerToken ?? pricing.promptUsdPerToken;
  return (
    p.uncachedInputTokens * pricing.promptUsdPerToken +
    p.cachedInputTokens * cacheRate +
    outputTokens * pricing.completionUsdPerToken
  );
}

/**
 * Proxy for `rankValue` (`(cost * effectiveLatency^1.5) / accuracy^15`) using AA
 * TTFT, total task time, and AA intelligence score normalized to [0, 1].
 */
export function computeRankValueProxy(params: {
  prodWeightedCostUsd: number;
  ttftSec: number;
  timePerTaskMin: number;
  aaScore: number;
  topScore: number;
}): number {
  const ratio = params.topScore > 0 ? params.aaScore / params.topScore : 0.01;
  const accuracy = Math.max(0.01, Math.min(1, ratio));
  const totalSec = Math.max(0.1, params.timePerTaskMin * 60);
  const effectiveLatencySec = Math.max(0.1, params.ttftSec + LATENCY_TOTAL_WEIGHT * totalSec);
  return (
    (params.prodWeightedCostUsd * effectiveLatencySec ** LATENCY_WEIGHT) /
    accuracy ** ACCURACY_WEIGHT
  );
}

export function isWithinParetoBand<T>(
  candidate: T,
  all: readonly T[],
  scoreOf: (item: T) => number,
  costOf: (item: T) => number,
  epsilon = 1.0
): boolean {
  const cScore = scoreOf(candidate);
  const cCost = costOf(candidate);
  for (const other of all) {
    if (other === candidate) continue;
    const oScore = scoreOf(other);
    const oCost = costOf(other);
    if (
      (oScore > cScore && oCost * epsilon <= cCost) ||
      (oScore >= cScore && oCost * epsilon < cCost)
    ) {
      return false;
    }
  }
  return true;
}

export function computeIncumbentUsage(
  currentModels: readonly string[],
  table: RoutingTable | null,
  aliasTargets?: ReadonlyMap<string, string>
): IncumbentUsage[] {
  const wins = new Map<string, number>();
  const top3 = new Map<string, number>();
  if (table) {
    for (const candidates of Object.values(table.routes)) {
      const winner = candidates[0]?.model;
      if (winner) wins.set(winner, (wins.get(winner) ?? 0) + 1);
      for (const modelId of new Set(candidates.slice(0, 3).map(c => c.model))) {
        top3.set(modelId, (top3.get(modelId) ?? 0) + 1);
      }
    }
  }
  return currentModels.map(model => {
    const resolved = aliasTargets?.get(model) ?? model;
    const winsCount = wins.get(model) ?? wins.get(resolved) ?? 0;
    const top3Count = top3.get(model) ?? top3.get(resolved) ?? 0;
    return {
      model,
      winsCount,
      top3Count,
      zeroRouteCandidate: table !== null && winsCount === 0 && top3Count === 0,
    };
  });
}

function checkCapabilityCoverage(
  selected: readonly PoolCandidateReport[],
  topArenaMultimodalTargets: ReadonlySet<string> | null
): CapabilityCoverage {
  const base: CapabilityCoverage = {
    image: selected.some(c => c.supportsImage),
    file: selected.some(c => c.supportsFile),
    longContext200k: selected.some(c => (c.contextLength ?? 0) >= 200_000),
  };
  if (topArenaMultimodalTargets !== null) {
    base.arenaTopMultimodal = selected.some(
      c =>
        topArenaMultimodalTargets.has(c.kiloId) || topArenaMultimodalTargets.has(c.resolvedTarget)
    );
  }
  return base;
}

function coverageWarnings(router: 'efficient' | 'frontier', cov: CapabilityCoverage): string[] {
  const warnings: string[] = [];
  if (!cov.image) warnings.push(`${router} pool has no image-capable model`);
  if (!cov.file) warnings.push(`${router} pool has no file-capable model`);
  if (!cov.longContext200k) warnings.push(`${router} pool has no >=200k context model`);
  if (cov.arenaTopMultimodal === false) {
    warnings.push(`${router} pool has no top-ranked Arena Multimodal Index model`);
  }
  return warnings;
}

export type MatchedCandidateInput = {
  kiloId: string;
  aaRow: ParsedAaRow;
};

export function auditPlatformPools(params: {
  aaSnapshot?: unknown;
  validatedAaSnapshot?: ValidatedAaSnapshot;
  catalog: z.infer<typeof PoolAuditCatalogSchema>;
  matchedCandidates: readonly MatchedCandidateInput[];
  arenaSnapshot?: unknown;
  validatedArenaSnapshot?: ValidatedArenaSnapshot | null;
  matchedArenaCandidates?: readonly MatchedArenaCandidateInput[];
  efficientTable: RoutingTable | null;
  frontierTable: RoutingTable | null;
  currentEfficientModels: readonly string[];
  currentFrontierModels: readonly string[];
  options?: PoolAuditOptions;
}): PoolAuditResult {
  const opts = params.options ?? {};
  const minAaRows = opts.minAaRows ?? 100;
  const efficientMinScoreRatio = opts.efficientMinScoreRatio ?? 0.45;
  const frontierMinScoreRatio = opts.frontierMinScoreRatio ?? 0.72;
  const frontierFlagshipRatio = opts.frontierFlagshipRatio ?? 0.88;
  const efficientParetoEpsilon = opts.efficientParetoEpsilon ?? 1.25;
  const efficientMaxCostPerTaskUsd = opts.efficientMaxCostPerTaskUsd ?? 5.0;
  const frontierMaxCostPerTaskUsd = opts.frontierMaxCostPerTaskUsd ?? 15.0;
  const frontierBudgetMultiplier = opts.frontierBudgetMultiplier ?? 3.0;
  const minArenaRows = opts.minArenaRows ?? 10;
  const arenaEfficientMinEloGap = opts.arenaEfficientMinEloGap ?? 450;
  const arenaEfficientMaxCostPerTaskUsd = opts.arenaEfficientMaxCostPerTaskUsd ?? 2.0;
  const arenaFrontierMinEloGap = opts.arenaFrontierMinEloGap ?? 220;
  const arenaFrontierFlagshipEloGap = opts.arenaFrontierFlagshipEloGap ?? 170;
  const arenaFrontierMaxCostPerTaskUsd = opts.arenaFrontierMaxCostPerTaskUsd ?? 15.0;
  const arenaMultimodalTopN = opts.arenaMultimodalTopN ?? 15;

  const validatedAa =
    params.validatedAaSnapshot ?? validateAaSnapshot(params.aaSnapshot, minAaRows);
  if (params.validatedAaSnapshot) {
    assertAaRowMinimum(validatedAa.snapshot, minAaRows);
  }
  const { snapshot, sha256 } = validatedAa;
  let validatedArena: ValidatedArenaSnapshot | null;
  if (params.validatedArenaSnapshot != null) {
    validatedArena = params.validatedArenaSnapshot;
    assertArenaRowMinimums(validatedArena.snapshot, minArenaRows);
  } else if (params.arenaSnapshot !== undefined) {
    validatedArena = validateArenaSnapshot(params.arenaSnapshot, minArenaRows);
  } else {
    validatedArena = null;
  }
  const modelsById = new Map(params.catalog.data.map(m => [m.id, m]));
  const excluded: Array<{ kiloId: string; reason: string }> = [];
  const excludedKeys = new Set<string>();
  const recordExclusion = (kiloId: string, reason: string) => {
    const key = `${kiloId}:${reason}`;
    if (!excludedKeys.has(key)) {
      excludedKeys.add(key);
      excluded.push({ kiloId, reason });
    }
  };

  type ResolvedCatalogCandidate = {
    kiloId: string;
    resolvedTarget: string;
    catalogModel: PoolAuditCatalogModel;
    pricing: CandidatePricing;
    variantCount: number;
    supportsImage: boolean;
    supportsFile: boolean;
  };

  const resolveCatalogCandidate = (kiloId: string): ResolvedCatalogCandidate | null => {
    const selected = modelsById.get(kiloId);
    const resolved = selected?.id.startsWith('~')
      ? modelsById.get(selected.alias_target ?? '')
      : selected;
    if (!resolved) {
      recordExclusion(kiloId, 'missing_from_catalog');
      return null;
    }
    if (!catalogModelSupportsTools(resolved)) {
      recordExclusion(kiloId, 'no_tool_support');
      return null;
    }
    const room = catalogModelInputRoom(resolved);
    if (room !== null && room < MIN_BENCHMARK_INPUT_TOKENS) {
      recordExclusion(kiloId, 'context_too_small');
      return null;
    }
    const p = resolved.pricing;
    if (
      p?.prompt == null ||
      p.completion == null ||
      (p.prompt === 0 && p.completion === 0) ||
      resolved.id.endsWith(':free')
    ) {
      recordExclusion(kiloId, 'free_or_unpriced');
      return null;
    }
    const pricing: CandidatePricing = {
      promptUsdPerToken: p.prompt,
      completionUsdPerToken: p.completion,
      cacheReadUsdPerToken: p.input_cache_read ?? null,
    };
    const variants = getReasoningVariantKeys(resolved.opencode?.variants);
    const inputModalities = new Set(resolved.architecture?.input_modalities ?? []);
    return {
      kiloId,
      resolvedTarget: resolved.id,
      catalogModel: resolved,
      pricing,
      variantCount: Math.max(1, variants.length),
      supportsImage: inputModalities.has('image'),
      supportsFile: inputModalities.has('file'),
    };
  };

  type Enriched = ResolvedCatalogCandidate & {
    aaRow: ParsedAaRow;
  };

  const eligible: Enriched[] = [];
  const bestAaByKiloId = new Map<string, Enriched>();
  for (const item of params.matchedCandidates) {
    const resolved = resolveCatalogCandidate(item.kiloId);
    if (!resolved) continue;
    const enriched: Enriched = { ...resolved, aaRow: item.aaRow };
    eligible.push(enriched);
    const prev = bestAaByKiloId.get(item.kiloId);
    if (!prev || enriched.aaRow.aaScore > prev.aaRow.aaScore) {
      bestAaByKiloId.set(item.kiloId, enriched);
    }
  }

  const topPaidAaScore = eligible.reduce((max, c) => Math.max(max, c.aaRow.aaScore), 0);
  const effProfile = params.efficientTable?.productionTokenProfile ?? null;
  const froProfile = params.frontierTable?.productionTokenProfile ?? null;

  const toReport = (
    item: Enriched,
    profile: ProductionTokenProfile | null,
    paretoOptimal: boolean,
    reasons: string[]
  ): PoolCandidateReport => {
    const prodWeightedCostUsd = computeProdWeightedCostUsd(item.pricing, profile);
    return {
      kiloId: item.kiloId,
      resolvedTarget: item.resolvedTarget,
      aaModelName: item.aaRow.modelName,
      aaScore: item.aaRow.aaScore,
      costPerTaskUsd: item.aaRow.costPerTaskUsd,
      ttftSec: item.aaRow.ttftSec,
      timePerTaskMin: item.aaRow.timePerTaskMin,
      prodWeightedCostUsd,
      rankValueProxy: computeRankValueProxy({
        prodWeightedCostUsd,
        ttftSec: item.aaRow.ttftSec,
        timePerTaskMin: item.aaRow.timePerTaskMin,
        aaScore: item.aaRow.aaScore,
        topScore: topPaidAaScore,
      }),
      variantCount: item.variantCount,
      contextLength: item.catalogModel.context_length ?? item.aaRow.contextWindowTokens,
      supportsImage: item.supportsImage,
      supportsFile: item.supportsFile,
      paretoOptimal,
      admittedBy: ['aa'],
      reasons,
    };
  };

  // Efficient pool: frontier-relative floor + task-cost cap + epsilon-Pareto band
  const effFloor = topPaidAaScore * efficientMinScoreRatio;
  const effPoolCandidates = eligible.filter(
    c => c.aaRow.aaScore >= effFloor && c.aaRow.costPerTaskUsd <= efficientMaxCostPerTaskUsd
  );
  const effSelectedByModel = new Map<string, PoolCandidateReport>();
  for (const item of effPoolCandidates) {
    const paretoProd = isWithinParetoBand(
      item,
      effPoolCandidates,
      x => x.aaRow.aaScore,
      x => computeProdWeightedCostUsd(x.pricing, effProfile),
      efficientParetoEpsilon
    );
    const paretoTask = isWithinParetoBand(
      item,
      effPoolCandidates,
      x => x.aaRow.aaScore,
      x => x.aaRow.costPerTaskUsd,
      efficientParetoEpsilon
    );
    if (!paretoProd && !paretoTask) continue;
    const reasons: string[] = [];
    if (paretoProd) reasons.push(`pareto_prod_cost_${efficientParetoEpsilon}x`);
    if (paretoTask) reasons.push(`pareto_aa_task_cost_${efficientParetoEpsilon}x`);
    const report = toReport(item, effProfile, paretoProd || paretoTask, reasons);
    const existing = effSelectedByModel.get(item.kiloId);
    if (!existing || report.rankValueProxy < existing.rankValueProxy) {
      effSelectedByModel.set(item.kiloId, report);
    }
  }

  // Frontier pool: frontier-relative floor + explicit budget envelope + multi-effort Pareto
  const froFloor = topPaidAaScore * frontierMinScoreRatio;
  const froFlagship = topPaidAaScore * frontierFlagshipRatio;
  const liveFrontierCosts = params.frontierTable
    ? Object.values(params.frontierTable.routes)
        .map(candidates => candidates[0]?.estimatedRequestCostUsd ?? candidates[0]?.avgCostUsd)
        .filter((cost): cost is number => typeof cost === 'number' && cost > 0)
    : [];
  const liveFrontierRefCostUsd =
    liveFrontierCosts.length > 0
      ? liveFrontierCosts.reduce((sum, c) => sum + c, 0) / liveFrontierCosts.length
      : null;
  const maxFrontierProdCostUsd =
    liveFrontierRefCostUsd !== null ? liveFrontierRefCostUsd * frontierBudgetMultiplier : null;
  const froBudgetCandidates = eligible.filter(
    c =>
      c.aaRow.aaScore >= froFloor &&
      c.aaRow.costPerTaskUsd <= frontierMaxCostPerTaskUsd &&
      (maxFrontierProdCostUsd === null ||
        computeProdWeightedCostUsd(c.pricing, froProfile) <= maxFrontierProdCostUsd)
  );
  const froSelectedByModel = new Map<string, PoolCandidateReport>();
  for (const item of froBudgetCandidates) {
    const isFlagship = item.aaRow.aaScore >= froFlagship;
    const paretoProd = isWithinParetoBand(
      item,
      froBudgetCandidates,
      x => x.aaRow.aaScore,
      x => computeProdWeightedCostUsd(x.pricing, froProfile),
      1.0
    );
    const paretoTask = isWithinParetoBand(
      item,
      froBudgetCandidates,
      x => x.aaRow.aaScore,
      x => x.aaRow.costPerTaskUsd,
      1.0
    );
    if (!isFlagship && !paretoProd && !paretoTask) continue;
    const reasons: string[] = [];
    if (isFlagship) reasons.push('flagship_within_budget');
    if (paretoProd) reasons.push('pareto_prod_cost');
    if (paretoTask) reasons.push('pareto_aa_task_cost');
    const report = toReport(item, froProfile, paretoProd || paretoTask, reasons);
    const existing = froSelectedByModel.get(item.kiloId);
    if (!existing || report.aaScore > existing.aaScore) {
      froSelectedByModel.set(item.kiloId, report);
    }
  }
  // Multi-source Stage-0 union: incorporate Arena Agent (Overall + Coding) Pareto sets
  type EnrichedArena = ResolvedCatalogCandidate & {
    board: 'overall' | 'coding' | 'multimodal';
    arenaRow: ArenaRow;
  };
  let arenaProvenance: PoolAuditResult['arenaProvenance'] = null;
  let topArenaMultimodalTargets: Set<string> | null = null;

  if (validatedArena) {
    const eligibleArena: EnrichedArena[] = [];
    for (const item of params.matchedArenaCandidates ?? []) {
      const resolved = resolveCatalogCandidate(item.kiloId);
      if (!resolved) continue;
      eligibleArena.push({ ...resolved, board: item.board, arenaRow: item.arenaRow });
    }

    const overallRows = eligibleArena.filter(c => c.board === 'overall');
    const codingRows = eligibleArena.filter(c => c.board === 'coding');
    const multimodalRows = eligibleArena.filter(c => c.board === 'multimodal');

    const topOverallElo = overallRows.reduce((m, c) => Math.max(m, c.arenaRow.eloScore), 0);
    const topCodingElo = codingRows.reduce((m, c) => Math.max(m, c.arenaRow.eloScore), 0);

    const medianTimeForBoard = (rows: readonly EnrichedArena[]): number => {
      const times = rows
        .map(r => r.arenaRow.timePerTaskMin)
        .filter((t): t is number => t !== null && t > 0)
        .sort((a, b) => a - b);
      if (times.length === 0) return 10;
      return times[Math.floor(times.length / 2)] ?? 10;
    };
    const boardMedianTime = {
      overall: medianTimeForBoard(overallRows),
      coding: medianTimeForBoard(codingRows),
    };

    // Shift-invariant Elo relative score in (0, 1]: equals 1.0 at topElo and depends only on (topElo - elo).
    const normalizedArenaElo = (eloScore: number, topElo: number): number =>
      2 / (1 + 10 ** (Math.max(0, topElo - eloScore) / 400));

    // Map coding-board $/task by slug so expensive coding models cannot bypass the
    // budget cap by board-shopping on the shorter-task Overall board.
    const codingCostBySlug = new Map<string, number>();
    for (const row of validatedArena.snapshot.coding) {
      codingCostBySlug.set(row.slug, row.costPerTaskUsd);
    }

    // Rank Multimodal top-N on the full Arena board (not post-catalog filtering).
    const topBoardMultimodalSlugs = new Set(
      [...validatedArena.snapshot.multimodal]
        .sort((a, b) => b.eloScore - a.eloScore)
        .slice(0, arenaMultimodalTopN)
        .map(r => r.slug)
    );
    topArenaMultimodalTargets = new Set<string>();
    for (const row of multimodalRows) {
      if (topBoardMultimodalSlugs.has(row.arenaRow.slug)) {
        topArenaMultimodalTargets.add(row.kiloId);
        topArenaMultimodalTargets.add(row.resolvedTarget);
      }
    }

    const mergeArenaCandidate = (
      targetMap: Map<string, PoolCandidateReport>,
      item: EnrichedArena,
      board: 'overall' | 'coding',
      topElo: number,
      profile: ProductionTokenProfile | null,
      paretoOptimal: boolean,
      reasons: string[]
    ) => {
      const sourceTag: AdmissionSource = board === 'coding' ? 'arena-coding' : 'arena-overall';
      const existing = targetMap.get(item.kiloId);
      const effectiveTimeMin = item.arenaRow.timePerTaskMin ?? boardMedianTime[board];
      const prodWeightedCostUsd = computeProdWeightedCostUsd(item.pricing, profile);
      const arenaProxy = computeRankValueProxy({
        prodWeightedCostUsd,
        ttftSec: 0,
        timePerTaskMin: effectiveTimeMin,
        aaScore: normalizedArenaElo(item.arenaRow.eloScore, topElo),
        topScore: 1,
      });
      const arenaInfo = {
        board,
        modelName: item.arenaRow.modelName,
        eloScore: item.arenaRow.eloScore,
        costPerTaskUsd: item.arenaRow.costPerTaskUsd,
        timePerTaskMin: item.arenaRow.timePerTaskMin,
      };
      if (existing) {
        if (!existing.admittedBy.includes(sourceTag)) existing.admittedBy.push(sourceTag);
        existing.paretoOptimal = existing.paretoOptimal || paretoOptimal;
        for (const r of reasons) {
          if (!existing.reasons.includes(r)) existing.reasons.push(r);
        }
        const existingNorm = existing.arenaBestRow
          ? normalizedArenaElo(
              existing.arenaBestRow.eloScore,
              existing.arenaBestRow.board === 'coding' ? topCodingElo : topOverallElo
            )
          : -1;
        const nextNorm = normalizedArenaElo(arenaInfo.eloScore, topElo);
        if (!existing.arenaBestRow || nextNorm > existingNorm) {
          existing.arenaBestRow = arenaInfo;
          // Only overwrite displayed cost/time/proxy for candidates admitted strictly by Arena
          // (not AA-admitted candidates whose metrics reflect the AA row that admitted them).
          if (!existing.admittedBy.includes('aa')) {
            existing.aaModelName = arenaInfo.modelName;
            existing.costPerTaskUsd = arenaInfo.costPerTaskUsd;
            existing.timePerTaskMin = effectiveTimeMin;
            existing.rankValueProxy = arenaProxy;
          }
        }
        return;
      }
      // Candidate admitted solely by Arena: always emit the Arena row's cost/time/proxy so
      // displayed metrics match the admission basis and pool caps (never contradicting them with
      // an excluded higher-effort AA row).
      const aaMatch = bestAaByKiloId.get(item.kiloId);
      const report: PoolCandidateReport = {
        kiloId: item.kiloId,
        resolvedTarget: item.resolvedTarget,
        aaModelName: item.arenaRow.modelName,
        aaScore: aaMatch?.aaRow.aaScore ?? 0,
        costPerTaskUsd: item.arenaRow.costPerTaskUsd,
        ttftSec: aaMatch?.aaRow.ttftSec ?? 0,
        timePerTaskMin: effectiveTimeMin,
        prodWeightedCostUsd,
        rankValueProxy: arenaProxy,
        variantCount: item.variantCount,
        contextLength:
          item.catalogModel.context_length ?? aaMatch?.aaRow.contextWindowTokens ?? null,
        supportsImage: item.supportsImage,
        supportsFile: item.supportsFile,
        paretoOptimal,
        admittedBy: [sourceTag],
        arenaBestRow: arenaInfo,
        reasons,
      };
      targetMap.set(item.kiloId, report);
    };

    const effectiveArenaCost = (board: 'overall' | 'coding', row: ArenaRow): number =>
      board === 'overall'
        ? Math.max(row.costPerTaskUsd, codingCostBySlug.get(row.slug) ?? 0)
        : row.costPerTaskUsd;

    for (const [board, rows, topElo] of [
      ['overall', overallRows, topOverallElo],
      ['coding', codingRows, topCodingElo],
    ] as const) {
      if (rows.length === 0 || topElo <= 0) continue;

      // Arena Efficient: Elo floor + Arena task-cost cap (coding cost respected when present) + epsilon-Pareto band
      const arenaEffPool = rows.filter(
        c =>
          c.arenaRow.eloScore >= topElo - arenaEfficientMinEloGap &&
          effectiveArenaCost(board, c.arenaRow) <= arenaEfficientMaxCostPerTaskUsd
      );
      for (const item of arenaEffPool) {
        const paretoTask = isWithinParetoBand(
          item,
          arenaEffPool,
          x => x.arenaRow.eloScore,
          x => effectiveArenaCost(board, x.arenaRow),
          efficientParetoEpsilon
        );
        const paretoProd = isWithinParetoBand(
          item,
          arenaEffPool,
          x => x.arenaRow.eloScore,
          x => computeProdWeightedCostUsd(x.pricing, effProfile),
          efficientParetoEpsilon
        );
        if (!paretoTask && !paretoProd) continue;
        const reasons: string[] = [];
        if (paretoTask) reasons.push(`arena_${board}_pareto_task_${efficientParetoEpsilon}x`);
        if (paretoProd) reasons.push(`arena_${board}_pareto_prod_${efficientParetoEpsilon}x`);
        mergeArenaCandidate(effSelectedByModel, item, board, topElo, effProfile, true, reasons);
      }

      // Arena Frontier: Elo floor + explicit budget envelope (no board-shopping past coding cap) + flagship or strict Pareto
      const arenaFroPool = rows.filter(
        c =>
          c.arenaRow.eloScore >= topElo - arenaFrontierMinEloGap &&
          effectiveArenaCost(board, c.arenaRow) <= arenaFrontierMaxCostPerTaskUsd &&
          (maxFrontierProdCostUsd === null ||
            computeProdWeightedCostUsd(c.pricing, froProfile) <= maxFrontierProdCostUsd)
      );
      for (const item of arenaFroPool) {
        const isFlagship = item.arenaRow.eloScore >= topElo - arenaFrontierFlagshipEloGap;
        const paretoTask = isWithinParetoBand(
          item,
          arenaFroPool,
          x => x.arenaRow.eloScore,
          x => effectiveArenaCost(board, x.arenaRow),
          1.0
        );
        const paretoProd = isWithinParetoBand(
          item,
          arenaFroPool,
          x => x.arenaRow.eloScore,
          x => computeProdWeightedCostUsd(x.pricing, froProfile),
          1.0
        );
        if (!isFlagship && !paretoTask && !paretoProd) continue;
        const reasons: string[] = [];
        if (isFlagship) reasons.push(`arena_${board}_flagship_within_budget`);
        if (paretoTask) reasons.push(`arena_${board}_pareto_task`);
        if (paretoProd) reasons.push(`arena_${board}_pareto_prod`);
        mergeArenaCandidate(
          froSelectedByModel,
          item,
          board,
          topElo,
          froProfile,
          paretoTask || paretoProd,
          reasons
        );
      }
    }

    arenaProvenance = {
      scrapedAt: validatedArena.snapshot.scrapedAt,
      sha256: validatedArena.sha256,
      overallCount: validatedArena.snapshot.overall.length,
      codingCount: validatedArena.snapshot.coding.length,
      multimodalCount: validatedArena.snapshot.multimodal.length,
      topOverallElo,
      topCodingElo,
    };
  }

  const frontierQualityKey = (c: PoolCandidateReport): number => {
    const aaNorm = topPaidAaScore > 0 && c.aaScore > 0 ? c.aaScore / topPaidAaScore : 0;
    const arenaNorm =
      c.arenaBestRow && arenaProvenance
        ? 2 /
          (1 +
            10 **
              (Math.max(
                0,
                (c.arenaBestRow.board === 'coding'
                  ? arenaProvenance.topCodingElo
                  : arenaProvenance.topOverallElo) - c.arenaBestRow.eloScore
              ) /
                400))
        : 0;
    return Math.max(aaNorm, arenaNorm);
  };

  const finalEfficientSelected = [...effSelectedByModel.values()].sort(
    (a, b) => a.rankValueProxy - b.rankValueProxy || b.aaScore - a.aaScore
  );
  const finalFrontierSelected = [...froSelectedByModel.values()].sort(
    (a, b) =>
      frontierQualityKey(b) - frontierQualityKey(a) || a.prodWeightedCostUsd - b.prodWeightedCostUsd
  );

  const effCoverage = checkCapabilityCoverage(finalEfficientSelected, topArenaMultimodalTargets);
  const froCoverage = checkCapabilityCoverage(finalFrontierSelected, topArenaMultimodalTargets);
  const aliasTargets = new Map<string, string>();
  for (const m of params.catalog.data) {
    if (m.id.startsWith('~') && m.alias_target) {
      aliasTargets.set(m.id, m.alias_target);
    }
  }

  return {
    snapshotProvenance: {
      scrapedAt: snapshot.scrapedAt,
      rowCount: snapshot.rows.length,
      sha256,
      topPaidAaScore,
    },
    arenaProvenance,
    efficient: {
      selected: finalEfficientSelected,
      capabilityCoverage: effCoverage,
      incumbentUsage: computeIncumbentUsage(
        params.currentEfficientModels,
        params.efficientTable,
        aliasTargets
      ),
      warnings: coverageWarnings('efficient', effCoverage),
    },
    frontier: {
      selected: finalFrontierSelected,
      budgetCapPerTaskUsd: frontierMaxCostPerTaskUsd,
      effectiveProdCostCapUsd: maxFrontierProdCostUsd,
      capabilityCoverage: froCoverage,
      incumbentUsage: computeIncumbentUsage(
        params.currentFrontierModels,
        params.frontierTable,
        aliasTargets
      ),
      warnings: coverageWarnings('frontier', froCoverage),
    },
    excluded,
  };
}
