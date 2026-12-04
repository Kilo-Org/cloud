import {
  Kind,
  OperationTypeNode,
  parse,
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

export type LegacyGitHubGraphqlFailureReason =
  | 'invalid_upstream_request'
  | 'repository_mismatch'
  | 'operation_not_allowed';

export type LegacyGitHubGraphqlDecision =
  | { allowed: true; repositoryNodeIds: string[] }
  | { allowed: false; reason: LegacyGitHubGraphqlFailureReason };

const MAX_GRAPHQL_QUERY_CHARS = 65_536;
const MAX_GRAPHQL_TOKENS = 4096;
const MAX_SELECTION_DEPTH = 32;
const MAX_SELECTION_FIELDS = 512;
const MAX_INPUT_INSPECTION_DEPTH = 16;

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
};
const inputObjectSchema = z.record(z.string(), z.unknown());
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

function parseJsonBody(contentType: string | undefined, body: Uint8Array | undefined): unknown {
  if (
    contentType?.split(';', 1)[0].trim().toLowerCase() !== 'application/json' ||
    !body ||
    body.byteLength === 0 ||
    body.byteLength > MAX_GITHUB_LEGACY_GRAPHQL_BYTES
  ) {
    return undefined;
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(body));
  } catch {
    return undefined;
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

function isRepositoryBoundSearchQuery(
  value: unknown,
  repository: { owner: string; repo: string }
): boolean {
  if (typeof value !== 'string') return false;
  const expected = `repo:${repository.owner}/${repository.repo}`;
  let hasExpectedRepo = false;
  for (const rawToken of value.trim().split(/\s+/)) {
    if (!rawToken) continue;
    const token = rawToken.toLowerCase();
    if (token === 'or') return false;
    if (token.startsWith('-repo:') || token.startsWith('-org:') || token.startsWith('-user:')) {
      return false;
    }
    if (token.startsWith('repo:')) {
      if (token !== expected) return false;
      hasExpectedRepo = true;
      continue;
    }
    if (token.startsWith('org:') || token.startsWith('user:') || token.startsWith('owner:')) {
      return false;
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
 * Inspects mutation arguments and input objects for repository-binding fields.
 * Does not filter by mutation name so gh, gh-stack, and wrapper mutations
 * (including createCommitOnBranch) keep working when bound to the session repo.
 */
function inspectMutationInput(
  value: unknown,
  repository: { owner: string; repo: string },
  repositoryNodeIds: Set<string>,
  depth = 0
): LegacyGitHubGraphqlFailureReason | null {
  if (depth > MAX_INPUT_INSPECTION_DEPTH) return 'invalid_upstream_request';
  if (Array.isArray(value)) {
    for (const item of value) {
      const failure = inspectMutationInput(item, repository, repositoryNodeIds, depth + 1);
      if (failure !== null) return failure;
    }
    return null;
  }
  const parsedObject = inputObjectSchema.safeParse(value);
  if (!parsedObject.success) return null;
  const record = parsedObject.data;

  if (Object.hasOwn(record, 'organizationId') || Object.hasOwn(record, 'enterpriseId')) {
    return 'operation_not_allowed';
  }
  if (Object.hasOwn(record, 'repositoryNameWithOwner')) {
    if (!isMatchingNameWithOwner(record.repositoryNameWithOwner, repository)) {
      return 'repository_mismatch';
    }
  }
  if (Object.hasOwn(record, 'repositoryId')) {
    const id = record.repositoryId;
    if (typeof id !== 'string' || id.length === 0) return 'invalid_upstream_request';
    repositoryNodeIds.add(id);
  }
  if (Object.hasOwn(record, 'owner') && Object.hasOwn(record, 'name')) {
    if (!isMatchingRepositoryPair(record.owner, record.name, repository)) {
      return 'repository_mismatch';
    }
  }
  if (Object.hasOwn(record, 'repositoryOwner') && Object.hasOwn(record, 'repositoryName')) {
    if (!isMatchingRepositoryPair(record.repositoryOwner, record.repositoryName, repository)) {
      return 'repository_mismatch';
    }
  }

  for (const child of Object.values(record)) {
    if (typeof child === 'object' && child !== null) {
      const failure = inspectMutationInput(child, repository, repositoryNodeIds, depth + 1);
      if (failure !== null) return failure;
    }
  }
  return null;
}

/**
 * Repository-binding GraphQL filter for legacy kgh2 capabilities.
 *
 * Unlike kgh3's strict field/shape allowlist, this filter does not restrict
 * operation or mutation names because gh, gh-stack, and wrapper callers send
 * varied operations (including createCommitOnBranch). Instead, it enforces
 * session-repository binding on every repository selector and mutation input
 * and blocks cross-repository or organization-member traversal.
 */
export function authorizeLegacyGitHubGraphql(
  input: { contentType?: string; body?: Uint8Array },
  repository: { owner: string; repo: string }
): LegacyGitHubGraphqlDecision {
  const rawBody = parseJsonBody(input.contentType, input.body);
  const request = requestSchema.safeParse(rawBody);
  if (!request.success) return deny('invalid_upstream_request');

  try {
    const document = parse(request.data.query, { maxTokens: MAX_GRAPHQL_TOKENS });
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
        if (name === 'organization' || name === 'repositoryOwner') {
          return checkOrganizationSelection(field.selectionSet, depth + 1, activeFragments);
        }
        return checkNestedSelection(field.selectionSet, depth + 1, activeFragments);
      });
    };

    const inspectRootQueryField = (field: FieldNode): LegacyGitHubGraphqlFailureReason | null => {
      const name = field.name.value;
      const args = readArguments(field.arguments);
      if (name === '__typename') return field.selectionSet ? 'invalid_upstream_request' : null;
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
      if (name === 'organization' || name === 'repositoryOwner') {
        if (typeof args.login !== 'string' || args.login.toLowerCase() !== repository.owner) {
          return 'repository_mismatch';
        }
        return checkOrganizationSelection(field.selectionSet, 1, new Set());
      }
      if (name === 'search') {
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
      const inputFailure = inspectMutationInput(args, repository, repositoryNodeIds);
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
