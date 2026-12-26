import { readFileSync } from 'node:fs';

import { defineRule } from '@oxlint/plugins';
import type { ESTree } from '@oxlint/plugins';

type Expression = ESTree.Expression;

const CANONICAL_SCHEMA_IDENTIFIERS = new Set([
  'OrganizationIdInputSchema',
  'canonicalOrganizationUuidSchema',
  'canonicalOrganizationIdSchema',
  'lowercaseUuidSchema',
]);

const CANONICALIZING_METHODS = new Set(['toLowerCase', 'transform', 'overwrite', 'pipe']);

const UUID_WRAPPER_METHODS = new Set([
  'nullable',
  'optional',
  'nullish',
  'default',
  'describe',
  'catch',
]);

const OBJECT_CONSTRUCTOR_METHODS = new Set([
  'object',
  'strictObject',
  'looseObject',
  'objectStrict',
  'objectLoose',
]);

const SCHEMA_MODIFIER_METHODS = new Set([
  'and',
  'merge',
  'extend',
  'safeExtend',
  'pick',
  'omit',
  'partial',
  'required',
  'passthrough',
  'strict',
  'strip',
  'loose',
  'readonly',
  'catchall',
  'refine',
  'superRefine',
  'transform',
  'default',
  'optional',
  'nullable',
  'describe',
  'pipe',
  'prefault',
]);

type BaselineCounts = Readonly<Record<string, number>>;

const baseline = JSON.parse(
  readFileSync(new URL('../baseline.json', import.meta.url), 'utf8')
) as BaselineCounts;

function isNode(value: unknown): value is ESTree.Node {
  return (
    typeof value === 'object' &&
    value !== null &&
    'type' in value &&
    typeof (value as { type?: unknown }).type === 'string'
  );
}

function walk(node: ESTree.Node, visit: (node: ESTree.Node) => void): void {
  visit(node);
  const record = node as unknown as Record<string, unknown>;
  for (const [key, value] of Object.entries(record)) {
    if (key === 'parent') {
      continue;
    }
    if (Array.isArray(value)) {
      for (const child of value) {
        if (isNode(child)) {
          walk(child, visit);
        }
      }
    } else if (isNode(value)) {
      walk(value, visit);
    }
  }
}

function unwrap(expression: Expression): Expression {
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
        current = (current as { expression: Expression }).expression;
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
  if (property.key.type === 'Identifier') {
    return property.computed ? null : property.key.name;
  }
  if (property.key.type === 'Literal' && typeof property.key.value === 'string') {
    return property.key.value;
  }
  return null;
}

function isOrganizationKey(name: string): boolean {
  return (
    name === 'organizationId' ||
    name === 'kilocodeOrganizationId' ||
    name.endsWith('OrganizationId') ||
    name.endsWith('organization_id')
  );
}

function isZodRoot(expression: Expression): boolean {
  const target = unwrap(expression);
  return target.type === 'Identifier' && (target.name === 'z' || target.name === 'zod');
}

function referencesCanonicalSchema(expression: Expression): boolean {
  const target = unwrap(expression);
  if (target.type === 'Identifier') {
    return CANONICAL_SCHEMA_IDENTIFIERS.has(target.name);
  }
  if (target.type === 'MemberExpression') {
    const property = memberPropertyName(target);
    if (property !== null && CANONICAL_SCHEMA_IDENTIFIERS.has(property)) {
      return true;
    }
    return referencesCanonicalSchema(target.object as Expression);
  }
  return false;
}

function isZodStringCall(expression: Expression): boolean {
  const target = unwrap(expression);
  if (target.type !== 'CallExpression') {
    return false;
  }
  const callee = unwrap(target.callee);
  if (callee.type !== 'MemberExpression' || memberPropertyName(callee) !== 'string') {
    return false;
  }
  return isZodRoot(callee.object as Expression);
}

function isUuidCalleeObject(expression: Expression): boolean {
  const target = unwrap(expression);
  if (target.type === 'Identifier') {
    return target.name === 'z' || target.name === 'zod';
  }
  return isZodStringCall(target);
}

function isUnnormalizedUuidSchema(
  expression: Expression,
  bindings: ReadonlyMap<string, Expression>,
  seen: Set<string>
): boolean {
  const target = unwrap(expression);
  if (target.type === 'Identifier') {
    if (CANONICAL_SCHEMA_IDENTIFIERS.has(target.name)) {
      return false;
    }
    const binding = bindings.get(target.name);
    if (binding === undefined || seen.has(target.name)) {
      return false;
    }
    seen.add(target.name);
    const result = isUnnormalizedUuidSchema(binding, bindings, seen);
    seen.delete(target.name);
    return result;
  }
  if (target.type === 'MemberExpression') {
    return false;
  }
  if (target.type !== 'CallExpression') {
    return false;
  }
  const callee = unwrap(target.callee);
  if (callee.type !== 'MemberExpression') {
    return false;
  }
  const method = memberPropertyName(callee);
  if (method === null) {
    return false;
  }
  if (CANONICALIZING_METHODS.has(method)) {
    return false;
  }
  if (UUID_WRAPPER_METHODS.has(method)) {
    return isUnnormalizedUuidSchema(callee.object as Expression, bindings, seen);
  }
  if (method === 'uuid') {
    return isUuidCalleeObject(callee.object as Expression);
  }
  return isUnnormalizedUuidSchema(callee.object as Expression, bindings, seen);
}

function inspectShape(
  shape: ESTree.ObjectExpression,
  bindings: ReadonlyMap<string, Expression>,
  violations: ESTree.Node[],
  seenViolations: Set<ESTree.Node>
): void {
  for (const element of shape.properties) {
    if (element.type !== 'Property') {
      continue;
    }
    const name = propertyKeyName(element);
    const value = element.value;
    if (
      value.type === 'AssignmentPattern' ||
      value.type === 'ArrayPattern' ||
      value.type === 'ObjectPattern' ||
      value.type === 'RestElement'
    ) {
      continue;
    }
    const valueExpression = value as Expression;
    if (name !== null && isOrganizationKey(name)) {
      if (isUnnormalizedUuidSchema(valueExpression, bindings, new Set())) {
        if (!seenViolations.has(valueExpression)) {
          seenViolations.add(valueExpression);
          violations.push(valueExpression);
        }
      }
      continue;
    }
    inspectSchemaExpression(valueExpression, bindings, violations, seenViolations, new Set());
  }
}

function inspectSchemaExpression(
  expression: Expression,
  bindings: ReadonlyMap<string, Expression>,
  violations: ESTree.Node[],
  seenViolations: Set<ESTree.Node>,
  seenBindings: Set<string>
): void {
  const target = unwrap(expression);
  if (target.type === 'Identifier') {
    if (referencesCanonicalSchema(target)) {
      return;
    }
    const binding = bindings.get(target.name);
    if (binding === undefined || seenBindings.has(target.name)) {
      return;
    }
    seenBindings.add(target.name);
    inspectSchemaExpression(binding, bindings, violations, seenViolations, seenBindings);
    seenBindings.delete(target.name);
    return;
  }
  if (target.type === 'MemberExpression') {
    return;
  }
  if (target.type !== 'CallExpression') {
    return;
  }
  const callee = unwrap(target.callee);
  if (callee.type !== 'MemberExpression') {
    return;
  }
  const method = memberPropertyName(callee);
  if (method === null) {
    return;
  }
  const object = unwrap(callee.object as Expression);

  if (OBJECT_CONSTRUCTOR_METHODS.has(method) && isZodRoot(object)) {
    const shape = target.arguments[0];
    if (shape !== undefined && shape.type === 'ObjectExpression') {
      inspectShape(shape, bindings, violations, seenViolations);
    }
    return;
  }

  if (method === 'intersection' && isZodRoot(object)) {
    for (const argument of target.arguments) {
      if (argument.type !== 'SpreadElement') {
        inspectSchemaExpression(argument, bindings, violations, seenViolations, new Set());
      }
    }
    return;
  }

  if ((method === 'union' || method === 'discriminatedUnion') && isZodRoot(object)) {
    for (const argument of target.arguments) {
      if (argument.type === 'SpreadElement') {
        continue;
      }
      if (argument.type === 'ArrayExpression') {
        for (const element of argument.elements) {
          if (element !== null && element.type !== 'SpreadElement') {
            inspectSchemaExpression(element, bindings, violations, seenViolations, new Set());
          }
        }
      } else {
        inspectSchemaExpression(argument, bindings, violations, seenViolations, new Set());
      }
    }
    return;
  }

  if (method === 'array' && isZodRoot(object)) {
    const argument = target.arguments[0];
    if (argument !== undefined && argument.type !== 'SpreadElement') {
      inspectSchemaExpression(argument, bindings, violations, seenViolations, new Set());
    }
    return;
  }

  if (method === 'extend' || method === 'safeExtend') {
    inspectSchemaExpression(
      callee.object as Expression,
      bindings,
      violations,
      seenViolations,
      new Set()
    );
    const shape = target.arguments[0];
    if (shape !== undefined && shape.type === 'ObjectExpression') {
      inspectShape(shape, bindings, violations, seenViolations);
    }
    return;
  }

  if (method === 'and' || method === 'merge') {
    inspectSchemaExpression(
      callee.object as Expression,
      bindings,
      violations,
      seenViolations,
      new Set()
    );
    const argument = target.arguments[0];
    if (argument !== undefined && argument.type !== 'SpreadElement') {
      if (argument.type === 'ObjectExpression') {
        inspectShape(argument, bindings, violations, seenViolations);
      } else {
        inspectSchemaExpression(argument, bindings, violations, seenViolations, new Set());
      }
    }
    return;
  }

  if (SCHEMA_MODIFIER_METHODS.has(method) && !isZodRoot(object)) {
    inspectSchemaExpression(
      callee.object as Expression,
      bindings,
      violations,
      seenViolations,
      new Set()
    );
  }
}

function normalizeRepositoryPath(filename: string): string {
  const normalized = filename.replace(/\\/gu, '/');
  const marker = '/apps/web/src/routers/';
  const index = normalized.lastIndexOf(marker);
  if (index >= 0) {
    return normalized.slice(index + 1);
  }
  const relative = normalized.startsWith('apps/web/src/routers/')
    ? normalized
    : `apps/web/src/routers/${normalized}`;
  return relative;
}

function baselineLimit(filename: string): number {
  const normalized = filename.replace(/\\/gu, '/');
  if (!normalized.includes('apps/web/src/routers/')) {
    return 0;
  }
  return baseline[normalizeRepositoryPath(filename)] ?? 0;
}

/**
 * Require organization UUID input schemas in tRPC routers to canonicalize to
 * lowercase before values reach handlers. Pre-existing violations are ratcheted
 * per file through baseline.json: only occurrences beyond a file's recorded
 * count are reported.
 */
export const requireLowercaseOrganizationUuidRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow raw z.uuid() / z.string().uuid() organizationId schemas at tRPC input boundaries; canonicalize to lowercase with .toLowerCase(), .transform(), .overwrite(), .pipe(), or the shared OrganizationIdInputSchema helpers.',
    },
    messages: {
      unnormalizedOrganizationId:
        'Organization UUID inputs must be canonicalized to lowercase with .toLowerCase(), .transform(), .overwrite(), .pipe(), or a shared OrganizationIdInputSchema helper.',
    },
  },
  createOnce(context) {
    return {
      Program(program) {
        const bindings = new Map<string, Expression>();
        walk(program, node => {
          if (
            node.type === 'VariableDeclarator' &&
            node.id.type === 'Identifier' &&
            node.init !== null &&
            node.init !== undefined
          ) {
            bindings.set(node.id.name, unwrap(node.init));
          }
        });

        const violations: ESTree.Node[] = [];
        const seenViolations = new Set<ESTree.Node>();
        walk(program, node => {
          if (node.type !== 'CallExpression') {
            return;
          }
          const callee = unwrap(node.callee);
          if (callee.type !== 'MemberExpression' || memberPropertyName(callee) !== 'input') {
            return;
          }
          const argument = node.arguments[0];
          if (argument === undefined || argument.type === 'SpreadElement') {
            return;
          }
          inspectSchemaExpression(argument, bindings, violations, seenViolations, new Set());
        });

        const limit = baselineLimit(context.filename);
        for (let index = limit; index < violations.length; index += 1) {
          const node = violations[index];
          if (node !== undefined) {
            context.report({ node, messageId: 'unnormalizedOrganizationId' });
          }
        }
      },
    };
  },
});
