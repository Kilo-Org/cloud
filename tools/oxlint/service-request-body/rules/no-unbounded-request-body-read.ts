import { defineRule } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

const UNBOUNDED_BODY_READ_METHODS = new Set([
  'json',
  'text',
  'arrayBuffer',
  'blob',
  'formData',
  'bytes',
  'parseBody',
]);

const REQUEST_TYPE_NAMES = new Set(['Request', 'HonoRequest', 'NextRequest']);
const CONTEXT_TYPE_NAMES = new Set(['Context', 'HonoContext']);
const REQUEST_IDENTIFIER_NAMES = new Set(['request', 'req']);
const CONTEXT_IDENTIFIER_NAMES = new Set(['c', 'ctx', 'context']);

const TRANSPARENT_TYPE_WRAPPERS = new Set([
  'Awaited',
  'Exclude',
  'Extract',
  'NonNullable',
  'Omit',
  'Partial',
  'Pick',
  'Readonly',
  'Required',
]);

const USER_DEFINITION_TYPES = new Set([
  'Variable',
  'Parameter',
  'FunctionName',
  'ClassName',
  'ImportBinding',
  'CatchClause',
]);

type SeenSet = Set<Variable>;
type TypeClassification = 'allows' | 'broad' | 'disallows';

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

function transparentExpression(node: ESTree.Node): ESTree.Expression | null {
  switch (node.type) {
    case 'ParenthesizedExpression':
    case 'ChainExpression':
      return node.expression;
    case 'TSAsExpression':
    case 'TSTypeAssertion':
    case 'TSNonNullExpression':
    case 'TSSatisfiesExpression':
      return (node as { expression: ESTree.Expression }).expression;
    default:
      return null;
  }
}

function isNode(value: unknown): value is ESTree.Node {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { type?: unknown }).type === 'string'
  );
}

function sameNode(left: ESTree.Node, right: ESTree.Node): boolean {
  if (left === right) return true;
  const leftRange = (left as { range?: unknown }).range;
  const rightRange = (right as { range?: unknown }).range;
  if (
    Array.isArray(leftRange) &&
    Array.isArray(rightRange) &&
    leftRange.length === 2 &&
    rightRange.length === 2 &&
    leftRange[0] === rightRange[0] &&
    leftRange[1] === rightRange[1]
  ) {
    return true;
  }
  const leftStart = (left as { start?: unknown }).start;
  const leftEnd = (left as { end?: unknown }).end;
  const rightStart = (right as { start?: unknown }).start;
  const rightEnd = (right as { end?: unknown }).end;
  return (
    typeof leftStart === 'number' &&
    typeof leftEnd === 'number' &&
    leftStart === rightStart &&
    leftEnd === rightEnd
  );
}

function memberPropertyName(member: ESTree.MemberExpression): string | null {
  if (!member.computed) {
    return member.property.type === 'Identifier' ? member.property.name : null;
  }
  let property = member.property as unknown as ESTree.Node;
  for (;;) {
    const inner = transparentExpression(property);
    if (inner === null) break;
    property = inner;
  }
  if (property.type === 'Literal' && typeof property.value === 'string') {
    return property.value;
  }
  if (property.type === 'TemplateLiteral') {
    return property.expressions.length === 0 && property.quasis.length === 1
      ? (property.quasis[0]?.value.cooked ?? null)
      : null;
  }
  return null;
}

function staticMemberKeyName(key: unknown, computed: boolean): string | null {
  if (!isNode(key)) return null;
  if (computed) {
    let property = key;
    for (;;) {
      const inner = transparentExpression(property);
      if (inner === null) break;
      property = inner;
    }
    if (property.type === 'Literal' && typeof property.value === 'string') {
      return property.value;
    }
    if (property.type === 'TemplateLiteral') {
      return property.expressions.length === 0 && property.quasis.length === 1
        ? (property.quasis[0]?.value.cooked ?? null)
        : null;
    }
    return null;
  }
  if (key.type === 'Identifier') return key.name;
  if (key.type === 'Literal' && typeof key.value === 'string') return key.value;
  if (key.type === 'PrivateIdentifier' && typeof key.name === 'string') return key.name;
  return null;
}

function patternPropertyKey(property: unknown): string | null {
  if (!isNode(property)) return null;
  return staticMemberKeyName(
    (property as { key?: unknown }).key,
    (property as { computed?: unknown }).computed === true
  );
}

function resolveVariable(
  sourceCode: SourceCode,
  identifier: ESTree.IdentifierReference
): Variable | null {
  if (!isNode((identifier as unknown as ESTree.Node).parent)) return null;
  let scope: Scope | null = sourceCode.getScope(identifier);
  while (scope !== null) {
    const variable = scope.set.get(identifier.name);
    if (variable !== undefined) return variable;
    scope = scope.upper;
  }
  return null;
}

function hasUserDefinition(variable: Variable): boolean {
  return variable.defs.some(definition =>
    USER_DEFINITION_TYPES.has((definition as { type: string }).type)
  );
}

function isGlobalIdentifier(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  name: string
): boolean {
  const target = unwrap(expression);
  if (target.type !== 'Identifier' || target.name !== name) return false;
  const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
  return variable === null || !hasUserDefinition(variable);
}

function ownTypeAnnotation(node: ESTree.Node | undefined): ESTree.TSType | undefined {
  if (node === undefined) return undefined;
  const record = node as { typeAnnotation?: { typeAnnotation?: ESTree.TSType } };
  if (record.typeAnnotation?.typeAnnotation !== undefined) {
    return record.typeAnnotation.typeAnnotation;
  }
  if (node.type === 'AssignmentPattern') {
    const left = (node as { left?: unknown }).left;
    return ownTypeAnnotation(isNode(left) ? left : undefined);
  }
  if (node.type === 'RestElement') {
    const argument = (node as { argument?: unknown }).argument;
    return ownTypeAnnotation(isNode(argument) ? argument : undefined);
  }
  return undefined;
}

function unwrapType(type: ESTree.TSType): ESTree.TSType {
  let current = type;
  while (current.type === 'TSParenthesizedType') {
    current = (current as unknown as { typeAnnotation: ESTree.TSType }).typeAnnotation;
  }
  return current;
}

function typeReferenceName(type: ESTree.TSType): string | null {
  if (type.type !== 'TSTypeReference') return null;
  const typeName = type.typeName as { type?: unknown; name?: unknown; right?: unknown };
  if (typeName.type === 'Identifier') {
    return typeof typeName.name === 'string' ? typeName.name : null;
  }
  if (typeName.type === 'TSQualifiedName') {
    const right = typeName.right as { name?: unknown } | undefined;
    return typeof right?.name === 'string' ? right.name : null;
  }
  return null;
}

function typeReferenceArguments(type: ESTree.TSType): ESTree.TSType[] {
  const record = type as { typeArguments?: unknown; typeParameters?: unknown };
  const raw = record.typeArguments ?? record.typeParameters;
  const collectFrom = (value: unknown): ESTree.TSType[] => {
    if (isNode(value)) {
      if (value.type === 'TSTypeParameterInstantiation') {
        return collectFrom((value as { params?: unknown }).params);
      }
      return [value as ESTree.TSType];
    }
    if (Array.isArray(value)) {
      return value.flatMap(item => collectFrom(item));
    }
    return [];
  };
  return collectFrom(raw);
}

function syntheticTypeReference(name: string): ESTree.TSType {
  return {
    type: 'TSTypeReference',
    typeName: { type: 'Identifier', name },
  } as unknown as ESTree.TSType;
}

function awaitedResultTypes(
  type: ESTree.TSType,
  seen: Set<ESTree.Node> = new Set()
): ESTree.TSType[] {
  const current = unwrapType(type);
  if (seen.has(current)) return [current];
  seen.add(current);
  switch (current.type) {
    case 'TSUnionType': {
      const members = (current as { types?: unknown }).types;
      if (!Array.isArray(members)) return [current];
      return members.flatMap(member =>
        isNode(member) ? awaitedResultTypes(member as ESTree.TSType, new Set(seen)) : []
      );
    }
    case 'TSTypeReference': {
      const name = typeReferenceName(current);
      if (name === null) return [current];
      if (name !== 'Promise' && name !== 'PromiseLike' && !TRANSPARENT_TYPE_WRAPPERS.has(name)) {
        return [current];
      }
      const argument = typeReferenceArguments(current)[0];
      if (argument === undefined) return [current];
      return awaitedResultTypes(argument, new Set(seen));
    }
    default:
      return [current];
  }
}

function findTypeParameterConstraint(
  node: ESTree.Node,
  name: string
): { found: boolean; constraint: ESTree.TSType | null } {
  let current: ESTree.Node | undefined = node;
  while (current !== undefined) {
    const rawTypeParameters = (current as { typeParameters?: unknown }).typeParameters;
    const declarations = Array.isArray(rawTypeParameters)
      ? rawTypeParameters
      : isNode(rawTypeParameters) && rawTypeParameters.type === 'TSTypeParameterDeclaration'
        ? ((rawTypeParameters as { params?: unknown }).params as unknown[])
        : [];
    if (Array.isArray(declarations)) {
      for (const parameter of declarations) {
        if (!isNode(parameter) || parameter.type !== 'TSTypeParameter') continue;
        const parameterName = (parameter as { name?: unknown }).name;
        const resolvedName =
          typeof parameterName === 'string'
            ? parameterName
            : isNode(parameterName) && parameterName.type === 'Identifier'
              ? parameterName.name
              : null;
        if (resolvedName !== name) continue;
        const constraint = (parameter as { constraint?: unknown }).constraint;
        return {
          found: true,
          constraint: isNode(constraint) ? (constraint as ESTree.TSType) : null,
        };
      }
    }
    current = isNode(current.parent) ? current.parent : undefined;
  }
  return { found: false, constraint: null };
}

function importedFrameworkTypeName(sourceCode: SourceCode, type: ESTree.TSType): string | null {
  if (type.type !== 'TSTypeReference') return null;
  const typeName = (type as { typeName?: unknown }).typeName;
  if (!isNode(typeName) || typeName.type !== 'Identifier') return null;
  const variable = resolveVariable(sourceCode, typeName as unknown as ESTree.IdentifierReference);
  if (variable === null) return null;
  for (const definition of variable.defs) {
    if (definition.type !== 'ImportBinding' || definition.parent?.type !== 'ImportDeclaration') {
      continue;
    }
    const source = definition.parent.source.value;
    if (typeof source !== 'string') continue;
    const node = definition.node;
    if (node.type !== 'ImportSpecifier') continue;
    const imported = node.imported;
    const importedName = imported.type === 'Identifier' ? imported.name : imported.value;
    if (source === 'next/server' && importedName === 'NextRequest') return 'NextRequest';
    if (
      source === 'hono' &&
      (importedName === 'HonoRequest' ||
        importedName === 'Context' ||
        importedName === 'HonoContext')
    ) {
      return importedName;
    }
  }
  return null;
}

function classifyType(
  sourceCode: SourceCode,
  type: ESTree.TSType,
  names: Set<string>,
  seen: Set<ESTree.Node> = new Set()
): TypeClassification {
  const current = unwrapType(type);
  if (seen.has(current)) return 'broad';
  seen.add(current);
  switch (current.type) {
    case 'TSAnyKeyword':
    case 'TSUnknownKeyword':
    case 'TSObjectKeyword':
    case 'TSTypeQuery':
      return 'broad';
    case 'TSUnionType': {
      const members = (current as { types?: unknown }).types;
      if (!Array.isArray(members)) return 'disallows';
      let sawBroad = false;
      for (const member of members) {
        if (!isNode(member)) continue;
        const classification = classifyType(sourceCode, member as ESTree.TSType, names, seen);
        if (classification === 'allows') return 'allows';
        if (classification === 'broad') sawBroad = true;
      }
      return sawBroad ? 'broad' : 'disallows';
    }
    case 'TSIntersectionType': {
      const members = (current as { types?: unknown }).types;
      if (!Array.isArray(members)) return 'disallows';
      let sawDisallowing = false;
      for (const member of members) {
        if (!isNode(member)) continue;
        const classification = classifyType(sourceCode, member as ESTree.TSType, names, seen);
        if (classification === 'allows') return 'allows';
        if (classification === 'disallows') sawDisallowing = true;
      }
      return sawDisallowing ? 'disallows' : 'broad';
    }
    case 'TSTypeLiteral': {
      const members = (current as { members?: unknown }).members;
      return Array.isArray(members) && members.length === 0 ? 'broad' : 'disallows';
    }
    case 'TSTypeReference': {
      const name = typeReferenceName(current);
      if (name === null) return 'disallows';
      const typeParameter = findTypeParameterConstraint(current, name);
      if (typeParameter.found) {
        return typeParameter.constraint === null
          ? 'broad'
          : classifyType(sourceCode, typeParameter.constraint, names, seen);
      }
      if (names.has(name)) return 'allows';
      const importedName = importedFrameworkTypeName(sourceCode, current);
      if (importedName !== null && names.has(importedName)) return 'allows';
      const args = typeReferenceArguments(current);
      if (name === 'ReturnType') {
        const argument = args[0];
        if (argument !== undefined) {
          const unwrappedArgument = unwrapType(argument);
          if (unwrappedArgument.type === 'TSFunctionType') {
            const returnType = (unwrappedArgument as { returnType?: unknown }).returnType;
            if (isNode(returnType)) {
              const typeNode =
                returnType.type === 'TSTypeAnnotation' &&
                isNode((returnType as { typeAnnotation?: unknown }).typeAnnotation)
                  ? (returnType as { typeAnnotation: ESTree.TSType }).typeAnnotation
                  : (returnType as ESTree.TSType);
              return classifyType(sourceCode, typeNode, names, seen);
            }
          }
        }
        return 'broad';
      }
      if (TRANSPARENT_TYPE_WRAPPERS.has(name)) {
        const argument = args[0];
        if (argument === undefined) return 'broad';
        if (name === 'Awaited') {
          let sawBroad = false;
          for (const result of awaitedResultTypes(argument)) {
            const classification = classifyType(sourceCode, result, names, new Set(seen));
            if (classification === 'allows') return 'allows';
            if (classification === 'broad') sawBroad = true;
          }
          return sawBroad ? 'broad' : 'disallows';
        }
        return classifyType(sourceCode, argument, names, seen);
      }
      return 'disallows';
    }
    default:
      return 'disallows';
  }
}

function annotationDisposition(
  sourceCode: SourceCode,
  annotations: ESTree.TSType[],
  names: Set<string>
): TypeClassification | 'none' {
  if (annotations.length === 0) return 'none';
  let sawBroad = false;
  let sawDisallowing = false;
  for (const annotation of annotations) {
    const classification = classifyType(sourceCode, annotation, names);
    if (classification === 'allows') return 'allows';
    if (classification === 'broad') {
      sawBroad = true;
    } else {
      sawDisallowing = true;
    }
  }
  if (sawDisallowing) return 'disallows';
  return sawBroad ? 'broad' : 'none';
}

function objectPropertyType(
  sourceCode: SourceCode,
  type: ESTree.TSType,
  key: string
): ESTree.TSType | undefined {
  const target = unwrapType(type);
  switch (target.type) {
    case 'TSTypeLiteral': {
      const members = (target as { members?: unknown }).members;
      if (!Array.isArray(members)) return undefined;
      for (const member of members) {
        if (!isNode(member)) continue;
        if (member.type !== 'TSPropertySignature') continue;
        const memberKey = staticMemberKeyName(
          (member as { key?: unknown }).key,
          (member as { computed?: unknown }).computed === true
        );
        if (memberKey !== key) continue;
        const annotation = (member as { typeAnnotation?: unknown }).typeAnnotation;
        if (!isNode(annotation)) return undefined;
        const typeNode =
          annotation.type === 'TSTypeAnnotation' &&
          isNode((annotation as { typeAnnotation?: unknown }).typeAnnotation)
            ? (annotation as { typeAnnotation: ESTree.TSType }).typeAnnotation
            : (annotation as ESTree.TSType);
        return typeNode;
      }
      return undefined;
    }
    case 'TSIntersectionType': {
      const members = (target as { types?: unknown }).types;
      if (!Array.isArray(members)) return undefined;
      for (const member of members) {
        if (!isNode(member)) continue;
        const memberType = objectPropertyType(sourceCode, member as ESTree.TSType, key);
        if (memberType !== undefined) return memberType;
      }
      return undefined;
    }
    case 'TSTypeReference': {
      const name = typeReferenceName(target);
      if (name === null) return undefined;
      if (findTypeParameterConstraint(target, name).found) return undefined;
      const resolvedName = importedFrameworkTypeName(sourceCode, target) ?? name;
      if (CONTEXT_TYPE_NAMES.has(resolvedName) && key === 'req') {
        return syntheticTypeReference('HonoRequest');
      }
      if (resolvedName === 'HonoRequest' && key === 'raw') {
        return syntheticTypeReference('Request');
      }
      if (!TRANSPARENT_TYPE_WRAPPERS.has(name)) return undefined;
      const argument = typeReferenceArguments(target)[0];
      if (argument === undefined) return undefined;
      if (name === 'Awaited') {
        for (const result of awaitedResultTypes(argument)) {
          const property = objectPropertyType(sourceCode, result, key);
          if (property !== undefined) return property;
        }
        return undefined;
      }
      return objectPropertyType(sourceCode, argument, key);
    }
    default:
      return undefined;
  }
}

function tupleElementType(type: ESTree.TSType, index: number): ESTree.TSType | undefined {
  const target = unwrapType(type);
  if (target.type !== 'TSTupleType') return undefined;
  const record = target as { elementTypes?: unknown; elements?: unknown };
  const elements = record.elementTypes ?? record.elements;
  if (!Array.isArray(elements)) return undefined;
  const element = elements[index];
  if (!isNode(element)) return undefined;
  let current: ESTree.Node = element;
  for (;;) {
    if (current.type === 'TSNamedTupleMember') {
      const inner = (current as { elementType?: unknown }).elementType;
      if (!isNode(inner)) return undefined;
      current = inner;
      continue;
    }
    if (current.type === 'TSOptionalType' || current.type === 'TSRestType') {
      const inner = (current as { typeAnnotation?: unknown }).typeAnnotation;
      if (!isNode(inner)) return undefined;
      current = inner;
      continue;
    }
    return current as ESTree.TSType;
  }
}

function patternRootForTarget(target: ESTree.Node): ESTree.Node | null {
  let current: ESTree.Node = target;
  for (;;) {
    const parent = current.parent;
    if (!isNode(parent)) return null;
    if (parent.type === 'Property' && (parent as { value?: unknown }).value === current) {
      current = parent;
      continue;
    }
    if (parent.type === 'ObjectPattern') {
      const properties = (parent as { properties?: unknown }).properties;
      if (Array.isArray(properties) && properties.includes(current)) {
        current = parent;
        continue;
      }
      return null;
    }
    if (parent.type === 'ArrayPattern') {
      const elements = (parent as { elements?: unknown }).elements;
      if (Array.isArray(elements) && elements.includes(current)) {
        current = parent;
        continue;
      }
      return null;
    }
    if (parent.type === 'AssignmentPattern' && (parent as { left?: unknown }).left === current) {
      current = parent;
      continue;
    }
    if (parent.type === 'RestElement' && (parent as { argument?: unknown }).argument === current) {
      current = parent;
      continue;
    }
    if (
      parent.type === 'TSParameterProperty' &&
      (parent as { parameter?: unknown }).parameter === current
    ) {
      current = parent;
      continue;
    }
    if (parent.type === 'VariableDeclarator' && (parent as { id?: unknown }).id === current) {
      return current;
    }
    if (parent.type === 'AssignmentExpression' && (parent as { left?: unknown }).left === current) {
      return current;
    }
    if (
      (parent.type === 'FunctionDeclaration' ||
        parent.type === 'FunctionExpression' ||
        parent.type === 'ArrowFunctionExpression') &&
      Array.isArray((parent as { params?: unknown }).params) &&
      (parent as { params: unknown[] }).params.includes(current)
    ) {
      return current;
    }
    if (parent.type === 'CatchClause' && (parent as { param?: unknown }).param === current) {
      return current;
    }
    return null;
  }
}

function collectPatternTypeAnnotations(
  sourceCode: SourceCode,
  pattern: ESTree.Node,
  inheritedType: ESTree.TSType | undefined,
  target: ESTree.Node,
  annotations: ESTree.TSType[]
): void {
  const currentType = ownTypeAnnotation(pattern) ?? inheritedType;
  switch (pattern.type) {
    case 'Identifier':
      if (sameNode(pattern, target) && currentType !== undefined) {
        annotations.push(currentType);
      }
      return;
    case 'AssignmentPattern': {
      const left = (pattern as { left?: unknown }).left;
      if (isNode(left)) {
        collectPatternTypeAnnotations(sourceCode, left, currentType, target, annotations);
      }
      return;
    }
    case 'TSParameterProperty': {
      const parameter = (pattern as { parameter?: unknown }).parameter;
      if (isNode(parameter)) {
        collectPatternTypeAnnotations(sourceCode, parameter, currentType, target, annotations);
      }
      return;
    }
    case 'RestElement': {
      const argument = (pattern as { argument?: unknown }).argument;
      if (isNode(argument)) {
        collectPatternTypeAnnotations(sourceCode, argument, undefined, target, annotations);
      }
      return;
    }
    case 'ObjectPattern': {
      const properties = (pattern as { properties?: unknown }).properties;
      if (!Array.isArray(properties)) return;
      for (const property of properties) {
        if (!isNode(property)) continue;
        if (property.type === 'RestElement') {
          collectPatternTypeAnnotations(sourceCode, property, undefined, target, annotations);
          continue;
        }
        if (property.type !== 'Property') continue;
        const key = patternPropertyKey(property);
        const value = (property as { value?: unknown }).value;
        if (!isNode(value)) continue;
        const childType =
          currentType !== undefined && key !== null
            ? objectPropertyType(sourceCode, currentType, key)
            : undefined;
        collectPatternTypeAnnotations(sourceCode, value, childType, target, annotations);
      }
      return;
    }
    case 'ArrayPattern': {
      const elements = (pattern as { elements?: unknown }).elements;
      if (!Array.isArray(elements)) return;
      elements.forEach((element, index) => {
        if (!isNode(element)) return;
        if (element.type === 'RestElement') {
          collectPatternTypeAnnotations(sourceCode, element, undefined, target, annotations);
          return;
        }
        const childType =
          currentType !== undefined ? tupleElementType(currentType, index) : undefined;
        collectPatternTypeAnnotations(sourceCode, element, childType, target, annotations);
      });
      return;
    }
    default:
      return;
  }
}

function variableTypeAnnotations(sourceCode: SourceCode, variable: Variable): ESTree.TSType[] {
  const annotations: ESTree.TSType[] = [];
  const seenTargets = new Set<ESTree.Node>();
  const seenAnnotations = new Set<ESTree.TSType>();
  const addAnnotations = (found: ESTree.TSType[]) => {
    for (const annotation of found) {
      if (seenAnnotations.has(annotation)) continue;
      seenAnnotations.add(annotation);
      annotations.push(annotation);
    }
  };
  const collectForTarget = (target: ESTree.Node) => {
    if (seenTargets.has(target)) return;
    seenTargets.add(target);
    const found: ESTree.TSType[] = [];
    const root = patternRootForTarget(target);
    if (root === null) {
      const direct = ownTypeAnnotation(target);
      if (direct !== undefined) found.push(direct);
    } else {
      collectPatternTypeAnnotations(sourceCode, root, undefined, target, found);
    }
    addAnnotations(found);
  };
  for (const identifier of variable.identifiers) {
    collectForTarget(identifier as unknown as ESTree.Node);
  }
  for (const definition of variable.defs) {
    const name = (definition as { name?: unknown }).name;
    if (isNode(name)) collectForTarget(name);
  }
  return annotations;
}

function computedMemberExpression(
  source: ESTree.Expression,
  property: string | number
): ESTree.Expression {
  return {
    type: 'MemberExpression',
    object: source,
    property: { type: 'Literal', value: property },
    computed: true,
    optional: false,
  } as unknown as ESTree.Expression;
}

function collectPatternWriteExpressions(
  pattern: ESTree.Node,
  source: ESTree.Expression | null,
  target: ESTree.Node,
  expressions: ESTree.Expression[]
): void {
  switch (pattern.type) {
    case 'Identifier':
      if (source !== null && sameNode(pattern, target)) {
        expressions.push(source);
      }
      return;
    case 'AssignmentPattern': {
      const left = (pattern as { left?: unknown }).left;
      const right = (pattern as { right?: unknown }).right;
      if (!isNode(left)) return;
      collectPatternWriteExpressions(left, source, target, expressions);
      if (isNode(right)) {
        collectPatternWriteExpressions(left, right as ESTree.Expression, target, expressions);
      }
      return;
    }
    case 'TSParameterProperty': {
      const parameter = (pattern as { parameter?: unknown }).parameter;
      if (isNode(parameter)) {
        collectPatternWriteExpressions(parameter, source, target, expressions);
      }
      return;
    }
    case 'ObjectPattern': {
      const properties = (pattern as { properties?: unknown }).properties;
      if (!Array.isArray(properties)) return;
      for (const property of properties) {
        if (!isNode(property)) continue;
        if (property.type === 'RestElement') continue;
        if (property.type !== 'Property') continue;
        const key = patternPropertyKey(property);
        const value = (property as { value?: unknown }).value;
        if (key === null || !isNode(value)) continue;
        const childSource = source === null ? null : computedMemberExpression(source, key);
        collectPatternWriteExpressions(value, childSource, target, expressions);
      }
      return;
    }
    case 'ArrayPattern': {
      const elements = (pattern as { elements?: unknown }).elements;
      if (!Array.isArray(elements)) return;
      elements.forEach((element, index) => {
        if (!isNode(element) || element.type === 'RestElement') return;
        const childSource = source === null ? null : computedMemberExpression(source, index);
        collectPatternWriteExpressions(element, childSource, target, expressions);
      });
      return;
    }
    default:
      return;
  }
}

function variableWriteExpressions(variable: Variable): ESTree.Expression[] {
  const expressions: ESTree.Expression[] = [];
  const seenTargets = new Set<ESTree.Node>();
  const collectDeclarationTarget = (target: ESTree.Node) => {
    if (seenTargets.has(target)) return;
    seenTargets.add(target);
    const root = patternRootForTarget(target);
    if (root === null) return;
    const parent = root.parent;
    if (
      !isNode(parent) ||
      parent.type !== 'VariableDeclarator' ||
      (parent as { id?: unknown }).id !== root
    ) {
      return;
    }
    const init = (parent as { init?: unknown }).init;
    if (isNode(init)) {
      collectPatternWriteExpressions(root, init as ESTree.Expression, target, expressions);
    }
  };
  for (const identifier of variable.identifiers) {
    collectDeclarationTarget(identifier as unknown as ESTree.Node);
  }
  for (const definition of variable.defs) {
    if (definition.type !== 'Variable') continue;
    const name = (definition as { name?: unknown }).name;
    if (isNode(name)) collectDeclarationTarget(name);
  }
  for (const reference of variable.references) {
    if (!reference.isWrite() || reference.init) continue;
    const identifier = reference.identifier as unknown as ESTree.Node;
    const root = patternRootForTarget(identifier);
    if (root === null) continue;
    const parent = root.parent;
    if (
      !isNode(parent) ||
      parent.type !== 'AssignmentExpression' ||
      (parent as { left?: unknown }).left !== root
    ) {
      continue;
    }
    const right = (parent as { right?: unknown }).right;
    if (!isNode(right)) continue;
    collectPatternWriteExpressions(root, right as ESTree.Expression, identifier, expressions);
  }
  return expressions;
}

function isLocalLiteralExpression(expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  return target.type === 'ObjectExpression' || target.type === 'ArrayExpression';
}

function patternHasLocalLiteralDefault(node: unknown): boolean {
  if (!isNode(node)) return false;
  if (node.type !== 'AssignmentPattern') return false;
  if (isLocalLiteralExpression(node.right as ESTree.Expression)) return true;
  return patternHasLocalLiteralDefault(node.left as unknown as ESTree.Node);
}

function patternBindsName(node: unknown, name: string): boolean {
  if (!isNode(node)) return false;
  if (node.type === 'Identifier') return node.name === name;
  if (node.type === 'AssignmentPattern') {
    return patternBindsName(node.left as unknown as ESTree.Node, name);
  }
  if (node.type === 'RestElement') {
    return patternBindsName(node.argument as unknown as ESTree.Node, name);
  }
  return false;
}

function parameterDefaultIsLocalLiteral(variable: Variable): boolean {
  for (const identifier of variable.identifiers) {
    const node = identifier as unknown as ESTree.Node;
    if (patternHasLocalLiteralDefault(node.parent)) return true;
  }
  for (const definition of variable.defs) {
    if (patternHasLocalLiteralDefault((definition as { name?: unknown }).name)) return true;
    if (definition.type !== 'Parameter' || !isNode(definition.node)) continue;
    const params = (definition.node as unknown as { params?: unknown }).params;
    if (!Array.isArray(params)) continue;
    for (const parameter of params) {
      if (patternHasLocalLiteralDefault(parameter) && patternBindsName(parameter, variable.name)) {
        return true;
      }
    }
  }
  return false;
}

function isContextExpression(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  seen: SeenSet = new Set()
): boolean {
  const target = unwrap(expression);
  switch (target.type) {
    case 'Identifier': {
      const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
      if (variable === null || !hasUserDefinition(variable) || seen.has(variable)) return false;
      const nextSeen = new Set(seen);
      nextSeen.add(variable);
      const annotations = variableTypeAnnotations(sourceCode, variable);
      const disposition = annotationDisposition(sourceCode, annotations, CONTEXT_TYPE_NAMES);
      if (disposition === 'disallows') return false;
      const writes = variableWriteExpressions(variable);
      const seedName = CONTEXT_IDENTIFIER_NAMES.has(target.name);
      if (seedName) {
        if (disposition === 'allows') return true;
        if (
          writes.every(isLocalLiteralExpression) &&
          (writes.length > 0 || parameterDefaultIsLocalLiteral(variable))
        ) {
          return false;
        }
        return true;
      }
      if (disposition === 'allows') return true;
      return writes.some(candidate => isContextExpression(sourceCode, candidate, nextSeen));
    }
    case 'AssignmentExpression':
      return isContextExpression(sourceCode, target.right, seen);
    case 'LogicalExpression':
      if (target.operator === '&&') {
        return isContextExpression(sourceCode, target.right, seen);
      }
      return (
        isContextExpression(sourceCode, target.left, seen) ||
        isContextExpression(sourceCode, target.right, seen)
      );
    case 'ConditionalExpression':
      return (
        isContextExpression(sourceCode, target.consequent, seen) ||
        isContextExpression(sourceCode, target.alternate, seen)
      );
    case 'SequenceExpression': {
      const last = target.expressions[target.expressions.length - 1];
      return last !== undefined && isContextExpression(sourceCode, last, seen);
    }
    default:
      return false;
  }
}

function isNamedImportFrom(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  moduleName: string,
  importedName: string
): boolean {
  const target = unwrap(expression);
  if (target.type !== 'Identifier') return false;
  const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
  if (variable === null) return false;
  return variable.defs.some(definition => {
    if (definition.type !== 'ImportBinding' || definition.parent?.type !== 'ImportDeclaration') {
      return false;
    }
    const source = definition.parent.source.value;
    if (typeof source !== 'string' || source !== moduleName) return false;
    const node = definition.node;
    if (node.type !== 'ImportSpecifier') return false;
    const imported = node.imported;
    const name = imported.type === 'Identifier' ? imported.name : imported.value;
    return name === importedName;
  });
}

function isRequestConstructorExpression(
  sourceCode: SourceCode,
  expression: ESTree.Expression
): boolean {
  const target = unwrap(expression);
  if (target.type === 'Identifier') {
    if (isGlobalIdentifier(sourceCode, target, 'Request')) return true;
    return isNamedImportFrom(sourceCode, target, 'next/server', 'NextRequest');
  }
  if (target.type === 'MemberExpression' && memberPropertyName(target) === 'Request') {
    return isGlobalIdentifier(sourceCode, target.object as ESTree.Expression, 'globalThis');
  }
  return false;
}

function isRequestExpression(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  seen: SeenSet = new Set()
): boolean {
  const target = unwrap(expression);
  switch (target.type) {
    case 'Identifier': {
      const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
      if (variable === null || !hasUserDefinition(variable) || seen.has(variable)) return false;
      const nextSeen = new Set(seen);
      nextSeen.add(variable);
      const annotations = variableTypeAnnotations(sourceCode, variable);
      const disposition = annotationDisposition(sourceCode, annotations, REQUEST_TYPE_NAMES);
      if (disposition === 'disallows') return false;
      const writes = variableWriteExpressions(variable);
      const seedName = REQUEST_IDENTIFIER_NAMES.has(target.name);
      if (seedName) {
        if (disposition === 'allows') return true;
        if (
          writes.every(isLocalLiteralExpression) &&
          (writes.length > 0 || parameterDefaultIsLocalLiteral(variable))
        ) {
          return false;
        }
        return true;
      }
      if (disposition === 'allows') return true;
      return writes.some(candidate => isRequestExpression(sourceCode, candidate, nextSeen));
    }
    case 'MemberExpression': {
      const property = memberPropertyName(target);
      if (property === 'req') {
        return isContextExpression(sourceCode, target.object as ESTree.Expression, seen);
      }
      if (property === 'raw') {
        return isRequestExpression(sourceCode, target.object as ESTree.Expression, seen);
      }
      return false;
    }
    case 'CallExpression': {
      const callee = unwrap(target.callee);
      if (callee.type !== 'MemberExpression') return false;
      if (memberPropertyName(callee) !== 'clone') return false;
      return isRequestExpression(sourceCode, callee.object as ESTree.Expression, seen);
    }
    case 'NewExpression':
      return isRequestConstructorExpression(sourceCode, target.callee);
    case 'AssignmentExpression':
      return isRequestExpression(sourceCode, target.right, seen);
    case 'LogicalExpression':
      if (target.operator === '&&') {
        return isRequestExpression(sourceCode, target.right, seen);
      }
      return (
        isRequestExpression(sourceCode, target.left, seen) ||
        isRequestExpression(sourceCode, target.right, seen)
      );
    case 'ConditionalExpression':
      return (
        isRequestExpression(sourceCode, target.consequent, seen) ||
        isRequestExpression(sourceCode, target.alternate, seen)
      );
    case 'SequenceExpression': {
      const last = target.expressions[target.expressions.length - 1];
      return last !== undefined && isRequestExpression(sourceCode, last, seen);
    }
    default:
      return false;
  }
}

function isCalleeOfCall(member: ESTree.MemberExpression): boolean {
  let current: ESTree.Node = member;
  for (;;) {
    const parent: ESTree.Node | null | undefined = current.parent;
    if (parent == null) return false;
    if (transparentExpression(parent) === current) {
      current = parent;
      continue;
    }
    if (parent.type === 'CallExpression') return parent.callee === current;
    return false;
  }
}

/**
 * Forbid unbounded whole-body reads (`json`, `text`, `arrayBuffer`, `blob`,
 * `formData`, `bytes`, `parseBody`) on incoming HTTP request objects and their
 * clones; read `request.body` through bounded helpers such as
 * `readBoundedRequestBodyBytes`, `consumeBoundedRequestBodyBytes`,
 * `readBoundedBody`, `readBoundedBytes`, or `readBoundedStream` instead so an
 * unbounded request body cannot buffer arbitrary bytes.
 */
export const noUnboundedRequestBodyReadRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Forbid unbounded whole-body reads on incoming HTTP request objects; read request.body with bounded helpers instead.',
    },
    messages: {
      noUnboundedRequestBodyRead:
        'Reading an incoming request with .{{method}}() buffers an unbounded body; read request.body with readBoundedRequestBodyBytes, consumeBoundedRequestBodyBytes, readBoundedBody, readBoundedBytes, or readBoundedStream instead, or use readBoundedJson, readBoundedFormData, or readBoundedRequestBytes for web routes.',
    },
  },
  createOnce(context) {
    return {
      MemberExpression(node) {
        const method = memberPropertyName(node);
        if (method === null || !UNBOUNDED_BODY_READ_METHODS.has(method)) return;
        if (!isCalleeOfCall(node)) return;
        if (!isRequestExpression(context.sourceCode, node.object as ESTree.Expression)) return;
        context.report({
          node,
          messageId: 'noUnboundedRequestBodyRead',
          data: { method },
        });
      },
    };
  },
});
