import type { Catalog, CatalogRow, SearchResult, SemanticCandidates } from './types';
import {
  cloudAgentAuthorityInputSchema,
  type CloudAgentAuthority,
} from '../../../packages/worker-utils/src/cloud-agent-authority';

/** Default number of search rows returned when the caller omits `limit`. */
export const DEFAULT_SEARCH_LIMIT = 10;

/** Published upper bound on `search.limit`; the tool schema advertises the same value. */
export const MAX_SEARCH_LIMIT = 50;

/**
 * Published upper bound on `search.query` characters (Unicode code points, the
 * unit JSON Schema's `maxLength` uses); the tool schema and the argument parser
 * enforce the same value. Every query is tokenized for the lexical pass and
 * embedded for the semantic one, so the bound keeps a request's work
 * proportional to one interactive query while leaving room for a pasted task
 * description.
 */
export const MAX_SEARCH_QUERY_LENGTH = 1024;

/**
 * A row is *guarded* when it is behind an admin guard (`admin`) or comes from
 * the `debug` router (`debug`). A guarded row is never offered to a connection
 * without the opt-in, and every guarded call it does reach is held for approval.
 */
export function isGuardedRow(row: CatalogRow): boolean {
  return row.admin === true || row.debug === true;
}

/**
 * Hybrid-ready scoring weights. IDF-weighted lexical overlap stays in (0, 10]
 * so a full single-token path match scores exactly OVERLAP_WEIGHT (10.0),
 * preserving compatibility with additive SEMANTIC_WEIGHT (5.0) blending.
 * Multi-token queries receive a small BM25 path-coverage precision bonus so
 * concise exact-domain paths (`organizations.list`) outrank longer incidental
 * paths (`codeReviews.listForOrganization`). Contiguous path sequences (+50)
 * and exact full-path matches (+100) remain strictly above plain overlap, and
 * semantic-only hits are rescaled strictly below every lexical hit.
 */
const OVERLAP_WEIGHT = 10;
const PATH_EXACT_WEIGHT = 1.0;
const SUMMARY_EXACT_WEIGHT = 0.6;
const SYNONYM_PATH_WEIGHT = 0.85;
const SYNONYM_SUMMARY_WEIGHT = 0.48;
const BLOB_FALLBACK_WEIGHT = 0.15;
const PATH_COVERAGE_BONUS = 1.5;
const INTENT_MISMATCH_FACTOR = 0.82;
const UNREQUESTED_ORG_FACTOR = 0.9;
const PATH_SEQUENCE_BONUS = 50;
const EXACT_PATH_BONUS = 100;
const SEMANTIC_WEIGHT = 5;

/**
 * Common English filler words that appear in natural-language agent queries
 * ("check my credit balance", "list all webhooks for my org") and otherwise
 * dilute IDF overlap on short endpoint summaries. A query made exclusively of
 * stopwords falls back to all raw tokens.
 */
const QUERY_STOPWORDS = new Set([
  'a',
  'an',
  'the',
  'my',
  'your',
  'our',
  'to',
  'of',
  'for',
  'in',
  'on',
  'at',
  'by',
  'with',
  'from',
  'is',
  'are',
  'be',
  'do',
  'does',
  'how',
  'can',
  'i',
  'me',
  'it',
  'its',
  'this',
  'that',
  'or',
  'and',
  'all',
  'which',
  'what',
  'currently',
  'existing',
  'single',
  'one',
  'specific',
  'new',
]);

const READ_INTENT_TOKENS = new Set([
  'get',
  'list',
  'check',
  'show',
  'view',
  'find',
  'search',
  'fetch',
  'read',
  'status',
  'summary',
  'history',
  'remaining',
  'available',
  'linked',
  'which',
]);

const WRITE_INTENT_TOKENS = new Set([
  'create',
  'add',
  'delete',
  'remove',
  'update',
  'set',
  'change',
  'cancel',
  'revoke',
  'invite',
  'stop',
  'interrupt',
  'pause',
  'resume',
  'disconnect',
  'connect',
  'enable',
  'disable',
  'block',
  'reject',
  'approve',
  'retry',
  'retrigger',
  'resync',
  'refresh',
  'start',
  'run',
  'trigger',
  'move',
  'request',
  'save',
]);

/**
 * General English and API abbreviations that agents routinely type instead of
 * the exact camelCase identifier used in tRPC procedure names (e.g. `org` vs
 * `organizations`, `pr` vs `pull request`, `repo` vs `repository`). Applied
 * only when the primary token/stem did not match directly.
 */
const RAW_GENERAL_ABBREVIATIONS: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['org', ['organization']],
  ['orgs', ['organization']],
  ['pr', ['pull', 'request', 'pr']],
  ['prs', ['pull', 'request', 'pr']],
  ['repo', ['repository']],
  ['repos', ['repository']],
  ['topup', ['top', 'up']],
  ['apikey', ['api', 'key', 'byok']],
  ['oauth', ['auth', 'provider']],
  ['ci', ['check', 'checks']],
  ['sub', ['subscription']],
  ['subs', ['subscription']],
  ['stats', ['summary', 'analytics']],
  ['resync', ['refresh', 'sync']],
  ['remove', ['delete', 'remove', 'uninstall']],
  ['add', ['create', 'add']],
  ['get', ['list']],
  ['view', ['get', 'list', 'view']],
  ['check', ['get', 'check', 'status']],
  ['run', ['invoke', 'run', 'trigger']],
  ['retry', ['retrigger', 'retry']],
  ['start', ['create', 'start', 'begin', 'prepare']],
  ['change', ['update', 'change', 'set']],
  ['stop', ['interrupt', 'cancel', 'stop']],
];

const ORG_INTENT_TOKENS = new Set(['org', 'orgs', 'organization', 'organizations']);

/** s2 ships without Vectorize: the kNN hook defaults to "no semantic candidates". */
export const noSemanticCandidates: SemanticCandidates = async () => [];

/**
 * Splits identifiers and prose into comparable lowercase tokens: camelCase
 * boundaries ("activeSessions" -> active, sessions), dots, and any other
 * non-alphanumeric separator.
 */
export function tokenize(text: string): string[] {
  return text
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(token => token.length > 0);
}

/**
 * Light inflectional stemmer so plural/verb forms ("webhooks" / "webhook",
 * "repositories" / "repository", "deleting" / "delete", "linked" / "link")
 * match endpoint path and tag identifiers without an external NLP dependency.
 */
function stripDoubledFinalConsonant(base: string): string {
  if (base.length < 4) return base;
  const last = base[base.length - 1];
  const prev = base[base.length - 2];
  if (
    last !== undefined &&
    last === prev &&
    /[bcdfghjklmnpqrstvwxz]/.test(last) &&
    last !== 's' &&
    last !== 'l' &&
    last !== 'f' &&
    last !== 'z'
  ) {
    return base.slice(0, -1);
  }
  return base;
}

export function stemToken(token: string): string {
  if (token.length < 3) return token;
  let current = token;
  if (current.endsWith('ies') && current.length > 4) {
    return `${current.slice(0, -3)}y`;
  }
  if (current.endsWith('ied') && current.length > 4) {
    return `${current.slice(0, -3)}y`;
  }
  if (current.endsWith('es') && current.length > 4 && /(s|x|z|ch|sh)es$/.test(current)) {
    current = current.slice(0, -2);
  } else if (
    current.length >= 4 &&
    current.endsWith('s') &&
    !current.endsWith('ss') &&
    !current.endsWith('us') &&
    !current.endsWith('is')
  ) {
    current = current.slice(0, -1);
  }
  if (current.endsWith('ing') && current.length >= 5) {
    return stripDoubledFinalConsonant(current.slice(0, -3));
  }
  if (current.endsWith('ed') && current.length >= 4) {
    return stripDoubledFinalConsonant(current.slice(0, -2));
  }
  if (
    current.endsWith('e') &&
    current.length >= 3 &&
    !/(?:ee|ie|ye)$/.test(current) &&
    !(current.length === 3 && current === 'the')
  ) {
    return current.slice(0, -1);
  }
  return current;
}

/**
 * Stem-keyed lookup table so inflected queries (`views`, `checks`, `removing`)
 * expand identically to their base forms (`view`, `check`, `remove`).
 */
const GENERAL_ABBREVIATIONS: ReadonlyMap<string, readonly string[]> = new Map(
  RAW_GENERAL_ABBREVIATIONS.flatMap(([key, syns]) => {
    const stemmedKey = stemToken(key);
    return stemmedKey === key
      ? ([[key, syns]] as const)
      : ([
          [key, syns],
          [stemmedKey, syns],
        ] as const);
  })
);

/**
 * Build adjacent two-token compounds from camelCase path tokens (e.g.
 * `openAiChatGpt` -> `chat` + `gpt` = `chatgpt`, `autoTopUp` -> `topup`,
 * `kiloPass` -> `kilopass`) so agents typing natural compound nouns match
 * camelCase procedure paths automatically.
 */
function adjacentCompounds(tokens: string[]): string[] {
  const compounds: string[] = [];
  for (let i = 0; i + 1 < tokens.length; i += 1) {
    const a = tokens[i];
    const b = tokens[i + 1];
    if (a && b) compounds.push(`${a}${b}`);
  }
  return compounds;
}

type IndexedRow = {
  pathTokens: string[];
  basePathStems: Set<string>;
  compoundParts: Map<string, readonly [string, string]>;
  pathStems: Set<string>;
  tagStems: Set<string>;
  summaryExact: Set<string>;
  blobExact: Set<string>;
};

type CatalogIndex = {
  rows: Map<string, IndexedRow>;
  idf: Map<string, number>;
  docCount: number;
};

/**
 * Per-catalog lexical index (stems + exact tokens + IDF weights), computed
 * once per catalog object. The bundled catalog is static, so its index is
 * reused across searches; WeakMap allows test-local catalogs to be GC'd.
 */
const catalogIndices = new WeakMap<Catalog, CatalogIndex>();

function indexFor(catalog: Catalog): CatalogIndex {
  const cached = catalogIndices.get(catalog);
  if (cached) return cached;

  const rows = new Map<string, IndexedRow>();
  const docFreq = new Map<string, number>();
  const allRows = Object.values(catalog);

  for (const row of allRows) {
    const pathTokens = tokenize(row.path);
    const basePathStemList = pathTokens.map(stemToken);
    const basePathStems = new Set(basePathStemList);
    const compounds = adjacentCompounds(pathTokens);
    const compoundParts = new Map<string, readonly [string, string]>();
    for (let i = 0; i < compounds.length; i += 1) {
      const comp = compounds[i];
      const a = basePathStemList[i];
      const b = basePathStemList[i + 1];
      if (comp && a && b) {
        compoundParts.set(stemToken(comp), [a, b]);
      }
    }
    const pathStems = new Set([...basePathStems, ...compoundParts.keys()]);
    const tagStems = new Set(row.tags.flatMap(tag => tokenize(tag)).map(stemToken));
    const summaryExact = new Set(tokenize(row.summary));
    const blobExact = new Set(tokenize(row.searchBlob));

    const dfStems = new Set<string>([...pathStems, ...tagStems]);
    for (const tok of summaryExact) dfStems.add(stemToken(tok));
    for (const tok of blobExact) dfStems.add(stemToken(tok));
    for (const stem of dfStems) {
      docFreq.set(stem, (docFreq.get(stem) ?? 0) + 1);
    }

    rows.set(row.path, {
      pathTokens,
      basePathStems,
      compoundParts,
      pathStems,
      tagStems,
      summaryExact,
      blobExact,
    });
  }

  const docCount = allRows.length;
  const idf = new Map<string, number>();
  for (const [stem, freq] of docFreq.entries()) {
    idf.set(stem, Math.log((docCount + 1) / (freq + 1)) + 1);
  }

  const index: CatalogIndex = { rows, idf, docCount };
  catalogIndices.set(catalog, index);
  return index;
}

function isContiguousSequence(needles: string[], haystack: string[]): boolean {
  if (needles.length === 0 || needles.length > haystack.length) return false;
  outer: for (let start = 0; start + needles.length <= haystack.length; start += 1) {
    for (let offset = 0; offset < needles.length; offset += 1) {
      if (haystack[start + offset] !== needles[offset]) continue outer;
    }
    return true;
  }
  return false;
}

type PreparedQuery = {
  rawTokens: string[];
  normalizedQuery: string;
  units: Array<{ raw: string; stem: string; synonyms: string[]; weight: number }>;
  totalWeight: number;
  mentionsOrg: boolean;
  desiredKind: CatalogRow['kind'] | null;
  minUnitWeight: number;
};

function prepareQuery(query: string, index: CatalogIndex): PreparedQuery | null {
  const rawTokens = tokenize(query);
  if (rawTokens.length === 0) return null;
  const normalizedQuery = query.trim().toLowerCase();
  const nonStopwords = rawTokens.filter(token => !QUERY_STOPWORDS.has(token));
  const activeTokens = nonStopwords.length > 0 ? nonStopwords : rawTokens;
  const unseenWeight = Math.log(index.docCount + 1) + 1;

  const seenStems = new Set<string>();
  const units: Array<{ raw: string; stem: string; synonyms: string[]; weight: number }> = [];
  let totalWeight = 0;
  let minUnitWeight = Number.POSITIVE_INFINITY;

  for (const token of activeTokens) {
    const stem = stemToken(token);
    if (seenStems.has(stem)) continue;
    seenStems.add(stem);
    const weight = index.idf.get(stem) ?? unseenWeight;
    const rawSyns = GENERAL_ABBREVIATIONS.get(token) ?? GENERAL_ABBREVIATIONS.get(stem);
    const synonyms = rawSyns ? [...new Set(rawSyns.map(stemToken))] : [];
    units.push({ raw: token, stem, synonyms, weight });
    totalWeight += weight;
    if (weight < minUnitWeight) minUnitWeight = weight;
  }

  const hasRead = rawTokens.some(token => READ_INTENT_TOKENS.has(token));
  const hasWrite = rawTokens.some(token => WRITE_INTENT_TOKENS.has(token));
  const desiredKind: CatalogRow['kind'] | null =
    hasWrite && !hasRead ? 'mutation' : hasRead && !hasWrite ? 'query' : null;

  return {
    rawTokens,
    normalizedQuery,
    units,
    totalWeight: Math.max(totalWeight, 1e-9),
    mentionsOrg: rawTokens.some(token => ORG_INTENT_TOKENS.has(token)),
    desiredKind,
    minUnitWeight: Number.isFinite(minUnitWeight) ? minUnitWeight : 1,
  };
}

function recordMatchedPathStems(
  stem: string,
  indexed: IndexedRow,
  matchedBasePathStems: Set<string>
): void {
  if (indexed.basePathStems.has(stem)) {
    matchedBasePathStems.add(stem);
  }
  const parts = indexed.compoundParts.get(stem);
  if (parts) {
    matchedBasePathStems.add(parts[0]);
    matchedBasePathStems.add(parts[1]);
  }
}

/**
 * `path` scores only path identifiers (and their abbreviations), which is what
 * unknown-path recovery needs: a guessed path's tokens describe the procedure
 * name, not prose. Summary/tag/blob matches are skipped there so a row whose
 * summary happens to mention the guessed words cannot outrank the procedure
 * actually named by the path.
 */
function lexicalScore(
  prepared: PreparedQuery,
  row: CatalogRow,
  indexed: IndexedRow,
  mode: 'search' | 'path' = 'search'
): number {
  const proseMatches = mode === 'search';
  let matchedWeight = 0;
  const matchedBasePathStems = new Set<string>();
  let anyMatch = false;

  for (const unit of prepared.units) {
    // Stemmed matching applies to path and tag identifiers (the endpoint's own
    // domain/name); prose summary/blob matching uses exact tokens so unrelated
    // summaries ("in the organization") do not leak into plural queries.
    if (indexed.pathStems.has(unit.stem)) {
      anyMatch = true;
      matchedWeight += unit.weight * PATH_EXACT_WEIGHT;
      recordMatchedPathStems(unit.stem, indexed, matchedBasePathStems);
    } else if (
      proseMatches &&
      (indexed.tagStems.has(unit.stem) || indexed.summaryExact.has(unit.raw))
    ) {
      anyMatch = true;
      matchedWeight += unit.weight * SUMMARY_EXACT_WEIGHT;
    } else if (unit.synonyms.length > 0) {
      const matchedPathSyns = unit.synonyms.filter(syn => indexed.pathStems.has(syn));
      if (matchedPathSyns.length > 0) {
        anyMatch = true;
        matchedWeight += unit.weight * SYNONYM_PATH_WEIGHT;
        for (const syn of matchedPathSyns) {
          recordMatchedPathStems(syn, indexed, matchedBasePathStems);
        }
      } else if (
        proseMatches &&
        unit.synonyms.some(syn => indexed.tagStems.has(syn) || indexed.summaryExact.has(syn))
      ) {
        anyMatch = true;
        matchedWeight += unit.weight * SYNONYM_SUMMARY_WEIGHT;
      } else if (proseMatches && indexed.blobExact.has(unit.raw)) {
        anyMatch = true;
        matchedWeight += unit.weight * BLOB_FALLBACK_WEIGHT;
      }
    } else if (proseMatches && indexed.blobExact.has(unit.raw)) {
      anyMatch = true;
      matchedWeight += unit.weight * BLOB_FALLBACK_WEIGHT;
    }
  }

  const isExactPath =
    prepared.normalizedQuery.length > 0 && prepared.normalizedQuery === row.path.toLowerCase();
  if (!anyMatch && !isExactPath) return 0;

  let score = (matchedWeight / prepared.totalWeight) * OVERLAP_WEIGHT;

  // BM25 path-coverage precision tiebreaker on multi-token queries: count
  // distinct matched base path stems so duplicate query words or synonyms
  // cannot inflate coverage above actual matched path tokens.
  if (prepared.units.length >= 2 && indexed.basePathStems.size > 0) {
    const pathCoverage = matchedBasePathStems.size / indexed.basePathStems.size;
    score += pathCoverage * PATH_COVERAGE_BONUS;
  }

  // Soft read/write intent alignment on multi-token queries.
  if (
    prepared.units.length >= 2 &&
    prepared.desiredKind !== null &&
    row.kind !== prepared.desiredKind
  ) {
    score *= INTENT_MISMATCH_FACTOR;
  }

  // A sequence bonus needs at least two tokens; a lone token is a plain
  // single-token hit and must not outrank a real path-sequence match.
  if (
    prepared.rawTokens.length >= 2 &&
    isContiguousSequence(prepared.rawTokens, indexed.pathTokens)
  ) {
    score += PATH_SEQUENCE_BONUS;
  }
  if (isExactPath) {
    score += EXACT_PATH_BONUS;
  }

  // When the query did not ask for an organization, slightly down-weight
  // org-scoped endpoints so personal-scope counterparts win near-ties.
  if (!prepared.mentionsOrg && indexed.pathStems.has('organization')) {
    score *= UNREQUESTED_ORG_FACTOR;
  }

  return score;
}

/**
 * Options for one catalog search pass.
 */
export type SearchCatalogOptions = {
  catalog: Catalog;
  limit?: number;
  semanticCandidates?: SemanticCandidates;
  /**
   * Whether admin and debug rows may be offered. Fail-closed: only an explicit
   * `true` (the grant's admin opt-in) opens them; absent or `false` hides every
   * guarded (`admin` or `debug`) row from the ranking.
   */
  includeGuarded?: boolean;
  allowedPaths?: readonly string[];
  cloudAgentAuthority?: CloudAgentAuthority;
};

/**
 * The outcome of one catalog pass: the ranked rows plus what the guarded gate
 * withheld. `hiddenGuardedMatches` is derived from this same pass — the lexical
 * scores and the one semantic candidate list — so a caller explaining an empty
 * search never repeats the query embedding or the Vectorize lookup. It is
 * structurally `false` for an opted-in grant, which withholds nothing.
 */
export type CatalogSearchOutcome = {
  results: SearchResult[];
  hiddenGuardedMatches: boolean;
  /** Whether the semantic (Vectorize) stage ran and succeeded on this pass. */
  usedSemantic: boolean;
};

/**
 * Suggest the closest visible catalog paths for an unknown or misspelled path
 * passed to `call` / `call_protected`. Strictly respects guarded-row visibility
 * so an unprivileged caller never receives admin or debug path suggestions.
 */
export function suggestSimilarPaths(
  catalog: Catalog,
  unknownPathValue: string,
  options: {
    includeGuarded?: boolean;
    guardedOnly?: boolean;
    allowedPaths?: readonly string[];
    limit?: number;
  } = {}
): Array<{ path: string; kind: CatalogRow['kind'] }> {
  // Enforce the same input bound as `search` so an oversized unknown path
  // cannot burn Worker CPU scoring against every catalog row.
  if (unknownPathValue.length > MAX_SEARCH_QUERY_LENGTH) return [];
  const index = indexFor(catalog);
  const prepared = prepareQuery(unknownPathValue, index);
  if (!prepared) return [];

  const includeGuarded = options.includeGuarded === true;
  const guardedOnly = options.guardedOnly === true;
  const limit = Math.max(1, Math.floor(options.limit ?? 3));
  const scored: Array<{ path: string; kind: CatalogRow['kind']; score: number }> = [];

  for (const row of Object.values(catalog)) {
    if (options.allowedPaths && !options.allowedPaths.includes(row.path)) continue;
    const guarded = isGuardedRow(row);
    if (guardedOnly && !guarded) continue;
    if (guarded && !includeGuarded) continue;
    const indexed = index.rows.get(row.path);
    if (!indexed) continue;
    const score = lexicalScore(prepared, row, indexed, 'path');
    if (score > 0) {
      scored.push({ path: row.path, kind: row.kind, score });
    }
  }

  scored.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.path.localeCompare(b.path)));
  return scored.slice(0, limit).map(({ path, kind }) => ({ path, kind }));
}

/**
 * IDF-weighted lexical + semantic hybrid search over the bundled catalog,
 * deterministic: rows are ordered by score descending, then by path ascending.
 * Rows with a zero score are dropped. The `semanticCandidates` hook plugs in
 * Vectorize kNN; its 0..1 scores are blended in additively.
 */
export async function searchCatalog(
  query: string,
  options: SearchCatalogOptions
): Promise<SearchResult[]> {
  return (await searchCatalogDetailed(query, options)).results;
}

/**
 * The single pass behind `searchCatalog`. It also reports whether the fail-closed
 * guarded gate withheld rows the query matched, so the caller gets both the
 * results and the hidden-guarded signal from one ranking pass (and one semantic
 * candidate list) instead of re-running the search with `includeGuarded: true`.
 */
export async function searchCatalogDetailed(
  query: string,
  options: SearchCatalogOptions
): Promise<CatalogSearchOutcome> {
  const { catalog, semanticCandidates = noSemanticCandidates } = options;
  const includeGuarded = options.includeGuarded === true;
  const limit = Math.max(1, Math.floor(options.limit ?? DEFAULT_SEARCH_LIMIT));
  const index = indexFor(catalog);
  const prepared = prepareQuery(query, index);
  if (!prepared) {
    return { results: [], hiddenGuardedMatches: false, usedSemantic: false };
  }

  const rows: SearchResult[] = [];
  const byPath = new Map<string, SearchResult>();
  let smallestLexicalScore = Number.POSITIVE_INFINITY;
  // A withheld guarded row the query matched still leaves a signal: the caller's
  // empty-state answer names those rows. Score guarded rows on this pass too so
  // that answer costs no second embedding or Vectorize query.
  let hiddenGuardedMatches = false;
  for (const row of Object.values(catalog)) {
    if (options.allowedPaths && !options.allowedPaths.includes(row.path)) continue;
    const indexed = index.rows.get(row.path);
    if (!indexed) continue;
    const score = lexicalScore(prepared, row, indexed);
    if (isGuardedRow(row) && !includeGuarded) {
      if (score > 0) hiddenGuardedMatches = true;
      continue;
    }
    if (score <= 0) continue;
    if (score < smallestLexicalScore) smallestLexicalScore = score;
    const scored: SearchResult = {
      path: row.path,
      kind: row.kind,
      summary: row.summary,
      tags: row.tags,
      score,
      inputSchema: options.cloudAgentAuthority
        ? cloudAgentAuthorityInputSchema(options.cloudAgentAuthority, row.path)
        : row.inputSchema,
      ...(isGuardedRow(row) ? { requiresApproval: true as const } : {}),
    };
    rows.push(scored);
    byPath.set(row.path, scored);
  }

  // Blend in semantic candidates. A semantic hit on a row the lexical pass
  // missed is admitted at a score strictly below the token band: scale against
  // the smaller of the observed lexical minimum and the theoretical single-unit
  // minimum so every token/exact hit strictly outranks a semantic-only hit.
  let candidates: Array<{ path: string; score: number }> = [];
  let usedSemantic = false;
  if (semanticCandidates !== noSemanticCandidates) {
    try {
      candidates = await semanticCandidates(query, limit);
      usedSemantic = true;
    } catch (error) {
      console.warn(
        `[kilo-mcp] semantic search degraded to token-only results: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }
  }
  const theoreticalMinLexical =
    (prepared.minUnitWeight * BLOB_FALLBACK_WEIGHT * OVERLAP_WEIGHT) / prepared.totalWeight;
  const minLexicalScore = Math.min(smallestLexicalScore, theoreticalMinLexical);
  for (const candidate of candidates) {
    const row = catalog[candidate.path];
    if (!row) continue;
    if (options.allowedPaths && !options.allowedPaths.includes(row.path)) continue;
    // A semantic candidate must not smuggle a guarded row past the same gate
    // the lexical pass applies; the withheld candidate is the semantic form of
    // a hidden match and feeds the same single-pass signal.
    if (isGuardedRow(row) && !includeGuarded) {
      if (candidate.score > 0) hiddenGuardedMatches = true;
      continue;
    }
    const existing = byPath.get(row.path);
    if (existing) {
      existing.score += candidate.score * SEMANTIC_WEIGHT;
    } else {
      const admitted: SearchResult = {
        path: row.path,
        kind: row.kind,
        summary: row.summary,
        tags: row.tags,
        score: candidate.score * minLexicalScore * 0.5,
        inputSchema: options.cloudAgentAuthority
          ? cloudAgentAuthorityInputSchema(options.cloudAgentAuthority, row.path)
          : row.inputSchema,
        ...(isGuardedRow(row) ? { requiresApproval: true as const } : {}),
      };
      if (admitted.score > 0) {
        rows.push(admitted);
        byPath.set(row.path, admitted);
      }
    }
  }

  rows.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.path.localeCompare(b.path)));
  return {
    results: rows.slice(0, limit),
    hiddenGuardedMatches,
    usedSemantic,
  };
}
