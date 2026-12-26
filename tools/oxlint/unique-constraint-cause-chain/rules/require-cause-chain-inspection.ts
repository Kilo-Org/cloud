import { defineRule } from '@oxlint/plugins';
import type { ESTree, Scope, SourceCode, Variable } from '@oxlint/plugins';

const EQUALITY_OPERATORS = new Set(['===', '!==', '==', '!=']);
const MESSAGE_SEARCH_METHODS = new Set([
  'includes',
  'startsWith',
  'endsWith',
  'indexOf',
  'lastIndexOf',
]);
const CAUSE_CHAIN_HELPERS = new Set(['getUniqueViolationConstraint']);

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

function isFunctionNode(node: ESTree.Node): boolean {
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

function forEachChild(
  sourceCode: SourceCode,
  node: ESTree.Node,
  visit: (child: ESTree.Node) => void
): void {
  const keys = sourceCode.visitorKeys[node.type] ?? [];
  const record = node as unknown as Record<string, unknown>;
  for (const key of keys) {
    const child = record[key];
    if (Array.isArray(child)) {
      for (const item of child) {
        if (isNode(item)) visit(item);
      }
    } else if (isNode(child)) {
      visit(child);
    }
  }
}

function enclosingFunctionOrProgram(node: ESTree.Node): ESTree.Node | null {
  let current = node.parent;
  while (current != null) {
    if (isFunctionNode(current) || current.type === 'Program') return current;
    current = current.parent;
  }
  return null;
}

function enclosingFunctionName(owner: ESTree.Node): string | null {
  if (owner.type === 'FunctionDeclaration' || owner.type === 'FunctionExpression') {
    return owner.id?.name ?? null;
  }
  if (owner.type !== 'ArrowFunctionExpression') return null;
  const parent = owner.parent;
  if (parent?.type === 'VariableDeclarator' && parent.id.type === 'Identifier') {
    return parent.id.name;
  }
  return null;
}

function resolveVariable(sourceCode: SourceCode, identifier: ESTree.Identifier): Variable | null {
  let scope: Scope | null = sourceCode.getScope(
    identifier as unknown as ESTree.IdentifierReference
  );
  while (scope !== null) {
    const variable = scope.set.get(identifier.name);
    if (variable !== undefined) return variable;
    scope = scope.upper;
  }
  return null;
}

function constDeclarator(variable: Variable): ESTree.VariableDeclarator | null {
  for (const definition of variable.defs) {
    if (definition.type !== 'Variable' || definition.node.type !== 'VariableDeclarator') continue;
    const declarator = definition.node;
    if (declarator.parent.type !== 'VariableDeclaration') continue;
    if (declarator.parent.kind !== 'const' || declarator.init === null) continue;
    if (variable.references.some(reference => reference.isWrite() && !reference.init)) continue;
    return declarator;
  }
  return null;
}

function bindingIdentifiers(node: unknown): ESTree.Identifier[] {
  if (!isNode(node)) return [];
  switch (node.type) {
    case 'Identifier':
      return [node as ESTree.Identifier];
    case 'AssignmentPattern':
      return bindingIdentifiers((node as unknown as { left: unknown }).left);
    case 'RestElement':
      return bindingIdentifiers((node as unknown as { argument: unknown }).argument);
    case 'ObjectPattern': {
      const identifiers: ESTree.Identifier[] = [];
      for (const property of (node as unknown as { properties: unknown[] }).properties) {
        if (!isNode(property)) continue;
        if (property.type === 'RestElement') {
          identifiers.push(
            ...bindingIdentifiers((property as unknown as { argument: unknown }).argument)
          );
        } else if (property.type === 'Property') {
          identifiers.push(
            ...bindingIdentifiers((property as unknown as { value: unknown }).value)
          );
        }
      }
      return identifiers;
    }
    case 'ArrayPattern': {
      const identifiers: ESTree.Identifier[] = [];
      for (const element of (node as unknown as { elements: unknown[] }).elements) {
        identifiers.push(...bindingIdentifiers(element));
      }
      return identifiers;
    }
    default:
      return [];
  }
}

function destructuredPropertyBindings(
  pattern: ESTree.Pattern,
  property: string
): ESTree.Identifier[] {
  if (pattern.type !== 'ObjectPattern') return [];
  for (const candidate of pattern.properties) {
    if (candidate.type !== 'Property') continue;
    if (propertyKeyName(candidate) !== property) continue;
    return bindingIdentifiers(candidate.value);
  }
  return [];
}

function isConstraintConstantName(name: string): boolean {
  return /UQ_/i.test(name) || /CONSTRAINT/i.test(name);
}

function importedBindingNames(variable: Variable): string[] | null {
  const names: string[] = [];
  let imported = false;
  for (const definition of variable.defs) {
    if (definition.type !== 'ImportBinding') continue;
    imported = true;
    const node = definition.node as ESTree.Node;
    if (node.type === 'ImportSpecifier') {
      const specifier = node as unknown as {
        imported: { type: string; name?: string; value?: unknown };
        local: { name: string };
      };
      if (specifier.imported.type === 'Identifier' && specifier.imported.name !== undefined) {
        names.push(specifier.imported.name);
      } else if (typeof specifier.imported.value === 'string') {
        names.push(specifier.imported.value);
      }
      names.push(specifier.local.name);
    } else if (node.type === 'ImportDefaultSpecifier' || node.type === 'ImportNamespaceSpecifier') {
      names.push((node as unknown as { local: { name: string } }).local.name);
    }
  }
  return imported ? names : null;
}

function isImportedConstraintConstant(variable: Variable): boolean {
  const names = importedBindingNames(variable);
  return names !== null && names.some(isConstraintConstantName);
}

function templateQuasiText(quasi: unknown): string {
  if (typeof quasi !== 'object' || quasi === null) return '';
  const value = (quasi as { value?: { cooked?: unknown; raw?: unknown } }).value;
  if (value === undefined) return '';
  if (typeof value.cooked === 'string') return value.cooked;
  return typeof value.raw === 'string' ? value.raw : '';
}

function staticStringValue(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  visited = new Set<Variable>()
): string | null {
  const target = unwrap(expression);
  if (target.type === 'Literal') {
    return typeof target.value === 'string' ? target.value : null;
  }
  if (target.type === 'TemplateLiteral') {
    const template = target as unknown as {
      quasis: unknown[];
      expressions: ESTree.Expression[];
    };
    let result = '';
    for (let index = 0; index < template.quasis.length; index++) {
      result += templateQuasiText(template.quasis[index]);
      const embedded = template.expressions[index];
      if (embedded === undefined) continue;
      const value = staticStringValue(sourceCode, embedded, visited);
      if (value === null) return null;
      result += value;
    }
    return result;
  }
  if (target.type === 'BinaryExpression' && target.operator === '+') {
    const left = staticStringValue(sourceCode, target.left as ESTree.Expression, visited);
    if (left === null) return null;
    const right = staticStringValue(sourceCode, target.right as ESTree.Expression, visited);
    return right === null ? null : left + right;
  }
  if (target.type !== 'Identifier') return null;
  const variable = resolveVariable(sourceCode, target);
  if (variable === null || visited.has(variable)) return null;
  visited.add(variable);
  const declarator = constDeclarator(variable);
  if (declarator === null || declarator.id.type !== 'Identifier') return null;
  return staticStringValue(sourceCode, declarator.init as ESTree.Expression, visited);
}

function regexPattern(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  visited = new Set<Variable>()
): string | null {
  const target = unwrap(expression);
  const nodeType: string = target.type;
  if (nodeType === 'RegExpLiteral') {
    const pattern = (target as unknown as { pattern?: unknown }).pattern;
    return typeof pattern === 'string' ? pattern : null;
  }
  if (target.type === 'Literal') {
    const regex = (target as { regex?: { pattern?: unknown } }).regex;
    if (regex !== undefined && typeof regex.pattern === 'string') return regex.pattern;
    const value = (target as { value?: unknown }).value;
    return value instanceof RegExp ? value.source : null;
  }
  if (target.type === 'NewExpression') {
    const callee = unwrap(target.callee as ESTree.Expression);
    const argument = argumentExpression(target.arguments[0]);
    if (callee.type === 'Identifier' && callee.name === 'RegExp' && argument !== null) {
      return staticStringValue(sourceCode, argument, visited);
    }
    return null;
  }
  if (target.type !== 'Identifier') return null;
  const variable = resolveVariable(sourceCode, target);
  if (variable === null || visited.has(variable)) return null;
  visited.add(variable);
  const declarator = constDeclarator(variable);
  if (declarator === null || declarator.id.type !== 'Identifier') return null;
  return regexPattern(sourceCode, declarator.init as ESTree.Expression, visited);
}

function referencesUniqueIndex(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  visited = new Set<Variable>()
): boolean {
  const literal = staticStringValue(sourceCode, expression);
  if (literal !== null) return literal.includes('UQ_');
  const target = unwrap(expression);
  if (target.type === 'TemplateLiteral') {
    const template = target as unknown as {
      quasis: unknown[];
      expressions: ESTree.Expression[];
    };
    if (template.quasis.some(quasi => templateQuasiText(quasi).includes('UQ_'))) return true;
    return template.expressions.some(item =>
      referencesUniqueIndex(sourceCode, item, new Set(visited))
    );
  }
  if (target.type === 'Identifier') {
    const variable = resolveVariable(sourceCode, target);
    if (variable !== null && !visited.has(variable)) {
      if (isImportedConstraintConstant(variable)) return true;
      const nextVisited = new Set(visited);
      nextVisited.add(variable);
      const declarator = constDeclarator(variable);
      if (declarator !== null && declarator.id.type === 'Identifier') {
        return referencesUniqueIndex(sourceCode, declarator.init as ESTree.Expression, nextVisited);
      }
    }
  }
  if (target.type === 'MemberExpression') {
    const property = memberPropertyName(target);
    if (property !== null && isConstraintConstantName(property)) return true;
  }
  const pattern = regexPattern(sourceCode, expression, visited);
  return pattern !== null && pattern.includes('UQ_');
}

function argumentExpression(
  argument: ESTree.Expression | ESTree.SpreadElement | undefined
): ESTree.Expression | null {
  if (argument === undefined || argument.type === 'SpreadElement') return null;
  return argument as ESTree.Expression;
}

function isCauseChainHelperCall(expression: ESTree.Expression): boolean {
  const target = unwrap(expression);
  if (target.type !== 'CallExpression') return false;
  const callee = unwrap(target.callee as ESTree.Expression);
  if (callee.type === 'Identifier') {
    return CAUSE_CHAIN_HELPERS.has(callee.name);
  }
  if (callee.type === 'MemberExpression') {
    const name = memberPropertyName(callee);
    return name !== null && CAUSE_CHAIN_HELPERS.has(name);
  }
  return false;
}

function expressionContainsCauseAccess(sourceCode: SourceCode, root: ESTree.Node): boolean {
  let found = false;
  const visit = (node: ESTree.Node, isRoot: boolean) => {
    if (found) return;
    if (!isRoot && isFunctionNode(node)) return;
    if (node.type === 'MemberExpression' && memberPropertyName(node) === 'cause') {
      found = true;
      return;
    }
    forEachChild(sourceCode, node, child => {
      visit(child, false);
    });
  };
  visit(root, true);
  return found;
}

function causeAccessRootIdentifiers(
  sourceCode: SourceCode,
  root: ESTree.Node
): ESTree.Identifier[] {
  const identifiers: ESTree.Identifier[] = [];
  const visit = (node: ESTree.Node, isRoot: boolean) => {
    if (!isRoot && isFunctionNode(node)) return;
    if (node.type === 'MemberExpression' && memberPropertyName(node) === 'cause') {
      let current = unwrap(node.object as ESTree.Expression);
      while (current.type === 'MemberExpression') {
        current = unwrap(current.object as ESTree.Expression);
      }
      if (current.type === 'Identifier') identifiers.push(current);
    }
    forEachChild(sourceCode, node, child => {
      visit(child, false);
    });
  };
  visit(root, true);
  return identifiers;
}

type CauseInspectionAnalysis = {
  readonly inspectedVariables: ReadonlySet<Variable>;
};

function analyzeCauseInspection(
  sourceCode: SourceCode,
  owner: ESTree.Node
): CauseInspectionAnalysis {
  const inspectedVariables = new Set<Variable>();
  const aliases = new Map<Variable, Variable[]>();
  const ownerName = enclosingFunctionName(owner);

  const addInspectedIdentifier = (identifier: ESTree.Node) => {
    if (identifier.type !== 'Identifier') return;
    const variable = resolveVariable(sourceCode, identifier);
    if (variable !== null) inspectedVariables.add(variable);
  };

  const addAlias = (source: Variable, target: Variable) => {
    if (source === target) return;
    const targets = aliases.get(source);
    if (targets === undefined) {
      aliases.set(source, [target]);
    } else if (!targets.includes(target)) {
      targets.push(target);
    }
  };

  const visit = (node: ESTree.Node, isRoot: boolean) => {
    if (!isRoot && isFunctionNode(node)) return;
    if (node.type === 'VariableDeclarator') {
      if (node.id.type === 'ObjectPattern') {
        for (const identifier of destructuredPropertyBindings(node.id, 'cause')) {
          addInspectedIdentifier(identifier);
        }
      } else if (node.id.type === 'Identifier' && node.init !== null) {
        const declared = resolveVariable(sourceCode, node.id);
        if (declared !== null) {
          if (
            expressionContainsCauseAccess(sourceCode, node.init) ||
            isCauseChainHelperCall(node.init as ESTree.Expression)
          ) {
            inspectedVariables.add(declared);
          }
          const target = unwrap(node.init as ESTree.Expression);
          if (target.type === 'Identifier') {
            const source = resolveVariable(sourceCode, target);
            if (source !== null) addAlias(source, declared);
          }
        }
      }
    }
    if (node.type === 'AssignmentExpression' && node.operator === '=') {
      const right = node.right as ESTree.Expression;
      if (node.left.type === 'Identifier') {
        const variable = resolveVariable(sourceCode, node.left);
        if (variable !== null) {
          if (expressionContainsCauseAccess(sourceCode, right)) {
            inspectedVariables.add(variable);
          }
          const target = unwrap(right);
          if (target.type === 'Identifier') {
            const source = resolveVariable(sourceCode, target);
            if (source !== null) addAlias(source, variable);
          }
        }
      } else if (node.left.type === 'ObjectPattern') {
        for (const identifier of destructuredPropertyBindings(node.left, 'cause')) {
          addInspectedIdentifier(identifier);
        }
      }
    }
    if (node.type === 'CallExpression' && ownerName !== null) {
      const callee = unwrap(node.callee as ESTree.Expression);
      if (callee.type === 'Identifier' && callee.name === ownerName) {
        for (const argument of node.arguments) {
          const expression = argumentExpression(argument);
          if (expression === null || !expressionContainsCauseAccess(sourceCode, expression)) {
            continue;
          }
          for (const identifier of causeAccessRootIdentifiers(sourceCode, expression)) {
            addInspectedIdentifier(identifier);
          }
        }
      }
    }
    forEachChild(sourceCode, node, child => {
      visit(child, false);
    });
  };
  visit(owner, true);

  const pending = [...inspectedVariables];
  while (pending.length > 0) {
    const source = pending.pop();
    if (source === undefined) break;
    for (const target of aliases.get(source) ?? []) {
      if (inspectedVariables.has(target)) continue;
      inspectedVariables.add(target);
      pending.push(target);
    }
  }

  return { inspectedVariables };
}

type PropertyAccessInfo = {
  readonly source: ESTree.Expression;
  readonly property: string;
};

function propertyAccessInfo(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  property: string,
  visited = new Set<Variable>()
): PropertyAccessInfo | null {
  const target = unwrap(expression);
  if (target.type === 'MemberExpression' && memberPropertyName(target) === property) {
    return { source: target.object as ESTree.Expression, property };
  }
  if (target.type === 'LogicalExpression') {
    return (
      propertyAccessInfo(sourceCode, target.left, property, new Set(visited)) ??
      propertyAccessInfo(sourceCode, target.right, property, new Set(visited))
    );
  }
  if (target.type === 'ConditionalExpression') {
    return (
      propertyAccessInfo(sourceCode, target.consequent, property, new Set(visited)) ??
      propertyAccessInfo(sourceCode, target.alternate, property, new Set(visited))
    );
  }
  if (target.type !== 'Identifier') return null;
  const variable = resolveVariable(sourceCode, target);
  if (variable === null || visited.has(variable)) return null;
  visited.add(variable);

  for (const definition of variable.defs) {
    if (definition.type !== 'Variable' || definition.node.type !== 'VariableDeclarator') continue;
    const declarator = definition.node;
    if (declarator.parent.type !== 'VariableDeclaration') continue;
    if (declarator.parent.kind !== 'const' || declarator.init === null) continue;
    if (declarator.id.type === 'Identifier') {
      const nested = propertyAccessInfo(sourceCode, declarator.init, property, visited);
      if (nested !== null) return nested;
      continue;
    }
    if (declarator.id.type !== 'ObjectPattern') continue;
    for (const candidate of declarator.id.properties) {
      if (candidate.type !== 'Property') continue;
      if (propertyKeyName(candidate) !== property) continue;
      const matches = bindingIdentifiers(candidate.value).some(identifier => {
        const bound = resolveVariable(sourceCode, identifier);
        return bound === variable || (bound === null && identifier.name === variable.name);
      });
      if (matches) {
        return { source: declarator.init, property };
      }
    }
  }
  return null;
}

function isCauseInspectedExpression(
  sourceCode: SourceCode,
  expression: ESTree.Expression,
  analysis: CauseInspectionAnalysis
): boolean {
  let current = unwrap(expression);
  while (current.type === 'MemberExpression') {
    if (memberPropertyName(current) === 'cause') return true;
    current = unwrap(current.object as ESTree.Expression);
  }
  if (current.type === 'Identifier') {
    const variable = resolveVariable(sourceCode, current);
    return variable !== null && analysis.inspectedVariables.has(variable);
  }
  if (current.type === 'CallExpression') {
    return isCauseChainHelperCall(current);
  }
  return false;
}

function directConstraintCheckInfo(
  sourceCode: SourceCode,
  node: ESTree.BinaryExpression
): PropertyAccessInfo | null {
  if (!EQUALITY_OPERATORS.has(node.operator)) return null;
  const left = node.left as ESTree.Expression;
  const right = node.right as ESTree.Expression;
  return (
    propertyAccessInfo(sourceCode, left, 'constraint') ??
    propertyAccessInfo(sourceCode, right, 'constraint')
  );
}

function uniqueMessageBinaryCheckInfo(
  sourceCode: SourceCode,
  node: ESTree.BinaryExpression
): PropertyAccessInfo | null {
  if (!EQUALITY_OPERATORS.has(node.operator)) return null;
  const left = node.left as ESTree.Expression;
  const right = node.right as ESTree.Expression;
  const leftInfo = propertyAccessInfo(sourceCode, left, 'message');
  if (leftInfo !== null && referencesUniqueIndex(sourceCode, right)) return leftInfo;
  const rightInfo = propertyAccessInfo(sourceCode, right, 'message');
  if (rightInfo !== null && referencesUniqueIndex(sourceCode, left)) return rightInfo;
  return null;
}

function uniqueMessageCallInfo(
  sourceCode: SourceCode,
  node: ESTree.CallExpression
): PropertyAccessInfo | null {
  const callee = unwrap(node.callee as ESTree.Expression);
  if (callee.type !== 'MemberExpression') return null;
  const method = memberPropertyName(callee);
  if (method === null) return null;
  const object = callee.object as ESTree.Expression;
  const argument = argumentExpression(node.arguments[0]);
  if (argument === null) return null;

  if (method === 'test') {
    const pattern = regexPattern(sourceCode, object);
    if (pattern === null || !pattern.includes('UQ_')) return null;
    return propertyAccessInfo(sourceCode, argument, 'message');
  }

  if (!MESSAGE_SEARCH_METHODS.has(method)) return null;
  if (!referencesUniqueIndex(sourceCode, argument)) return null;
  return propertyAccessInfo(sourceCode, object, 'message');
}

/**
 * Require a bounded `.cause` chain walk or a cause-aware database-error helper
 * before branching on a direct `.constraint` equality or a unique-index
 * message check. Drizzle wraps PostgreSQL driver errors in DrizzleQueryError, so
 * a top-level check misses wrapped 23505 violations.
 */
export const requireCauseChainInspectionRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require bounded `.cause` traversal or a shared database-error helper before checking a unique-constraint constraint name or message.',
    },
    messages: {
      requireCauseChainInspection:
        'Inspect the bounded error `.cause` chain (or delegate to getUniqueViolationConstraint) before checking `.{{target}}`; Drizzle wraps PostgreSQL errors in DrizzleQueryError.',
    },
  },
  createOnce(context) {
    const analyses = new WeakMap<object, CauseInspectionAnalysis>();
    const analysisFor = (node: ESTree.Node): CauseInspectionAnalysis => {
      const owner = enclosingFunctionOrProgram(node);
      if (owner === null) return { inspectedVariables: new Set() };
      const cached = analyses.get(owner);
      if (cached !== undefined) return cached;
      const result = analyzeCauseInspection(context.sourceCode, owner);
      analyses.set(owner, result);
      return result;
    };

    return {
      BinaryExpression(node) {
        const constraintInfo = directConstraintCheckInfo(context.sourceCode, node);
        if (constraintInfo !== null) {
          if (
            isCauseInspectedExpression(context.sourceCode, constraintInfo.source, analysisFor(node))
          ) {
            return;
          }
          context.report({
            node,
            messageId: 'requireCauseChainInspection',
            data: { target: 'constraint' },
          });
          return;
        }
        const messageInfo = uniqueMessageBinaryCheckInfo(context.sourceCode, node);
        if (
          messageInfo === null ||
          isCauseInspectedExpression(context.sourceCode, messageInfo.source, analysisFor(node))
        ) {
          return;
        }
        context.report({
          node,
          messageId: 'requireCauseChainInspection',
          data: { target: 'message' },
        });
      },
      CallExpression(node) {
        const messageInfo = uniqueMessageCallInfo(context.sourceCode, node);
        if (
          messageInfo === null ||
          isCauseInspectedExpression(context.sourceCode, messageInfo.source, analysisFor(node))
        ) {
          return;
        }
        context.report({
          node,
          messageId: 'requireCauseChainInspection',
          data: { target: 'message' },
        });
      },
    };
  },
});
