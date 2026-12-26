import { defineRule } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

const TRPC_ERROR_CODES = new Set([
  'PARSE_ERROR',
  'BAD_REQUEST',
  'INTERNAL_SERVER_ERROR',
  'NOT_IMPLEMENTED',
  'BAD_GATEWAY',
  'SERVICE_UNAVAILABLE',
  'GATEWAY_TIMEOUT',
  'UNAUTHORIZED',
  'PAYMENT_REQUIRED',
  'FORBIDDEN',
  'NOT_FOUND',
  'METHOD_NOT_SUPPORTED',
  'TIMEOUT',
  'CONFLICT',
  'PRECONDITION_FAILED',
  'PAYLOAD_TOO_LARGE',
  'UNSUPPORTED_MEDIA_TYPE',
  'UNPROCESSABLE_CONTENT',
  'PRECONDITION_REQUIRED',
  'TOO_MANY_REQUESTS',
  'CLIENT_CLOSED_REQUEST',
]);

const MIN_HTTP_ERROR_STATUS = 400;
const MAX_HTTP_ERROR_STATUS = 599;

type CodeComparison = {
  readonly anchor: ESTree.MemberExpression;
  readonly code: string;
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

function variableInitializers(variable: Variable): ESTree.Expression[] {
  const initializers: ESTree.Expression[] = [];
  for (const definition of variable.defs) {
    if (
      definition.type === 'Variable' &&
      definition.node.type === 'VariableDeclarator' &&
      definition.node.init !== null
    ) {
      initializers.push(definition.node.init);
    }
  }
  return initializers;
}

function isErrorishName(name: string): boolean {
  const lower = name.toLowerCase();
  return lower === 'err' || lower.includes('error');
}

function annotationReferencesTrpcError(value: unknown, seen = new Set<unknown>()): boolean {
  if (value === null || typeof value !== 'object' || seen.has(value)) return false;
  seen.add(value);
  const record = value as Record<string, unknown>;
  if (record.type === 'Identifier' && record.name === 'TRPCError') return true;
  for (const [key, child] of Object.entries(record)) {
    if (key === 'parent') continue;
    if (Array.isArray(child)) {
      if (child.some(item => annotationReferencesTrpcError(item, seen))) return true;
    } else if (child !== null && typeof child === 'object') {
      if (annotationReferencesTrpcError(child, seen)) return true;
    }
  }
  return false;
}

function identifierTypeAnnotation(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  return record.typeAnnotation;
}

function definitionTypeAnnotation(definition: Variable['defs'][number]): unknown {
  const record = definition as unknown as Record<string, unknown>;
  const nameAnnotation = identifierTypeAnnotation(record.name);
  if (nameAnnotation !== undefined) return nameAnnotation;
  const node = record.node;
  if (node !== null && typeof node === 'object') {
    const nodeRecord = node as Record<string, unknown>;
    const idAnnotation = identifierTypeAnnotation(nodeRecord.id);
    if (idAnnotation !== undefined) return idAnnotation;
    return nodeRecord.typeAnnotation;
  }
  return undefined;
}

function variableHasTrpcErrorType(variable: Variable): boolean {
  if (
    variable.identifiers.some(identifier =>
      annotationReferencesTrpcError(identifierTypeAnnotation(identifier))
    )
  ) {
    return true;
  }
  return variable.defs.some(definition =>
    annotationReferencesTrpcError(definitionTypeAnnotation(definition))
  );
}

function isTrpcErrorConstruction(expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  if (target.type !== 'NewExpression') return false;
  const callee = unwrap(target.callee);
  return callee.type === 'Identifier' && callee.name === 'TRPCError';
}

function isErrorLikeExpression(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  seen = new Set<Variable>()
): boolean {
  const target = unwrap(expression);
  if (target.type === 'Identifier') {
    if (isErrorishName(target.name)) return true;
    const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
    if (variable === null || seen.has(variable)) return false;
    seen.add(variable);
    if (variableHasTrpcErrorType(variable)) return true;
    return variableInitializers(variable).some(initializer => {
      const unwrapped = unwrap(initializer);
      if (isTrpcErrorConstruction(unwrapped)) return true;
      if (unwrapped.type === 'Identifier' || unwrapped.type === 'MemberExpression') {
        return isErrorLikeExpression(sourceCode, unwrapped, seen);
      }
      return false;
    });
  }
  if (target.type === 'MemberExpression') {
    const property = memberPropertyName(target);
    if (property !== null && isErrorishName(property)) return true;
    return isErrorLikeExpression(sourceCode, target.object as ESTree.Expression, seen);
  }
  return false;
}

function isTrpcErrorCodeRead(sourceCode: SourceCode, member: ESTree.MemberExpression): boolean {
  if (memberPropertyName(member) !== 'code') return false;
  return isErrorLikeExpression(sourceCode, member.object as ESTree.Expression);
}

function codeFromExpression(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  seen = new Set<Variable>()
): string | null {
  const target = unwrap(expression);
  if (
    target.type === 'Literal' &&
    typeof target.value === 'string' &&
    TRPC_ERROR_CODES.has(target.value)
  ) {
    return target.value;
  }
  if (target.type === 'Identifier') {
    const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
    if (variable === null || seen.has(variable)) return null;
    const initializers = variableInitializers(variable);
    if (initializers.length === 0) return null;
    seen.add(variable);
    const codes = initializers.map(initializer =>
      codeFromExpression(sourceCode, initializer, new Set(seen))
    );
    if (codes.some(code => code === null)) return null;
    return codes[0] ?? null;
  }
  if (target.type === 'MemberExpression') {
    const property = memberPropertyName(target);
    if (property === null || !TRPC_ERROR_CODES.has(property)) return null;
    const object = unwrap(target.object as ESTree.Expression);
    const objectName =
      object.type === 'Identifier'
        ? object.name
        : object.type === 'MemberExpression'
          ? memberPropertyName(object)
          : null;
    if (objectName !== null && /trpc/i.test(objectName)) return property;
  }
  return null;
}

function matchCodeComparison(
  sourceCode: SourceCode,
  expression: ESTree.Expression
): CodeComparison | null {
  const target = unwrap(expression);
  if (target.type !== 'BinaryExpression') return null;
  if (target.operator !== '===' && target.operator !== '==') return null;
  const left = unwrap(target.left);
  const right = unwrap(target.right);
  const rightCode = codeFromExpression(sourceCode, right);
  if (rightCode !== null && left.type === 'MemberExpression') {
    if (isTrpcErrorCodeRead(sourceCode, left)) return { anchor: left, code: rightCode };
  }
  const leftCode = codeFromExpression(sourceCode, left);
  if (leftCode !== null && right.type === 'MemberExpression') {
    if (isTrpcErrorCodeRead(sourceCode, right)) return { anchor: right, code: leftCode };
  }
  return null;
}

function collectTestComparisons(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  results: CodeComparison[] = [],
  seen = new Set<Variable>()
): CodeComparison[] {
  const target = unwrap(expression);
  if (target.type === 'LogicalExpression') {
    collectTestComparisons(sourceCode, target.left, results, new Set(seen));
    collectTestComparisons(sourceCode, target.right, results, new Set(seen));
    return results;
  }
  if (target.type === 'Identifier') {
    const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
    if (variable === null || seen.has(variable)) return results;
    seen.add(variable);
    for (const initializer of variableInitializers(variable)) {
      collectTestComparisons(sourceCode, initializer, results, new Set(seen));
    }
    return results;
  }
  const comparison = matchCodeComparison(sourceCode, target);
  if (comparison !== null) results.push(comparison);
  return results;
}

function isHttpStatusLiteral(expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  return (
    target.type === 'Literal' &&
    typeof target.value === 'number' &&
    Number.isInteger(target.value) &&
    target.value >= MIN_HTTP_ERROR_STATUS &&
    target.value <= MAX_HTTP_ERROR_STATUS
  );
}

function isResponseConstructionCallee(callee: ESTree.Expression): boolean {
  const target = unwrap(callee);
  if (target.type === 'Identifier') return /response/i.test(target.name);
  if (target.type === 'MemberExpression') {
    const object = unwrap(target.object as ESTree.Expression);
    if (object.type === 'Identifier' && /response/i.test(object.name)) return true;
    const property = memberPropertyName(target);
    return property !== null && /response/i.test(property);
  }
  return false;
}

function statusArgumentStartIndex(callee: ESTree.Expression): number {
  const target = unwrap(callee);
  if (target.type === 'Identifier') {
    return /^(?:Next)?Response$/.test(target.name) ? 1 : 0;
  }
  if (target.type !== 'MemberExpression') return 0;
  const object = unwrap(target.object as ESTree.Expression);
  const property = memberPropertyName(target);
  const isNamedResponse = object.type === 'Identifier' && /^(?:Next)?Response$/.test(object.name);
  if (isNamedResponse && (property === 'json' || property === 'redirect')) return 1;
  return 0;
}

function statusConfigContainsHttpStatus(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  seen = new Set<Variable>()
): boolean {
  const target = unwrap(expression);
  if (target.type === 'ObjectExpression') {
    return target.properties.some(
      property =>
        property.type === 'Property' &&
        propertyKeyName(property) === 'status' &&
        expressionContainsHttpStatus(sourceCode, property.value as ESTree.Expression, seen)
    );
  }
  if (target.type === 'ConditionalExpression') {
    return (
      statusConfigContainsHttpStatus(sourceCode, target.consequent, seen) ||
      statusConfigContainsHttpStatus(sourceCode, target.alternate, seen)
    );
  }
  if (target.type === 'LogicalExpression') {
    return (
      statusConfigContainsHttpStatus(sourceCode, target.left, seen) ||
      statusConfigContainsHttpStatus(sourceCode, target.right, seen)
    );
  }
  if (target.type === 'Identifier') {
    const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
    if (variable === null || seen.has(variable)) return false;
    seen.add(variable);
    return variableInitializers(variable).some(initializer =>
      statusConfigContainsHttpStatus(sourceCode, initializer, new Set(seen))
    );
  }
  return false;
}

function expressionContainsHttpStatus(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  seen = new Set<Variable>()
): boolean {
  const target = unwrap(expression);
  if (isHttpStatusLiteral(target)) return true;
  switch (target.type) {
    case 'ConditionalExpression':
      return (
        expressionContainsHttpStatus(sourceCode, target.consequent, seen) ||
        expressionContainsHttpStatus(sourceCode, target.alternate, seen)
      );
    case 'LogicalExpression':
      return (
        expressionContainsHttpStatus(sourceCode, target.left, seen) ||
        expressionContainsHttpStatus(sourceCode, target.right, seen)
      );
    case 'SequenceExpression':
      return target.expressions.some(item => expressionContainsHttpStatus(sourceCode, item, seen));
    case 'AssignmentExpression':
      return expressionContainsHttpStatus(sourceCode, target.right, seen);
    case 'AwaitExpression':
      return expressionContainsHttpStatus(sourceCode, target.argument, seen);
    case 'CallExpression':
    case 'NewExpression': {
      const allowPositionalStatus = isResponseConstructionCallee(target.callee);
      const firstStatusArgument = statusArgumentStartIndex(target.callee);
      return target.arguments.slice(firstStatusArgument).some(argument => {
        const argumentExpression = argument.type === 'SpreadElement' ? argument.argument : argument;
        if (allowPositionalStatus && isHttpStatusLiteral(argumentExpression)) return true;
        return statusConfigContainsHttpStatus(sourceCode, argumentExpression, seen);
      });
    }
    case 'ObjectExpression':
      return target.properties.some(
        property =>
          property.type === 'Property' &&
          propertyKeyName(property) === 'status' &&
          expressionContainsHttpStatus(sourceCode, property.value as ESTree.Expression, seen)
      );
    case 'Identifier': {
      const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
      if (variable === null || seen.has(variable)) return false;
      seen.add(variable);
      return variableInitializers(variable).some(initializer =>
        expressionContainsHttpStatus(sourceCode, initializer, new Set(seen))
      );
    }
    default:
      return false;
  }
}

function statementContainsHttpStatus(sourceCode: SourceCode, statement: ESTree.Statement): boolean {
  switch (statement.type) {
    case 'BlockStatement':
      return statement.body.some(child => statementContainsHttpStatus(sourceCode, child));
    case 'ReturnStatement':
      return (
        statement.argument !== null && expressionContainsHttpStatus(sourceCode, statement.argument)
      );
    case 'ExpressionStatement':
      return expressionContainsHttpStatus(sourceCode, statement.expression);
    case 'VariableDeclaration':
      return statement.declarations.some(
        declaration =>
          declaration.init !== null && expressionContainsHttpStatus(sourceCode, declaration.init)
      );
    case 'IfStatement':
      return (
        statementContainsHttpStatus(sourceCode, statement.consequent) ||
        (statement.alternate !== null &&
          statementContainsHttpStatus(sourceCode, statement.alternate))
      );
    case 'SwitchStatement':
      return statement.cases.some(caseNode =>
        caseNode.consequent.some(child => statementContainsHttpStatus(sourceCode, child))
      );
    case 'TryStatement':
      return (
        statementContainsHttpStatus(sourceCode, statement.block) ||
        (statement.handler !== null &&
          statementContainsHttpStatus(sourceCode, statement.handler.body)) ||
        (statement.finalizer !== null &&
          statementContainsHttpStatus(sourceCode, statement.finalizer))
      );
    default:
      return false;
  }
}

function analyzeIfChain(sourceCode: SourceCode, ifNode: ESTree.IfStatement): CodeComparison[] {
  const mapped: CodeComparison[] = [];
  let current: ESTree.IfStatement | null = ifNode;
  while (current !== null) {
    const comparisons = collectTestComparisons(sourceCode, current.test);
    if (comparisons.length > 0 && statementContainsHttpStatus(sourceCode, current.consequent)) {
      mapped.push(...comparisons);
    }
    const alternate = current.alternate;
    current = alternate !== null && alternate.type === 'IfStatement' ? alternate : null;
  }
  return mapped;
}

function analyzeStatementList(
  sourceCode: SourceCode,
  statements: readonly ESTree.Node[]
): CodeComparison[] {
  const mapped: CodeComparison[] = [];
  for (const statement of statements) {
    if (statement.type !== 'IfStatement') continue;
    mapped.push(...analyzeIfChain(sourceCode, statement));
  }
  return mapped;
}

function analyzeConditionalExpression(
  sourceCode: SourceCode,
  node: ESTree.ConditionalExpression
): CodeComparison[] {
  const mapped: CodeComparison[] = [];
  let current = node;
  for (;;) {
    const comparisons = collectTestComparisons(sourceCode, current.test);
    if (comparisons.length > 0 && expressionContainsHttpStatus(sourceCode, current.consequent)) {
      mapped.push(...comparisons);
    }
    const alternate = unwrap(current.alternate);
    if (alternate.type !== 'ConditionalExpression') break;
    current = alternate;
  }
  return mapped;
}

function statementTerminates(statement: ESTree.Statement): boolean {
  switch (statement.type) {
    case 'BreakStatement':
    case 'ContinueStatement':
    case 'ReturnStatement':
    case 'ThrowStatement':
      return true;
    case 'BlockStatement': {
      const lastStatement = statement.body[statement.body.length - 1];
      return lastStatement !== undefined && statementTerminates(lastStatement);
    }
    default:
      return false;
  }
}

function switchCaseHasStatus(
  sourceCode: SourceCode,
  node: ESTree.SwitchStatement,
  startIndex: number
): boolean {
  for (let index = startIndex; index < node.cases.length; index += 1) {
    const caseNode = node.cases[index];
    if (caseNode === undefined) continue;
    if (caseNode.consequent.some(child => statementContainsHttpStatus(sourceCode, child))) {
      return true;
    }
    const lastStatement = caseNode.consequent[caseNode.consequent.length - 1];
    if (lastStatement !== undefined && statementTerminates(lastStatement)) return false;
  }
  return false;
}

function analyzeSwitch(sourceCode: SourceCode, node: ESTree.SwitchStatement): CodeComparison[] {
  const discriminant = unwrap(node.discriminant);
  if (discriminant.type !== 'MemberExpression') return [];
  if (!isTrpcErrorCodeRead(sourceCode, discriminant)) return [];
  const comparisons: CodeComparison[] = [];
  node.cases.forEach((caseNode, index) => {
    if (caseNode.test === null) return;
    const code = codeFromExpression(sourceCode, caseNode.test);
    if (code === null) return;
    if (!switchCaseHasStatus(sourceCode, node, index)) return;
    comparisons.push({ anchor: discriminant, code });
  });
  return comparisons;
}

function collectMapCodes(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  seen = new Set<Variable>()
): Set<string> {
  const codes = new Set<string>();
  const target = unwrap(expression);
  if (target.type === 'Identifier') {
    const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
    if (variable === null || seen.has(variable)) return codes;
    seen.add(variable);
    for (const initializer of variableInitializers(variable)) {
      for (const code of collectMapCodes(sourceCode, initializer, new Set(seen))) {
        codes.add(code);
      }
    }
    return codes;
  }
  if (target.type === 'ObjectExpression') {
    for (const property of target.properties) {
      if (property.type !== 'Property' || property.kind !== 'init') continue;
      const key = propertyKeyName(property);
      if (key === null || !TRPC_ERROR_CODES.has(key)) continue;
      if (isHttpStatusLiteral(property.value as ESTree.Expression)) codes.add(key);
    }
    return codes;
  }
  if (target.type === 'CallExpression') {
    const callee = unwrap(target.callee);
    if (callee.type !== 'MemberExpression' || memberPropertyName(callee) !== 'freeze') {
      return codes;
    }
    const argument = target.arguments[0];
    if (argument === undefined || argument.type === 'SpreadElement') return codes;
    return collectMapCodes(sourceCode, argument, new Set(seen));
  }
  if (target.type === 'NewExpression') {
    const callee = unwrap(target.callee);
    if (callee.type !== 'Identifier' || callee.name !== 'Map') return codes;
    const argument = target.arguments[0];
    if (argument === undefined || argument.type !== 'ArrayExpression') return codes;
    for (const element of argument.elements) {
      if (element === null || element.type !== 'ArrayExpression') continue;
      const keyExpression = element.elements[0];
      const valueExpression = element.elements[1];
      if (
        keyExpression === undefined ||
        keyExpression === null ||
        keyExpression.type === 'SpreadElement' ||
        valueExpression === undefined ||
        valueExpression === null ||
        valueExpression.type === 'SpreadElement'
      ) {
        continue;
      }
      const code = codeFromExpression(sourceCode, keyExpression);
      if (code !== null && isHttpStatusLiteral(valueExpression)) codes.add(code);
    }
  }
  return codes;
}

/**
 * Require API route handlers to map TRPCError codes to HTTP statuses through
 * getHTTPStatusCodeFromError() or trpcErrorResponse() rather than a local
 * multi-code comparison chain, switch block, or code-keyed status table.
 */
export const requireStandardStatusMappingRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow hand-rolled multi-code TRPCError.code-to-HTTP-status mappings in API routes; use getHTTPStatusCodeFromError() or trpcErrorResponse().',
    },
    messages: {
      requireStandardStatusMapping:
        'Map TRPCError codes to HTTP statuses through getHTTPStatusCodeFromError() or trpcErrorResponse() instead of a hand-rolled multi-code status mapping.',
    },
  },
  createOnce(context) {
    const reportComparisons = (comparisons: readonly CodeComparison[]): void => {
      if (comparisons.length === 0) return;
      const distinctCodes = new Set(comparisons.map(comparison => comparison.code));
      if (distinctCodes.size < 2) return;
      const anchor = comparisons[0]?.anchor;
      if (anchor === undefined) return;
      context.report({ node: anchor, messageId: 'requireStandardStatusMapping' });
    };

    return {
      Program(node) {
        reportComparisons(analyzeStatementList(context.sourceCode, node.body));
      },
      BlockStatement(node) {
        reportComparisons(analyzeStatementList(context.sourceCode, node.body));
      },
      ConditionalExpression(node) {
        const parent = node.parent;
        if (parent?.type === 'ConditionalExpression' && parent.alternate === node) {
          return;
        }
        reportComparisons(analyzeConditionalExpression(context.sourceCode, node));
      },
      SwitchStatement(node) {
        reportComparisons(analyzeSwitch(context.sourceCode, node));
      },
      MemberExpression(node) {
        if (!node.computed) return;
        const property = unwrap(node.property as ESTree.Expression);
        if (property.type !== 'MemberExpression') return;
        if (!isTrpcErrorCodeRead(context.sourceCode, property)) return;
        const codes = collectMapCodes(context.sourceCode, node.object as ESTree.Expression);
        if (codes.size < 2) return;
        context.report({ node: property, messageId: 'requireStandardStatusMapping' });
      },
      CallExpression(node) {
        const callee = unwrap(node.callee);
        if (callee.type !== 'MemberExpression' || memberPropertyName(callee) !== 'get') {
          return;
        }
        const argument = node.arguments[0];
        if (argument === undefined || argument.type === 'SpreadElement') return;
        const anchor = unwrap(argument);
        if (anchor.type !== 'MemberExpression') return;
        if (!isTrpcErrorCodeRead(context.sourceCode, anchor)) return;
        const codes = collectMapCodes(context.sourceCode, callee.object as ESTree.Expression);
        if (codes.size < 2) return;
        context.report({ node: anchor, messageId: 'requireStandardStatusMapping' });
      },
    };
  },
});
