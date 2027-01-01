/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-chained-type-assertions -- the transform walks decoded parser AST nodes, whose shape is only known at runtime */
import { parseSync } from 'oxc-parser';
import { type Plugin } from 'vitest/config';

const TARGET_PATHS = [
  '/src/components/agents/markdown-rtl-list-items.ts',
  '/src/components/agents/markdown-fence-line.ts',
  '/src/components/agents/markdown-fences.ts',
];
const CONCAT_HELPER = '__countMarkdownWorkConcat';
const CONCAT_HOOK_KEY = 'kilo.markdownWorkConcat';
const JOIN_HELPER = '__countMarkdownWorkJoin';
const JOIN_TARGET_PATHS = ['/src/components/agents/markdown-fence-line.ts'];

const PRELUDE = `function ${CONCAT_HELPER}(left, right) {
  const hook = globalThis[Symbol.for("${CONCAT_HOOK_KEY}")];
  if (typeof hook === "function" && (typeof left === "string" || typeof right === "string")) {
    hook(String(left).length + String(right).length);
  }
  return left + right;
}
function ${JOIN_HELPER}(values, separator) {
  const joined = values.join(separator);
  const hook = globalThis[Symbol.for("${CONCAT_HOOK_KEY}")];
  if (typeof hook === "function") {
    hook(joined.length);
  }
  return joined;
}
`;

type AstNode = {
  type: string;
  start: number;
  end: number;
  operator?: string;
  computed?: boolean;
  quasis?: readonly unknown[];
  expressions?: readonly unknown[];
  left?: unknown;
  right?: unknown;
  callee?: unknown;
  object?: unknown;
  property?: unknown;
  arguments?: readonly unknown[];
  value?: { cooked?: unknown } | null;
};

type RewriteContext = { source: string; instrumentJoin: boolean; parent?: AstNode };

function isAstNode(value: unknown): value is AstNode {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.type === 'string' &&
    typeof candidate.start === 'number' &&
    typeof candidate.end === 'number'
  );
}

function propertyNode(node: AstNode, key: 'left' | 'right'): AstNode {
  const value = node[key];
  if (!isAstNode(value)) {
    throw new Error(`markdown work transform found no ${key} node on ${node.type}`);
  }
  return value;
}

function appendNodes(children: AstNode[], value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) {
      if (isAstNode(item)) {
        children.push(item);
      }
    }
  } else if (isAstNode(value)) {
    children.push(value);
  }
}

function childNodes(node: AstNode): AstNode[] {
  const children: AstNode[] = [];
  for (const [key, value] of Object.entries(node)) {
    if (key !== 'type' && key !== 'start' && key !== 'end') {
      appendNodes(children, value);
    }
  }
  return children.sort((left, right) => left.start - right.start);
}

function isSimpleTarget(node: AstNode): boolean {
  if (node.type === 'Identifier') {
    return true;
  }
  return (
    node.type === 'MemberExpression' &&
    node.computed === false &&
    isAstNode(node.object) &&
    node.object.type === 'Identifier' &&
    isAstNode(node.property)
  );
}

function templateQuasiText(quasi: unknown): string | null {
  if (!isAstNode(quasi)) {
    return null;
  }
  const value = quasi.value;
  if (typeof value !== 'object' || value === null) {
    return null;
  }
  return typeof value.cooked === 'string' ? value.cooked : null;
}

function rewriteTemplate(node: AstNode, context: RewriteContext): string | null {
  if (!Array.isArray(node.quasis) || !Array.isArray(node.expressions)) {
    return null;
  }
  const head = templateQuasiText(node.quasis[0]);
  if (head === null) {
    return null;
  }
  let result = JSON.stringify(head);
  for (let index = 0; index < node.expressions.length; index += 1) {
    const expression = node.expressions[index];
    if (!isAstNode(expression)) {
      return null;
    }
    result = `${CONCAT_HELPER}(${result}, ${rewrite(expression, { ...context, parent: node })})`;
    const tail = templateQuasiText(node.quasis[index + 1]);
    if (tail === null) {
      return null;
    }
    result = `${CONCAT_HELPER}(${result}, ${JSON.stringify(tail)})`;
  }
  return result;
}

function rewriteJoinCall(node: AstNode, context: RewriteContext): string | null {
  if (node.type !== 'CallExpression') {
    return null;
  }
  const callee = node.callee;
  if (!isAstNode(callee) || callee.type !== 'MemberExpression' || callee.computed !== false) {
    return null;
  }
  const property = callee.property;
  if (
    !isAstNode(property) ||
    property.type !== 'Identifier' ||
    context.source.slice(property.start, property.end) !== 'join'
  ) {
    return null;
  }
  const object = callee.object;
  if (!isAstNode(object)) {
    return null;
  }
  const args = node.arguments ?? [];
  if (args.length > 1) {
    return null;
  }
  const separator =
    args.length === 1 && isAstNode(args[0])
      ? rewrite(args[0], { ...context, parent: node })
      : 'undefined';
  return `${JOIN_HELPER}(${rewrite(object, { ...context, parent: node })}, ${separator})`;
}

function rewrite(node: AstNode, context: RewriteContext): string {
  const { source } = context;
  if (node.type === 'BinaryExpression' && node.operator === '+') {
    const left = propertyNode(node, 'left');
    const right = propertyNode(node, 'right');
    return `${CONCAT_HELPER}(${rewrite(left, { ...context, parent: node })}, ${rewrite(right, { ...context, parent: node })})`;
  }
  if (node.type === 'AssignmentExpression' && node.operator === '+=') {
    const left = propertyNode(node, 'left');
    if (isSimpleTarget(left)) {
      const target = source.slice(left.start, left.end);
      const right = propertyNode(node, 'right');
      return `${target} = ${CONCAT_HELPER}(${target}, ${rewrite(right, { ...context, parent: node })})`;
    }
  }
  if (context.instrumentJoin) {
    const joined = rewriteJoinCall(node, context);
    if (joined !== null) {
      return joined;
    }
  }
  if (node.type === 'TemplateLiteral') {
    if (context.parent?.type === 'TaggedTemplateExpression') {
      return source.slice(node.start, node.end);
    }
    const rewritten = rewriteTemplate(node, context);
    if (rewritten !== null) {
      return rewritten;
    }
  }

  let cursor = node.start;
  let result = '';
  for (const child of childNodes(node)) {
    if (child.start >= cursor && child.end <= node.end) {
      result += source.slice(cursor, child.start);
      result += rewrite(child, { ...context, parent: node });
      cursor = child.end;
    }
  }
  return result + source.slice(cursor, node.end);
}

/**
 * Instruments string concatenation in the RTL list rewriter and the fence
 * scanner, plus array joins in the fence line chunk joiner, for the
 * deterministic work counter. V8 builds ropes on `+` while Hermes copies both
 * operands, so a test that only observes prototype methods cannot see a
 * quadratic concatenation append; joining a chunk list copies the whole result
 * on both runtimes. The transform runs after Vite has stripped TypeScript types
 * and wraps `+`, `+=`, template literals and (in the chunk joiner) `.join` calls
 * in small runtime helpers.
 */
export function countMarkdownWorkPlugin(): Plugin {
  return {
    name: 'count-markdown-work',
    enforce: 'post',
    transform(code, id) {
      const path = id.split('?')[0] ?? id;
      if (!TARGET_PATHS.some(target => path.endsWith(target))) {
        return null;
      }
      const { program } = parseSync(path, code);
      const rewritten = rewrite(program as unknown as AstNode, {
        source: code,
        instrumentJoin: JOIN_TARGET_PATHS.some(target => path.endsWith(target)),
      });
      return { code: PRELUDE + rewritten, map: null };
    },
  };
}
