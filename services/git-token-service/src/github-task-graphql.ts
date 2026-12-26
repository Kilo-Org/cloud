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

function authorizeMutation(
  name: string,
  input: unknown,
  grant: GitHubTaskGrant
): GitHubTaskDecision {
  if (name === 'createPullRequest') {
    const parsed = graphqlCreatePullRequestSchema.safeParse(input);
    if (!parsed.success) return deny('invalid_upstream_request');
    if (parsed.data.repositoryId !== grant.repository.nodeId) return deny('repository_mismatch');
    return allow();
  }
  if (name === 'createIssue') {
    const parsed = graphqlCreateIssueSchema.safeParse(input);
    if (!parsed.success) return deny('invalid_upstream_request');
    return parsed.data.repositoryId === grant.repository.nodeId
      ? allow()
      : deny('repository_mismatch');
  }
  if (name === 'updateIssue') {
    const parsed = graphqlUpdateIssueSchema.safeParse(input);
    return parsed.success
      ? allow([{ kind: 'repository-issue-node', nodeId: parsed.data.id }])
      : deny('invalid_upstream_request');
  }
  if (name === 'closeIssue' || name === 'reopenIssue') {
    const parsed = graphqlIssueActionSchema.safeParse(input);
    return parsed.success
      ? allow([{ kind: 'repository-issue-node', nodeId: parsed.data.issueId }])
      : deny('invalid_upstream_request');
  }
  if (name === 'addComment') {
    const parsed = graphqlCommentSchema.safeParse(input);
    return parsed.success
      ? allow([{ kind: 'repository-subject-node', nodeId: parsed.data.subjectId }])
      : deny('invalid_upstream_request');
  }
  if (name === 'addPullRequestReview') {
    const parsed = graphqlReviewSchema.safeParse(input);
    return parsed.success
      ? allow([{ kind: 'repository-pull-request-node', nodeId: parsed.data.pullRequestId }])
      : deny('invalid_upstream_request');
  }
  const parsed = (
    name === 'updatePullRequest' ? graphqlUpdatePullRequestSchema : graphqlPullActionSchema
  ).safeParse(input);
  return parsed.success
    ? allow([{ kind: 'repository-pull-request-node', nodeId: parsed.data.pullRequestId }])
    : deny('invalid_upstream_request');
}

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
          if (++mutations > 1 || !Object.hasOwn(shape.children ?? {}, name))
            return deny('operation_not_allowed');
          const decision = authorizeMutation(name, args.input, grant);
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
