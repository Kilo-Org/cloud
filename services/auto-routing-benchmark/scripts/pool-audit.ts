import { readFile, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import * as z from 'zod';
import { RoutingTableSchema, type RoutingTable } from '@kilocode/auto-routing-contracts';
import {
  PoolAuditCatalogSchema,
  auditPlatformPools,
  normalizeBaseModelKey,
  parseAaRows,
  validateAaSnapshot,
  validateArenaSnapshot,
  type MatchedArenaCandidateInput,
  type MatchedCandidateInput,
} from '../src/pool-audit';

async function readOptionalJson<T>(
  path: string | undefined,
  parse: (raw: unknown) => T
): Promise<T | null> {
  if (!path) return null;
  return parse(JSON.parse(await readFile(path, 'utf8')));
}

async function main() {
  const { values } = parseArgs({
    options: {
      'aa-snapshot': { type: 'string' },
      'arena-snapshot': { type: 'string' },
      catalog: { type: 'string' },
      'efficient-table': { type: 'string' },
      'frontier-table': { type: 'string' },
      'current-efficient': { type: 'string' },
      'current-frontier': { type: 'string' },
      'frontier-max-cost': { type: 'string' },
      'frontier-budget-multiplier': { type: 'string' },
      'arena-efficient-max-cost': { type: 'string' },
      'arena-frontier-max-cost': { type: 'string' },
      out: { type: 'string' },
    },
  });

  if (!values['aa-snapshot'] || !values.catalog) {
    throw new Error(
      'Usage: pool-audit --aa-snapshot <file> [--arena-snapshot <file>] --catalog <file> [--efficient-table <file>] [--frontier-table <file>] [--current-efficient a,b] [--current-frontier a,b] [--frontier-max-cost 15] [--frontier-budget-multiplier 3] [--arena-efficient-max-cost 2] [--arena-frontier-max-cost 15] [--out <file>]'
    );
  }

  const aaRaw: unknown = JSON.parse(await readFile(values['aa-snapshot'], 'utf8'));
  const validatedAa = validateAaSnapshot(aaRaw);
  const { snapshot } = validatedAa;
  const arenaRaw: unknown = values['arena-snapshot']
    ? JSON.parse(await readFile(values['arena-snapshot'], 'utf8'))
    : undefined;
  const validatedArena = arenaRaw !== undefined ? validateArenaSnapshot(arenaRaw) : null;
  const catalog = PoolAuditCatalogSchema.parse(JSON.parse(await readFile(values.catalog, 'utf8')));
  const efficientTable: RoutingTable | null = await readOptionalJson(
    values['efficient-table'],
    raw => RoutingTableSchema.parse(raw)
  );
  const frontierTable: RoutingTable | null = await readOptionalJson(values['frontier-table'], raw =>
    RoutingTableSchema.parse(raw)
  );

  // Match AA rows to catalog models (preferring deterministic ~.../latest aliases where target matches).
  const aliasByTarget = new Map<string, string>();
  const eligibleAliases = catalog.data
    .filter(
      m =>
        m.id.startsWith('~') && m.alias_target && !m.id.endsWith(':free') && !m.id.endsWith(':tee')
    )
    .toSorted((a, b) => {
      const aLatest = a.id.endsWith('-latest') ? 0 : 1;
      const bLatest = b.id.endsWith('-latest') ? 0 : 1;
      return aLatest - bLatest || a.id.length - b.id.length || a.id.localeCompare(b.id);
    });
  for (const m of eligibleAliases) {
    if (m.alias_target && !aliasByTarget.has(m.alias_target)) {
      aliasByTarget.set(m.alias_target, m.id);
    }
  }
  // Keep deterministic catalog lookup (preferring shorter/unstripped slugs) and warn on collisions.
  const catalogByNorm = new Map<string, string>();
  const collisions = new Map<string, string[]>();
  const concreteModels = catalog.data
    .filter(m => !m.id.startsWith('~') && !m.id.endsWith(':free') && !m.id.endsWith(':tee'))
    .toSorted((a, b) => a.id.length - b.id.length || a.id.localeCompare(b.id));
  for (const m of concreteModels) {
    const tail = m.id.split('/').pop() ?? m.id;
    const key = tail
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
    const resolvedId = aliasByTarget.get(m.id) ?? m.id;
    const existing = catalogByNorm.get(key);
    if (!existing) {
      catalogByNorm.set(key, resolvedId);
    } else if (existing !== resolvedId) {
      const list = collisions.get(key) ?? [existing];
      list.push(resolvedId);
      collisions.set(key, list);
    }
  }
  if (collisions.size > 0) {
    console.warn(
      `Normalized catalog key collisions (${collisions.size}):`,
      Object.fromEntries(collisions)
    );
  }

  const matchCatalogModel = (modelName: string): string | undefined => {
    const exactKey = modelName
      .replace(/,.*$/, '')
      .replace(/\([^)]*\)/g, ' ')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
    return catalogByNorm.get(exactKey) ?? catalogByNorm.get(normalizeBaseModelKey(modelName));
  };

  const parsedRows = parseAaRows(snapshot);
  const matchedCandidates: MatchedCandidateInput[] = [];
  for (const aaRow of parsedRows) {
    const kiloId = matchCatalogModel(aaRow.modelName);
    if (kiloId) matchedCandidates.push({ kiloId, aaRow });
  }

  const matchedArenaCandidates: MatchedArenaCandidateInput[] = [];
  if (validatedArena) {
    for (const board of ['overall', 'coding', 'multimodal'] as const) {
      for (const arenaRow of validatedArena.snapshot[board]) {
        const kiloId = matchCatalogModel(arenaRow.modelName);
        if (kiloId) matchedArenaCandidates.push({ kiloId, board, arenaRow });
      }
    }
  }

  const currentEfficientModels = values['current-efficient']
    ? values['current-efficient']
        .split(',')
        .map(s => s.trim())
        .filter(Boolean)
    : [];
  const currentFrontierModels = values['current-frontier']
    ? values['current-frontier']
        .split(',')
        .map(s => s.trim())
        .filter(Boolean)
    : [];

  const result = auditPlatformPools({
    aaSnapshot: aaRaw,
    validatedAaSnapshot: validatedAa,
    arenaSnapshot: arenaRaw,
    validatedArenaSnapshot: validatedArena,
    catalog,
    matchedCandidates,
    matchedArenaCandidates,
    efficientTable,
    frontierTable,
    currentEfficientModels,
    currentFrontierModels,
    options: {
      frontierMaxCostPerTaskUsd: values['frontier-max-cost']
        ? z.coerce.number().positive().parse(values['frontier-max-cost'])
        : undefined,
      frontierBudgetMultiplier: values['frontier-budget-multiplier']
        ? z.coerce.number().positive().parse(values['frontier-budget-multiplier'])
        : undefined,
      arenaEfficientMaxCostPerTaskUsd: values['arena-efficient-max-cost']
        ? z.coerce.number().positive().parse(values['arena-efficient-max-cost'])
        : undefined,
      arenaFrontierMaxCostPerTaskUsd: values['arena-frontier-max-cost']
        ? z.coerce.number().positive().parse(values['arena-frontier-max-cost'])
        : undefined,
    },
  });

  if (values.out) {
    await writeFile(values.out, JSON.stringify(result, null, 2));
  }
  console.log(
    JSON.stringify(
      {
        snapshotProvenance: result.snapshotProvenance,
        arenaProvenance: result.arenaProvenance,
        efficientCount: result.efficient.selected.length,
        efficientModels: result.efficient.selected.map(m => ({
          id: m.kiloId,
          admittedBy: m.admittedBy,
        })),
        efficientWarnings: result.efficient.warnings,
        frontierCount: result.frontier.selected.length,
        frontierModels: result.frontier.selected.map(m => ({
          id: m.kiloId,
          admittedBy: m.admittedBy,
        })),
        frontierWarnings: result.frontier.warnings,
      },
      null,
      2
    )
  );
}

main().catch(err => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
