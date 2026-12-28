import { defineRule } from '@oxlint/plugins';
import type { ESTree, SourceCode } from '@oxlint/plugins';

type FunctionNode =
  | ESTree.FunctionDeclaration
  | ESTree.FunctionExpression
  | ESTree.ArrowFunctionExpression;

type RetryPredicateFacts = {
  safe: boolean;
  codes: Set<string>;
};

const CANONICAL_NON_RETRYABLE_CODES = new Set([
  'BAD_REQUEST',
  'FORBIDDEN',
  'METHOD_NOT_SUPPORTED',
  'NOT_FOUND',
  'PAYLOAD_TOO_LARGE',
  'UNAUTHORIZED',
]);
const EQUALITY_OPERATORS = new Set(['===', '!==', '==', '!=']);
const SAFE_IDENTIFIERS = new Set(['isRetryableQueryError', 'NON_RETRYABLE_QUERY_ERROR_CODES']);
const CODE_FUNCTION_NAME = 'getQueryErrorCode';
const RETRY_PREDICATE_PREFIX = 'shouldRetry';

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
        current = (current as { expression: ESTree.Expression }).expression;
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

function propertyKeyName(property: ESTree.Property): string | null {
  const key = property.key as ESTree.Node;
  if (property.computed) {
    if (key.type === 'Literal' && typeof key.value === 'string') return key.value;
    if (key.type === 'Identifier') return key.name;
    return null;
  }
  if (key.type === 'Identifier') return key.name;
  if (key.type === 'Literal' && typeof key.value === 'string') return key.value;
  return null;
}

function isFunctionNode(node: ESTree.Node): node is FunctionNode {
  return (
    node.type === 'FunctionDeclaration' ||
    node.type === 'FunctionExpression' ||
    node.type === 'ArrowFunctionExpression'
  );
}

function isNode(value: unknown): value is ESTree.Node {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { type?: unknown }).type === 'string'
  );
}

function visitTree(
  sourceCode: SourceCode,
  root: ESTree.Node,
  visit: (node: ESTree.Node) => void
): void {
  visit(root);
  const keys = sourceCode.visitorKeys[root.type] ?? [];
  const record = root as unknown as Record<string, unknown>;
  for (const key of keys) {
    const value = record[key];
    if (Array.isArray(value)) {
      for (const item of value) {
        if (isNode(item)) visitTree(sourceCode, item, visit);
      }
    } else if (isNode(value)) {
      visitTree(sourceCode, value, visit);
    }
  }
}

function canonicalCodeValue(expression: ESTree.Expression): string | null {
  const target = unwrap(expression);
  if (target.type !== 'Literal' || typeof target.value !== 'string') return null;
  return CANONICAL_NON_RETRYABLE_CODES.has(target.value) ? target.value : null;
}

function isGetQueryErrorCodeCallee(callee: ESTree.Expression): boolean {
  const target = unwrap(callee);
  return target.type === 'Identifier' && target.name === CODE_FUNCTION_NAME;
}

function containsGetQueryErrorCodeCall(
  sourceCode: SourceCode,
  expression: ESTree.Expression
): boolean {
  let found = false;
  visitTree(sourceCode, expression, node => {
    if (found || node.type !== 'CallExpression') return;
    if (isGetQueryErrorCodeCallee(node.callee as ESTree.Expression)) found = true;
  });
  return found;
}

function readsQueryErrorCode(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  aliasNames: ReadonlySet<string>
): boolean {
  let found = false;
  visitTree(sourceCode, expression, node => {
    if (found) return;
    if (
      node.type === 'CallExpression' &&
      isGetQueryErrorCodeCallee(node.callee as ESTree.Expression)
    ) {
      found = true;
      return;
    }
    if (node.type === 'Identifier' && aliasNames.has(node.name)) {
      found = true;
    }
  });
  return found;
}

function collectDefinitions(
  sourceCode: SourceCode,
  program: ESTree.Program
): Map<string, FunctionNode> {
  const definitions = new Map<string, FunctionNode>();
  visitTree(sourceCode, program, node => {
    if (node.type === 'FunctionDeclaration' && node.id) {
      definitions.set(node.id.name, node);
      return;
    }
    if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier' && node.init !== null) {
      const init = unwrap(node.init);
      if (isFunctionNode(init)) definitions.set(node.id.name, init);
    }
  });
  return definitions;
}

function collectEqualityCodes(
  sourceCode: SourceCode,
  left: ESTree.Expression,
  right: ESTree.Expression,
  aliasNames: ReadonlySet<string>,
  codes: Set<string>
): void {
  const code = canonicalCodeValue(right);
  if (code === null) return;
  if (readsQueryErrorCode(sourceCode, left, aliasNames)) codes.add(code);
}

function collectIncludesCodes(
  sourceCode: SourceCode,
  call: ESTree.CallExpression,
  aliasNames: ReadonlySet<string>,
  codes: Set<string>
): void {
  const callee = unwrap(call.callee as ESTree.Expression);
  if (callee.type !== 'MemberExpression' || memberPropertyName(callee) !== 'includes') return;
  const argument = call.arguments[0];
  if (!argument || !isNode(argument) || argument.type === 'SpreadElement') return;
  if (!readsQueryErrorCode(sourceCode, argument as ESTree.Expression, aliasNames)) return;
  const receiver = unwrap(callee.object as ESTree.Expression);
  if (receiver.type !== 'ArrayExpression') return;
  for (const element of receiver.elements) {
    if (!element || element.type === 'SpreadElement') continue;
    const code = canonicalCodeValue(element as ESTree.Expression);
    if (code !== null) codes.add(code);
  }
}

function analyzeRetryPredicate(
  sourceCode: SourceCode,
  fn: FunctionNode,
  definitions: ReadonlyMap<string, FunctionNode>,
  visited: Set<FunctionNode>
): RetryPredicateFacts {
  const facts: RetryPredicateFacts = { safe: false, codes: new Set() };
  if (visited.has(fn)) return facts;
  visited.add(fn);

  const aliasNames = new Set<string>();
  const localCalls = new Set<string>();
  visitTree(sourceCode, fn.body as ESTree.Node, node => {
    if (node.type === 'Identifier' && SAFE_IDENTIFIERS.has(node.name)) {
      facts.safe = true;
      return;
    }
    if (
      node.type === 'VariableDeclarator' &&
      node.id.type === 'Identifier' &&
      node.init !== null &&
      containsGetQueryErrorCodeCall(sourceCode, node.init)
    ) {
      aliasNames.add(node.id.name);
      return;
    }
    if (node.type === 'CallExpression') {
      const callee = unwrap(node.callee as ESTree.Expression);
      if (callee.type === 'Identifier' && definitions.has(callee.name)) {
        localCalls.add(callee.name);
      }
    }
  });

  visitTree(sourceCode, fn.body as ESTree.Node, node => {
    if (node.type === 'BinaryExpression' && EQUALITY_OPERATORS.has(node.operator)) {
      collectEqualityCodes(
        sourceCode,
        node.left as ESTree.Expression,
        node.right as ESTree.Expression,
        aliasNames,
        facts.codes
      );
      collectEqualityCodes(
        sourceCode,
        node.right as ESTree.Expression,
        node.left as ESTree.Expression,
        aliasNames,
        facts.codes
      );
      return;
    }
    if (node.type === 'CallExpression') {
      collectIncludesCodes(sourceCode, node, aliasNames, facts.codes);
    }
  });

  for (const name of localCalls) {
    const helper = definitions.get(name);
    if (!helper) continue;
    const helperFacts = analyzeRetryPredicate(sourceCode, helper, definitions, visited);
    if (helperFacts.safe) facts.safe = true;
    for (const code of helperFacts.codes) facts.codes.add(code);
  }

  return facts;
}

/**
 * Require React Query retry predicates that read tRPC error codes through
 * getQueryErrorCode() to delegate to the canonical retry helpers instead of
 * comparing a partial subset of non-retryable error codes.
 */
export const requireCanonicalNonRetryableCodesRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow React Query retry predicates comparing getQueryErrorCode() results against a partial subset of NON_RETRYABLE_QUERY_ERROR_CODES.',
    },
    messages: {
      requireCanonicalNonRetryableCodes:
        'Delegate retry predicates that filter tRPC error codes to isRetryableQueryError or NON_RETRYABLE_QUERY_ERROR_CODES from @/lib/trpc/query-error instead of checking a partial subset of non-retryable codes.',
    },
  },
  createOnce(context) {
    const definitionsByProgram = new WeakMap<ESTree.Program, Map<string, FunctionNode>>();

    const definitionsFor = (node: ESTree.Node): Map<string, FunctionNode> => {
      let current: ESTree.Node | null = node;
      while (current !== null && current.type !== 'Program') current = current.parent;
      if (current === null) return new Map();
      const cached = definitionsByProgram.get(current);
      if (cached !== undefined) return cached;
      const definitions = collectDefinitions(context.sourceCode, current);
      definitionsByProgram.set(current, definitions);
      return definitions;
    };

    const reportIfPartialSubset = (fn: FunctionNode): void => {
      const definitions = definitionsFor(fn);
      const facts = analyzeRetryPredicate(context.sourceCode, fn, definitions, new Set());
      if (facts.safe) return;
      if (facts.codes.size === 0 || facts.codes.size >= CANONICAL_NON_RETRYABLE_CODES.size) return;
      context.report({ node: fn, messageId: 'requireCanonicalNonRetryableCodes' });
    };

    return {
      FunctionDeclaration(node) {
        if (node.id?.name.startsWith(RETRY_PREDICATE_PREFIX)) reportIfPartialSubset(node);
      },
      VariableDeclarator(node) {
        if (node.id.type !== 'Identifier' || node.init === null) return;
        if (!node.id.name.startsWith(RETRY_PREDICATE_PREFIX)) return;
        const init = unwrap(node.init);
        if (isFunctionNode(init)) reportIfPartialSubset(init);
      },
      Property(node) {
        if (node.kind !== 'init' || propertyKeyName(node) !== 'retry') return;
        const value = node.value;
        if (
          value.type === 'AssignmentPattern' ||
          value.type === 'ArrayPattern' ||
          value.type === 'ObjectPattern' ||
          value.type === 'RestElement'
        ) {
          return;
        }
        const fn = unwrap(value);
        if (!isFunctionNode(fn) || fn.params.length !== 2) return;
        reportIfPartialSubset(fn);
      },
    };
  },
});
