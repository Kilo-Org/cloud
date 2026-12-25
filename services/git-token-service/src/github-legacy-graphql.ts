import {
  Kind,
  OperationTypeNode,
  valueFromASTUntyped,
  type ArgumentNode,
  type FieldNode,
  type FragmentDefinitionNode,
  type OperationDefinitionNode,
  type SelectionSetNode,
  type ValueNode,
} from 'graphql';
import { z } from 'zod';
import { MAX_GITHUB_LEGACY_GRAPHQL_BYTES } from '@kilocode/worker-utils/scm-capability-contract';
import { decodePathnameIteratively } from './github-legacy-policy.js';
import { parseGitHubGraphqlDocument } from './github-graphql-parse-cache.js';

export type LegacyGitHubGraphqlFailureReason =
  | 'missing_graphql_body'
  | 'invalid_upstream_request'
  | 'repository_mismatch'
  | 'operation_not_allowed';

export type LegacyGitHubGraphqlDecision =
  | { allowed: true; repositoryNodeIds: string[] }
  | { allowed: false; reason: LegacyGitHubGraphqlFailureReason };

export const MAX_LEGACY_GRAPHQL_BODY_BYTES = MAX_GITHUB_LEGACY_GRAPHQL_BYTES;
const MAX_GRAPHQL_QUERY_CHARS = 65_536;
const MAX_SELECTION_DEPTH = 32;
const MAX_SELECTION_FIELDS = 512;
const MAX_INPUT_INSPECTION_DEPTH = 16;
export const MAX_INPUT_INSPECTION_NODES = 4096;

const requestSchema = z
  .object({
    query: z.string().min(1).max(MAX_GRAPHQL_QUERY_CHARS),
    variables: z.record(z.string(), z.unknown()).nullable().optional(),
    operationName: z.string().min(1).nullable().optional(),
  })
  .strict();

const REPO_SEGMENT = /^[a-z0-9_.-]+$/i;
const FORBIDDEN_ORGANIZATION_FIELDS: Record<string, true> = {
  auditLog: true,
  domains: true,
  ipAllowListEntries: true,
  members: true,
  membersWithRole: true,
  outsideCollaborators: true,
  packages: true,
  pendingMembers: true,
  projectsV2: true,
  repositories: true,
  samlIdentityProvider: true,
  team: true,
  teams: true,
};
const ALLOWED_SEARCH_TYPES: Record<string, true> = {
  ISSUE: true,
  ISSUE_ADVANCED: true,
};
const createCommitBranchSchema = z.object({
  branch: z.object({
    repositoryNameWithOwner: z.unknown().optional(),
    id: z.string().min(1).optional(),
  }),
});

function allow(repositoryNodeIds: string[] = []): LegacyGitHubGraphqlDecision {
  return { allowed: true, repositoryNodeIds };
}

function deny(reason: LegacyGitHubGraphqlFailureReason): LegacyGitHubGraphqlDecision {
  return { allowed: false, reason };
}

function parseJsonBody(
  contentType: string | undefined,
  body: Uint8Array | undefined
):
  | { ok: true; value: unknown }
  | { ok: false; reason: 'missing_graphql_body' | 'invalid_upstream_request' } {
  if (!body || body.byteLength === 0) {
    return { ok: false, reason: 'missing_graphql_body' };
  }
  if (
    contentType?.split(';', 1)[0].trim().toLowerCase() !== 'application/json' ||
    body.byteLength > MAX_LEGACY_GRAPHQL_BODY_BYTES
  ) {
    return { ok: false, reason: 'invalid_upstream_request' };
  }
  try {
    return {
      ok: true,
      value: JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(body)),
    };
  } catch {
    return { ok: false, reason: 'invalid_upstream_request' };
  }
}

function selectOperation(
  operations: readonly OperationDefinitionNode[],
  operationName: string | null | undefined
): OperationDefinitionNode | null {
  if (operationName) {
    const matches = operations.filter(operation => operation.name?.value === operationName);
    return matches.length === 1 ? (matches[0] ?? null) : null;
  }
  return operations.length === 1 ? (operations[0] ?? null) : null;
}

function isMatchingRepositoryPair(
  owner: unknown,
  name: unknown,
  repository: { owner: string; repo: string }
): boolean {
  return (
    typeof owner === 'string' &&
    typeof name === 'string' &&
    REPO_SEGMENT.test(owner) &&
    REPO_SEGMENT.test(name) &&
    owner.toLowerCase() === repository.owner &&
    name.toLowerCase() === repository.repo
  );
}

function isMatchingNameWithOwner(
  value: unknown,
  repository: { owner: string; repo: string }
): boolean {
  if (typeof value !== 'string') return false;
  const parts = value.split('/');
  if (parts.length !== 2) return false;
  return isMatchingRepositoryPair(parts[0], parts[1], repository);
}

type SearchToken =
  | { kind: 'lparen' | 'rparen'; depth: number }
  | { kind: 'word'; raw: string; depth: number; hasQuotes: boolean };

function tokenizeSearchQuery(value: string): SearchToken[] | null {
  const tokens: SearchToken[] = [];
  let depth = 0;
  let inQuote = false;
  let current = '';
  let currentHasQuotes = false;
  let currentDepth = 0;

  const flush = () => {
    if (current.length > 0) {
      tokens.push({ kind: 'word', raw: current, depth: currentDepth, hasQuotes: currentHasQuotes });
      current = '';
      currentHasQuotes = false;
    }
  };

  for (let index = 0; index < value.length; index++) {
    const ch = value[index];
    if (inQuote) {
      if (ch === '\\' && index + 1 < value.length) {
        current += ch + value[++index];
        continue;
      }
      current += ch;
      if (ch === '"') inQuote = false;
      continue;
    }
    if (/\s/.test(ch)) {
      flush();
      continue;
    }
    if (ch === '(') {
      flush();
      tokens.push({ kind: 'lparen', depth });
      depth++;
      continue;
    }
    if (ch === ')') {
      flush();
      depth--;
      if (depth < 0) return null;
      tokens.push({ kind: 'rparen', depth });
      continue;
    }
    if (current.length === 0) currentDepth = depth;
    if (ch === '"') {
      inQuote = true;
      currentHasQuotes = true;
    }
    current += ch;
  }
  if (inQuote || depth !== 0) return null;
  flush();
  return tokens;
}

function isRepositoryBoundSearchQuery(
  value: unknown,
  repository: { owner: string; repo: string }
): boolean {
  if (typeof value !== 'string') return false;
  const tokens = tokenizeSearchQuery(value);
  if (!tokens) return false;
  const expected = `repo:${repository.owner}/${repository.repo}`;
  let hasExpectedRepo = false;
  for (const token of tokens) {
    if (token.kind !== 'word') continue;
    const lower = token.raw.toLowerCase();
    // Reject top-level OR/NOT outside parenthesized keyword groups so repo:<owner>/<repo> always binds the query.
    if (token.depth === 0 && !token.hasQuotes && (lower === 'or' || lower === 'not')) {
      return false;
    }
    // Reject any repo:/org:/user:/owner: qualifier anywhere (inside groups or quotes too)
    // except an unquoted top-level repo:<sessionOwner>/<sessionRepo>.
    if (/(?:repo|org|user|owner):/i.test(token.raw)) {
      if (token.depth !== 0 || token.hasQuotes || lower !== expected) {
        return false;
      }
      hasExpectedRepo = true;
    }
  }
  return hasExpectedRepo;
}

function isRepositoryResourceUrl(
  value: unknown,
  repository: { owner: string; repo: string }
): boolean {
  if (typeof value !== 'string') return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.hostname !== 'github.com' || url.port !== '') return false;
  if (url.username || url.password || url.hash) return false;
  const decoded = decodePathnameIteratively(url.pathname);
  if (decoded === null || decoded.includes('\\') || /(?:^|\/)\.{1,2}(?:\/|$)/.test(decoded)) {
    return false;
  }
  const normalized = decoded.toLowerCase();
  const prefix = `/${repository.owner}/${repository.repo}`;
  return normalized === prefix || normalized.startsWith(`${prefix}/`);
}

/**
 * Inspects mutation arguments and input objects for repository-binding fields
 * under a strict depth and node-visit budget. Does not filter by mutation name
 * so gh, gh-stack, and wrapper mutations (including createCommitOnBranch) keep
 * working when bound to the session repository.
 */
function inspectMutationInput(
  value: unknown,
  repository: { owner: string; repo: string },
  repositoryNodeIds: Set<string>,
  budget: { visited: number },
  depth = 0
): LegacyGitHubGraphqlFailureReason | null {
  if (++budget.visited > MAX_INPUT_INSPECTION_NODES || depth > MAX_INPUT_INSPECTION_DEPTH) {
    return 'invalid_upstream_request';
  }
  if (typeof value !== 'object' || value === null) return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const failure = inspectMutationInput(item, repository, repositoryNodeIds, budget, depth + 1);
      if (failure !== null) return failure;
    }
    return null;
  }

  let hasOwner = false;
  let ownerValue: unknown;
  let hasName = false;
  let nameValue: unknown;
  let hasRepositoryOwner = false;
  let repositoryOwnerValue: unknown;
  let hasRepositoryName = false;
  let repositoryNameValue: unknown;

  for (const [key, entry] of Object.entries(value)) {
    if (++budget.visited > MAX_INPUT_INSPECTION_NODES) return 'invalid_upstream_request';
    if (key === 'organizationId' || key === 'enterpriseId') {
      return 'operation_not_allowed';
    }
    if (key === 'repositoryNameWithOwner') {
      if (!isMatchingNameWithOwner(entry, repository)) return 'repository_mismatch';
    } else if (key === 'repositoryId') {
      if (typeof entry !== 'string' || entry.length === 0) return 'invalid_upstream_request';
      repositoryNodeIds.add(entry);
    } else if (key === 'owner') {
      hasOwner = true;
      ownerValue = entry;
    } else if (key === 'name') {
      hasName = true;
      nameValue = entry;
    } else if (key === 'repositoryOwner') {
      hasRepositoryOwner = true;
      repositoryOwnerValue = entry;
    } else if (key === 'repositoryName') {
      hasRepositoryName = true;
      repositoryNameValue = entry;
    }
    if (typeof entry === 'object' && entry !== null) {
      const failure = inspectMutationInput(entry, repository, repositoryNodeIds, budget, depth + 1);
      if (failure !== null) return failure;
    }
  }

  if (hasOwner && hasName && !isMatchingRepositoryPair(ownerValue, nameValue, repository)) {
    return 'repository_mismatch';
  }
  if (
    hasRepositoryOwner &&
    hasRepositoryName &&
    !isMatchingRepositoryPair(repositoryOwnerValue, repositoryNameValue, repository)
  ) {
    return 'repository_mismatch';
  }
  return null;
}

/**
 * Repository-binding GraphQL filter for legacy kgh2 capabilities.
 *
 * Unlike kgh3's strict field/shape allowlist, this filter does not restrict
 * operation or mutation names because gh, gh-stack, and wrapper callers send
 * varied operations (including createCommitOnBranch). Instead, it:
 * - allows only scalar-only selections on root viewer, user, and rateLimit fields;
 * - binds repository, organization, repositoryOwner, search, and resource
 *   arguments (owner/name, repositoryNameWithOwner, repo qualifiers, URLs) to
 *   the session repository;
 * - rejects organization member/team fields at every selection depth; and
 * - checks mutation repository selectors while collecting repository node IDs
 *   for caller verification, without rejecting foreign IDs inline.
 * Root node/nodes selections are walked for forbidden fields but their IDs are
 * not bound to the session repository.
 */
export function authorizeLegacyGitHubGraphql(
  input: { contentType?: string; body?: Uint8Array },
  repository: { owner: string; repo: string }
): LegacyGitHubGraphqlDecision {
  const parsedBody = parseJsonBody(input.contentType, input.body);
  if (!parsedBody.ok) return deny(parsedBody.reason);
  const request = requestSchema.safeParse(parsedBody.value);
  if (!request.success) return deny('invalid_upstream_request');

  try {
    const document = parseGitHubGraphqlDocument(request.data.query);
    const operations: OperationDefinitionNode[] = [];
    const fragments = new Map<string, FragmentDefinitionNode>();
    for (const definition of document.definitions) {
      if (definition.kind === Kind.OPERATION_DEFINITION) {
        operations.push(definition);
      } else if (definition.kind === Kind.FRAGMENT_DEFINITION) {
        if (fragments.has(definition.name.value)) return deny('invalid_upstream_request');
        fragments.set(definition.name.value, definition);
      } else {
        return deny('invalid_upstream_request');
      }
    }

    const operation = selectOperation(operations, request.data.operationName);
    if (!operation || operation.operation === OperationTypeNode.SUBSCRIPTION) {
      return deny('operation_not_allowed');
    }

    const variables: Record<string, unknown> = { __proto__: null };
    const declared = new Set<string>();
    for (const definition of operation.variableDefinitions ?? []) {
      const name = definition.variable.name.value;
      if (declared.has(name)) return deny('invalid_upstream_request');
      declared.add(name);
      variables[name] = Object.hasOwn(request.data.variables ?? {}, name)
        ? request.data.variables?.[name]
        : definition.defaultValue
          ? valueFromASTUntyped(definition.defaultValue)
          : undefined;
    }

    const readValue = (node: ValueNode): unknown => {
      if (node.kind === Kind.VARIABLE && !declared.has(node.name.value)) {
        throw new Error('undeclared variable');
      }
      if (node.kind === Kind.OBJECT) {
        const names = node.fields.map(field => field.name.value);
        if (new Set(names).size !== names.length) throw new Error('duplicate input field');
        for (const field of node.fields) readValue(field.value);
      }
      if (node.kind === Kind.LIST) {
        for (const value of node.values) readValue(value);
      }
      return valueFromASTUntyped(node, variables);
    };

    const readArguments = (nodes: readonly ArgumentNode[] | undefined): Record<string, unknown> => {
      const values: Record<string, unknown> = { __proto__: null };
      for (const node of nodes ?? []) {
        if (Object.hasOwn(values, node.name.value)) throw new Error('duplicate argument');
        values[node.name.value] = readValue(node.value);
      }
      return values;
    };

    let fieldCount = 0;
    const repositoryNodeIds = new Set<string>();
    const inputBudget = { visited: 0 };

    const walkSelection = (
      selectionSet: SelectionSetNode,
      depth: number,
      activeFragments: Set<string>,
      visitField: (field: FieldNode) => LegacyGitHubGraphqlFailureReason | null
    ): LegacyGitHubGraphqlFailureReason | null => {
      if (depth > MAX_SELECTION_DEPTH) return 'invalid_upstream_request';
      for (const node of selectionSet.selections) {
        if (++fieldCount > MAX_SELECTION_FIELDS) return 'invalid_upstream_request';
        if (node.kind === Kind.FIELD) {
          const failure = visitField(node);
          if (failure !== null) return failure;
          continue;
        }
        if (node.kind === Kind.INLINE_FRAGMENT) {
          const failure = walkSelection(node.selectionSet, depth + 1, activeFragments, visitField);
          if (failure !== null) return failure;
          continue;
        }
        const fragmentName = node.name.value;
        if (activeFragments.has(fragmentName)) return 'invalid_upstream_request';
        const fragment = fragments.get(fragmentName);
        if (!fragment) return 'invalid_upstream_request';
        activeFragments.add(fragmentName);
        const failure = walkSelection(
          fragment.selectionSet,
          depth + 1,
          activeFragments,
          visitField
        );
        activeFragments.delete(fragmentName);
        if (failure !== null) return failure;
      }
      return null;
    };

    const checkScalarLeafSelection = (
      selectionSet: SelectionSetNode | undefined,
      depth: number,
      activeFragments: Set<string>
    ): LegacyGitHubGraphqlFailureReason | null => {
      if (!selectionSet) return null;
      return walkSelection(selectionSet, depth, activeFragments, field =>
        field.selectionSet ? 'operation_not_allowed' : null
      );
    };

    /**
     * RepositoryOwner is a union interface of User | Organization. Allow only scalar identity
     * fields and the single session repository(name: <repo>), so neither personal User accounts
     * (starredRepositories, topRepositories, gists, organizations, issues, pullRequests) nor
     * Organization accounts (membersWithRole, teams, repositories, etc.) can traverse elsewhere.
     */
    const checkRepositoryOwnerSelection = (
      selectionSet: SelectionSetNode | undefined,
      depth: number,
      activeFragments: Set<string>
    ): LegacyGitHubGraphqlFailureReason | null => {
      if (!selectionSet) return null;
      return walkSelection(selectionSet, depth, activeFragments, field => {
        const name = field.name.value;
        if (Object.hasOwn(FORBIDDEN_ORGANIZATION_FIELDS, name)) return 'operation_not_allowed';
        if (name === 'repository') {
          const args = readArguments(field.arguments);
          if (
            typeof args.name !== 'string' ||
            !REPO_SEGMENT.test(args.name) ||
            args.name.toLowerCase() !== repository.repo
          ) {
            return 'repository_mismatch';
          }
          if (args.followRenames === true) return 'operation_not_allowed';
          return checkNestedSelection(field.selectionSet, depth + 1, activeFragments);
        }
        if (field.selectionSet) return 'operation_not_allowed';
        return null;
      });
    };

    const checkOrganizationSelection = (
      selectionSet: SelectionSetNode | undefined,
      depth: number,
      activeFragments: Set<string>
    ): LegacyGitHubGraphqlFailureReason | null => {
      if (!selectionSet) return null;
      return walkSelection(selectionSet, depth, activeFragments, field => {
        const name = field.name.value;
        if (Object.hasOwn(FORBIDDEN_ORGANIZATION_FIELDS, name)) return 'operation_not_allowed';
        if (name === 'repository') {
          const args = readArguments(field.arguments);
          if (
            typeof args.name !== 'string' ||
            !REPO_SEGMENT.test(args.name) ||
            args.name.toLowerCase() !== repository.repo
          ) {
            return 'repository_mismatch';
          }
          if (args.followRenames === true) return 'operation_not_allowed';
        }
        return checkNestedSelection(field.selectionSet, depth + 1, activeFragments);
      });
    };

    const checkNestedSelection = (
      selectionSet: SelectionSetNode | undefined,
      depth: number,
      activeFragments: Set<string>
    ): LegacyGitHubGraphqlFailureReason | null => {
      if (!selectionSet) return null;
      return walkSelection(selectionSet, depth, activeFragments, field => {
        const name = field.name.value;
        // Enforce forbidden organization/member/team fields at every depth (including
        // repository.owner ... on Organization, node(id:) ... on Organization, and fragments).
        if (Object.hasOwn(FORBIDDEN_ORGANIZATION_FIELDS, name)) return 'operation_not_allowed';
        if (name === 'repository' && field.arguments && field.arguments.length > 0) {
          const args = readArguments(field.arguments);
          if (Object.hasOwn(args, 'owner') || Object.hasOwn(args, 'name')) {
            if (Object.hasOwn(args, 'owner')) {
              if (!isMatchingRepositoryPair(args.owner, args.name, repository)) {
                return 'repository_mismatch';
              }
            } else if (
              typeof args.name !== 'string' ||
              !REPO_SEGMENT.test(args.name) ||
              args.name.toLowerCase() !== repository.repo
            ) {
              return 'repository_mismatch';
            }
          }
          if (args.followRenames === true) return 'operation_not_allowed';
        }
        if (name === 'organization') {
          if (field.arguments && field.arguments.length > 0) {
            const args = readArguments(field.arguments);
            if (typeof args.login !== 'string' || args.login.toLowerCase() !== repository.owner) {
              return 'repository_mismatch';
            }
          }
          return checkOrganizationSelection(field.selectionSet, depth + 1, activeFragments);
        }
        if (name === 'repositoryOwner') {
          if (field.arguments && field.arguments.length > 0) {
            const args = readArguments(field.arguments);
            if (typeof args.login !== 'string' || args.login.toLowerCase() !== repository.owner) {
              return 'repository_mismatch';
            }
          }
          return checkRepositoryOwnerSelection(field.selectionSet, depth + 1, activeFragments);
        }
        if (name === 'owner') {
          return checkRepositoryOwnerSelection(field.selectionSet, depth + 1, activeFragments);
        }
        return checkNestedSelection(field.selectionSet, depth + 1, activeFragments);
      });
    };

    const inspectRootQueryField = (field: FieldNode): LegacyGitHubGraphqlFailureReason | null => {
      const name = field.name.value;
      const args = readArguments(field.arguments);
      if (name === '__typename') return field.selectionSet ? 'invalid_upstream_request' : null;
      if (name === '__type') {
        if (typeof args.name !== 'string' || args.name.length === 0 || !field.selectionSet) {
          return 'invalid_upstream_request';
        }
        return checkNestedSelection(field.selectionSet, 1, new Set());
      }
      if (name === 'rateLimit') {
        return checkScalarLeafSelection(field.selectionSet, 1, new Set());
      }
      if (name === 'viewer' || name === 'user') {
        return checkScalarLeafSelection(field.selectionSet, 1, new Set());
      }
      if (name === 'repository') {
        if (!isMatchingRepositoryPair(args.owner, args.name, repository)) {
          return 'repository_mismatch';
        }
        if (args.followRenames === true) return 'operation_not_allowed';
        return checkNestedSelection(field.selectionSet, 1, new Set());
      }
      if (name === 'organization') {
        if (typeof args.login !== 'string' || args.login.toLowerCase() !== repository.owner) {
          return 'repository_mismatch';
        }
        return checkOrganizationSelection(field.selectionSet, 1, new Set());
      }
      if (name === 'repositoryOwner') {
        if (typeof args.login !== 'string' || args.login.toLowerCase() !== repository.owner) {
          return 'repository_mismatch';
        }
        return checkRepositoryOwnerSelection(field.selectionSet, 1, new Set());
      }
      if (name === 'search') {
        if (typeof args.type !== 'string' || !Object.hasOwn(ALLOWED_SEARCH_TYPES, args.type)) {
          return 'operation_not_allowed';
        }
        if (!isRepositoryBoundSearchQuery(args.query, repository)) {
          return 'repository_mismatch';
        }
        return checkNestedSelection(field.selectionSet, 1, new Set());
      }
      if (name === 'resource') {
        if (!isRepositoryResourceUrl(args.url, repository)) {
          return 'repository_mismatch';
        }
        return checkNestedSelection(field.selectionSet, 1, new Set());
      }
      if (name === 'node' || name === 'nodes') {
        return checkNestedSelection(field.selectionSet, 1, new Set());
      }
      return 'operation_not_allowed';
    };

    const inspectRootMutationField = (
      field: FieldNode
    ): LegacyGitHubGraphqlFailureReason | null => {
      const name = field.name.value;
      if (name === '__typename') return field.selectionSet ? 'invalid_upstream_request' : null;
      const args = readArguments(field.arguments);
      if (name === 'createCommitOnBranch') {
        const parsedInput = createCommitBranchSchema.safeParse(args.input);
        if (!parsedInput.success) {
          return 'invalid_upstream_request';
        }
        const { branch } = parsedInput.data;
        if (branch.repositoryNameWithOwner !== undefined) {
          if (!isMatchingNameWithOwner(branch.repositoryNameWithOwner, repository)) {
            return 'repository_mismatch';
          }
        } else if (branch.id === undefined) {
          return 'invalid_upstream_request';
        }
      }
      const inputFailure = inspectMutationInput(args, repository, repositoryNodeIds, inputBudget);
      if (inputFailure !== null) return inputFailure;
      return checkNestedSelection(field.selectionSet, 1, new Set());
    };

    const failure = walkSelection(
      operation.selectionSet,
      0,
      new Set(),
      operation.operation === OperationTypeNode.QUERY
        ? inspectRootQueryField
        : inspectRootMutationField
    );
    return failure === null ? allow([...repositoryNodeIds]) : deny(failure);
  } catch {
    return deny('invalid_upstream_request');
  }
}
