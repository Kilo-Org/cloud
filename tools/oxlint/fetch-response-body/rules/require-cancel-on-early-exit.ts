import { defineRule } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

type Node = ESTree.Node;

type Loop = {
  node: Node;
  labels: string[];
};

type Frame = {
  node: Node;
  records: FetchRecord[];
  declarations: { name: string; block: Node; responseTyped: boolean }[];
  loops: Loop[];
};

type Binding = {
  name: string;
  variable: Variable | null;
};

type RefTarget = {
  sourceCode: SourceCode;
  response: Binding;
  bodyAliases: Binding[];
};

type FetchRecord = {
  binding: Binding;
  block: Node;
  bodyAliases: Binding[];
  frame: Frame;
  fetchStart: number;
  catchHandlers: Node[];
  loops: Loop[];
  sourceCode: SourceCode;
};

type TryEntry = {
  node: ESTree.TryStatement;
  frame: Frame;
};

type HelperFunctions = {
  defined: Set<string>;
  analyzed: Set<string>;
  consuming: Map<string, Set<number>>;
  wrapping: Map<string, Set<number>>;
};

type ConsumeSummary = {
  fallthroughUnconsumed: boolean;
  leakReturn: boolean;
  leakThrow: boolean;
  breakUnconsumed: boolean;
  continueUnconsumed: boolean;
};

type TypeDeclarationEnvironment = {
  declarations: Map<string, Node[]>;
  classes: { start: number; end: number; node: Node; members: Map<string, Node> }[];
};

const typeEnvironments = new WeakMap<SourceCode, TypeDeclarationEnvironment>();

const BODY_METHODS = new Set(['json', 'text', 'arrayBuffer', 'bytes', 'blob', 'formData']);

const BODY_STREAM_METHODS = new Set(['cancel']);

const NON_CONSUMING_METHODS = new Set(['clone', 'getReader', 'pipeThrough', 'tee', 'values']);

const CONSUMING_HELPER_PATTERN = /(cancel|consume|discard|drain|read|bytes)/iu;

const EXPLICIT_CONSUMING_HELPER_PATTERN = /(cancel|consume|discard|drain|bytes)/iu;

const LOCAL_DEFINITION_TYPES = new Set([
  'Variable',
  'Parameter',
  'FunctionName',
  'ClassName',
  'CatchClause',
]);

const INJECTED_FETCH_NAMES = new Set([
  'fetcher',
  'fetchImpl',
  'fetchImplementation',
  'githubFetch',
  'githubEgress',
]);

const FETCH_REFERENCE_MEMBERS = new Set([
  'fetch',
  'fetchImpl',
  'fetcher',
  'fetchImplementation',
  'githubFetch',
  'githubEgress',
]);

function isNode(value: unknown): value is Node {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { type?: unknown }).type === 'string'
  );
}

function isLoopStatement(node: Node): boolean {
  return (
    node.type === 'ForStatement' ||
    node.type === 'ForInStatement' ||
    node.type === 'ForOfStatement' ||
    node.type === 'WhileStatement' ||
    node.type === 'DoWhileStatement'
  );
}

function startOf(node: Node): number {
  return (node as { start?: number }).start ?? 0;
}

function endOf(node: Node): number {
  return (node as { end?: number }).end ?? startOf(node);
}

function propertyKeyName(key: Node): string | null {
  if (key.type === 'Identifier') return key.name;
  if (key.type === 'Literal' && typeof key.value === 'string') return key.value;
  return null;
}

function childNodes(node: Node): Node[] {
  const children: Node[] = [];
  for (const [key, value] of Object.entries(node)) {
    if (key === 'parent' || key === 'range' || key === 'loc') continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        if (isNode(item)) children.push(item);
      }
      continue;
    }
    if (isNode(value)) children.push(value);
  }
  return children;
}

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

function bindingFromIdentifier(sourceCode: SourceCode, identifier: ESTree.Identifier): Binding {
  return {
    name: identifier.name,
    variable: resolveVariable(sourceCode, identifier as unknown as ESTree.IdentifierReference),
  };
}

function bindingMatchesIdentifier(
  sourceCode: SourceCode,
  identifier: ESTree.Identifier,
  binding: Binding
): boolean {
  if (binding.variable === null) return identifier.name === binding.name;
  const variable = resolveVariable(sourceCode, identifier as unknown as ESTree.IdentifierReference);
  return variable === binding.variable;
}

function bindingsMatch(left: Binding, right: Binding): boolean {
  if (left.variable !== null || right.variable !== null) {
    return left.variable !== null && left.variable === right.variable;
  }
  return left.name === right.name;
}

function targetForRecord(record: FetchRecord): RefTarget {
  return {
    sourceCode: record.sourceCode,
    response: record.binding,
    bodyAliases: record.bodyAliases,
  };
}

function isLocallyDefined(sourceCode: SourceCode, identifier: ESTree.Identifier): boolean {
  const variable = resolveVariable(sourceCode, identifier as unknown as ESTree.IdentifierReference);
  if (variable === null) return false;
  return variable.defs.some(definition =>
    LOCAL_DEFINITION_TYPES.has((definition as { type: string }).type)
  );
}

function isResponseTypeNode(node: Node): boolean {
  const typed = node as { type?: unknown; typeName?: unknown; types?: unknown };
  if (typed.type === 'TSTypeReference') {
    const typeName = typed.typeName;
    if (!isNode(typeName)) return false;
    const name = typeName as { type?: unknown; name?: unknown; right?: unknown };
    if (name.type === 'Identifier') return name.name === 'Response';
    if (name.type === 'TSQualifiedName') {
      const right = name.right;
      return isNode(right) && (right as { name?: unknown }).name === 'Response';
    }
    return false;
  }
  if (typed.type === 'TSUnionType') {
    return (
      Array.isArray(typed.types) &&
      typed.types.some(item => isNode(item) && isResponseTypeNode(item))
    );
  }
  return false;
}

function isResponseTypeAnnotation(identifier: ESTree.Identifier): boolean {
  const annotation = (identifier as { typeAnnotation?: unknown }).typeAnnotation;
  if (!isNode(annotation)) return false;
  const typeNode = (annotation as { typeAnnotation?: unknown }).typeAnnotation;
  return isNode(typeNode) && isResponseTypeNode(typeNode);
}

function isInjectedFetchTypeNode(node: Node): boolean {
  const typed = node as {
    type?: unknown;
    exprName?: unknown;
    typeName?: unknown;
    types?: unknown;
  };
  if (typed.type === 'TSTypeQuery') {
    const exprName = typed.exprName;
    if (!isNode(exprName)) return false;
    const name = exprName as { type?: unknown; name?: unknown; right?: unknown };
    if (name.type === 'Identifier') return name.name === 'fetch';
    if (name.type === 'TSQualifiedName') {
      const right = name.right;
      return isNode(right) && (right as { name?: unknown }).name === 'fetch';
    }
    return false;
  }
  if (typed.type === 'TSTypeReference') {
    const typeName = typed.typeName;
    if (!isNode(typeName)) return false;
    const name = typeName as { type?: unknown; name?: unknown; right?: unknown };
    if (name.type === 'Identifier') return name.name === 'GitHubEgressFetch';
    if (name.type === 'TSQualifiedName') {
      const right = name.right;
      return isNode(right) && (right as { name?: unknown }).name === 'GitHubEgressFetch';
    }
    return false;
  }
  if (typed.type === 'TSUnionType') {
    return (
      Array.isArray(typed.types) &&
      typed.types.some(item => isNode(item) && isInjectedFetchTypeNode(item))
    );
  }
  return false;
}

function nodeTypeAnnotation(node: Node): Node | null {
  const annotation = (node as { typeAnnotation?: unknown }).typeAnnotation;
  if (!isNode(annotation)) return null;
  const typeNode = (annotation as { typeAnnotation?: unknown }).typeAnnotation;
  return isNode(typeNode) ? typeNode : null;
}

function typeAnnotationNode(identifier: ESTree.Identifier): Node | null {
  return nodeTypeAnnotation(identifier);
}

function variableHasMatchingType(variable: Variable, matches: (node: Node) => boolean): boolean {
  const matchesIdentifier = (identifier: unknown): boolean => {
    if (!isNode(identifier)) return false;
    const typeNode = typeAnnotationNode(identifier as ESTree.Identifier);
    return typeNode !== null && matches(typeNode);
  };
  for (const identifier of variable.identifiers) {
    if (matchesIdentifier(identifier)) return true;
  }
  for (const definition of variable.defs) {
    const name = (definition as { name?: unknown }).name;
    if (matchesIdentifier(name)) return true;
    const node = (definition as { node?: unknown }).node;
    if (!isNode(node)) continue;
    if (matchesIdentifier(node)) return true;
    const id = (node as { id?: unknown }).id;
    if (matchesIdentifier(id)) return true;
    const left = (node as { left?: unknown }).left;
    if (matchesIdentifier(left)) return true;
  }
  return false;
}

function variableHasInjectedFetchType(variable: Variable): boolean {
  return variableHasMatchingType(variable, isInjectedFetchTypeNode);
}

function variableDeclaredTypeNode(variable: Variable): Node | null {
  const identifierTypeNode = (identifier: unknown): Node | null => {
    if (!isNode(identifier)) return null;
    return typeAnnotationNode(identifier as ESTree.Identifier);
  };
  for (const identifier of variable.identifiers) {
    const typeNode = identifierTypeNode(identifier);
    if (typeNode !== null) return typeNode;
  }
  for (const definition of variable.defs) {
    const name = (definition as { name?: unknown }).name;
    const nameType = identifierTypeNode(name);
    if (nameType !== null) return nameType;
    const node = (definition as { node?: unknown }).node;
    if (!isNode(node)) continue;
    const nodeType = identifierTypeNode(node);
    if (nodeType !== null) return nodeType;
    const id = (node as { id?: unknown }).id;
    const idType = identifierTypeNode(id);
    if (idType !== null) return idType;
    const left = (node as { left?: unknown }).left;
    const leftType = identifierTypeNode(left);
    if (leftType !== null) return leftType;
  }
  return null;
}

function parameterPropertyMember(parameter: Node): { name: string; type: Node } | null {
  if (parameter.type !== 'TSParameterProperty') return null;
  const inner = (parameter as { parameter?: unknown }).parameter;
  if (!isNode(inner)) return null;
  let target = inner;
  if (target.type === 'AssignmentPattern') {
    const left = (target as { left?: unknown }).left;
    if (!isNode(left)) return null;
    target = left;
  }
  if (target.type !== 'Identifier') return null;
  const typeNode =
    nodeTypeAnnotation(target) ?? (target === inner ? null : nodeTypeAnnotation(inner));
  if (typeNode === null) return null;
  return { name: target.name, type: typeNode };
}

function classHeritageTypeName(superClass: Node): string | null {
  if (superClass.type === 'Identifier') return superClass.name;
  if (superClass.type === 'MemberExpression') {
    return memberPropertyName(superClass as ESTree.MemberExpression);
  }
  const superClassType: string = superClass.type;
  if (
    superClassType === 'TSInstantiationExpression' ||
    superClassType === 'TSExpressionWithTypeArguments'
  ) {
    const typed = superClass as { expression?: unknown; typeName?: unknown };
    const expression = typed.expression ?? typed.typeName;
    return isNode(expression) ? classHeritageTypeName(expression) : null;
  }
  return null;
}

function classMemberTypeNode(
  classNode: Node,
  propertyName: string,
  sourceCode: SourceCode,
  visited: ReadonlySet<string> = new Set()
): Node | null {
  const body = (classNode as { body?: unknown }).body;
  if (!isNode(body) || body.type !== 'ClassBody') return null;
  const members = (body as { body?: unknown }).body;
  if (!Array.isArray(members)) return null;
  for (const member of members) {
    if (!isNode(member)) continue;
    if (member.type === 'PropertyDefinition') {
      const property = member as {
        key?: unknown;
        typeAnnotation?: { typeAnnotation?: unknown };
      };
      if (isNode(property.key) && propertyKeyName(property.key) === propertyName) {
        const typeNode = property.typeAnnotation?.typeAnnotation;
        if (isNode(typeNode)) return typeNode;
      }
      continue;
    }
    if (member.type !== 'MethodDefinition') continue;
    const method = member as {
      key?: unknown;
      value?: {
        returnType?: { typeAnnotation?: unknown };
        params?: unknown;
      };
    };
    if (isNode(method.key) && propertyKeyName(method.key) === propertyName) {
      const typeNode = method.value?.returnType?.typeAnnotation;
      if (isNode(typeNode)) return typeNode;
    }
    const params = method.value?.params;
    if (!Array.isArray(params)) continue;
    for (const param of params) {
      if (!isNode(param)) continue;
      const memberInfo = parameterPropertyMember(param);
      if (memberInfo !== null && memberInfo.name === propertyName) return memberInfo.type;
    }
  }
  const superClass = (classNode as { superClass?: unknown }).superClass;
  if (!isNode(superClass)) return null;
  const name = classHeritageTypeName(superClass);
  if (name === null || visited.has(name)) return null;
  const declarations = typeEnvironments.get(sourceCode)?.declarations.get(name);
  if (declarations === undefined) return null;
  const nextVisited = new Set(visited);
  nextVisited.add(name);
  for (const declaration of declarations) {
    const propertyType = typeNodePropertyType(declaration, propertyName, sourceCode, nextVisited);
    if (propertyType !== null) return propertyType;
  }
  return null;
}

function collectTypeEnvironment(program: Node): TypeDeclarationEnvironment {
  const declarations = new Map<string, Node[]>();
  const classes: TypeDeclarationEnvironment['classes'] = [];
  const addDeclaration = (name: string, node: Node) => {
    const existing = declarations.get(name);
    if (existing === undefined) {
      declarations.set(name, [node]);
    } else {
      existing.push(node);
    }
  };
  const collectClassMemberType = (member: Node): { name: string; type: Node } | null => {
    if (member.type === 'PropertyDefinition') {
      const property = member as {
        key?: unknown;
        typeAnnotation?: { typeAnnotation?: unknown };
      };
      if (!isNode(property.key)) return null;
      const name = propertyKeyName(property.key);
      const typeNode = property.typeAnnotation?.typeAnnotation;
      if (name === null || !isNode(typeNode)) return null;
      return { name, type: typeNode };
    }
    if (member.type === 'MethodDefinition') {
      const method = member as {
        key?: unknown;
        value?: { returnType?: { typeAnnotation?: unknown } };
      };
      if (!isNode(method.key)) return null;
      const name = propertyKeyName(method.key);
      const typeNode = method.value?.returnType?.typeAnnotation;
      if (name === null || !isNode(typeNode)) return null;
      return { name, type: typeNode };
    }
    return null;
  };
  const visit = (node: Node) => {
    if (
      node.type === 'TSTypeAliasDeclaration' ||
      node.type === 'TSInterfaceDeclaration' ||
      node.type === 'ClassDeclaration' ||
      node.type === 'ClassExpression'
    ) {
      const id = (node as { id?: unknown }).id;
      if (isNode(id) && id.type === 'Identifier') addDeclaration(id.name, node);
    }
    if (node.type === 'ClassDeclaration' || node.type === 'ClassExpression') {
      const members = new Map<string, Node>();
      const body = (node as { body?: unknown }).body;
      if (isNode(body) && body.type === 'ClassBody') {
        const classMembers = (body as { body?: unknown }).body;
        if (Array.isArray(classMembers)) {
          for (const member of classMembers) {
            if (!isNode(member)) continue;
            const info = collectClassMemberType(member);
            if (info !== null) members.set(info.name, info.type);
            if (member.type !== 'MethodDefinition') continue;
            const params = (member as { value?: { params?: unknown } }).value?.params;
            if (!Array.isArray(params)) continue;
            for (const param of params) {
              if (!isNode(param)) continue;
              const parameterInfo = parameterPropertyMember(param);
              if (parameterInfo !== null) members.set(parameterInfo.name, parameterInfo.type);
            }
          }
        }
      }
      classes.push({ start: startOf(node), end: endOf(node), node, members });
    }
    for (const child of childNodes(node)) visit(child);
  };
  visit(program);
  classes.sort((left, right) => left.end - left.start - (right.end - right.start));
  return { declarations, classes };
}

function interfaceHeritageTypeName(heritage: Node): string | null {
  const typed = heritage as { expression?: unknown; typeName?: unknown; id?: unknown };
  for (const candidate of [typed.expression, typed.typeName, typed.id]) {
    if (!isNode(candidate)) continue;
    if (candidate.type === 'Identifier') return candidate.name;
    if (candidate.type === 'MemberExpression') {
      return memberPropertyName(candidate as ESTree.MemberExpression);
    }
  }
  return null;
}

function referenceTypeName(node: Node): string | null {
  const typed = node as { typeName?: unknown };
  const typeName = typed.typeName;
  if (!isNode(typeName)) return null;
  if (typeName.type === 'Identifier') return typeName.name;
  return null;
}

function typeNodeMembers(node: Node): readonly Node[] | null {
  if (node.type === 'TSTypeLiteral') {
    const members = (node as { members?: unknown }).members;
    return Array.isArray(members) ? (members as readonly Node[]) : null;
  }
  if (node.type === 'TSInterfaceBody') {
    const body = (node as { body?: unknown }).body;
    return Array.isArray(body) ? (body as readonly Node[]) : null;
  }
  return null;
}

function typeNodeHasFetchProperty(
  node: Node,
  propertyName: string,
  sourceCode: SourceCode,
  visited: ReadonlySet<string> = new Set()
): boolean {
  const typed = node as {
    type?: unknown;
    members?: unknown;
    types?: unknown;
    typeAnnotation?: unknown;
    body?: unknown;
  };
  const members = typeNodeMembers(node);
  if (members !== null) {
    return members.some(member => {
      if (!isNode(member) || member.type !== 'TSPropertySignature') return false;
      const signature = member as { key?: unknown; typeAnnotation?: unknown };
      const key = signature.key;
      if (!isNode(key)) return false;
      if (propertyKeyName(key) !== propertyName) return false;
      const annotation = signature.typeAnnotation;
      if (!isNode(annotation)) return false;
      const typeNode = (annotation as { typeAnnotation?: unknown }).typeAnnotation;
      return isNode(typeNode) && isInjectedFetchTypeNode(typeNode);
    });
  }
  if (typed.type === 'TSTypeAliasDeclaration') {
    return (
      isNode(typed.typeAnnotation) &&
      typeNodeHasFetchProperty(typed.typeAnnotation, propertyName, sourceCode, visited)
    );
  }
  if (typed.type === 'TSInterfaceDeclaration') {
    if (
      isNode(typed.body) &&
      typeNodeHasFetchProperty(typed.body, propertyName, sourceCode, visited)
    ) {
      return true;
    }
    const heritage = (node as { extends?: unknown }).extends;
    if (!Array.isArray(heritage)) return false;
    return heritage.some(item => {
      if (!isNode(item)) return false;
      const name = interfaceHeritageTypeName(item);
      if (name === null || visited.has(name)) return false;
      const declarations = typeEnvironments.get(sourceCode)?.declarations.get(name);
      if (declarations === undefined) return false;
      const nextVisited = new Set(visited);
      nextVisited.add(name);
      return declarations.some(declaration =>
        typeNodeHasFetchProperty(declaration, propertyName, sourceCode, nextVisited)
      );
    });
  }
  if (typed.type === 'ClassDeclaration' || typed.type === 'ClassExpression') {
    const memberType = classMemberTypeNode(node, propertyName, sourceCode, visited);
    return memberType !== null && isInjectedFetchTypeNode(memberType);
  }
  if (typed.type === 'TSTypeReference') {
    const name = referenceTypeName(node);
    if (name === null || visited.has(name)) return false;
    const declarations = typeEnvironments.get(sourceCode)?.declarations.get(name);
    if (declarations === undefined) return false;
    const nextVisited = new Set(visited);
    nextVisited.add(name);
    return declarations.some(declaration =>
      typeNodeHasFetchProperty(declaration, propertyName, sourceCode, nextVisited)
    );
  }
  if (typed.type === 'TSUnionType' || typed.type === 'TSIntersectionType') {
    return (
      Array.isArray(typed.types) &&
      typed.types.some(
        item => isNode(item) && typeNodeHasFetchProperty(item, propertyName, sourceCode, visited)
      )
    );
  }
  if (typed.type === 'TSParenthesizedType') {
    const inner = typed.typeAnnotation;
    return isNode(inner) && typeNodeHasFetchProperty(inner, propertyName, sourceCode, visited);
  }
  return false;
}

function typeNodePropertyType(
  node: Node,
  propertyName: string,
  sourceCode: SourceCode,
  visited: ReadonlySet<string> = new Set()
): Node | null {
  const typed = node as {
    type?: unknown;
    types?: unknown;
    typeAnnotation?: unknown;
    body?: unknown;
  };
  const members = typeNodeMembers(node);
  if (members !== null) {
    for (const member of members) {
      if (!isNode(member)) continue;
      if (member.type !== 'TSPropertySignature' && member.type !== 'TSMethodSignature') {
        continue;
      }
      const signature = member as {
        key?: unknown;
        typeAnnotation?: { typeAnnotation?: unknown };
        returnType?: { typeAnnotation?: unknown };
      };
      if (!isNode(signature.key) || propertyKeyName(signature.key) !== propertyName) continue;
      const annotation =
        signature.typeAnnotation?.typeAnnotation ?? signature.returnType?.typeAnnotation;
      if (isNode(annotation)) return annotation;
    }
    return null;
  }
  if (typed.type === 'TSTypeAliasDeclaration') {
    if (!isNode(typed.typeAnnotation)) return null;
    return typeNodePropertyType(typed.typeAnnotation, propertyName, sourceCode, visited);
  }
  if (typed.type === 'TSInterfaceDeclaration') {
    if (isNode(typed.body)) {
      const bodyType = typeNodePropertyType(typed.body, propertyName, sourceCode, visited);
      if (bodyType !== null) return bodyType;
    }
    const heritage = (node as { extends?: unknown }).extends;
    if (!Array.isArray(heritage)) return null;
    for (const item of heritage) {
      if (!isNode(item)) continue;
      const name = interfaceHeritageTypeName(item);
      if (name === null || visited.has(name)) continue;
      const declarations = typeEnvironments.get(sourceCode)?.declarations.get(name);
      if (declarations === undefined) continue;
      const nextVisited = new Set(visited);
      nextVisited.add(name);
      for (const declaration of declarations) {
        const propertyType = typeNodePropertyType(
          declaration,
          propertyName,
          sourceCode,
          nextVisited
        );
        if (propertyType !== null) return propertyType;
      }
    }
    return null;
  }
  if (typed.type === 'ClassDeclaration' || typed.type === 'ClassExpression') {
    return classMemberTypeNode(node, propertyName, sourceCode, visited);
  }
  if (typed.type === 'TSTypeReference') {
    const name = referenceTypeName(node);
    if (name === null || visited.has(name)) return null;
    const declarations = typeEnvironments.get(sourceCode)?.declarations.get(name);
    if (declarations === undefined) return null;
    const nextVisited = new Set(visited);
    nextVisited.add(name);
    for (const declaration of declarations) {
      const propertyType = typeNodePropertyType(declaration, propertyName, sourceCode, nextVisited);
      if (propertyType !== null) return propertyType;
    }
    return null;
  }
  if (typed.type === 'TSUnionType' || typed.type === 'TSIntersectionType') {
    if (!Array.isArray(typed.types)) return null;
    for (const item of typed.types) {
      if (!isNode(item)) continue;
      const propertyType = typeNodePropertyType(item, propertyName, sourceCode, visited);
      if (propertyType !== null) return propertyType;
    }
    return null;
  }
  if (typed.type === 'TSParenthesizedType') {
    if (!isNode(typed.typeAnnotation)) return null;
    return typeNodePropertyType(typed.typeAnnotation, propertyName, sourceCode, visited);
  }
  return null;
}

function thisMemberTypeNode(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  propertyName: string
): Node | null {
  const environment = typeEnvironments.get(sourceCode);
  if (environment === undefined) return null;
  const position = startOf(expression);
  for (const classInfo of environment.classes) {
    if (position < classInfo.start || position >= classInfo.end) continue;
    const memberType = classInfo.members.get(propertyName);
    if (memberType !== undefined) return memberType;
    const inheritedType = classMemberTypeNode(classInfo.node, propertyName, sourceCode);
    if (inheritedType !== null) return inheritedType;
  }
  return null;
}

function expressionDeclaredTypeNode(
  sourceCode: SourceCode,
  expression: ESTree.Expression
): Node | null {
  const value = unwrap(expression);
  if (value.type === 'Identifier') {
    const variable = resolveVariable(sourceCode, value as unknown as ESTree.IdentifierReference);
    return variable === null ? null : variableDeclaredTypeNode(variable);
  }
  if (value.type === 'MemberExpression') {
    const property = memberPropertyName(value);
    if (property === null) return null;
    const object = unwrap(value.object as ESTree.Expression);
    if (object.type === 'ThisExpression') {
      return thisMemberTypeNode(sourceCode, object, property);
    }
    const objectType = expressionDeclaredTypeNode(sourceCode, object);
    if (objectType === null) return null;
    return typeNodePropertyType(objectType, property, sourceCode);
  }
  return null;
}

function expressionHasFetchPropertyType(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  propertyName: string
): boolean {
  const typeNode = expressionDeclaredTypeNode(sourceCode, expression);
  if (typeNode === null) return false;
  return typeNodeHasFetchProperty(typeNode, propertyName, sourceCode);
}

function identifierHasFetchPropertyType(
  sourceCode: SourceCode,
  identifier: ESTree.Identifier,
  propertyName: string
): boolean {
  const variable = resolveVariable(sourceCode, identifier as unknown as ESTree.IdentifierReference);
  if (variable === null) return false;
  return variableHasMatchingType(variable, node =>
    typeNodeHasFetchProperty(node, propertyName, sourceCode)
  );
}

function isEnvReference(expression: ESTree.Expression): boolean {
  const value = unwrap(expression);
  if (value.type === 'Identifier') return value.name === 'env';
  if (value.type === 'MemberExpression' && memberPropertyName(value) === 'env') {
    const object = unwrap(value.object as ESTree.Expression);
    return object.type === 'Identifier' || object.type === 'ThisExpression';
  }
  return false;
}

function isServiceBindingObject(expression: ESTree.Expression): boolean {
  const value = unwrap(expression);
  if (value.type !== 'MemberExpression') return false;
  if (memberPropertyName(value) === null) return false;
  return isEnvReference(value.object as ESTree.Expression);
}

function isFetchLikeValueExpression(
  sourceCode: SourceCode,
  expression: ESTree.Expression
): boolean {
  const target = unwrap(expression);
  if (target.type === 'Identifier') {
    if (target.name === 'fetch' || target.name === 'fetchWithTimeout') {
      return !isLocallyDefined(sourceCode, target);
    }
    const variable = resolveVariable(sourceCode, target as unknown as ESTree.IdentifierReference);
    if (variable !== null && variableHasInjectedFetchType(variable)) return true;
    return INJECTED_FETCH_NAMES.has(target.name);
  }
  if (target.type === 'MemberExpression') {
    return isFetchMemberExpression(sourceCode, target, false);
  }
  if (target.type === 'LogicalExpression') {
    return (
      isFetchLikeValueExpression(sourceCode, target.left as ESTree.Expression) ||
      isFetchLikeValueExpression(sourceCode, target.right as ESTree.Expression)
    );
  }
  if (target.type === 'ConditionalExpression') {
    return (
      isFetchLikeValueExpression(sourceCode, target.consequent) ||
      isFetchLikeValueExpression(sourceCode, target.alternate)
    );
  }
  return false;
}

function isInjectedFetchIdentifier(sourceCode: SourceCode, identifier: ESTree.Identifier): boolean {
  const variable = resolveVariable(sourceCode, identifier as unknown as ESTree.IdentifierReference);
  if (variable !== null && variableHasInjectedFetchType(variable)) return true;
  const named = INJECTED_FETCH_NAMES.has(identifier.name);
  if (variable === null || variable.defs.length === 0) return named;
  return variable.defs.some(definition => {
    const definitionType = (definition as { type: string }).type;
    if (definitionType === 'Parameter') return named;
    if (definitionType !== 'Variable') return false;
    const declarator = (definition as { node?: unknown }).node;
    if (!isNode(declarator)) return false;
    const init = (declarator as { init?: unknown }).init;
    if (!isNode(init)) return false;
    return isFetchLikeValueExpression(sourceCode, init as ESTree.Expression);
  });
}

function isFetchMemberExpression(
  sourceCode: SourceCode,
  member: ESTree.MemberExpression,
  allowMemberFetch: boolean
): boolean {
  const property = memberPropertyName(member);
  if (property === null) return false;
  if (!FETCH_REFERENCE_MEMBERS.has(property)) return false;
  const object = unwrap(member.object as ESTree.Expression);
  if (object.type === 'Identifier' && object.name === 'globalThis') return true;
  if (isServiceBindingObject(object)) return true;
  if (allowMemberFetch) {
    return (
      object.type === 'Identifier' ||
      object.type === 'MemberExpression' ||
      object.type === 'ThisExpression'
    );
  }
  if (object.type === 'Identifier') {
    return identifierHasFetchPropertyType(sourceCode, object, property);
  }
  if (object.type === 'MemberExpression') {
    return expressionHasFetchPropertyType(sourceCode, object, property);
  }
  if (object.type === 'ThisExpression') {
    const memberType = thisMemberTypeNode(sourceCode, object, property);
    return memberType !== null && isInjectedFetchTypeNode(memberType);
  }
  return false;
}

function isFetchCallee(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  allowMemberFetch = false
): boolean {
  const target = unwrap(expression);
  if (target.type === 'Identifier') {
    if (target.name === 'fetch') return !isLocallyDefined(sourceCode, target);
    if (target.name === 'fetchWithTimeout') return !isLocallyDefined(sourceCode, target);
    return isInjectedFetchIdentifier(sourceCode, target);
  }
  if (target.type === 'MemberExpression') {
    return isFetchMemberExpression(sourceCode, target, allowMemberFetch);
  }
  if (target.type === 'LogicalExpression') {
    return (
      isFetchCallee(sourceCode, target.left as ESTree.Expression, allowMemberFetch) ||
      isFetchCallee(sourceCode, target.right as ESTree.Expression, allowMemberFetch)
    );
  }
  if (target.type === 'ConditionalExpression') {
    return (
      isFetchCallee(sourceCode, target.consequent, allowMemberFetch) ||
      isFetchCallee(sourceCode, target.alternate, allowMemberFetch)
    );
  }
  return false;
}

function callbackReturnsResponse(sourceCode: SourceCode, callback: ESTree.Expression): boolean {
  const fn = unwrap(callback);
  if (fn.type !== 'ArrowFunctionExpression' && fn.type !== 'FunctionExpression') return false;
  const parameter = fn.params[0];
  if (parameter === undefined || parameter.type !== 'Identifier') return false;
  const target: RefTarget = {
    sourceCode,
    response: bindingFromIdentifier(sourceCode, parameter),
    bodyAliases: [],
  };
  if (fn.body.type !== 'BlockStatement') {
    return isResponseRef(fn.body as ESTree.Expression, target);
  }
  let returnCount = 0;
  let allReturnResponse = true;
  const visit = (node: Node) => {
    if (!isNode(node)) return;
    if (node !== fn && functionBoundary(node)) return;
    if (node.type === 'ReturnStatement') {
      returnCount += 1;
      if (node.argument === null || !isResponseRef(node.argument, target)) {
        allReturnResponse = false;
      }
      return;
    }
    for (const child of childNodes(node)) visit(child);
  };
  visit(fn.body);
  return returnCount > 0 && allReturnResponse;
}

function isFetchAwait(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  allowMemberFetch = false
): boolean {
  const target = unwrap(expression);
  if (target.type !== 'AwaitExpression') return false;
  let argument = unwrap(target.argument);
  for (;;) {
    if (argument.type !== 'CallExpression') return false;
    const callee = unwrap(argument.callee);
    if (callee.type === 'MemberExpression') {
      const property = memberPropertyName(callee);
      if (property === 'catch') {
        argument = unwrap(callee.object as ESTree.Expression);
        continue;
      }
      if (property === 'then') {
        const callback = argument.arguments[0];
        if (
          callback === undefined ||
          callback.type === 'SpreadElement' ||
          !callbackReturnsResponse(sourceCode, callback)
        ) {
          return false;
        }
        argument = unwrap(callee.object as ESTree.Expression);
        continue;
      }
    }
    return isFetchCallee(sourceCode, argument.callee, allowMemberFetch);
  }
}

function isResponseRef(expression: ESTree.Expression, target: RefTarget): boolean {
  const value = unwrap(expression);
  if (value.type === 'Identifier') {
    return bindingMatchesIdentifier(target.sourceCode, value, target.response);
  }
  if (value.type === 'MemberExpression') {
    return (
      memberPropertyName(value) === 'body' &&
      isResponseRef(value.object as ESTree.Expression, target)
    );
  }
  return false;
}

function isBodyAliasIdentifier(identifier: ESTree.Identifier, target: RefTarget): boolean {
  return target.bodyAliases.some(alias =>
    bindingMatchesIdentifier(target.sourceCode, identifier, alias)
  );
}

function isResponseBodyRef(expression: ESTree.Expression, target: RefTarget): boolean {
  const value = unwrap(expression);
  if (value.type === 'Identifier') return isBodyAliasIdentifier(value, target);
  return (
    value.type === 'MemberExpression' &&
    memberPropertyName(value) === 'body' &&
    isResponseRef(value.object as ESTree.Expression, target)
  );
}

function responseBodyOwner(sourceCode: SourceCode, expression: ESTree.Expression): Binding | null {
  const value = unwrap(expression);
  if (value.type !== 'MemberExpression' || memberPropertyName(value) !== 'body') return null;
  const object = unwrap(value.object as ESTree.Expression);
  return object.type === 'Identifier' ? bindingFromIdentifier(sourceCode, object) : null;
}

function responseReaderOwner(
  sourceCode: SourceCode,
  expression: ESTree.Expression
): Binding | null {
  const value = unwrap(expression);
  if (value.type !== 'CallExpression') return null;
  const callee = unwrap(value.callee);
  if (callee.type !== 'MemberExpression' || memberPropertyName(callee) !== 'getReader') return null;
  return responseBodyOwner(sourceCode, callee.object as ESTree.Expression);
}

function argumentConsumesResponse(
  argument: ESTree.Expression | ESTree.SpreadElement,
  target: RefTarget
): boolean {
  const expression = argument.type === 'SpreadElement' ? argument.argument : argument;
  return isResponseRef(expression, target) || isResponseBodyRef(expression, target);
}

function helperArgumentMatches(
  call: ESTree.CallExpression,
  target: RefTarget,
  parameterIndices: ReadonlyMap<string, Set<number>> | undefined
): boolean {
  if (parameterIndices === undefined) return false;
  const callee = unwrap(call.callee);
  if (callee.type !== 'Identifier') return false;
  const indices = parameterIndices.get(callee.name);
  if (indices === undefined) return false;
  for (const index of indices) {
    const argument = call.arguments[index];
    if (argument !== undefined && argumentConsumesResponse(argument, target)) return true;
  }
  return false;
}

function isConsumeOrCancelCall(
  call: ESTree.CallExpression,
  target: RefTarget,
  helpers?: HelperFunctions
): boolean {
  const callee = unwrap(call.callee);
  if (callee.type === 'MemberExpression') {
    const method = memberPropertyName(callee);
    if (method === null) return false;
    if (NON_CONSUMING_METHODS.has(method)) return false;
    const object = callee.object as ESTree.Expression;
    if (BODY_METHODS.has(method) && isResponseRef(object, target)) return true;
    if (BODY_STREAM_METHODS.has(method) && isResponseBodyRef(object, target)) {
      return true;
    }
    if (
      CONSUMING_HELPER_PATTERN.test(method) &&
      (isResponseRef(object, target) ||
        isResponseBodyRef(object, target) ||
        call.arguments.some(argument => argumentConsumesResponse(argument, target)))
    ) {
      return true;
    }
    return false;
  }
  if (callee.type === 'Identifier') {
    if (helpers?.defined.has(callee.name)) {
      if (helpers.analyzed.has(callee.name) || helpers.consuming.has(callee.name)) {
        return helperArgumentMatches(call, target, helpers.consuming);
      }
      if (
        EXPLICIT_CONSUMING_HELPER_PATTERN.test(callee.name) &&
        call.arguments.some(argument => argumentConsumesResponse(argument, target))
      ) {
        return true;
      }
      return helperArgumentMatches(call, target, helpers.consuming);
    }
    if (CONSUMING_HELPER_PATTERN.test(callee.name)) {
      return call.arguments.some(argument => argumentConsumesResponse(argument, target));
    }
    return helperArgumentMatches(call, target, helpers?.consuming);
  }
  return false;
}

function functionBoundary(node: Node): boolean {
  return (
    node.type === 'FunctionDeclaration' ||
    node.type === 'FunctionExpression' ||
    node.type === 'ArrowFunctionExpression'
  );
}

function containsConsumeOrCancel(
  root: Node,
  target: RefTarget,
  helpers?: HelperFunctions
): boolean {
  let found = false;
  const visit = (node: Node) => {
    if (found || !isNode(node)) return;
    if (node !== root && functionBoundary(node)) return;
    if (node.type === 'CallExpression' && isConsumeOrCancelCall(node, target, helpers)) {
      found = true;
      return;
    }
    for (const child of childNodes(node)) visit(child);
  };
  visit(root);
  return found;
}

type FlowSummary = {
  normal: boolean;
  break: boolean;
  breaks: ReadonlySet<string>;
  continue: boolean;
  continues: ReadonlySet<string>;
};

const NORMAL_FLOW: FlowSummary = {
  normal: true,
  break: false,
  breaks: new Set(),
  continue: false,
  continues: new Set(),
};

function mergeFlowLabels(
  left: ReadonlySet<string>,
  right: ReadonlySet<string>
): ReadonlySet<string> {
  if (left.size === 0) return new Set(right);
  if (right.size === 0) return new Set(left);
  return new Set([...left, ...right]);
}

function mergeFlows(left: FlowSummary, right: FlowSummary): FlowSummary {
  return {
    normal: left.normal || right.normal,
    break: left.break || right.break,
    breaks: mergeFlowLabels(left.breaks, right.breaks),
    continue: left.continue || right.continue,
    continues: mergeFlowLabels(left.continues, right.continues),
  };
}

function statementsFlow(statements: readonly Node[]): FlowSummary {
  let normal = true;
  let canBreak = false;
  let breaks: ReadonlySet<string> = new Set();
  let canContinue = false;
  let continues: ReadonlySet<string> = new Set();
  for (const statement of statements) {
    if (!normal) break;
    const summary = statementFlow(statement);
    canBreak ||= summary.break;
    breaks = mergeFlowLabels(breaks, summary.breaks);
    canContinue ||= summary.continue;
    continues = mergeFlowLabels(continues, summary.continues);
    normal = summary.normal;
  }
  return { normal, break: canBreak, breaks, continue: canContinue, continues };
}

function blockAlwaysExits(block: ESTree.BlockStatement): boolean {
  const flow = statementsFlow(block.body);
  return (
    !flow.normal &&
    !flow.break &&
    flow.breaks.size === 0 &&
    !flow.continue &&
    flow.continues.size === 0
  );
}

function switchFlow(statement: ESTree.SwitchStatement): FlowSummary {
  const cases = statement.cases;
  if (!Array.isArray(cases) || cases.length === 0) return NORMAL_FLOW;
  const hasDefault = cases.some(clause => clause.test === null);
  let normal = !hasDefault;
  let canContinue = false;
  let breaks: ReadonlySet<string> = new Set();
  let continues: ReadonlySet<string> = new Set();
  for (let index = 0; index < cases.length; index += 1) {
    let reachesNext = true;
    for (let cursor = index; cursor < cases.length && reachesNext; cursor += 1) {
      const summary = statementsFlow(cases[cursor]?.consequent ?? []);
      if (summary.break) normal = true;
      if (summary.continue) canContinue = true;
      breaks = mergeFlowLabels(breaks, summary.breaks);
      continues = mergeFlowLabels(continues, summary.continues);
      reachesNext = summary.normal;
    }
    if (reachesNext) normal = true;
  }
  return { normal, break: false, breaks, continue: canContinue, continues };
}

function tryStatementFlow(statement: ESTree.TryStatement): FlowSummary {
  const block = statementsFlow(statement.block.body);
  const beforeFinalizer =
    statement.handler === null
      ? block
      : mergeFlows(block, statementsFlow(statement.handler.body.body));
  if (statement.finalizer === null) return beforeFinalizer;
  const finalizer = statementsFlow(statement.finalizer.body);
  return {
    normal: beforeFinalizer.normal && finalizer.normal,
    break: finalizer.break || (beforeFinalizer.break && finalizer.normal),
    breaks: finalizer.normal
      ? mergeFlowLabels(beforeFinalizer.breaks, finalizer.breaks)
      : finalizer.breaks,
    continue: finalizer.continue || (beforeFinalizer.continue && finalizer.normal),
    continues: finalizer.normal
      ? mergeFlowLabels(beforeFinalizer.continues, finalizer.continues)
      : finalizer.continues,
  };
}

function statementFlow(statement: Node): FlowSummary {
  switch (statement.type) {
    case 'ReturnStatement':
    case 'ThrowStatement':
      return {
        normal: false,
        break: false,
        breaks: new Set(),
        continue: false,
        continues: new Set(),
      };
    case 'BreakStatement': {
      const label = statement.label?.name;
      return {
        normal: false,
        break: label === undefined,
        breaks: label === undefined ? new Set() : new Set([label]),
        continue: false,
        continues: new Set(),
      };
    }
    case 'ContinueStatement': {
      const label = statement.label?.name;
      return {
        normal: false,
        break: false,
        breaks: new Set(),
        continue: label === undefined,
        continues: label === undefined ? new Set() : new Set([label]),
      };
    }
    case 'BlockStatement':
      return statementsFlow(statement.body);
    case 'IfStatement':
      return statement.alternate === null
        ? mergeFlows(statementFlow(statement.consequent), NORMAL_FLOW)
        : mergeFlows(statementFlow(statement.consequent), statementFlow(statement.alternate));
    case 'SwitchStatement':
      return switchFlow(statement);
    case 'TryStatement':
      return tryStatementFlow(statement);
    case 'LabeledStatement': {
      const label = statement.label.name;
      const body = statementFlow(statement.body);
      const breaks = new Set(body.breaks);
      const absorbsBreak = breaks.delete(label);
      const continues = new Set(body.continues);
      const absorbsContinue = continues.delete(label);
      return {
        normal: body.normal || absorbsBreak,
        break: body.break,
        breaks,
        continue: body.continue || absorbsContinue,
        continues,
      };
    }
    default:
      return NORMAL_FLOW;
  }
}

function catchFallsThrough(handler: ESTree.CatchClause): boolean {
  return statementsFlow(handler.body.body).normal;
}

function guaranteedConsumeOrCancel(
  node: Node,
  target: RefTarget,
  helpers?: HelperFunctions
): boolean {
  switch (node.type) {
    case 'CallExpression': {
      if (isConsumeOrCancelCall(node, target, helpers)) return true;
      const callee = unwrap(node.callee);
      if (callee.type === 'MemberExpression') {
        if (guaranteedConsumeOrCancel(callee.object as Node, target, helpers)) return true;
      } else if (guaranteedConsumeOrCancel(callee, target, helpers)) {
        return true;
      }
      return node.arguments.some(argument => {
        if (argument.type === 'SpreadElement') {
          return guaranteedConsumeOrCancel(argument.argument, target, helpers);
        }
        return guaranteedConsumeOrCancel(argument, target, helpers);
      });
    }
    case 'ChainExpression':
    case 'ParenthesizedExpression':
      return guaranteedConsumeOrCancel(node.expression, target, helpers);
    case 'AwaitExpression':
      return guaranteedConsumeOrCancel(node.argument, target, helpers);
    case 'UnaryExpression':
      return node.operator === 'void' || node.operator === '!'
        ? guaranteedConsumeOrCancel(node.argument, target, helpers)
        : false;
    case 'AssignmentExpression':
      return guaranteedConsumeOrCancel(node.right, target, helpers);
    case 'SequenceExpression':
      return node.expressions.some(expression =>
        guaranteedConsumeOrCancel(expression, target, helpers)
      );
    case 'ConditionalExpression':
      return (
        guaranteedConsumeOrCancel(node.consequent, target, helpers) &&
        guaranteedConsumeOrCancel(node.alternate, target, helpers)
      );
    case 'LogicalExpression':
      if (node.operator === '&&' && isResponseBodyRef(node.left as ESTree.Expression, target)) {
        return guaranteedConsumeOrCancel(node.right, target, helpers);
      }
      return guaranteedConsumeOrCancel(node.left, target, helpers);
    case 'TSAsExpression':
    case 'TSTypeAssertion':
    case 'TSNonNullExpression':
    case 'TSSatisfiesExpression':
      return guaranteedConsumeOrCancel(
        (node as { expression: ESTree.Expression }).expression,
        target,
        helpers
      );
    case 'ExpressionStatement':
      return guaranteedConsumeOrCancel(node.expression, target, helpers);
    case 'VariableDeclaration':
      return node.declarations.some(declaration =>
        declaration.init === null
          ? false
          : guaranteedConsumeOrCancel(declaration.init, target, helpers)
      );
    case 'BlockStatement':
    case 'Program':
    case 'StaticBlock':
      return node.body.some(statement => guaranteedConsumeOrCancel(statement, target, helpers));
    case 'IfStatement': {
      if (
        (isResponsePresenceCheck(node.test, target) || isBodyPresenceCheck(node.test, target)) &&
        guaranteedConsumeOrCancel(node.consequent, target, helpers)
      ) {
        return true;
      }
      return (
        guaranteedConsumeOrCancel(node.consequent, target, helpers) &&
        node.alternate !== null &&
        guaranteedConsumeOrCancel(node.alternate, target, helpers)
      );
    }
    case 'ReturnStatement':
      return node.argument !== null && guaranteedConsumeOrCancel(node.argument, target, helpers);
    case 'TryStatement': {
      if (node.finalizer !== null && guaranteedConsumeOrCancel(node.finalizer, target, helpers)) {
        return true;
      }
      const firstStatement = node.block.body[0];
      if (
        firstStatement !== undefined &&
        guaranteedConsumeOrCancel(firstStatement, target, helpers)
      ) {
        return true;
      }
      if (!guaranteedConsumeOrCancel(node.block, target, helpers)) return false;
      if (node.handler === null) return true;
      if (guaranteedConsumeOrCancel(node.handler.body, target, helpers)) return true;
      return !catchFallsThrough(node.handler);
    }
    default:
      return false;
  }
}

function returnsResponse(
  argument: ESTree.Expression | ESTree.SpreadElement | null,
  target: RefTarget,
  helpers?: HelperFunctions
): boolean {
  if (argument === null || argument.type === 'SpreadElement') return false;
  const value = unwrap(argument);
  if (value.type === 'Identifier') {
    return isResponseRef(value, target) || isBodyAliasIdentifier(value, target);
  }
  if (value.type === 'MemberExpression') {
    return (
      memberPropertyName(value) === 'body' &&
      isResponseRef(value.object as ESTree.Expression, target)
    );
  }
  if (value.type === 'NewExpression') {
    const callee = unwrap(value.callee);
    const isResponseConstructor =
      (callee.type === 'Identifier' && callee.name === 'Response') ||
      (callee.type === 'MemberExpression' && memberPropertyName(callee) === 'Response');
    const firstArgument = value.arguments[0];
    return (
      isResponseConstructor &&
      firstArgument !== undefined &&
      firstArgument.type !== 'SpreadElement' &&
      isResponseBodyRef(firstArgument, target)
    );
  }
  if (value.type === 'ObjectExpression') {
    return value.properties.some(property => {
      if (property.type === 'SpreadElement') return false;
      return (
        isResponseRef(property.value as ESTree.Expression, target) ||
        isResponseBodyRef(property.value as ESTree.Expression, target)
      );
    });
  }
  if (value.type === 'CallExpression') {
    return helperArgumentMatches(value, target, helpers?.wrapping);
  }
  return false;
}

function helperParameterIdentifier(parameter: Node | undefined): ESTree.Identifier | null {
  if (parameter === undefined) return null;
  if (parameter.type === 'Identifier') return parameter;
  if (parameter.type === 'AssignmentPattern' && parameter.left.type === 'Identifier') {
    return parameter.left;
  }
  return null;
}

function summarizeStatements(
  statements: readonly Node[],
  target: RefTarget,
  helpers: HelperFunctions
): ConsumeSummary {
  let unconsumedReach = true;
  let leakReturn = false;
  let leakThrow = false;
  let breakUnconsumed = false;
  let continueUnconsumed = false;
  for (const statement of statements) {
    if (!unconsumedReach) break;
    const summary = summarizeHelperFlow(statement, target, helpers);
    leakReturn ||= summary.leakReturn;
    leakThrow ||= summary.leakThrow;
    breakUnconsumed ||= summary.breakUnconsumed;
    continueUnconsumed ||= summary.continueUnconsumed;
    unconsumedReach = summary.fallthroughUnconsumed;
  }
  return {
    fallthroughUnconsumed: unconsumedReach,
    leakReturn,
    leakThrow,
    breakUnconsumed,
    continueUnconsumed,
  };
}

function summarizeHelperFlow(
  node: Node,
  target: RefTarget,
  helpers: HelperFunctions
): ConsumeSummary {
  const safe: ConsumeSummary = {
    fallthroughUnconsumed: false,
    leakReturn: false,
    leakThrow: false,
    breakUnconsumed: false,
    continueUnconsumed: false,
  };
  const fallsThrough: ConsumeSummary = {
    fallthroughUnconsumed: true,
    leakReturn: false,
    leakThrow: false,
    breakUnconsumed: false,
    continueUnconsumed: false,
  };
  const breakExit: ConsumeSummary = {
    fallthroughUnconsumed: false,
    leakReturn: false,
    leakThrow: false,
    breakUnconsumed: true,
    continueUnconsumed: false,
  };
  const continueExit: ConsumeSummary = {
    fallthroughUnconsumed: false,
    leakReturn: false,
    leakThrow: false,
    breakUnconsumed: false,
    continueUnconsumed: true,
  };
  const isSafe = (summary: ConsumeSummary): boolean =>
    !summary.fallthroughUnconsumed &&
    !summary.leakReturn &&
    !summary.leakThrow &&
    !summary.breakUnconsumed &&
    !summary.continueUnconsumed;
  const merge = (left: ConsumeSummary, right: ConsumeSummary): ConsumeSummary => ({
    fallthroughUnconsumed: left.fallthroughUnconsumed || right.fallthroughUnconsumed,
    leakReturn: left.leakReturn || right.leakReturn,
    leakThrow: left.leakThrow || right.leakThrow,
    breakUnconsumed: left.breakUnconsumed || right.breakUnconsumed,
    continueUnconsumed: left.continueUnconsumed || right.continueUnconsumed,
  });
  switch (node.type) {
    case 'BlockStatement':
    case 'Program':
    case 'StaticBlock':
      return summarizeStatements(node.body, target, helpers);
    case 'ExpressionStatement':
    case 'VariableDeclaration':
      return guaranteedConsumeOrCancel(node, target, helpers) ? safe : fallsThrough;
    case 'ReturnStatement':
      return {
        fallthroughUnconsumed: false,
        leakReturn:
          node.argument === null || !guaranteedConsumeOrCancel(node.argument, target, helpers),
        leakThrow: false,
        breakUnconsumed: false,
        continueUnconsumed: false,
      };
    case 'ThrowStatement':
      return {
        fallthroughUnconsumed: false,
        leakReturn: false,
        leakThrow:
          node.argument === null || !guaranteedConsumeOrCancel(node.argument, target, helpers),
        breakUnconsumed: false,
        continueUnconsumed: false,
      };
    case 'IfStatement': {
      if (guaranteedConsumeOrCancel(node.test, target, helpers)) return safe;
      const consequent = summarizeHelperFlow(node.consequent, target, helpers);
      if (isResponsePresenceCheck(node.test, target) || isBodyPresenceCheck(node.test, target)) {
        return consequent;
      }
      if (isBodyNullCheck(node.test, target)) {
        if (node.alternate === null) return fallsThrough;
        return summarizeHelperFlow(node.alternate, target, helpers);
      }
      const alternate =
        node.alternate === null
          ? fallsThrough
          : summarizeHelperFlow(node.alternate, target, helpers);
      return merge(consequent, alternate);
    }
    case 'TryStatement': {
      if (node.finalizer !== null) {
        const finalizer = summarizeHelperFlow(node.finalizer, target, helpers);
        if (isSafe(finalizer)) return safe;
      }
      const firstStatement = node.block.body[0];
      if (firstStatement !== undefined) {
        const firstSummary = summarizeHelperFlow(firstStatement, target, helpers);
        if (isSafe(firstSummary)) return safe;
      }
      const block = summarizeHelperFlow(node.block, target, helpers);
      if (node.handler === null) return block;
      const handler = summarizeHelperFlow(node.handler.body, target, helpers);
      if (isSafe(block)) return handler;
      return {
        fallthroughUnconsumed: block.fallthroughUnconsumed || handler.fallthroughUnconsumed,
        leakReturn: block.leakReturn || handler.leakReturn,
        leakThrow: handler.leakThrow,
        breakUnconsumed: block.breakUnconsumed || handler.breakUnconsumed,
        continueUnconsumed: block.continueUnconsumed || handler.continueUnconsumed,
      };
    }
    case 'ForStatement':
    case 'ForInStatement':
    case 'ForOfStatement':
    case 'WhileStatement':
    case 'DoWhileStatement': {
      const body = summarizeHelperFlow(node.body, target, helpers);
      return {
        fallthroughUnconsumed: true,
        leakReturn: body.leakReturn,
        leakThrow: body.leakThrow,
        breakUnconsumed: false,
        continueUnconsumed: false,
      };
    }
    case 'SwitchStatement': {
      const cases = node.cases;
      let anyFallthrough = cases.length === 0 || !cases.some(clause => clause.test === null);
      let leakReturn = false;
      let leakThrow = false;
      let continueUnconsumed = false;
      for (let index = 0; index < cases.length; index += 1) {
        let reachesNext = true;
        for (let cursor = index; cursor < cases.length && reachesNext; cursor += 1) {
          const clause = cases[cursor];
          if (clause === undefined) continue;
          const summary = summarizeStatements(clause.consequent, target, helpers);
          leakReturn ||= summary.leakReturn;
          leakThrow ||= summary.leakThrow;
          continueUnconsumed ||= summary.continueUnconsumed;
          if (summary.breakUnconsumed) {
            anyFallthrough = true;
            reachesNext = false;
            continue;
          }
          if (summary.continueUnconsumed) {
            reachesNext = false;
            continue;
          }
          if (!summary.fallthroughUnconsumed) {
            reachesNext = false;
            continue;
          }
          if (cursor === cases.length - 1) anyFallthrough = true;
        }
      }
      return {
        fallthroughUnconsumed: anyFallthrough,
        leakReturn,
        leakThrow,
        breakUnconsumed: false,
        continueUnconsumed,
      };
    }
    case 'LabeledStatement':
      return summarizeHelperFlow(node.body, target, helpers);
    case 'BreakStatement':
      return breakExit;
    case 'ContinueStatement':
      return continueExit;
    case 'EmptyStatement':
    case 'DebuggerStatement':
      return fallsThrough;
    default:
      return guaranteedConsumeOrCancel(node, target, helpers) ? safe : fallsThrough;
  }
}

function helperAlwaysConsumesOrCancels(
  body: Node,
  target: RefTarget,
  helpers: HelperFunctions
): boolean {
  const summary = summarizeHelperFlow(body, target, helpers);
  return !summary.fallthroughUnconsumed && !summary.leakReturn && !summary.leakThrow;
}

function everyReturnWrapsResponse(
  node: Node,
  target: RefTarget,
  helpers?: HelperFunctions
): boolean {
  if (node.type !== 'BlockStatement') {
    return returnsResponse(node as ESTree.Expression, target, helpers);
  }
  let returnCount = 0;
  let allWrapResponse = true;
  const visit = (current: Node, caught: number) => {
    if (!allWrapResponse || !isNode(current)) return;
    if (current !== node && functionBoundary(current)) return;
    if (current.type === 'ReturnStatement') {
      returnCount += 1;
      if (!returnsResponse(current.argument, target, helpers)) allWrapResponse = false;
      return;
    }
    if (current.type === 'ThrowStatement') {
      if (caught === 0) allWrapResponse = false;
      return;
    }
    if (current.type === 'TryStatement') {
      const handler = current.handler;
      visit(current.block, handler === null ? caught : caught + 1);
      if (handler !== null) visit(handler.body, caught);
      if (current.finalizer !== null) visit(current.finalizer, caught);
      return;
    }
    for (const child of childNodes(current)) visit(child, caught);
  };
  visit(node, 0);
  return returnCount > 0 && allWrapResponse && blockAlwaysExits(node);
}

function collectHelperBodyAliases(
  root: Node,
  target: RefTarget,
  sourceCode: SourceCode
): Binding[] {
  const aliases: Binding[] = [];
  const visit = (node: Node) => {
    if (node !== root && functionBoundary(node)) return;
    if (node.type === 'VariableDeclaration' && node.kind === 'const') {
      for (const declaration of node.declarations) {
        if (declaration.id.type !== 'Identifier' || declaration.init === null) continue;
        const owner =
          responseBodyOwner(sourceCode, declaration.init) ??
          responseReaderOwner(sourceCode, declaration.init);
        if (owner === null || !bindingsMatch(owner, target.response)) continue;
        const alias = bindingFromIdentifier(sourceCode, declaration.id);
        if (!aliases.some(existing => bindingsMatch(existing, alias))) aliases.push(alias);
      }
    }
    for (const child of childNodes(node)) visit(child);
  };
  visit(root);
  return aliases;
}

function helperHasRecursiveCall(
  body: Node,
  name: string,
  index: number,
  target: RefTarget
): boolean {
  let found = false;
  const visit = (node: Node) => {
    if (found || !isNode(node)) return;
    if (node !== body && functionBoundary(node)) return;
    if (node.type === 'CallExpression') {
      const callee = unwrap(node.callee);
      if (callee.type === 'Identifier' && callee.name === name) {
        const argument = node.arguments[index];
        if (argument !== undefined && argumentConsumesResponse(argument, target)) {
          found = true;
          return;
        }
      }
    }
    for (const child of childNodes(node)) visit(child);
  };
  visit(body);
  return found;
}

function helperHasIndependentConsumption(
  body: Node,
  target: RefTarget,
  helpers: HelperFunctions,
  selfName: string
): boolean {
  let found = false;
  const visit = (node: Node) => {
    if (found || !isNode(node)) return;
    if (node !== body && functionBoundary(node)) return;
    if (node.type === 'CallExpression') {
      const callee = unwrap(node.callee);
      const isSelfCall = callee.type === 'Identifier' && callee.name === selfName;
      if (!isSelfCall && isConsumeOrCancelCall(node, target, helpers)) {
        found = true;
        return;
      }
    }
    for (const child of childNodes(node)) visit(child);
  };
  visit(body);
  return found;
}

function collectHelperFunctions(program: Node, sourceCode: SourceCode): HelperFunctions {
  const helpers: HelperFunctions = {
    defined: new Set(),
    analyzed: new Set(),
    consuming: new Map(),
    wrapping: new Map(),
  };
  const candidates: { name: string; node: Node }[] = [];

  const addCandidate = (name: string, node: Node) => {
    if (!functionBoundary(node)) return;
    helpers.defined.add(name);
    candidates.push({ name, node });
  };

  const addVariableDeclaration = (statement: Node) => {
    if (statement.type !== 'VariableDeclaration') return;
    for (const declaration of statement.declarations) {
      if (declaration.id.type !== 'Identifier' || declaration.init === null) continue;
      const init = unwrap(declaration.init);
      if (init.type === 'ArrowFunctionExpression' || init.type === 'FunctionExpression') {
        addCandidate(declaration.id.name, init);
      }
    }
  };

  const programBody = (program as { body?: unknown }).body;
  if (!Array.isArray(programBody)) return helpers;

  for (const statement of programBody) {
    if (!isNode(statement)) continue;
    if (statement.type === 'FunctionDeclaration') {
      const id = (statement as { id?: unknown }).id;
      if (isNode(id) && id.type === 'Identifier') addCandidate(id.name, statement);
      continue;
    }
    if (
      (statement.type === 'ExportNamedDeclaration' ||
        statement.type === 'ExportDefaultDeclaration') &&
      isNode((statement as { declaration?: unknown }).declaration)
    ) {
      const declaration = (statement as { declaration: Node }).declaration;
      if (declaration.type === 'FunctionDeclaration') {
        const id = (declaration as { id?: unknown }).id;
        if (isNode(id) && id.type === 'Identifier') addCandidate(id.name, declaration);
      } else {
        addVariableDeclaration(declaration);
      }
      continue;
    }
    addVariableDeclaration(statement);
  }

  const entries: {
    name: string;
    body: Node;
    index: number;
    target: RefTarget;
  }[] = [];

  for (const candidate of candidates) {
    const body = (candidate.node as { body?: unknown }).body;
    if (!isNode(body)) continue;
    const params = (candidate.node as { params?: unknown }).params;
    if (!Array.isArray(params)) continue;
    const identifiers: (ESTree.Identifier | null)[] = [];
    let indexAnalysisAvailable = true;
    for (let index = 0; index < params.length; index += 1) {
      const parameter = params[index];
      const identifier = isNode(parameter) ? helperParameterIdentifier(parameter) : null;
      if (identifier === null) indexAnalysisAvailable = false;
      identifiers.push(identifier);
    }
    if (indexAnalysisAvailable) helpers.analyzed.add(candidate.name);
    for (let index = 0; index < identifiers.length; index += 1) {
      const identifier = identifiers[index];
      if (identifier === null || identifier === undefined) continue;
      const target: RefTarget = {
        sourceCode,
        response: bindingFromIdentifier(sourceCode, identifier),
        bodyAliases: [],
      };
      target.bodyAliases = collectHelperBodyAliases(body, target, sourceCode);
      entries.push({
        name: candidate.name,
        body,
        index,
        target,
      });
    }
  }

  const addIndex = (map: Map<string, Set<number>>, name: string, index: number): boolean => {
    let indices = map.get(name);
    if (indices === undefined) {
      indices = new Set();
      map.set(name, indices);
    }
    if (indices.has(index)) return false;
    indices.add(index);
    return true;
  };

  let changed = true;
  while (changed) {
    changed = false;
    for (const entry of entries) {
      if (!helpers.consuming.get(entry.name)?.has(entry.index)) {
        let seeded = false;
        if (
          helperHasRecursiveCall(entry.body, entry.name, entry.index, entry.target) &&
          helperHasIndependentConsumption(entry.body, entry.target, helpers, entry.name)
        ) {
          addIndex(helpers.consuming, entry.name, entry.index);
          seeded = true;
        }
        if (helperAlwaysConsumesOrCancels(entry.body, entry.target, helpers)) {
          if (!seeded) addIndex(helpers.consuming, entry.name, entry.index);
          changed = true;
        } else if (seeded) {
          helpers.consuming.get(entry.name)?.delete(entry.index);
        }
      }
      if (
        !helpers.wrapping.get(entry.name)?.has(entry.index) &&
        everyReturnWrapsResponse(entry.body, entry.target, helpers) &&
        addIndex(helpers.wrapping, entry.name, entry.index)
      ) {
        changed = true;
      }
    }
  }

  return helpers;
}

function isResponseStatusRef(expression: ESTree.Expression, target: RefTarget): boolean {
  const value = unwrap(expression);
  return (
    value.type === 'MemberExpression' &&
    memberPropertyName(value) === 'status' &&
    isResponseRef(value.object as ESTree.Expression, target)
  );
}

function isLiteral204(expression: ESTree.Expression | ESTree.SpreadElement): boolean {
  if (expression.type === 'SpreadElement') return false;
  const target = unwrap(expression);
  return target.type === 'Literal' && target.value === 204;
}

function isStatus204Check(expression: ESTree.Expression, target: RefTarget): boolean {
  const value = unwrap(expression);
  if (value.type !== 'BinaryExpression') return false;
  if (value.operator !== '===' && value.operator !== '==') return false;
  return (
    (isResponseStatusRef(value.left, target) && isLiteral204(value.right)) ||
    (isLiteral204(value.left) && isResponseStatusRef(value.right, target))
  );
}

function isNullLiteral(expression: ESTree.Expression | ESTree.SpreadElement): boolean {
  if (expression.type === 'SpreadElement') return false;
  const target = unwrap(expression);
  return target.type === 'Literal' && target.value === null;
}

function isNullishLiteral(expression: ESTree.Expression | ESTree.SpreadElement): boolean {
  if (expression.type === 'SpreadElement') return false;
  const target = unwrap(expression);
  if (target.type === 'Literal') return target.value === null || target.value === undefined;
  return target.type === 'Identifier' && target.name === 'undefined';
}

function isResponsePresenceCheck(expression: ESTree.Expression, target: RefTarget): boolean {
  const value = unwrap(expression);
  if (value.type !== 'BinaryExpression') return false;
  if (value.operator !== '!==' && value.operator !== '!=') return false;
  return (
    (isResponseRef(value.left, target) && isNullishLiteral(value.right)) ||
    (isNullishLiteral(value.left) && isResponseRef(value.right, target))
  );
}

function isBodyNullCheck(expression: ESTree.Expression, target: RefTarget): boolean {
  const value = unwrap(expression);
  if (value.type === 'UnaryExpression' && value.operator === '!') {
    const argument = value.argument as ESTree.Expression;
    return isResponseBodyRef(argument, target);
  }
  if (value.type === 'LogicalExpression' && value.operator === '||') {
    return (
      isBodyNullCheck(value.left as ESTree.Expression, target) &&
      isBodyNullCheck(value.right as ESTree.Expression, target)
    );
  }
  if (value.type === 'MemberExpression') {
    const property = memberPropertyName(value);
    if (property === 'bodyUsed') {
      return isResponseRef(value.object as ESTree.Expression, target);
    }
    return false;
  }
  if (value.type !== 'BinaryExpression') return false;
  if (
    value.operator !== '===' &&
    value.operator !== '==' &&
    value.operator !== '!==' &&
    value.operator !== '!='
  ) {
    return false;
  }
  const equality = value.operator === '===' || value.operator === '==';
  const matches =
    (isResponseBodyRef(value.left, target) && isNullLiteral(value.right)) ||
    (isNullLiteral(value.left) && isResponseBodyRef(value.right, target));
  return equality ? matches : false;
}

function isBodyPresenceCheck(expression: ESTree.Expression, target: RefTarget): boolean {
  const value = unwrap(expression);
  if (isResponseBodyRef(value, target)) return true;
  if (value.type !== 'BinaryExpression') return false;
  if (value.operator !== '!==' && value.operator !== '!=') return false;
  return (
    (isResponseBodyRef(value.left, target) && isNullishLiteral(value.right)) ||
    (isNullishLiteral(value.left) && isResponseBodyRef(value.right, target))
  );
}

function hasFinalizerGuard(
  record: FetchRecord,
  ancestors: readonly Node[],
  tryStack: readonly TryEntry[],
  helpers: HelperFunctions
): boolean {
  const target = targetForRecord(record);
  for (const entry of tryStack) {
    if (entry.frame !== record.frame) continue;
    if (entry.node.finalizer === null) continue;
    const insideTryBody = ancestors.includes(entry.node.block);
    const handler = entry.node.handler;
    const insideHandler = handler !== null && ancestors.includes(handler);
    if (!insideTryBody && !insideHandler) continue;
    if (containsConsumeOrCancel(entry.node.finalizer, target, helpers)) {
      return true;
    }
  }
  return false;
}

function is204Exempt(record: FetchRecord, exitNode: Node, ancestors: readonly Node[]): boolean {
  const target = targetForRecord(record);
  const chain = [...ancestors, exitNode];
  for (let index = 0; index < chain.length - 1; index += 1) {
    const node = chain[index];
    const child = chain[index + 1];
    if (node === undefined || child === undefined) continue;
    if (node.type === 'IfStatement' && child === node.consequent) {
      if (isStatus204Check(node.test, target)) return true;
      if (isBodyNullCheck(node.test, target)) return true;
    }
    if (node.type === 'SwitchCase' && node.test !== null && isLiteral204(node.test) && index > 0) {
      const switchNode = chain[index - 1];
      if (
        switchNode !== undefined &&
        switchNode.type === 'SwitchStatement' &&
        isResponseStatusRef(switchNode.discriminant, target)
      ) {
        return true;
      }
    }
  }
  return false;
}

function hasDominatingGuard(
  record: FetchRecord,
  exitNode: Node,
  ancestors: readonly Node[],
  helpers: HelperFunctions
): boolean {
  const target = targetForRecord(record);
  const chain = [...ancestors, exitNode];
  for (let index = 1; index < chain.length; index += 1) {
    const parent = chain[index - 1];
    const current = chain[index];
    if (parent === undefined || current === undefined) continue;
    if (
      parent.type === 'Program' ||
      parent.type === 'BlockStatement' ||
      parent.type === 'StaticBlock'
    ) {
      const body = parent.body as readonly Node[];
      if (!Array.isArray(body)) continue;
      const position = body.indexOf(current);
      if (position <= 0) continue;
      for (let sibling = 0; sibling < position; sibling += 1) {
        const statement = body[sibling];
        if (statement !== undefined && guaranteedConsumeOrCancel(statement, target, helpers)) {
          return true;
        }
      }
      continue;
    }
    if (parent.type === 'SwitchCase') {
      const consequent = parent.consequent as readonly Node[];
      const position = consequent.indexOf(current);
      if (position <= 0) continue;
      for (let sibling = 0; sibling < position; sibling += 1) {
        const statement = consequent[sibling];
        if (statement !== undefined && guaranteedConsumeOrCancel(statement, target, helpers)) {
          return true;
        }
      }
      continue;
    }
    if (parent.type === 'IfStatement' && current === parent.consequent) {
      if (guaranteedConsumeOrCancel(parent.test, target, helpers)) {
        return true;
      }
    }
  }
  return false;
}

function hasCatchConsumptionGuard(
  record: FetchRecord,
  ancestors: readonly Node[],
  tryStack: readonly TryEntry[],
  helpers: HelperFunctions
): boolean {
  const target = targetForRecord(record);
  for (const entry of tryStack) {
    if (entry.frame !== record.frame) continue;
    const handler = entry.node.handler;
    if (handler === null || !ancestors.includes(handler)) continue;
    const firstStatement = entry.node.block.body[0];
    if (
      firstStatement !== undefined &&
      guaranteedConsumeOrCancel(firstStatement, target, helpers)
    ) {
      return true;
    }
  }
  return false;
}

function isLastInSequence(child: Node, parent: Node): boolean {
  if (
    parent.type === 'BlockStatement' ||
    parent.type === 'Program' ||
    parent.type === 'StaticBlock'
  ) {
    const body = parent.body;
    return Array.isArray(body) && body[body.length - 1] === child;
  }
  if (parent.type === 'VariableDeclaration') {
    return parent.declarations[parent.declarations.length - 1] === child;
  }
  if (parent.type === 'SequenceExpression') {
    return parent.expressions[parent.expressions.length - 1] === child;
  }
  if (parent.type === 'SwitchCase') {
    return parent.consequent[parent.consequent.length - 1] === child;
  }
  if (parent.type === 'IfStatement') {
    return child === parent.consequent || child === parent.alternate;
  }
  return (
    parent.type === 'ExpressionStatement' ||
    parent.type === 'AwaitExpression' ||
    parent.type === 'ChainExpression' ||
    parent.type === 'ParenthesizedExpression'
  );
}

function isTrailingInTryBlock(node: Node, tryBlock: Node, ancestors: readonly Node[]): boolean {
  const blockIndex = ancestors.indexOf(tryBlock);
  if (blockIndex === -1) return false;
  let child: Node = node;
  for (let index = ancestors.length - 1; index > blockIndex; index -= 1) {
    const parent = ancestors[index];
    if (parent === undefined) return false;
    if (!isLastInSequence(child, parent)) return false;
    child = parent;
  }
  return isLastInSequence(child, tryBlock);
}

function isExitProtected(
  record: FetchRecord,
  exitNode: Node,
  ancestors: readonly Node[],
  tryStack: readonly TryEntry[],
  helpers: HelperFunctions
): boolean {
  const target = targetForRecord(record);
  if (exitNode.type === 'ReturnStatement') {
    if (returnsResponse(exitNode.argument, target, helpers)) return true;
  }
  if (exitNode.type === 'ReturnStatement' || exitNode.type === 'ThrowStatement') {
    if (exitNode.argument !== null && containsConsumeOrCancel(exitNode.argument, target, helpers)) {
      return true;
    }
  }
  if (hasDominatingGuard(record, exitNode, ancestors, helpers)) return true;
  if (hasFinalizerGuard(record, ancestors, tryStack, helpers)) return true;
  if (hasCatchConsumptionGuard(record, ancestors, tryStack, helpers)) return true;
  if (is204Exempt(record, exitNode, ancestors)) return true;
  return false;
}

function loopLabels(ancestors: readonly Node[], loop: Node): string[] {
  const labels: string[] = [];
  let child = loop;
  for (let index = ancestors.length - 1; index >= 0; index -= 1) {
    const ancestor = ancestors[index];
    if (ancestor?.type !== 'LabeledStatement' || ancestor.body !== child) break;
    labels.unshift(ancestor.label.name);
    child = ancestor;
  }
  return labels;
}

function analyzeProgram(
  program: Node,
  sourceCode: SourceCode,
  report: (node: Node, name: string) => void
): void {
  const frames: Frame[] = [];
  const scopes: Node[] = [];
  const tryStack: TryEntry[] = [];
  const ancestors: Node[] = [];
  typeEnvironments.set(sourceCode, collectTypeEnvironment(program));
  const helpers = collectHelperFunctions(program, sourceCode);

  const currentFrame = (): Frame => {
    const frame = frames[frames.length - 1];
    if (frame === undefined) throw new Error('Missing frame');
    return frame;
  };
  const currentScope = (): Node => {
    const scope = scopes[scopes.length - 1];
    if (scope === undefined) throw new Error('Missing scope');
    return scope;
  };

  const addRecord = (binding: Binding, node: Node, block: Node): void => {
    const frame = currentFrame();
    const catchHandlers: Node[] = [];
    for (const entry of tryStack) {
      if (entry.frame !== frame) continue;
      if (
        ancestors.includes(entry.node.block) &&
        entry.node.handler !== null &&
        isTrailingInTryBlock(node, entry.node.block, ancestors)
      ) {
        catchHandlers.push(entry.node.handler);
      }
    }
    frame.records.push({
      binding,
      block,
      bodyAliases: [],
      frame,
      fetchStart: startOf(node),
      catchHandlers,
      loops: [...frame.loops],
      sourceCode,
    });
  };

  const findDeclaration = (
    name: string
  ): { name: string; block: Node; responseTyped: boolean } | null => {
    const frame = currentFrame();
    for (let index = frame.declarations.length - 1; index >= 0; index -= 1) {
      const declaration = frame.declarations[index];
      if (
        declaration !== undefined &&
        declaration.name === name &&
        scopes.includes(declaration.block)
      ) {
        return declaration;
      }
    }
    return null;
  };

  const addBodyAlias = (owner: Binding, alias: Binding, node: Node): void => {
    const frame = currentFrame();
    for (const record of frame.records) {
      if (
        bindingsMatch(record.binding, owner) &&
        scopes.includes(record.block) &&
        record.fetchStart <= startOf(node)
      ) {
        if (!record.bodyAliases.some(existing => bindingsMatch(existing, alias))) {
          record.bodyAliases.push(alias);
        }
      }
    }
  };

  const handleExit = (
    node: ESTree.ReturnStatement | ESTree.ThrowStatement | ESTree.ContinueStatement
  ): void => {
    const frame = currentFrame();
    for (const record of frame.records) {
      if (!scopes.includes(record.block)) continue;
      if (startOf(node) < record.fetchStart) continue;
      if (node.type === 'ContinueStatement') {
        const loops = frame.loops;
        if (record.loops.length === 0) continue;
        const label = node.label?.name;
        const target =
          label === undefined
            ? loops[loops.length - 1]
            : [...loops].reverse().find(loop => loop.labels.includes(label));
        if (target === undefined || !record.loops.includes(target)) continue;
      }
      if (record.catchHandlers.some(handler => ancestors.includes(handler))) continue;
      if (isExitProtected(record, node, ancestors, tryStack, helpers)) continue;
      report(node, record.binding.name);
      break;
    }
  };

  const walk = (node: Node): void => {
    let pushedFrame = false;
    let pushedTry = false;
    let pushedScope = false;
    let pushedLoop = false;

    if (node.type === 'Program') {
      frames.push({ node, records: [], declarations: [], loops: [] });
      scopes.push(node);
      pushedFrame = true;
      pushedScope = true;
    } else if (functionBoundary(node)) {
      frames.push({ node, records: [], declarations: [], loops: [] });
      pushedFrame = true;
    } else {
      if (isLoopStatement(node)) {
        currentFrame().loops.push({ node, labels: loopLabels(ancestors, node) });
        pushedLoop = true;
      }
      if (node.type === 'TryStatement') {
        tryStack.push({ node, frame: currentFrame() });
        pushedTry = true;
      }
      if (
        node.type === 'BlockStatement' ||
        node.type === 'SwitchCase' ||
        node.type === 'StaticBlock'
      ) {
        scopes.push(node);
        pushedScope = true;
      }

      if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier') {
        const responseTyped = isResponseTypeAnnotation(node.id);
        const declaration = { name: node.id.name, block: currentScope(), responseTyped };
        currentFrame().declarations.push(declaration);
        if (node.init !== null && isFetchAwait(sourceCode, node.init, responseTyped)) {
          addRecord(bindingFromIdentifier(sourceCode, node.id), node, declaration.block);
        } else if (node.init !== null) {
          const parent = ancestors[ancestors.length - 1];
          const isConst =
            parent?.type === 'VariableDeclaration' &&
            (parent as ESTree.VariableDeclaration).kind === 'const';
          if (isConst) {
            const owner =
              responseBodyOwner(sourceCode, node.init) ??
              responseReaderOwner(sourceCode, node.init);
            if (owner !== null) {
              addBodyAlias(owner, bindingFromIdentifier(sourceCode, node.id), node);
            }
          }
        }
      } else if (
        node.type === 'AssignmentExpression' &&
        node.operator === '=' &&
        node.left.type === 'Identifier'
      ) {
        const declaration = findDeclaration(node.left.name);
        if (
          declaration !== null &&
          isFetchAwait(sourceCode, node.right, declaration.responseTyped)
        ) {
          addRecord(bindingFromIdentifier(sourceCode, node.left), node, declaration.block);
        }
      } else if (
        node.type === 'ReturnStatement' ||
        node.type === 'ThrowStatement' ||
        node.type === 'ContinueStatement'
      ) {
        handleExit(node);
      }
    }

    ancestors.push(node);
    for (const child of childNodes(node)) {
      walk(child);
    }
    ancestors.pop();

    if (pushedScope) scopes.pop();
    if (pushedTry) tryStack.pop();
    if (pushedLoop) currentFrame().loops.pop();
    if (pushedFrame) frames.pop();
  };

  walk(program);
}

/**
 * Require a fetch response body to be canceled or consumed before an early
 * return, throw, or loop continue discards the response.
 */
export const requireCancelOnEarlyExitRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require fetch response bodies to be canceled or consumed before an early return, throw, or loop continue discards the response.',
    },
    messages: {
      requireCancelOnEarlyExit:
        'Cancel or consume the response body from `{{name}}` before this early exit so the unread response stream does not leak.',
    },
  },
  createOnce(context) {
    return {
      Program(node) {
        analyzeProgram(node, context.sourceCode, (exitNode, name) => {
          context.report({
            node: exitNode,
            messageId: 'requireCancelOnEarlyExit',
            data: { name },
          });
        });
      },
    };
  },
});
