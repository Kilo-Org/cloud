import { defineRule } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

const ORG_UUID_FIELD_NAMES = new Set([
  'organizationId',
  'orgId',
  'parentOrganizationId',
  'targetOrganizationId',
]);
const ORG_UUID_LIST_FIELD_NAMES = new Set(['organizationIds']);
const ORG_SCHEMA_DECLARATION_NAME = /(?:organizationid|orgid)s?schema$/i;
const LOWERCASE_METHODS = new Set(['toLowerCase', 'toLocaleLowerCase']);

type VisitorKeys = Readonly<Record<string, readonly string[]>>;
type SchemaKind = 'none' | 'string' | 'uuid' | 'array';

type SchemaInfo = {
  readonly kind: SchemaKind;
  readonly lowercased: boolean;
  readonly element: SchemaInfo | null;
};

const NONE_SCHEMA: SchemaInfo = { kind: 'none', lowercased: false, element: null };
const STRING_SCHEMA: SchemaInfo = { kind: 'string', lowercased: false, element: null };
const UUID_SCHEMA: SchemaInfo = { kind: 'uuid', lowercased: false, element: null };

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

function hasAnalyzableLocalDefinition(variable: Variable): boolean {
  return variable.defs.some(
    definition => definition.type === 'Variable' && definition.node.type === 'VariableDeclarator'
  );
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

function isZodImport(variable: Variable): boolean {
  return variable.defs.some(definition => {
    if (definition.type !== 'ImportBinding' || definition.parent?.type !== 'ImportDeclaration') {
      return false;
    }
    const source = definition.parent.source.value;
    if (typeof source !== 'string' || (source !== 'zod' && !source.startsWith('zod/'))) {
      return false;
    }
    const node = definition.node;
    if (node.type === 'ImportNamespaceSpecifier' || node.type === 'ImportDefaultSpecifier') {
      return true;
    }
    if (node.type !== 'ImportSpecifier') return false;
    const imported = node.imported;
    const name = imported.type === 'Identifier' ? imported.name : imported.value;
    return name === 'z';
  });
}

function isZodNamespace(sourceCode: SourceCode, expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  if (target.type !== 'Identifier') return false;
  const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
  if (variable !== null && variable.defs.length > 0) return isZodImport(variable);
  return target.name === 'z' || target.name === 'zod';
}

function combineAlternatives(alternatives: readonly SchemaInfo[]): SchemaInfo {
  const uuids = alternatives.filter(alternative => alternative.kind === 'uuid');
  if (uuids.length > 0) {
    return {
      kind: 'uuid',
      lowercased: uuids.every(alternative => alternative.lowercased),
      element: null,
    };
  }
  const arrays = alternatives.filter(alternative => alternative.kind === 'array');
  if (arrays.length > 0) {
    return {
      kind: 'array',
      lowercased: arrays.every(alternative => alternative.lowercased),
      element: arrays.find(alternative => alternative.element !== null)?.element ?? null,
    };
  }
  const strings = alternatives.filter(alternative => alternative.kind === 'string');
  if (strings.length > 0) {
    return {
      kind: 'string',
      lowercased: strings.every(alternative => alternative.lowercased),
      element: null,
    };
  }
  return NONE_SCHEMA;
}

function combinePipe(left: SchemaInfo, right: SchemaInfo): SchemaInfo {
  if (left.kind === 'none' && right.kind === 'none') return NONE_SCHEMA;
  let kind: SchemaKind;
  if (left.kind === 'uuid' || right.kind === 'uuid') {
    kind = 'uuid';
  } else if (left.kind === 'array' || right.kind === 'array') {
    kind = 'array';
  } else {
    kind = 'string';
  }
  return {
    kind,
    lowercased: left.lowercased || right.lowercased,
    element: left.element ?? right.element,
  };
}

function boundPatternNames(pattern: ESTree.Pattern, names: Set<string>): void {
  switch (pattern.type) {
    case 'Identifier':
      names.add(pattern.name);
      return;
    case 'AssignmentPattern':
      boundPatternNames(pattern.left, names);
      return;
    case 'RestElement':
      boundPatternNames(pattern.argument, names);
      return;
    case 'ArrayPattern':
      for (const element of pattern.elements) {
        if (element !== null) boundPatternNames(element, names);
      }
      return;
    case 'ObjectPattern':
      for (const property of pattern.properties) {
        if (property.type === 'RestElement') {
          boundPatternNames(property.argument, names);
        } else if (property.type === 'Property') {
          boundPatternNames(property.value as ESTree.Pattern, names);
        }
      }
      return;
    default:
      return;
  }
}

function expressionReferencesParam(
  expression: ESTree.Expression,
  paramNames: ReadonlySet<string>
): boolean {
  const target = unwrap(expression);
  switch (target.type) {
    case 'Identifier':
      return paramNames.has(target.name);
    case 'MemberExpression':
      return (
        expressionReferencesParam(target.object as ESTree.Expression, paramNames) ||
        (target.computed &&
          expressionReferencesParam(target.property as ESTree.Expression, paramNames))
      );
    case 'CallExpression':
      return (
        expressionReferencesParam(target.callee, paramNames) ||
        target.arguments.some(argument =>
          argument.type === 'SpreadElement'
            ? expressionReferencesParam(argument.argument, paramNames)
            : expressionReferencesParam(argument, paramNames)
        )
      );
    case 'NewExpression':
      return (
        expressionReferencesParam(target.callee, paramNames) ||
        target.arguments.some(argument =>
          argument.type === 'SpreadElement'
            ? expressionReferencesParam(argument.argument, paramNames)
            : expressionReferencesParam(argument, paramNames)
        )
      );
    case 'BinaryExpression':
    case 'LogicalExpression':
      return (
        expressionReferencesParam(target.left, paramNames) ||
        expressionReferencesParam(target.right, paramNames)
      );
    case 'ConditionalExpression':
      return (
        expressionReferencesParam(target.test, paramNames) ||
        expressionReferencesParam(target.consequent, paramNames) ||
        expressionReferencesParam(target.alternate, paramNames)
      );
    case 'UnaryExpression':
    case 'UpdateExpression':
    case 'AwaitExpression':
      return expressionReferencesParam(target.argument as ESTree.Expression, paramNames);
    case 'AssignmentExpression':
      return expressionReferencesParam(target.right, paramNames);
    case 'SequenceExpression': {
      const last = target.expressions[target.expressions.length - 1];
      return last !== undefined && expressionReferencesParam(last, paramNames);
    }
    case 'TemplateLiteral':
      return target.expressions.some(item => expressionReferencesParam(item, paramNames));
    case 'ArrayExpression':
      return target.elements.some(
        element =>
          element !== null &&
          expressionReferencesParam(
            element.type === 'SpreadElement' ? element.argument : element,
            paramNames
          )
      );
    case 'ObjectExpression':
      return target.properties.some(property =>
        property.type === 'SpreadElement'
          ? expressionReferencesParam(property.argument, paramNames)
          : expressionReferencesParam(property.value as ESTree.Expression, paramNames)
      );
    default:
      return false;
  }
}

function isLowercaseCallOnParam(
  expression: ESTree.Expression,
  paramNames: ReadonlySet<string>
): boolean {
  const target = unwrap(expression);
  if (target.type !== 'CallExpression') return false;
  const callee = unwrap(target.callee);
  if (callee.type !== 'MemberExpression') return false;
  const method = memberPropertyName(callee);
  if (method === null || !LOWERCASE_METHODS.has(method)) return false;
  return expressionReferencesParam(callee.object as ESTree.Expression, paramNames);
}

function expressionCanonicalizesLowercase(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  paramNames: ReadonlySet<string>,
  seen: Set<Variable>
): boolean {
  const target = unwrap(expression);
  if (isLowercaseCallOnParam(target, paramNames)) return true;
  switch (target.type) {
    case 'Identifier': {
      if (paramNames.has(target.name)) return false;
      const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
      if (variable === null || !hasAnalyzableLocalDefinition(variable)) return false;
      if (seen.has(variable)) return false;
      seen.add(variable);
      const initializers = variableInitializers(variable);
      return (
        initializers.length > 0 &&
        initializers.every(initializer =>
          expressionCanonicalizesLowercase(sourceCode, initializer, paramNames, new Set(seen))
        )
      );
    }
    case 'ConditionalExpression':
      return (
        expressionCanonicalizesLowercase(
          sourceCode,
          target.consequent,
          paramNames,
          new Set(seen)
        ) &&
        expressionCanonicalizesLowercase(sourceCode, target.alternate, paramNames, new Set(seen))
      );
    case 'LogicalExpression':
      return (
        expressionCanonicalizesLowercase(sourceCode, target.left, paramNames, new Set(seen)) &&
        expressionCanonicalizesLowercase(sourceCode, target.right, paramNames, new Set(seen))
      );
    case 'SequenceExpression': {
      const last = target.expressions[target.expressions.length - 1];
      return (
        last !== undefined &&
        expressionCanonicalizesLowercase(sourceCode, last, paramNames, new Set(seen))
      );
    }
    case 'AwaitExpression':
      return expressionCanonicalizesLowercase(
        sourceCode,
        target.argument,
        paramNames,
        new Set(seen)
      );
    default:
      return false;
  }
}

function isFunctionNode(node: ESTree.Node): boolean {
  return (
    node.type === 'FunctionDeclaration' ||
    node.type === 'FunctionExpression' ||
    node.type === 'ArrowFunctionExpression'
  );
}

function collectReturnExpressions(
  node: ESTree.Node,
  visitorKeys: VisitorKeys,
  returns: ESTree.Expression[]
): void {
  if (isFunctionNode(node)) return;
  if (node.type === 'ReturnStatement') {
    if (node.argument !== null) returns.push(node.argument);
    return;
  }
  const keys = visitorKeys[node.type] ?? [];
  const record = node as unknown as Record<string, unknown>;
  for (const key of keys) {
    const child = record[key];
    if (Array.isArray(child)) {
      for (const item of child) {
        if (isNode(item)) collectReturnExpressions(item, visitorKeys, returns);
      }
    } else if (isNode(child)) {
      collectReturnExpressions(child, visitorKeys, returns);
    }
  }
}

function isNode(value: unknown): value is ESTree.Node {
  return (
    typeof value === 'object' &&
    value !== null &&
    'type' in value &&
    typeof (value as { readonly type: unknown }).type === 'string'
  );
}

function callbackCanonicalizesLowercase(
  sourceCode: SourceCode,
  callback: ESTree.Expression | ESTree.SpreadElement
): boolean {
  if (callback.type === 'SpreadElement' || !isFunctionNode(callback)) return false;
  const fn = callback as
    | ESTree.FunctionDeclaration
    | ESTree.FunctionExpression
    | ESTree.ArrowFunctionExpression;
  const paramNames = new Set<string>();
  const firstParam = fn.params[0];
  if (firstParam !== undefined) boundPatternNames(firstParam, paramNames);
  if (paramNames.size === 0) return false;

  if (fn.body.type !== 'BlockStatement') {
    return expressionCanonicalizesLowercase(sourceCode, fn.body, paramNames, new Set());
  }
  const returns: ESTree.Expression[] = [];
  collectReturnExpressions(fn.body, sourceCode.visitorKeys, returns);
  return (
    returns.length > 0 &&
    returns.every(returned =>
      expressionCanonicalizesLowercase(sourceCode, returned, paramNames, new Set())
    )
  );
}

function analyzeSchema(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  seen: Set<Variable>
): SchemaInfo {
  const target = unwrap(expression);
  if (target.type === 'Identifier') {
    const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
    if (variable === null || !hasAnalyzableLocalDefinition(variable)) return NONE_SCHEMA;
    if (seen.has(variable)) return NONE_SCHEMA;
    seen.add(variable);
    const initializers = variableInitializers(variable);
    if (initializers.length === 0) return NONE_SCHEMA;
    return combineAlternatives(
      initializers.map(initializer => analyzeSchema(sourceCode, initializer, new Set(seen)))
    );
  }
  if (target.type !== 'CallExpression') return NONE_SCHEMA;
  const callee = unwrap(target.callee);
  if (callee.type !== 'MemberExpression') return NONE_SCHEMA;
  const method = memberPropertyName(callee);
  if (method === null) return NONE_SCHEMA;
  const receiver = callee.object as ESTree.Expression;

  if (method === 'string') {
    return isZodNamespace(sourceCode, receiver) ? STRING_SCHEMA : NONE_SCHEMA;
  }
  if (method === 'uuid') {
    if (isZodNamespace(sourceCode, receiver)) return UUID_SCHEMA;
    const receiverInfo = analyzeSchema(sourceCode, receiver, new Set(seen));
    if (receiverInfo.kind !== 'string') return NONE_SCHEMA;
    return { kind: 'uuid', lowercased: receiverInfo.lowercased, element: null };
  }
  if (method === 'array') {
    if (isZodNamespace(sourceCode, receiver)) {
      const elementArgument = target.arguments[0];
      const element =
        elementArgument === undefined || elementArgument.type === 'SpreadElement'
          ? NONE_SCHEMA
          : analyzeSchema(sourceCode, elementArgument, new Set(seen));
      return { kind: 'array', lowercased: false, element };
    }
    const receiverInfo = analyzeSchema(sourceCode, receiver, new Set(seen));
    if (receiverInfo.kind === 'none' || receiverInfo.kind === 'array') return NONE_SCHEMA;
    return { kind: 'array', lowercased: false, element: receiverInfo };
  }
  if (LOWERCASE_METHODS.has(method)) {
    const receiverInfo = analyzeSchema(sourceCode, receiver, new Set(seen));
    if (receiverInfo.kind === 'none') return NONE_SCHEMA;
    return { ...receiverInfo, lowercased: true };
  }
  if (method === 'transform') {
    const receiverInfo = analyzeSchema(sourceCode, receiver, new Set(seen));
    if (receiverInfo.kind === 'none') return NONE_SCHEMA;
    const callback = target.arguments[0];
    if (callback !== undefined && callbackCanonicalizesLowercase(sourceCode, callback)) {
      return { ...receiverInfo, lowercased: true };
    }
    return receiverInfo;
  }
  if (method === 'pipe') {
    const receiverInfo = analyzeSchema(sourceCode, receiver, new Set(seen));
    const argument = target.arguments[0];
    const argumentInfo =
      argument === undefined || argument.type === 'SpreadElement'
        ? NONE_SCHEMA
        : analyzeSchema(sourceCode, argument, new Set(seen));
    return combinePipe(receiverInfo, argumentInfo);
  }
  if (isZodNamespace(sourceCode, receiver)) {
    if (
      method === 'optional' ||
      method === 'nullable' ||
      method === 'nullish' ||
      method === 'readonly' ||
      method === 'default' ||
      method === 'catch'
    ) {
      const wrappedSchema = target.arguments[0];
      if (wrappedSchema === undefined || wrappedSchema.type === 'SpreadElement') {
        return NONE_SCHEMA;
      }
      return analyzeSchema(sourceCode, wrappedSchema, new Set(seen));
    }
    return NONE_SCHEMA;
  }

  return analyzeSchema(sourceCode, receiver, new Set(seen));
}

/**
 * Require organization UUID input schemas built with z.uuid() or
 * z.string().uuid() to canonicalize to lowercase with .toLowerCase() or a
 * lowercase .transform() so mixed-case UUID input is normalized.
 */
export const requireLowercaseOrgUuidRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require organization UUID input schemas built with z.uuid() or z.string().uuid() to canonicalize to lowercase via .toLowerCase() or a lowercase .transform().',
    },
    messages: {
      requireLowercaseOrgUuid:
        'Canonicalize organization UUID schema with .toLowerCase() (or an equivalent lowercase .transform()) so mixed-case UUID input is normalized.',
    },
  },
  createOnce(context) {
    const reportUnnormalized = (node: ESTree.Node, expression: ESTree.Expression): void => {
      const info = analyzeSchema(context.sourceCode, expression, new Set());
      if (info.kind !== 'uuid' || info.lowercased) return;
      context.report({ node, messageId: 'requireLowercaseOrgUuid' });
    };

    const reportUnnormalizedArrayElement = (
      node: ESTree.Node,
      expression: ESTree.Expression
    ): void => {
      const info = analyzeSchema(context.sourceCode, expression, new Set());
      if (info.kind !== 'array') return;
      if (info.element?.kind !== 'uuid' || info.element.lowercased) return;
      context.report({ node, messageId: 'requireLowercaseOrgUuid' });
    };

    return {
      VariableDeclarator(node) {
        if (node.id.type !== 'Identifier') return;
        if (!ORG_SCHEMA_DECLARATION_NAME.test(node.id.name)) return;
        if (node.init === null) return;
        reportUnnormalized(node, node.init);
        reportUnnormalizedArrayElement(node, node.init);
      },
      Property(node) {
        if (node.kind !== 'init') return;
        if (node.parent?.type !== 'ObjectExpression') return;
        const name = propertyKeyName(node);
        if (name === null) return;
        const value = node.value;
        if (
          value.type === 'AssignmentPattern' ||
          value.type === 'ArrayPattern' ||
          value.type === 'ObjectPattern' ||
          value.type === 'RestElement'
        ) {
          return;
        }
        if (ORG_UUID_FIELD_NAMES.has(name)) {
          reportUnnormalized(node, value);
          return;
        }
        if (ORG_UUID_LIST_FIELD_NAMES.has(name)) {
          reportUnnormalizedArrayElement(node, value);
        }
      },
    };
  },
});
