import { githubTaskGraphqlShapes as shapes } from './github-task-graphql-shapes.js';
import { Kind, OperationTypeNode, type SelectionSetNode } from 'graphql';
import {
  graphqlCommentSchema,
  graphqlCreateIssueSchema,
  graphqlCreatePullRequestSchema,
  graphqlIssueActionSchema,
  graphqlPullActionSchema,
  graphqlReviewSchema,
  graphqlUpdateIssueSchema,
  graphqlUpdatePullRequestSchema,
} from './github-task-mutations.js';
import { decodeGitHubGraphqlRequest } from './github-graphql-request.js';
import {
  allowGitHubTaskRequest as allow,
  allowGitHubTaskRead,
  denyGitHubTaskRequest as deny,
  type GitHubTaskCheck,
  type GitHubTaskDecision,
  type GitHubTaskGrant,
} from '@kilocode/worker-utils/github-task-grant';

type MutationPolicy = {
  payload: string;
  authorize: (input: unknown, grant: GitHubTaskGrant) => GitHubTaskDecision;
};
type Schema<T> = {
  safeParse(input: unknown): { success: true; data: T } | { success: false };
};

function repositoryCreate<T extends { repositoryId: string }>(schema: Schema<T>) {
  return (input: unknown, grant: GitHubTaskGrant): GitHubTaskDecision => {
    const parsed = schema.safeParse(input);
    if (!parsed.success) return deny('invalid_upstream_request');
    return parsed.data.repositoryId === grant.repository.nodeId
      ? allow()
      : deny('repository_mismatch');
  };
}

function auth<T>(schema: Schema<T>, check: (data: T) => GitHubTaskCheck) {
  return (input: unknown): GitHubTaskDecision => {
    const parsed = schema.safeParse(input);
    return parsed.success ? allow([check(parsed.data)]) : deny('invalid_upstream_request');
  };
}

const pullAuth = (schema: Schema<{ pullRequestId: string }>) =>
  auth(schema, d => ({ kind: 'repository-pull-request-node', nodeId: d.pullRequestId }));
const issueIdAuth = (schema: Schema<{ issueId: string }>) =>
  auth(schema, d => ({ kind: 'repository-issue-node', nodeId: d.issueId }));
const updateIssueAuth = (schema: Schema<{ id: string }>) =>
  auth(schema, d => ({ kind: 'repository-issue-node', nodeId: d.id }));
const subjectAuth = (schema: Schema<{ subjectId: string }>) =>
  auth(schema, d => ({ kind: 'repository-subject-node', nodeId: d.subjectId }));

const mutationPolicies: Record<string, MutationPolicy> = {
  createPullRequest: {
    payload: 'pullPayload',
    authorize: repositoryCreate(graphqlCreatePullRequestSchema),
  },
  createIssue: {
    payload: 'issuePayload',
    authorize: repositoryCreate(graphqlCreateIssueSchema),
  },
  updateIssue: { payload: 'issuePayload', authorize: updateIssueAuth(graphqlUpdateIssueSchema) },
  closeIssue: { payload: 'issuePayload', authorize: issueIdAuth(graphqlIssueActionSchema) },
  reopenIssue: { payload: 'issuePayload', authorize: issueIdAuth(graphqlIssueActionSchema) },
  updatePullRequest: {
    payload: 'pullPayload',
    authorize: pullAuth(graphqlUpdatePullRequestSchema),
  },
  closePullRequest: { payload: 'pullPayload', authorize: pullAuth(graphqlPullActionSchema) },
  reopenPullRequest: { payload: 'pullPayload', authorize: pullAuth(graphqlPullActionSchema) },
  markPullRequestReadyForReview: {
    payload: 'pullPayload',
    authorize: pullAuth(graphqlPullActionSchema),
  },
  convertPullRequestToDraft: {
    payload: 'pullPayload',
    authorize: pullAuth(graphqlPullActionSchema),
  },
  addComment: { payload: 'commentPayload', authorize: subjectAuth(graphqlCommentSchema) },
  addPullRequestReview: { payload: 'reviewPayload', authorize: pullAuth(graphqlReviewSchema) },
};

shapes.mutation = {
  types: ['Mutation'],
  scalars: [],
  children: Object.fromEntries(
    Object.entries(mutationPolicies).map(([name, policy]) => [name, policy.payload])
  ),
  arguments: Object.fromEntries(Object.keys(mutationPolicies).map(name => [name, ['input']])),
};

export function authorizeGitHubTaskGraphql(
  body: unknown,
  grant: GitHubTaskGrant
): GitHubTaskDecision {
  try {
    const decoded = decodeGitHubGraphqlRequest(body, { singleOperation: true });
    if (!decoded.ok) return deny(decoded.reason);
    const { operation, fragments, readArguments } = decoded.value;
    let fields = 0;
    let mutations = 0;
    const checks: GitHubTaskCheck[] = [];
    const inspect = (
      selection: SelectionSetNode,
      shapeName: string,
      depth: number
    ): GitHubTaskDecision => {
      if (depth > 16) return deny('invalid_upstream_request');
      const shape = shapes[shapeName];
      if (!shape) return deny('operation_not_allowed');
      for (const node of selection.selections) {
        if (++fields > 256) return deny('invalid_upstream_request');
        for (const directive of node.directives ?? []) {
          if (
            !['skip', 'include'].includes(directive.name.value) ||
            typeof readArguments(directive.arguments ?? [], ['if']).if !== 'boolean'
          )
            return deny('operation_not_allowed');
        }
        if (node.kind !== Kind.FIELD) {
          const fragment =
            node.kind === Kind.FRAGMENT_SPREAD ? fragments.get(node.name.value) : node;
          if (!fragment) return deny('invalid_upstream_request');
          const condition = fragment.typeCondition?.name.value;
          if (condition && !shape.types.includes(condition)) return deny('operation_not_allowed');
          const narrowed =
            shapeName === 'pullOrIssue'
              ? condition === 'PullRequest'
                ? 'pull'
                : condition === 'Issue'
                  ? 'issue'
                  : shapeName
              : shapeName;
          const decision = inspect(fragment.selectionSet, narrowed, depth + 1);
          if (!decision.allowed) return decision;
          continue;
        }
        const name = node.name.value;
        const args = readArguments(node.arguments ?? [], shape.arguments?.[name] ?? []);
        if (shapeName === 'projectItem' && name === 'fieldValueByName' && args.name !== 'Status')
          return deny('operation_not_allowed');
        if (shapeName === 'query' && name === 'repository') {
          if (
            typeof args.owner !== 'string' ||
            typeof args.name !== 'string' ||
            !/^[a-z0-9_.-]+$/i.test(args.owner) ||
            !/^[a-z0-9_.-]+$/i.test(args.name)
          )
            return deny('repository_mismatch');
          if (args.followRenames === true) return deny('operation_not_allowed');
          if (
            args.owner.toLowerCase() !== grant.repository.owner ||
            args.name.toLowerCase() !== grant.repository.name
          )
            checks.push({
              kind: 'repository-read',
              owner: args.owner.toLowerCase(),
              name: args.name.toLowerCase(),
            });
        }
        if (shapeName === 'query' && ['organization', 'user'].includes(name)) {
          if (typeof args.login !== 'string' || args.login.toLowerCase() !== grant.repository.owner)
            return deny('repository_mismatch');
          checks.push({ kind: 'owner-read' });
        }
        if (shapeName === 'mutation') {
          const policy = Object.hasOwn(mutationPolicies, name) ? mutationPolicies[name] : undefined;
          if (++mutations > 1 || !policy) return deny('operation_not_allowed');
          const decision = policy.authorize(args.input, grant);
          if (!decision.allowed) return decision;
          checks.push(...decision.checks);
        }
        if (name === '__typename' || shape.scalars.includes(name)) {
          if (node.selectionSet) return deny('invalid_upstream_request');
        } else {
          const child =
            shape.children && Object.hasOwn(shape.children, name)
              ? shape.children[name]
              : undefined;
          if (!child || !node.selectionSet) return deny('operation_not_allowed');
          const decision = inspect(node.selectionSet, child, depth + 1);
          if (!decision.allowed) return decision;
        }
      }
      return allow();
    };
    const result = inspect(operation.selectionSet, operation.operation, 0);
    return result.allowed
      ? operation.operation === OperationTypeNode.QUERY
        ? allowGitHubTaskRead(checks)
        : allow(checks)
      : result;
  } catch {
    return deny('invalid_upstream_request');
  }
}
