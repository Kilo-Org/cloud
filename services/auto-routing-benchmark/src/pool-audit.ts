import { createHash } from 'node:crypto';
import * as z from 'zod';
import {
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
};

export type PoolAuditResult = {
  snapshotProvenance: {
    scrapedAt: string;
    rowCount: number;
    sha256: string;
    topPaidAaScore: number;
  };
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
};

export function computeAaSnapshotHash(
  headers: readonly string[],
  rows: readonly (readonly string[])[]
): string {
  return createHash('sha256').update(JSON.stringify({ headers, rows })).digest('hex');
}

export function validateAaSnapshot(
  raw: unknown,
  minRows = 100
): { snapshot: AaSnapshot; sha256: string } {
  const snapshot = AaSnapshotSchema.parse(raw);
  const missingHeaders = REQUIRED_AA_HEADERS.filter(h => !snapshot.headers.includes(h));
  if (missingHeaders.length > 0) {
    throw new Error(
      `AA snapshot schema mismatch: missing required columns: ${missingHeaders.join(', ')}`
    );
  }
  if (snapshot.rows.length < minRows) {
    throw new Error(
      `AA snapshot truncated: expected at least ${minRows} rows, got ${snapshot.rows.length}`
    );
  }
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
  const effectiveLatencySec = Math.max(0.1, params.ttftSec + 0.15 * totalSec);
  return (params.prodWeightedCostUsd * effectiveLatencySec ** 1.5) / accuracy ** 15;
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
      (oScore > cScore && oCost === cCost) ||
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

function checkCapabilityCoverage(selected: readonly PoolCandidateReport[]): CapabilityCoverage {
  return {
    image: selected.some(c => c.supportsImage),
    file: selected.some(c => c.supportsFile),
    longContext200k: selected.some(c => (c.contextLength ?? 0) >= 200_000),
  };
}

function coverageWarnings(router: 'efficient' | 'frontier', cov: CapabilityCoverage): string[] {
  const warnings: string[] = [];
  if (!cov.image) warnings.push(`${router} pool has no image-capable model`);
  if (!cov.file) warnings.push(`${router} pool has no file-capable model`);
  if (!cov.longContext200k) warnings.push(`${router} pool has no >=200k context model`);
  return warnings;
}

export type MatchedCandidateInput = {
  kiloId: string;
  aaRow: ParsedAaRow;
};

export function auditPlatformPools(params: {
  aaSnapshot: unknown;
  catalog: z.infer<typeof PoolAuditCatalogSchema>;
  matchedCandidates: readonly MatchedCandidateInput[];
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

  const { snapshot, sha256 } = validateAaSnapshot(params.aaSnapshot, minAaRows);
  const modelsById = new Map(params.catalog.data.map(m => [m.id, m]));
  const excluded: Array<{ kiloId: string; reason: string }> = [];

  type Enriched = {
    kiloId: string;
    resolvedTarget: string;
    catalogModel: PoolAuditCatalogModel;
    pricing: CandidatePricing;
    aaRow: ParsedAaRow;
    variantCount: number;
    supportsImage: boolean;
    supportsFile: boolean;
  };

  const eligible: Enriched[] = [];
  for (const item of params.matchedCandidates) {
    const selected = modelsById.get(item.kiloId);
    const resolved = selected?.id.startsWith('~')
      ? modelsById.get(selected.alias_target ?? '')
      : selected;
    if (!resolved) {
      excluded.push({ kiloId: item.kiloId, reason: 'missing_from_catalog' });
      continue;
    }
    if (!catalogModelSupportsTools(resolved)) {
      excluded.push({ kiloId: item.kiloId, reason: 'no_tool_support' });
      continue;
    }
    const room = catalogModelInputRoom(resolved);
    if (room !== null && room < MIN_BENCHMARK_INPUT_TOKENS) {
      excluded.push({ kiloId: item.kiloId, reason: 'context_too_small' });
      continue;
    }
    const p = resolved.pricing;
    if (
      p?.prompt == null ||
      p.completion == null ||
      (p.prompt === 0 && p.completion === 0) ||
      resolved.id.endsWith(':free')
    ) {
      excluded.push({ kiloId: item.kiloId, reason: 'free_or_unpriced' });
      continue;
    }
    const pricing: CandidatePricing = {
      promptUsdPerToken: p.prompt,
      completionUsdPerToken: p.completion,
      cacheReadUsdPerToken: p.input_cache_read ?? null,
    };
    const variants = getReasoningVariantKeys(resolved.opencode?.variants);
    const inputModalities = new Set(resolved.architecture?.input_modalities ?? []);
    eligible.push({
      kiloId: item.kiloId,
      resolvedTarget: resolved.id,
      catalogModel: resolved,
      pricing,
      aaRow: item.aaRow,
      variantCount: Math.max(1, variants.length),
      supportsImage: inputModalities.has('image'),
      supportsFile: inputModalities.has('file'),
    });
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
  const efficientSelected = [...effSelectedByModel.values()].sort(
    (a, b) => a.rankValueProxy - b.rankValueProxy || b.aaScore - a.aaScore
  );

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
  const frontierSelected = [...froSelectedByModel.values()].sort(
    (a, b) => b.aaScore - a.aaScore || a.prodWeightedCostUsd - b.prodWeightedCostUsd
  );

  const effCoverage = checkCapabilityCoverage(efficientSelected);
  const froCoverage = checkCapabilityCoverage(frontierSelected);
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
    efficient: {
      selected: efficientSelected,
      capabilityCoverage: effCoverage,
      incumbentUsage: computeIncumbentUsage(
        params.currentEfficientModels,
        params.efficientTable,
        aliasTargets
      ),
      warnings: coverageWarnings('efficient', effCoverage),
    },
    frontier: {
      selected: frontierSelected,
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
