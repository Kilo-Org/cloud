import { defineRule } from '@oxlint/plugins';
import type { ESTree } from '@oxlint/plugins';

type VisitorKeys = Readonly<Record<string, readonly string[]>>;

const TRPC_ERROR_CODES = new Set([
  'BAD_REQUEST',
  'CLIENT_CLOSED_REQUEST',
  'CONFLICT',
  'FORBIDDEN',
  'INTERNAL_SERVER_ERROR',
  'METHOD_NOT_SUPPORTED',
  'NOT_FOUND',
  'NOT_IMPLEMENTED',
  'PARSE_ERROR',
  'PAYLOAD_TOO_LARGE',
  'PRECONDITION_FAILED',
  'SERVICE_UNAVAILABLE',
  'TIMEOUT',
  'TOO_MANY_REQUESTS',
  'UNAUTHORIZED',
  'UNPROCESSABLE_CONTENT',
  'UNPROCESSABLE_ENTITY',
]);

const DELEGATING_HELPERS = new Set(['trpcErrorResponse', 'getHTTPStatusCodeFromError']);
const HANDLER_NAMES = new Set(['handleTRPCError', 'handleTrpcError']);
const COMPARISON_OPERATORS = new Set(['===', '!==', '==', '!=']);

type DispatchSite = {
  readonly node: ESTree.Node;
};

function unwrap(expression: ESTree.Expression): ESTree.Expression {
  let current = expression;
  for (;;) {
    switch (current.type) {
      case 'ParenthesizedExpression':
      case 'ChainExpression':
        current = current.expression;
        continue;
      case 'TSAsExpression':
      case 'TSTypeAssertion':
      case 'TSNonNullExpression':
      case 'TSSatisfiesExpression':
        current = (current as { readonly expression: ESTree.Expression }).expression;
        continue;
      default:
        return current;
    }
  }
}

function memberPropertyName(member: ESTree.MemberExpression): string | null {
  if (!member.computed) {
    return member.property.type === 'Identifier' ? member.property.name : null;
  }
  return member.property.type === 'Literal' && typeof member.property.value === 'string'
    ? member.property.value
    : null;
}

function isAstNode(value: unknown): value is ESTree.Node {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { readonly type?: unknown }).type === 'string'
  );
}

function walk(
  root: ESTree.Node,
  visitorKeys: VisitorKeys,
  visit: (node: ESTree.Node) => void
): void {
  const stack: ESTree.Node[] = [root];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined) return;
    visit(current);
    const keys = visitorKeys[current.type] ?? [];
    const children: ESTree.Node[] = [];
    for (const key of keys) {
      const value = (current as unknown as Record<string, unknown>)[key];
      if (Array.isArray(value)) {
        for (const child of value) {
          if (isAstNode(child)) children.push(child);
        }
      } else if (isAstNode(value)) {
        children.push(value);
      }
    }
    for (let index = children.length - 1; index >= 0; index -= 1) {
      const child = children[index];
      if (child !== undefined) stack.push(child);
    }
  }
}

function containsDelegatingCall(roots: readonly ESTree.Node[], visitorKeys: VisitorKeys): boolean {
  let found = false;
  for (const root of roots) {
    walk(root, visitorKeys, node => {
      if (found || node.type !== 'CallExpression') return;
      const callee = unwrap(node.callee);
      if (callee.type === 'Identifier' && DELEGATING_HELPERS.has(callee.name)) {
        found = true;
        return;
      }
      if (callee.type === 'MemberExpression') {
        const property = memberPropertyName(callee);
        if (property !== null && DELEGATING_HELPERS.has(property)) found = true;
      }
    });
  }
  return found;
}

function isCodeMemberFor(expression: ESTree.Expression, variableName: string): boolean {
  const target = unwrap(expression);
  if (target.type !== 'MemberExpression' || memberPropertyName(target) !== 'code') return false;
  const object = unwrap(target.object as ESTree.Expression);
  return object.type === 'Identifier' && object.name === variableName;
}

function collectDispatchSites(
  roots: readonly ESTree.Node[],
  visitorKeys: VisitorKeys,
  variableName: string
): DispatchSite[] {
  const switches: ESTree.SwitchStatement[] = [];
  const comparisonCodes = new Set<string>();
  const comparisons: ESTree.BinaryExpression[] = [];

  for (const root of roots) {
    walk(root, visitorKeys, node => {
      if (node.type === 'SwitchStatement') {
        const discriminant = unwrap(node.discriminant as ESTree.Expression);
        if (isCodeMemberFor(discriminant, variableName)) switches.push(node);
        return;
      }
      if (node.type !== 'BinaryExpression' || !COMPARISON_OPERATORS.has(node.operator)) return;
      const left = unwrap(node.left as ESTree.Expression);
      const right = unwrap(node.right as ESTree.Expression);
      let code: string | null = null;
      if (
        isCodeMemberFor(left, variableName) &&
        right.type === 'Literal' &&
        typeof right.value === 'string' &&
        TRPC_ERROR_CODES.has(right.value)
      ) {
        code = right.value;
      } else if (
        isCodeMemberFor(right, variableName) &&
        left.type === 'Literal' &&
        typeof left.value === 'string' &&
        TRPC_ERROR_CODES.has(left.value)
      ) {
        code = left.value;
      }
      if (code === null) return;
      comparisonCodes.add(code);
      comparisons.push(node);
    });
  }

  const sites: DispatchSite[] = switches.map(node => ({ node }));
  if (switches.length === 0 && comparisonCodes.size >= 2) {
    let earliest = comparisons[0];
    for (const comparison of comparisons) {
      if (earliest === undefined || comparison.start < earliest.start) {
        earliest = comparison;
      }
    }
    if (earliest !== undefined) sites.push({ node: earliest });
  }
  return sites;
}

function parseInstanceofTrpc(
  test: ESTree.Expression
): { readonly name: string; readonly negated: boolean } | null {
  const target = unwrap(test);
  if (target.type === 'UnaryExpression' && target.operator === '!') {
    const inner = parseInstanceofTrpc(target.argument as ESTree.Expression);
    if (inner !== null && !inner.negated) return { name: inner.name, negated: true };
    return null;
  }
  if (target.type !== 'BinaryExpression' || target.operator !== 'instanceof') return null;
  const left = unwrap(target.left as ESTree.Expression);
  const right = unwrap(target.right as ESTree.Expression);
  if (left.type !== 'Identifier') return null;
  if (right.type !== 'Identifier' || right.name !== 'TRPCError') return null;
  return { name: left.name, negated: false };
}

function isAbruptStatement(statement: ESTree.Statement): boolean {
  if (statement.type === 'BlockStatement') {
    const last = statement.body[statement.body.length - 1];
    return last !== undefined && isAbruptStatement(last);
  }
  return (
    statement.type === 'ReturnStatement' ||
    statement.type === 'ThrowStatement' ||
    statement.type === 'BreakStatement' ||
    statement.type === 'ContinueStatement'
  );
}

/**
 * Require API route handlers to delegate tRPC error handling to the shared
 * response helper (`trpcErrorResponse`) or `getHTTPStatusCodeFromError`
 * instead of hand-rolling TRPCError code-to-HTTP-status mappings.
 */
export const requireStandardStatusMappingRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require API route handlers named handleTRPCError/handleTrpcError and TRPCError instanceof blocks to delegate status mapping to trpcErrorResponse(...) or getHTTPStatusCodeFromError(...).',
    },
    messages: {
      missingDelegation:
        'TRPC error handler `{{name}}` must delegate to trpcErrorResponse(...) or getHTTPStatusCodeFromError(...) instead of hand-rolling HTTP status mapping.',
      handRolledStatusMapping:
        'Do not hand-roll TRPCError code-to-HTTP-status mapping; delegate to trpcErrorResponse(...) or getHTTPStatusCodeFromError(...).',
    },
  },
  createOnce(context) {
    return {
      Program(program) {
        const visitorKeys = context.sourceCode.visitorKeys;
        const reportedNodes = new Set<string>();

        const reportSite = (site: DispatchSite) => {
          const key = `${site.node.start}:${site.node.end}`;
          if (reportedNodes.has(key)) return;
          reportedNodes.add(key);
          context.report({
            node: site.node,
            messageId: 'handRolledStatusMapping',
          });
        };

        walk(program, visitorKeys, node => {
          if (
            node.type === 'FunctionDeclaration' &&
            node.id !== null &&
            HANDLER_NAMES.has(node.id.name)
          ) {
            if (!containsDelegatingCall([node.body], visitorKeys)) {
              context.report({
                node,
                messageId: 'missingDelegation',
                data: { name: node.id.name },
              });
            }
            return;
          }

          if (node.type === 'VariableDeclarator') {
            const name = node.id.type === 'Identifier' ? node.id.name : null;
            const init = node.init;
            if (
              name !== null &&
              HANDLER_NAMES.has(name) &&
              init !== null &&
              (init.type === 'FunctionExpression' || init.type === 'ArrowFunctionExpression')
            ) {
              if (!containsDelegatingCall([init.body], visitorKeys)) {
                context.report({
                  node,
                  messageId: 'missingDelegation',
                  data: { name },
                });
              }
            }
            return;
          }

          if (node.type !== 'IfStatement') return;
          const guard = parseInstanceofTrpc(node.test as ESTree.Expression);
          if (guard === null) return;

          if (!guard.negated) {
            const roots = [node.consequent];
            if (containsDelegatingCall(roots, visitorKeys)) return;
            for (const site of collectDispatchSites(roots, visitorKeys, guard.name)) {
              reportSite(site);
            }
            return;
          }

          if (!isAbruptStatement(node.consequent)) return;
          const parent = node.parent;
          if (parent === undefined || parent === null || parent.type !== 'BlockStatement') return;
          const siblings = parent.body;
          const index = siblings.indexOf(node);
          if (index === -1) return;
          const remainder = siblings.slice(index + 1);
          if (remainder.length === 0) return;
          if (containsDelegatingCall(remainder, visitorKeys)) return;
          for (const site of collectDispatchSites(remainder, visitorKeys, guard.name)) {
            reportSite(site);
          }
        });
      },
    };
  },
});
