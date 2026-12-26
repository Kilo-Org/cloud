import { defineRule } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

// Mirrors the canonical set in apps/web/src/lib/trpc/query-error.ts.
const NON_RETRYABLE_QUERY_ERROR_CODES = new Set([
  'BAD_REQUEST',
  'FORBIDDEN',
  'METHOD_NOT_SUPPORTED',
  'NOT_FOUND',
  'PAYLOAD_TOO_LARGE',
  'UNAUTHORIZED',
]);

const CANONICAL_QUERY_ERROR_MODULE = 'lib/trpc/query-error';
const CANONICAL_HELPERS = new Set(['isRetryableQueryError', 'NON_RETRYABLE_QUERY_ERROR_CODES']);
const CANONICAL_CODE_ACCESSORS = new Set(['getQueryErrorCode']);
const EQUALITY_OPERATORS = new Set(['===', '!==', '==', '!=']);
const MEMBERSHIP_METHODS = new Set(['includes', 'indexOf', 'has']);

type VisitorKeys = Readonly<Record<string, readonly string[]>>;
type FunctionNode =
  | ESTree.FunctionDeclaration
  | ESTree.FunctionExpression
  | ESTree.ArrowFunctionExpression;

type ContainerCoverage = {
  readonly codes: Set<string>;
  unknown: boolean;
};

type PredicateAnalysis = {
  readonly codes: ReadonlySet<string>;
  readonly usesCanonical: boolean;
  readonly unknown: boolean;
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
  if (member.property.type === 'Literal' && typeof member.property.value === 'string') {
    return member.property.value;
  }
  if (
    member.property.type === 'TemplateLiteral' &&
    member.property.expressions.length === 0 &&
    member.property.quasis.length === 1
  ) {
    const cooked = member.property.quasis[0]?.value.cooked;
    return typeof cooked === 'string' ? cooked : null;
  }
  return null;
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

function resolveVariable(
  sourceCode: SourceCode,
  identifier: ESTree.IdentifierReference
): Variable | null {
  let scope: Scope | null = sourceCode.getScope(identifier);
  while (scope !== null) {
    const variable = scope.set.get(identifier.name);
    if (variable !== undefined) return variable;
    scope = scope.upper;
  }
  return null;
}

function isFunctionNode(node: ESTree.Node): node is FunctionNode {
  if (node.type === 'ArrowFunctionExpression') return true;
  if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression') {
    const body = (node as { readonly body?: ESTree.Node | null }).body;
    return body !== null && body !== undefined;
  }
  return false;
}

function isNode(value: unknown): value is ESTree.Node {
  return (
    typeof value === 'object' &&
    value !== null &&
    'type' in value &&
    typeof (value as { readonly type: unknown }).type === 'string'
  );
}

function isCanonicalQueryErrorModule(source: string): boolean {
  const normalized = source.replace(/\.(?:[cm]?[jt]sx?)$/u, '');
  return (
    normalized === CANONICAL_QUERY_ERROR_MODULE ||
    normalized.endsWith(`/${CANONICAL_QUERY_ERROR_MODULE}`)
  );
}

function canonicalImportName(
  sourceCode: SourceCode,
  identifier: ESTree.IdentifierReference
): string | null {
  const variable = resolveVariable(sourceCode, identifier);
  if (variable === null) return null;
  const isReference = variable.references.some(
    reference =>
      reference.identifier.start === identifier.start && reference.identifier.end === identifier.end
  );
  if (!isReference) return null;
  for (const definition of variable.defs) {
    if (definition.type !== 'ImportBinding' || definition.parent?.type !== 'ImportDeclaration') {
      continue;
    }
    if (!isCanonicalQueryErrorModule(String(definition.parent.source.value))) continue;
    const node = definition.node;
    if (node.type !== 'ImportSpecifier') continue;
    const imported = node.imported;
    const name = imported.type === 'Identifier' ? imported.name : imported.value;
    if (typeof name === 'string') return name;
  }
  return null;
}

function isCanonicalHelperReference(
  sourceCode: SourceCode,
  identifier: ESTree.IdentifierReference
): boolean {
  const name = canonicalImportName(sourceCode, identifier);
  return name !== null && CANONICAL_HELPERS.has(name);
}

function isCanonicalCodeAccessorCall(sourceCode: SourceCode, node: ESTree.CallExpression): boolean {
  const callee = unwrap(node.callee);
  if (callee.type !== 'Identifier') return false;
  const name = canonicalImportName(sourceCode, callee as unknown as ESTree.IdentifierReference);
  return name !== null && CANONICAL_CODE_ACCESSORS.has(name);
}

function canonicalStringLiteral(node: ESTree.Node): string | null {
  if (node.type === 'Literal' && typeof node.value === 'string') {
    return NON_RETRYABLE_QUERY_ERROR_CODES.has(node.value) ? node.value : null;
  }
  if (
    node.type === 'TemplateLiteral' &&
    node.expressions.length === 0 &&
    node.quasis.length === 1
  ) {
    const cooked = node.quasis[0]?.value.cooked;
    return typeof cooked === 'string' && NON_RETRYABLE_QUERY_ERROR_CODES.has(cooked)
      ? cooked
      : null;
  }
  return null;
}

function referencesErrorCode(sourceCode: SourceCode, expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  switch (target.type) {
    case 'Identifier':
      return (
        target.name === 'code' || target.name.endsWith('Code') || target.name.endsWith('_code')
      );
    case 'MemberExpression':
      return memberPropertyName(target) === 'code';
    case 'CallExpression':
      return isCanonicalCodeAccessorCall(sourceCode, target);
    case 'LogicalExpression':
      return (
        referencesErrorCode(sourceCode, target.left) ||
        referencesErrorCode(sourceCode, target.right)
      );
    case 'ConditionalExpression':
      return (
        referencesErrorCode(sourceCode, target.consequent) ||
        referencesErrorCode(sourceCode, target.alternate)
      );
    case 'SequenceExpression':
      return target.expressions.some(expression => referencesErrorCode(sourceCode, expression));
    default:
      return false;
  }
}

function collectBinaryCodes(
  sourceCode: SourceCode,
  node: ESTree.BinaryExpression,
  codes: Set<string>
): void {
  if (!EQUALITY_OPERATORS.has(node.operator)) return;
  const left = unwrap(node.left);
  const right = unwrap(node.right);
  const leftCode = canonicalStringLiteral(left);
  if (leftCode !== null && referencesErrorCode(sourceCode, right)) codes.add(leftCode);
  const rightCode = canonicalStringLiteral(right);
  if (rightCode !== null && referencesErrorCode(sourceCode, left)) codes.add(rightCode);
}

function resolveConstantStringLiteral(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  seenVariables: Set<Variable>
): string | null {
  const target = unwrap(expression);
  if (target.type === 'Literal' && typeof target.value === 'string') return target.value;
  if (
    target.type === 'TemplateLiteral' &&
    target.expressions.length === 0 &&
    target.quasis.length === 1
  ) {
    const cooked = target.quasis[0]?.value.cooked;
    return typeof cooked === 'string' ? cooked : null;
  }
  if (target.type !== 'Identifier') return null;
  const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
  if (variable === null || seenVariables.has(variable)) return null;
  const nextSeen = new Set(seenVariables);
  nextSeen.add(variable);
  for (const definition of variable.defs) {
    if (definition.type !== 'Variable') continue;
    const definitionNode = definition.node as ESTree.Node;
    if (definitionNode.type !== 'VariableDeclarator') continue;
    const init = definitionNode.init;
    if (init === null || init === undefined) continue;
    const value = resolveConstantStringLiteral(sourceCode, init, nextSeen);
    if (value !== null) return value;
  }
  return null;
}

function collectContainerElement(
  sourceCode: SourceCode,
  element: ESTree.Expression,
  coverage: ContainerCoverage
): void {
  const target = unwrap(element);
  const code = canonicalStringLiteral(target);
  if (code !== null) {
    coverage.codes.add(code);
    return;
  }
  if (target.type === 'Literal') return;
  if (target.type === 'TemplateLiteral' && target.expressions.length === 0) return;
  const constant = resolveConstantStringLiteral(sourceCode, target, new Set());
  if (constant !== null) {
    if (NON_RETRYABLE_QUERY_ERROR_CODES.has(constant)) coverage.codes.add(constant);
    return;
  }
  coverage.unknown = true;
}

function collectContainerCodes(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  coverage: ContainerCoverage,
  seen: Set<Variable>
): void {
  const target = unwrap(expression);
  if (target.type === 'ArrayExpression') {
    for (const element of target.elements) {
      if (element === null) continue;
      if (element.type === 'SpreadElement') {
        collectContainerCodes(sourceCode, element.argument, coverage, seen);
      } else {
        collectContainerElement(sourceCode, element, coverage);
      }
    }
    return;
  }
  if (target.type === 'NewExpression') {
    const callee = unwrap(target.callee);
    if (callee.type !== 'Identifier' || callee.name !== 'Set') {
      coverage.unknown = true;
      return;
    }
    const argument = target.arguments[0];
    if (argument === undefined) return;
    if (argument.type === 'SpreadElement') {
      coverage.unknown = true;
      return;
    }
    collectContainerCodes(sourceCode, argument, coverage, seen);
    return;
  }
  if (target.type === 'Identifier') {
    const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
    if (variable === null || seen.has(variable)) {
      coverage.unknown = true;
      return;
    }
    const nextSeen = new Set(seen);
    nextSeen.add(variable);
    let resolved = false;
    for (const definition of variable.defs) {
      if (definition.type !== 'Variable') continue;
      const definitionNode = definition.node as ESTree.Node;
      if (definitionNode.type !== 'VariableDeclarator') continue;
      const init = definitionNode.init;
      if (init === null || init === undefined) continue;
      resolved = true;
      collectContainerCodes(sourceCode, init, coverage, nextSeen);
    }
    if (!resolved) coverage.unknown = true;
    return;
  }
  coverage.unknown = true;
}

function collectCallCodes(
  sourceCode: SourceCode,
  node: ESTree.CallExpression,
  coverage: ContainerCoverage
): void {
  const callee = unwrap(node.callee);
  if (callee.type !== 'MemberExpression') return;
  const method = memberPropertyName(callee);
  if (method === null || !MEMBERSHIP_METHODS.has(method)) return;
  const argument = node.arguments[0];
  if (argument === undefined || argument.type === 'SpreadElement') return;
  if (!referencesErrorCode(sourceCode, argument as ESTree.Expression)) return;
  collectContainerCodes(
    sourceCode,
    callee.object as ESTree.Expression,
    coverage,
    new Set<Variable>()
  );
}

function resolveSameFileFunction(
  sourceCode: SourceCode,
  identifier: ESTree.IdentifierReference,
  visitedVariables: Set<Variable>
): FunctionNode | null {
  const variable = resolveVariable(sourceCode, identifier);
  if (variable === null || visitedVariables.has(variable)) return null;
  visitedVariables.add(variable);
  for (const definition of variable.defs) {
    const definitionNode = definition.node as ESTree.Node;
    if (definition.type === 'FunctionName' && isFunctionNode(definitionNode)) {
      return definitionNode;
    }
    if (definition.type !== 'Variable') continue;
    if (definitionNode.type !== 'VariableDeclarator') continue;
    const init = definitionNode.init;
    if (init === null || init === undefined) continue;
    const unwrapped = unwrap(init);
    if (isFunctionNode(unwrapped)) return unwrapped;
  }
  return null;
}

function analyzeFunction(
  sourceCode: SourceCode,
  fn: FunctionNode,
  coverage: ContainerCoverage,
  state: { usesCanonical: boolean },
  visitedFunctions: Set<FunctionNode>,
  visitedVariables: Set<Variable>
): void {
  if (visitedFunctions.has(fn)) return;
  const body = (fn as { readonly body?: ESTree.Node | null }).body;
  if (body === null || body === undefined) return;
  visitedFunctions.add(fn);

  const walk = (node: ESTree.Node, visitorKeys: VisitorKeys): void => {
    if (
      node.type === 'Identifier' &&
      isCanonicalHelperReference(sourceCode, node as unknown as ESTree.IdentifierReference)
    ) {
      state.usesCanonical = true;
    } else if (node.type === 'BinaryExpression') {
      collectBinaryCodes(sourceCode, node, coverage.codes);
    } else if (node.type === 'CallExpression') {
      collectCallCodes(sourceCode, node, coverage);
      const callee = unwrap(node.callee);
      if (callee.type === 'Identifier') {
        const helper = resolveSameFileFunction(
          sourceCode,
          callee as unknown as ESTree.IdentifierReference,
          visitedVariables
        );
        if (helper !== null) {
          analyzeFunction(sourceCode, helper, coverage, state, visitedFunctions, visitedVariables);
        }
      }
    }

    const keys = visitorKeys[node.type] ?? [];
    const record = node as unknown as Record<string, unknown>;
    for (const key of keys) {
      const child = record[key];
      if (Array.isArray(child)) {
        for (const item of child) {
          if (isNode(item) && !isFunctionNode(item)) walk(item, visitorKeys);
        }
      } else if (isNode(child) && !isFunctionNode(child)) {
        walk(child, visitorKeys);
      }
    }
  };

  if (body.type === 'BlockStatement') {
    walk(body, sourceCode.visitorKeys);
  } else {
    walk(body as ESTree.Expression, sourceCode.visitorKeys);
  }
}

function analyzeRetryValue(
  sourceCode: SourceCode,
  value: ESTree.Expression
): PredicateAnalysis[] | null {
  const analyses: PredicateAnalysis[] = [];

  const analyzeBranch = (expression: ESTree.Expression): void => {
    const visitedFunctions = new Set<FunctionNode>();
    const visitedVariables = new Set<Variable>();
    const target = unwrap(expression);
    if (target.type === 'ConditionalExpression') {
      analyzeBranch(target.consequent);
      analyzeBranch(target.alternate);
      return;
    }
    if (target.type === 'LogicalExpression') {
      analyzeBranch(target.left);
      analyzeBranch(target.right);
      return;
    }
    let fn: FunctionNode | null = null;
    if (isFunctionNode(target)) {
      fn = target;
    } else if (target.type === 'Identifier') {
      fn = resolveSameFileFunction(
        sourceCode,
        target as unknown as ESTree.IdentifierReference,
        visitedVariables
      );
    }
    if (fn === null) return;
    const coverage: ContainerCoverage = { codes: new Set<string>(), unknown: false };
    const state = { usesCanonical: false };
    analyzeFunction(sourceCode, fn, coverage, state, visitedFunctions, visitedVariables);
    analyses.push({
      codes: coverage.codes,
      usesCanonical: state.usesCanonical,
      unknown: coverage.unknown,
    });
  };

  analyzeBranch(value);
  return analyses.length === 0 ? null : analyses;
}

/**
 * Require React Query retry predicates that inspect tRPC error codes to use the
 * canonical `isRetryableQueryError` helper or `NON_RETRYABLE_QUERY_ERROR_CODES`
 * set rather than checking a strict subset of the non-retryable codes.
 */
export const requireCanonicalCodesRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require React Query retry predicates that inspect tRPC error codes to use isRetryableQueryError or NON_RETRYABLE_QUERY_ERROR_CODES instead of a partial non-retryable code subset.',
    },
    messages: {
      requireCanonicalNonRetryableCodes:
        'Use isRetryableQueryError or NON_RETRYABLE_QUERY_ERROR_CODES from @/lib/trpc/query-error instead of checking a strict subset of non-retryable tRPC error codes.',
    },
  },
  createOnce(context) {
    return {
      Property(node) {
        if (node.kind !== 'init') return;
        if (node.parent?.type !== 'ObjectExpression') return;
        if (propertyKeyName(node) !== 'retry') return;
        const value = node.value;
        if (
          value.type === 'AssignmentPattern' ||
          value.type === 'ArrayPattern' ||
          value.type === 'ObjectPattern' ||
          value.type === 'RestElement'
        ) {
          return;
        }
        const analyses = analyzeRetryValue(context.sourceCode, value);
        if (analyses === null) return;
        const violates = analyses.some(
          analysis =>
            !analysis.usesCanonical &&
            !analysis.unknown &&
            analysis.codes.size > 0 &&
            analysis.codes.size < NON_RETRYABLE_QUERY_ERROR_CODES.size
        );
        if (!violates) return;
        context.report({ node, messageId: 'requireCanonicalNonRetryableCodes' });
      },
    };
  },
});
