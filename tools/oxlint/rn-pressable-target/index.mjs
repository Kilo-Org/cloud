// A react-native `Pressable` whose own className sets a spacing-scale height
// below the 44pt touch minimum is too small to tap comfortably. NativeWind's
// rem is 14pt, so `min-h-11` renders 38.5pt and `h-12` renders 42pt.
const REM_DP = 3.5;
const MIN_TOUCH_TARGET_DP = 44;
const HEIGHT_SCALE_CLASS = /^(?:min-h|h)-(\d+(?:\.\d+)?)$/;

function addStaticClasses(value, classes) {
  if (typeof value !== 'string') return;
  classes.push(...value.split(/\s+/).filter(Boolean));
}

function collectStaticClasses(node, classes) {
  if (!node || typeof node !== 'object') return;
  switch (node.type) {
    case 'Literal':
      addStaticClasses(node.value, classes);
      return;
    case 'TemplateLiteral':
      for (const quasi of node.quasis) {
        addStaticClasses(quasi.value?.cooked ?? quasi.value?.raw, classes);
      }
      for (const expression of node.expressions) {
        collectStaticClasses(expression, classes);
      }
      return;
    case 'ConditionalExpression':
      collectStaticClasses(node.consequent, classes);
      collectStaticClasses(node.alternate, classes);
      return;
    case 'LogicalExpression':
      collectStaticClasses(node.left, classes);
      collectStaticClasses(node.right, classes);
      return;
    case 'CallExpression':
      if (node.callee?.type === 'Identifier' && node.callee.name === 'cn') {
        for (const argument of node.arguments) {
          collectStaticClasses(argument, classes);
        }
      }
      return;
    case 'ArrayExpression':
      for (const element of node.elements) {
        collectStaticClasses(element, classes);
      }
      return;
    case 'ParenthesizedExpression':
    case 'ChainExpression':
    case 'TSAsExpression':
    case 'TSTypeAssertion':
    case 'TSNonNullExpression':
    case 'TSSatisfiesExpression':
      collectStaticClasses(node.expression, classes);
      return;
    default:
      return;
  }
}

function classNamesFromAttribute(attribute) {
  const classes = [];
  if (attribute.value?.type === 'Literal') {
    addStaticClasses(attribute.value.value, classes);
  } else if (attribute.value?.type === 'JSXExpressionContainer') {
    collectStaticClasses(attribute.value.expression, classes);
  }
  return classes;
}

function subMinimumHeightClass(classes) {
  for (const className of classes) {
    const utility = className.slice(className.lastIndexOf(':') + 1);
    const normalized = utility.startsWith('!') ? utility.slice(1) : utility;
    const match = HEIGHT_SCALE_CLASS.exec(normalized);
    if (!match) continue;
    const step = Number(match[1]);
    if (Number.isFinite(step) && step * REM_DP < MIN_TOUCH_TARGET_DP) {
      return className;
    }
  }
  return null;
}

const rule = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Require a 44pt minimum touch height on Pressable elements that use a spacing-scale height class.',
    },
    messages: {
      subMinimumHeight:
        "This Pressable uses `{{className}}`, which renders below the 44pt touch minimum at NativeWind's 14pt rem. Use TOUCH_TARGET_CLASS (or ROW_TARGET_CLASS) or add a hitSlop prop.",
    },
  },
  create(context) {
    return {
      JSXOpeningElement(node) {
        if (node.name.type !== 'JSXIdentifier' || node.name.name !== 'Pressable') return;
        const hasHitSlop = node.attributes.some(
          attribute =>
            attribute.type === 'JSXAttribute' &&
            attribute.name.type === 'JSXIdentifier' &&
            attribute.name.name === 'hitSlop'
        );
        if (hasHitSlop) return;
        const classAttribute = node.attributes.find(
          attribute =>
            attribute.type === 'JSXAttribute' &&
            attribute.name.type === 'JSXIdentifier' &&
            attribute.name.name === 'className'
        );
        if (!classAttribute) return;
        const offending = subMinimumHeightClass(classNamesFromAttribute(classAttribute));
        if (offending !== null) {
          context.report({ node, messageId: 'subMinimumHeight', data: { className: offending } });
        }
      },
    };
  },
};

export default {
  meta: { name: 'rn-pressable-target' },
  rules: { 'min-touch-height': rule },
};
