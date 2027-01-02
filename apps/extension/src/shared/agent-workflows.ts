/* eslint-disable max-lines -- Single domain module for workflow types, validation, search, and formatting; splitting would scatter the contract. */
import { z } from 'zod';
import { sanitizeTabContextText } from './tab-context-sanitize';

export const MAX_WORKFLOW_COUNT = 100;
export const MAX_WORKFLOW_SCRIPT_LENGTH = 32_000;
export const MAX_WORKFLOW_NAME_LENGTH = 80;
export const MAX_WORKFLOW_DESCRIPTION_LENGTH = 300;
export const MAX_WORKFLOW_PARAM_COUNT = 10;
export const MAX_WORKFLOW_PARAM_NAME_LENGTH = 40;
export const MAX_WORKFLOW_PARAM_DESCRIPTION_LENGTH = 150;
export const MAX_WORKFLOW_PARAM_EXAMPLE_LENGTH = 120;
export const MAX_WORKFLOW_PAGES_PER_RUN = 20;
export const MAX_WORKFLOW_STATE_LENGTH = 16_000;
export const WORKFLOW_INDEX_ENTRY_COUNT = 20;
export const WORKFLOW_SEARCH_RESULT_COUNT = 10;
export const WORKFLOW_PAGE_EVAL_TIMEOUT_MS = 30_000;
export const WORKFLOW_NAVIGATION_TIMEOUT_MS = 30_000;

const WORKFLOW_INDEX_PREVIEW_LENGTH = 80;

export interface AgentWorkflowParam {
  name: string;
  description: string;
  example?: string | undefined;
  required?: boolean | undefined;
}

export interface AgentWorkflow {
  id: string;
  name: string;
  description: string;
  scopeOrigin: string;
  pathPrefix?: string | undefined;
  startUrl?: string | undefined;
  params?: AgentWorkflowParam[] | undefined;
  script: string;
  approvedScriptHash?: string | undefined;
  createdAt: number;
  updatedAt: number;
}

/**
 * Lightweight workflow record stored in the metadata index and used by
 * search/preflight paths that never need the script body.
 */
export type AgentWorkflowMetadata = Omit<AgentWorkflow, 'script'>;

export type AgentWorkflowInput = Omit<
  AgentWorkflow,
  'id' | 'createdAt' | 'updatedAt' | 'approvedScriptHash'
> & {
  approvedScriptHash?: string | undefined;
};

export interface PendingAgentWorkflowDraft {
  workflowId?: string | undefined;
  name: string;
  description: string;
  scopeOrigin: string;
  pathPrefix?: string | null | undefined;
  startUrl?: string | null | undefined;
  params?: AgentWorkflowParam[] | undefined;
  script: string;
  createdAt: number;
}

export interface AgentWorkflowSettings {
  allowWorkflowsInSafeMode: boolean;
  autoApproveWorkflowChanges: boolean;
  autoApproveWorkflowRuns: boolean;
}

export const agentWorkflowParamSchema = z
  .object({
    description: z.string().max(MAX_WORKFLOW_PARAM_DESCRIPTION_LENGTH),
    example: z.string().max(MAX_WORKFLOW_PARAM_EXAMPLE_LENGTH).optional(),
    name: z.string().min(1).max(MAX_WORKFLOW_PARAM_NAME_LENGTH),
    required: z.boolean().optional(),
  })
  .strip();

const workflowParamsSchema = z.array(agentWorkflowParamSchema).max(MAX_WORKFLOW_PARAM_COUNT);

/**
 * Single source of truth for shared workflow field definitions and constraints.
 * Every workflow schema below derives from this base so validation rules cannot drift.
 */
export const agentWorkflowBaseSchema = z
  .object({
    description: z.string().max(MAX_WORKFLOW_DESCRIPTION_LENGTH),
    name: z.string().max(MAX_WORKFLOW_NAME_LENGTH),
    params: workflowParamsSchema.optional(),
    pathPrefix: z.string().optional(),
    scopeOrigin: z.string(),
    script: z.string().max(MAX_WORKFLOW_SCRIPT_LENGTH),
    startUrl: z.string().optional(),
  })
  .strip();

export const agentWorkflowSchema = agentWorkflowBaseSchema
  .extend({
    approvedScriptHash: z.string().optional(),
    createdAt: z.number(),
    id: z.string().min(1),
    updatedAt: z.number(),
  })
  .strip();

export const agentWorkflowMetadataSchema = agentWorkflowBaseSchema
  .omit({ script: true })
  .extend({
    approvedScriptHash: z.string().optional(),
    createdAt: z.number(),
    id: z.string().min(1),
    updatedAt: z.number(),
  })
  .strip();

export const agentWorkflowInputSchema = agentWorkflowBaseSchema
  .extend({
    approvedScriptHash: z.string().optional(),
  })
  .strip();

export const storedAgentWorkflowsSchema = z.array(z.unknown());

export const storedWorkflowIdentitySchema = z
  .object({
    id: z.string(),
  })
  .strip();

export const storedWorkflowMetadataIndexSchema = z
  .object({
    metadata: z.array(z.unknown()),
    revision: z.string().min(1),
  })
  .strip();

export const pendingAgentWorkflowDraftSchema = agentWorkflowBaseSchema
  .omit({ pathPrefix: true, startUrl: true })
  .extend({
    createdAt: z.number(),
    pathPrefix: z.string().nullable().optional(),
    startUrl: z.string().nullable().optional(),
    workflowId: z.string().optional(),
  })
  .strip();

export const agentWorkflowSettingsSchema = z
  .object({
    allowWorkflowsInSafeMode: z.boolean(),
    autoApproveWorkflowChanges: z.boolean().default(false),
    autoApproveWorkflowRuns: z.boolean().default(false),
  })
  .strip();

export const DEFAULT_WORKFLOW_SETTINGS: AgentWorkflowSettings = {
  allowWorkflowsInSafeMode: false,
  autoApproveWorkflowChanges: false,
  autoApproveWorkflowRuns: false,
};

/**
 * Compute the SHA-256 hex digest of a workflow script.
 * Used to detect script changes and invalidate approvals.
 */
export const hashWorkflowScript = async (script: string): Promise<string> => {
  const encoder = new TextEncoder();
  const data = encoder.encode(script);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  const hashBytes = [...new Uint8Array(hashBuffer)];
  return hashBytes.map(byte => byte.toString(16).padStart(2, '0')).join('');
};

const MAX_PATH_DECODE_PASSES = 5;

const normalizePathCompatibility = (value: string): string =>
  value
    .normalize('NFKC')
    .replaceAll(/[\u3002\uFF61]/g, '.')
    .replaceAll(/[\u2044\u2215\u2216\u2571\u2572]/g, '/')
    .replaceAll(/[\u233F-\u2342\u2349\u244A]/g, '/')
    .replaceAll(/[\u27C8\u27C9\u27CB-\u27CD]/g, '/')
    .replaceAll(/[\u29B8\u29C4\u29C5\u29F5-\u29F9]/g, '/')
    .replaceAll(/[\u2A0F\u2AEE\u2AFB\u2AFD\u2E4A]/g, '/')
    .replaceAll(/[\u00F7\u2298\u22C7\u2797\u29BC\u2A38\uA718]/g, '/')
    .replaceAll(
      /[\u{1D194}\u{1D195}\u{1D199}\u{1D1A9}\u{1F10D}\u{1F10F}\u{1F16E}\u{1F67C}\u{1F67D}\u{E002F}\u{E005C}]/gu,
      '/'
    );

const normalizePathSeparators = (value: string): string =>
  normalizePathCompatibility(value)
    .replaceAll('\\', '/')
    .replaceAll(/\/{2,}/g, '/');

const isIgnorableSegmentCharacter = (character: string): boolean => {
  const code = character.codePointAt(0) ?? 0;
  return (
    code <= 31 ||
    code === 0x18_06 ||
    (code >= 127 && code <= 159) ||
    /\s/u.test(character) ||
    /\p{Cf}/u.test(character) ||
    /\p{M}/u.test(character) ||
    /\p{Default_Ignorable_Code_Point}/u.test(character)
  );
};

const dotSegmentStem = (segment: string): string => {
  const head = segment.split(/[;?#]/, 1)[0] ?? '';
  let stem = '';
  for (const character of head) {
    if (!isIgnorableSegmentCharacter(character)) {
      stem += character;
    }
  }
  return stem;
};

const resolveDotSegments = (value: string): string => {
  const compatibilityValue = normalizePathSeparators(value);
  const resolved: string[] = [];
  let lastWasDotSegment = false;

  for (const segment of compatibilityValue.split('/')) {
    if (segment !== '') {
      const stem = dotSegmentStem(segment);
      if (stem === '.') {
        lastWasDotSegment = true;
      } else if (stem === '..') {
        resolved.pop();
        lastWasDotSegment = true;
      } else if (stem !== '') {
        resolved.push(segment);
        lastWasDotSegment = false;
      }
    }
  }

  const normalized = `/${resolved.join('/')}`;
  if ((compatibilityValue.endsWith('/') || lastWasDotSegment) && !normalized.endsWith('/')) {
    return `${normalized}/`;
  }
  return normalized;
};

const PERCENT_ESCAPE_RUN = /(?:%[0-9a-fA-F]{2})+/g;
const MALFORMED_PERCENT_ESCAPE = /%(?![0-9a-fA-F]{2})/;

const decodePercentPass = (value: string, strictMalformed: boolean): string | undefined => {
  if (strictMalformed && MALFORMED_PERCENT_ESCAPE.test(value)) {
    return undefined;
  }
  let malformed = false;
  const decoded = value.replaceAll(PERCENT_ESCAPE_RUN, run => {
    try {
      return decodeURIComponent(run);
    } catch {
      malformed = true;
      return run;
    }
  });
  return malformed ? undefined : decoded;
};

const PERCENT_ESCAPE_TOKEN = /(%[0-9a-fA-F]{2})/;

const encodePathChunk = (value: string): string => {
  if (value.includes('%')) {
    return value;
  }
  try {
    return encodeURI(value);
  } catch {
    return value;
  }
};

const canonicalizeRawPath = (value: string): string =>
  normalizePathSeparators(value)
    .split(PERCENT_ESCAPE_TOKEN)
    .map((part, index) => (index % 2 === 1 ? part.toUpperCase() : encodePathChunk(part)))
    .join('');

const buildPathRepresentations = (value: string): string[] | undefined => {
  let source = canonicalizeRawPath(value);
  const representations = [resolveDotSegments(source)];
  for (let pass = 0; pass < MAX_PATH_DECODE_PASSES; pass++) {
    if (!source.includes('%')) {
      return representations;
    }
    const decoded = decodePercentPass(source, pass === 0);
    if (decoded === undefined) {
      return undefined;
    }
    const normalizedSource = normalizePathSeparators(decoded);
    if (normalizedSource === source) {
      return representations;
    }
    representations.push(resolveDotSegments(normalizedSource));
    source = normalizedSource;
  }
  return source.includes('%') ? undefined : representations;
};

const extractRawPathname = (url: string, fallback: string): string => {
  const cleaned = url.replaceAll(/[\t\n\r]/g, '');
  const schemeEnd = cleaned.indexOf('://');
  if (schemeEnd === -1) {
    return fallback;
  }
  const authorityAndPath = cleaned.slice(schemeEnd + 3);
  const pathStart = authorityAndPath.search(/[/?#\\]/);
  if (
    pathStart === -1 ||
    (authorityAndPath[pathStart] !== '/' && authorityAndPath[pathStart] !== '\\')
  ) {
    return '/';
  }
  const pathAndQuery = authorityAndPath.slice(pathStart);
  const hashStart = pathAndQuery.indexOf('#');
  const withoutHash = hashStart === -1 ? pathAndQuery : pathAndQuery.slice(0, hashStart);
  const queryStart = withoutHash.indexOf('?');
  return queryStart === -1 ? withoutHash : withoutHash.slice(0, queryStart);
};

const normalizeScopeOrigin = (value: string): string | undefined => {
  try {
    const parsed = new URL(value);
    return parsed.href === `${parsed.origin}/` ? parsed.origin : undefined;
  } catch {
    return undefined;
  }
};

const matchesNormalizedPath = (pathname: string, pathPrefix: string): boolean => {
  if (!pathPrefix.startsWith('/')) {
    return false;
  }

  const prefixRepresentations = buildPathRepresentations(pathPrefix);
  if (prefixRepresentations === undefined) {
    return false;
  }

  const [rawPrefix] = prefixRepresentations;
  if (rawPrefix === undefined) {
    return false;
  }
  const rawNormalized = canonicalizeRawPath(pathname);
  const rawResolved = resolveDotSegments(rawNormalized);
  if (!rawNormalized.startsWith(rawPrefix) || !rawResolved.startsWith(rawPrefix)) {
    return false;
  }

  const matchesRemainingPrefixes = (path: string, startPass: number): boolean => {
    for (let pass = startPass; pass < MAX_PATH_DECODE_PASSES; pass++) {
      const prefix =
        prefixRepresentations[Math.min(pass + 1, prefixRepresentations.length - 1)] ?? rawPrefix;
      if (!path.startsWith(prefix)) {
        return false;
      }
    }
    return true;
  };

  let current = rawNormalized;
  for (let pass = 0; pass < MAX_PATH_DECODE_PASSES; pass++) {
    if (!current.includes('%')) {
      const normalized = resolveDotSegments(normalizePathSeparators(current));
      return matchesRemainingPrefixes(normalized, pass);
    }
    const decoded = decodePercentPass(current, pass === 0);
    if (decoded === undefined) {
      return false;
    }
    const normalizedSource = normalizePathSeparators(decoded);
    const normalized = resolveDotSegments(normalizedSource);
    const prefixAtPass =
      prefixRepresentations[Math.min(pass + 1, prefixRepresentations.length - 1)] ?? rawPrefix;
    if (!normalized.startsWith(prefixAtPass)) {
      return false;
    }
    if (normalizedSource === current) {
      return matchesRemainingPrefixes(normalized, pass + 1);
    }
    current = normalizedSource;
  }
  return false;
};

/**
 * Check whether a URL falls within a workflow's scope.
 * Requires origin equality. If pathPrefix is set, requires the raw and
 * percent-decoded, separator-normalized, dot-resolved pathname to start with it.
 * Plain startsWith semantics: `/wish` matches `/wishlist`.
 */
export const matchesWorkflowScope = (
  workflow: Pick<AgentWorkflow, 'scopeOrigin' | 'pathPrefix'>,
  url: string
): boolean => {
  try {
    const parsed = new URL(url);
    const scopeOrigin = normalizeScopeOrigin(workflow.scopeOrigin);
    if (scopeOrigin === undefined || parsed.origin !== scopeOrigin) {
      return false;
    }

    if (workflow.pathPrefix !== undefined && workflow.pathPrefix !== '') {
      const trimmedUrl = url.trim();
      const rawPathname = extractRawPathname(trimmedUrl, parsed.pathname);
      return (
        matchesNormalizedPath(parsed.pathname, workflow.pathPrefix) &&
        matchesNormalizedPath(rawPathname, workflow.pathPrefix)
      );
    }

    return true;
  } catch {
    return false;
  }
};

const collapseWhitespace = (value: string): string => value.trim().replaceAll(/\s+/g, ' ');

const singleLinePreview = (value: string, maxLength: number): string => {
  const collapsed = collapseWhitespace(value);
  if (collapsed.length <= maxLength) {
    return collapsed;
  }
  return collapsed.slice(0, maxLength);
};

const sortByUpdatedAtDesc = <TItem extends { updatedAt: number }>(
  items: readonly TItem[]
): TItem[] => [...items].toSorted((left, right) => right.updatedAt - left.updatedAt);

export const formatWorkflowScope = (workflow: {
  pathPrefix?: string | null | undefined;
  scopeOrigin: string;
}): string => workflow.scopeOrigin + (workflow.pathPrefix ?? '');

/**
 * Search workflows, filtered by an optional query.
 * Without a query: workflows scoped to currentUrl, newest first.
 * With a query: case-insensitive substring match on name, description,
 * scopeOrigin, and pathPrefix across ALL workflows — a workflow saved for
 * another site is still findable (its startUrl lets it run from anywhere).
 * In-scope matches rank first. Capped at WORKFLOW_SEARCH_RESULT_COUNT.
 */
export const searchAgentWorkflows = <TWorkflow extends AgentWorkflowMetadata>(
  workflows: readonly TWorkflow[],
  currentUrl: string,
  query?: string
): TWorkflow[] => {
  const trimmedQuery = (query ?? '').trim();

  if (trimmedQuery.length === 0) {
    const inScope = workflows.filter(workflow => matchesWorkflowScope(workflow, currentUrl));
    return sortByUpdatedAtDesc(inScope).slice(0, WORKFLOW_SEARCH_RESULT_COUNT);
  }

  const lowerQuery = trimmedQuery.toLowerCase();
  const matches = workflows.filter(workflow => {
    const corpus = [
      workflow.name,
      workflow.description,
      workflow.scopeOrigin,
      workflow.pathPrefix ?? '',
    ]
      .join(' ')
      .toLowerCase();
    return corpus.includes(lowerQuery);
  });

  const ranked = matches.toSorted((left, right) => {
    const leftInScope = matchesWorkflowScope(left, currentUrl) ? 0 : 1;
    const rightInScope = matchesWorkflowScope(right, currentUrl) ? 0 : 1;
    return leftInScope - rightInScope || right.updatedAt - left.updatedAt;
  });

  return ranked.slice(0, WORKFLOW_SEARCH_RESULT_COUNT);
};

/**
 * Format a system-environment index of workflows scoped to currentUrl.
 * Mirrors formatAgentMemoryIndex: opening tag, one line per entry sorted by updatedAt desc,
 * a remaining-count line when entries were cut, closing tag.
 * Returns undefined when no workflow matches.
 */
export const formatAgentWorkflowIndex = (
  workflows: readonly AgentWorkflow[],
  currentUrl: string
): string | undefined => {
  const inScope = workflows.filter(workflow => matchesWorkflowScope(workflow, currentUrl));
  if (inScope.length === 0) {
    return undefined;
  }

  const newest = sortByUpdatedAtDesc(inScope).slice(0, WORKFLOW_INDEX_ENTRY_COUNT);
  const lines = newest.map(workflow => {
    const preview = sanitizeTabContextText(
      singleLinePreview(workflow.description || workflow.name, WORKFLOW_INDEX_PREVIEW_LENGTH)
    );
    const scope = formatWorkflowScope(workflow);
    const params = workflow.params ?? [];
    const paramsSuffix =
      params.length === 0
        ? ''
        : ` (inputs: ${params.map(param => sanitizeTabContextText(param.name)).join(', ')})`;

    return `- [${workflow.id}] ${sanitizeTabContextText(workflow.name)} — ${preview} (${scope})${paramsSuffix}`;
  });

  const remaining = inScope.length - WORKFLOW_INDEX_ENTRY_COUNT;
  if (remaining > 0) {
    lines.push(`(${remaining} more workflows — use search_workflows to find them.)`);
  }

  return `<workflows count="${inScope.length}">\n${lines.join('\n')}\n</workflows>`;
};

/**
 * List declared required params that the run input does not provide.
 */
export const findMissingRequiredParams = (
  workflow: Pick<AgentWorkflow, 'params'>,
  input: Record<string, unknown> | undefined
): AgentWorkflowParam[] =>
  (workflow.params ?? []).filter(
    param => param.required === true && (input === undefined || input[param.name] === undefined)
  );

/**
 * Build an actionable error message for missing required params.
 * Names each missing param with its description and example so the caller
 * (an agent or the run form) can supply values without reading the script.
 */
export const formatMissingParamsError = (missing: readonly AgentWorkflowParam[]): string => {
  const details = missing
    .map(param => {
      const example = param.example === undefined ? '' : ` (e.g. ${JSON.stringify(param.example)})`;
      return `"${param.name}" — ${param.description}${example}`;
    })
    .join('; ');
  const exampleInput = JSON.stringify(
    Object.fromEntries(missing.map(param => [param.name, param.example ?? '<value>']))
  );

  return `Missing required input: ${details}. Call run_workflow again with input: ${exampleInput}.`;
};

/**
 * Check whether a workflow's current script matches the approved hash.
 * Returns false when approvedScriptHash is absent, not just when it differs.
 */
export const isWorkflowApproved = async (
  workflow: Pick<AgentWorkflow, 'script' | 'approvedScriptHash'>
): Promise<boolean> => {
  if (workflow.approvedScriptHash === undefined) {
    return false;
  }
  const currentHash = await hashWorkflowScript(workflow.script);
  return currentHash === workflow.approvedScriptHash;
};
