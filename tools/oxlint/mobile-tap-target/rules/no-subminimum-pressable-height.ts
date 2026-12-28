import { defineRule } from '@oxlint/plugins';
import type { ESTree } from '@oxlint/plugins';

const TOUCH_TARGET_DP = 44;
const SPACING_SCALE_DP = 3.5;
// Android lays targets out in whole physical pixels, so a declared 44pt reach
// can measure 43.81dp at density 420; require half a point of margin past the
// floor the way the shared tap-target overshoot constants do.
const ROUNDING_MARGIN_DP = 0.5;
const HEIGHT_CLASS_PATTERN = /^(?:min-)?h-(\d+(?:\.\d+)?)$/;
const ARBITRARY_HEIGHT_CLASS_PATTERN = /^(?:min-)?h-\[(\d+(?:\.\d+)?)px\]$/;

type VerticalSlop = {
  readonly top: number;
  readonly bottom: number;
};

function unwrapExpression(expression: ESTree.Expression): ESTree.Expression {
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

type TemplatePart =
  | { readonly kind: 'text'; readonly value: string }
  | { readonly kind: 'expression'; readonly expression: ESTree.Expression };

function staticStringValue(expression: ESTree.Expression): string | null {
  const target = unwrapExpression(expression);
  return target.type === 'Literal' && typeof target.value === 'string' ? target.value : null;
}

function appendTemplateText(parts: TemplatePart[], value: string): void {
  if (value.length === 0) return;
  const previous = parts[parts.length - 1];
  if (previous?.kind === 'text') {
    parts[parts.length - 1] = { kind: 'text', value: previous.value + value };
    return;
  }
  parts.push({ kind: 'text', value });
}

function collectTemplateClasses(target: ESTree.TemplateLiteral, classes: string[]): void {
  const parts: TemplatePart[] = [];
  for (let index = 0; index < target.quasis.length; index += 1) {
    const quasi = target.quasis[index];
    if (quasi !== undefined) {
      appendTemplateText(parts, quasi.value.cooked ?? quasi.value.raw);
    }
    const expression = target.expressions[index];
    if (expression === undefined) continue;
    const staticValue = staticStringValue(expression);
    // A string literal interpolation is resolved text, so `h-1${'3'}` is the
    // single class `h-13` rather than the fragment `h-1`.
    if (staticValue !== null) {
      appendTemplateText(parts, staticValue);
    } else {
      parts.push({ kind: 'expression', expression });
    }
  }
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index];
    if (part === undefined) continue;
    const previous = parts[index - 1];
    const next = parts[index + 1];
    if (part.kind === 'text') {
      const tokens = part.value.split(/\s+/u).filter(token => token.length > 0);
      // A token touching a dynamic interpolation may be only part of the
      // resolved class (for example `h-1` before `${step}` resolving to
      // `h-13`), so only tokens bounded by whitespace or the template's own
      // ends are standalone classes.
      if (previous?.kind === 'expression' && !/^\s/u.test(part.value)) tokens.shift();
      if (next?.kind === 'expression' && !/\s$/u.test(part.value)) tokens.pop();
      classes.push(...tokens);
      continue;
    }
    // A dynamic interpolation is only a standalone class when the neighbouring
    // text leaves it a whole token; `x${cond ? 'h-11' : 'h-12'}` resolves to
    // `xh-11`/`xh-12`, not the standalone height classes.
    const separatedBefore =
      previous === undefined || (previous.kind === 'text' && /\s$/u.test(previous.value));
    const separatedAfter = next === undefined || (next.kind === 'text' && /^\s/u.test(next.value));
    if (!separatedBefore || !separatedAfter) continue;
    collectStaticClasses(part.expression, classes);
  }
}

function collectStaticClasses(expression: ESTree.Expression, classes: string[]): void {
  const target = unwrapExpression(expression);
  switch (target.type) {
    case 'Literal':
      if (typeof target.value === 'string') classes.push(...target.value.split(/\s+/u));
      return;
    case 'TemplateLiteral':
      collectTemplateClasses(target, classes);
      return;
    case 'ConditionalExpression':
      collectStaticClasses(target.consequent, classes);
      collectStaticClasses(target.alternate, classes);
      return;
    case 'LogicalExpression':
      collectStaticClasses(target.left, classes);
      collectStaticClasses(target.right, classes);
      return;
    case 'CallExpression':
      for (const argument of target.arguments) {
        if (argument.type === 'SpreadElement') {
          collectStaticClasses(argument.argument, classes);
        } else {
          collectStaticClasses(argument, classes);
        }
      }
      return;
    case 'ArrayExpression':
      for (const element of target.elements) {
        if (element === null) continue;
        if (element.type === 'SpreadElement') {
          collectStaticClasses(element.argument, classes);
        } else {
          collectStaticClasses(element, classes);
        }
      }
      return;
    default:
      return;
  }
}

function collectAttributeClasses(attribute: ESTree.JSXAttribute, classes: string[]): void {
  const value = attribute.value;
  if (value === null) return;
  if (value.type === 'Literal') {
    if (typeof value.value === 'string') classes.push(...value.value.split(/\s+/u));
    return;
  }
  if (value.type === 'JSXExpressionContainer' && value.expression.type !== 'JSXEmptyExpression') {
    collectStaticClasses(value.expression, classes);
  }
}

function attributeName(attribute: ESTree.JSXAttribute): string | null {
  return attribute.name.type === 'JSXIdentifier' ? attribute.name.name : null;
}

function numericValue(expression: ESTree.Expression): number | null {
  const target = unwrapExpression(expression);
  if (target.type === 'Literal') {
    return typeof target.value === 'number' ? target.value : null;
  }
  if (target.type === 'UnaryExpression' && target.operator === '-') {
    const argument = unwrapExpression(target.argument);
    if (argument.type === 'Literal' && typeof argument.value === 'number') {
      return -argument.value;
    }
  }
  return null;
}

function propertyKeyName(property: ESTree.ObjectProperty): string | null {
  if (property.computed) return null;
  const key = property.key as ESTree.Node;
  if (key.type === 'Identifier') return key.name;
  if (key.type === 'Literal' && typeof key.value === 'string') return key.value;
  return null;
}

function verticalHitSlop(attribute: ESTree.JSXAttribute): VerticalSlop | 'unknown' {
  const value = attribute.value;
  if (value === null || value.type !== 'JSXExpressionContainer') return 'unknown';
  if (value.expression.type === 'JSXEmptyExpression') return 'unknown';
  const expression = unwrapExpression(value.expression);
  const direct = numericValue(expression);
  if (direct !== null) return { top: direct, bottom: direct };
  if (expression.type !== 'ObjectExpression') return 'unknown';
  let top = 0;
  let bottom = 0;
  for (const property of expression.properties) {
    if (property.type !== 'Property' || property.computed) return 'unknown';
    const name = propertyKeyName(property);
    if (name === null) return 'unknown';
    if (name !== 'top' && name !== 'bottom') continue;
    const propertyValue = numericValue(property.value);
    if (propertyValue === null) return 'unknown';
    if (name === 'top') {
      top = propertyValue;
    } else {
      bottom = propertyValue;
    }
  }
  return { top, bottom };
}

function heightClassDp(token: string): number | null {
  const scaleMatch = HEIGHT_CLASS_PATTERN.exec(token);
  if (scaleMatch?.[1] !== undefined) return Number(scaleMatch[1]) * SPACING_SCALE_DP;
  const pixelMatch = ARBITRARY_HEIGHT_CLASS_PATTERN.exec(token);
  if (pixelMatch?.[1] !== undefined) return Number(pixelMatch[1]);
  return null;
}

function subminimumHeightClasses(classes: readonly string[]): string[] {
  const offending = new Set<string>();
  for (const token of classes) {
    const heightDp = heightClassDp(token);
    if (heightDp !== null && heightDp < TOUCH_TARGET_DP) {
      offending.add(token);
    }
  }
  return [...offending];
}

function clearedByHitSlop(classes: readonly string[], slop: VerticalSlop): boolean {
  let frameDp = 0;
  let found = false;
  for (const token of classes) {
    const heightDp = heightClassDp(token);
    if (heightDp === null) continue;
    frameDp = found ? Math.max(frameDp, heightDp) : heightDp;
    found = true;
  }
  if (!found) return true;
  return frameDp + slop.top + slop.bottom >= TOUCH_TARGET_DP + ROUNDING_MARGIN_DP;
}

/** Reject Pressables whose static height class falls below the 44pt touch floor without hitSlop. */
export const noSubminimumPressableHeightRule = defineRule({
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow Pressables whose static NativeWind height classes resolve below the 44pt touch target without a hitSlop attribute that clears it.',
    },
    messages: {
      subminimumPressableHeight:
        'Pressable height class(es) {{classes}} resolve below the 44pt touch target. Add a hitSlop prop that clears the target or use a height class of at least 13.',
    },
  },
  createOnce(context) {
    return {
      JSXOpeningElement(node) {
        if (node.name.type !== 'JSXIdentifier' || node.name.name !== 'Pressable') return;
        const hitSlopAttribute = node.attributes.find(
          attribute => attribute.type === 'JSXAttribute' && attributeName(attribute) === 'hitSlop'
        );
        let slop: VerticalSlop | null = null;
        if (hitSlopAttribute?.type === 'JSXAttribute') {
          const resolved = verticalHitSlop(hitSlopAttribute);
          if (resolved === 'unknown') return;
          slop = resolved;
        }
        const classes: string[] = [];
        for (const attribute of node.attributes) {
          if (attribute.type === 'JSXAttribute' && attributeName(attribute) === 'className') {
            collectAttributeClasses(attribute, classes);
          }
        }
        const offending = subminimumHeightClasses(classes);
        if (offending.length === 0) return;
        if (slop !== null && clearedByHitSlop(classes, slop)) return;
        context.report({
          node,
          messageId: 'subminimumPressableHeight',
          data: { classes: offending.join(', ') },
        });
      },
    };
  },
});
