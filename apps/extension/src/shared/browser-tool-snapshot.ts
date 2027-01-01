/* eslint-disable max-lines -- The aria snapshot substrate: CDP Accessibility decoding, ref allocation, box lookup and the injected DOM fallback are one cohesive unit. */
import { z } from 'zod';
import { ambiguousSelectorError } from './browser-agent-checks';
import { TAB_NOT_INSPECTABLE_ERROR } from './tab-debugger';
import type { BrowserToolRefEntry, BrowserToolSession } from './browser-tool-session';

/**
 * The subset of `BrowserToolSession` the read-only tools drive. Narrowing the
 * dependency keeps this module testable with a fake session and independent of
 * the session's other backends.
 */
export type BrowserToolPageSession = Pick<
  BrowserToolSession,
  | 'attach'
  | 'captureViewportImage'
  | 'consoleMessages'
  | 'isolatedProbe'
  | 'networkRequestsSinceLoad'
  | 'probeWorlds'
  | 'registerRefs'
  | 'resolveTarget'
  | 'send'
>;

/** Lines of aria snapshot text one result returns. The cap keeps one page from flooding the model's context. */
export const MAX_BROWSER_TOOL_SNAPSHOT_LINES = 2000;
/** Characters of a single browser tool result. Shared with the read-action formatters. */
export const MAX_BROWSER_TOOL_RESULT_LENGTH = 60_000;
/** Characters kept per aria name; a pathological attribute cannot dominate a line. */
export const MAX_BROWSER_TOOL_NAME_LENGTH = 300;
/** How many aria snapshot lines `browser_find` shows after a match. */
export const MAX_BROWSER_TOOL_FIND_CONTEXT_LINES = 3;
/** Lines `browser_find` walks: far past one snapshot's printed lines, still a stop for a pathologically large or deep tree. */
export const MAX_BROWSER_TOOL_FIND_LINES = 50_000;

/**
 * An extension page has no workspace root, so a Playwright `filename` argument
 * cannot be honoured. The result is returned inline instead; this note says so
 * in one line.
 */
export const describeUnsupportedFilename = (filename: string): string =>
  `The extension has no workspace root, so "${filename}" could not be written; the result is returned inline instead.`;

/**
 * Chrome refuses the debugger on browser-internal targets with its own
 * wording, and the extension's own inspectability check reports the same
 * condition with a sentinel; a tab that is gone also has no debugger target.
 * Any of these means the tool cannot read the page.
 */
const NON_INSPECTABLE_ERROR_FRAGMENTS: readonly string[] = [
  TAB_NOT_INSPECTABLE_ERROR,
  'No tab with id',
  'Cannot access a chrome:// URL',
  'Cannot access a chrome-extension:// URL',
  'Cannot access contents of the page',
];

const NOT_INSPECTABLE_HINT =
  'The current tab cannot be inspected: browser-internal pages such as chrome:// and the extension\u2019s own pages have no debugger target. Switch to a normal web page and try again.';

/**
 * Translate an uninspectable/gone tab into an actionable message; every other
 * failure keeps its own text so a protocol error is not disguised as a
 * page-access problem.
 */
export const toBrowserToolErrorMessage = (message: string): string =>
  NON_INSPECTABLE_ERROR_FRAGMENTS.some(fragment => message.includes(fragment))
    ? NOT_INSPECTABLE_HINT
    : message;

/** Turn a caught value into the message a tool result carries. */
export const caughtMessage = (caught: Error | string): string =>
  toBrowserToolErrorMessage(caught instanceof Error ? caught.message : caught);

/** Bounds a result so a chatty page cannot return an unbounded payload. */
export const boundBrowserToolText = (text: string): string =>
  text.length > MAX_BROWSER_TOOL_RESULT_LENGTH
    ? `${text.slice(0, MAX_BROWSER_TOOL_RESULT_LENGTH)}\n... (result truncated at ${String(MAX_BROWSER_TOOL_RESULT_LENGTH)} characters)`
    : text;

interface BrowserAriaAxValue {
  type?: string | undefined;
  value?: string | number | boolean | undefined;
}

interface BrowserAriaNodeProperty {
  name: string;
  value?: BrowserAriaAxValue | undefined;
}

/**
 * The raw `Accessibility.getFullAXTree` node shape this module reads. CDP adds
 * many more fields; only the fields the snapshot needs are declared, and the
 * response is decoded structurally at the boundary without eagerly cloning the
 * whole tree through zod.
 */
export interface BrowserAriaNode {
  backendDOMNodeId?: number | undefined;
  childIds?: string[] | undefined;
  ignored?: boolean | undefined;
  name?: BrowserAriaAxValue | undefined;
  nodeId: string;
  properties?: BrowserAriaNodeProperty[] | undefined;
  role?: BrowserAriaAxValue | undefined;
}

const isLooseObject = (value: unknown): value is Record<string, unknown> =>
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- structural validation at the CDP boundary avoids allocating a full-tree zod parse.
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isStringValue = (value: unknown): value is string =>
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- structural validation at the CDP boundary avoids allocating a schema parse per field.
  typeof value === 'string';
const isNumberValue = (value: unknown): value is number =>
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- structural validation at the CDP boundary avoids allocating a schema parse per field.
  typeof value === 'number' && !Number.isNaN(value);
const isBooleanValue = (value: unknown): value is boolean =>
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- structural validation at the CDP boundary avoids allocating a schema parse per field.
  typeof value === 'boolean';

const isBrowserAriaAxValue = (value: unknown): value is BrowserAriaAxValue => {
  if (!isLooseObject(value)) {
    return false;
  }

  const { type, value: scalar } = value;

  return (
    (type === undefined || isStringValue(type)) &&
    (scalar === undefined ||
      isStringValue(scalar) ||
      isNumberValue(scalar) ||
      isBooleanValue(scalar))
  );
};

const isBrowserAriaNodeProperty = (value: unknown): value is BrowserAriaNodeProperty => {
  if (!isLooseObject(value)) {
    return false;
  }

  const { name, value: propertyValue } = value;

  return (
    isStringValue(name) && (propertyValue === undefined || isBrowserAriaAxValue(propertyValue))
  );
};

const isOptionalStringArray = (value: unknown): value is string[] | undefined =>
  value === undefined || (Array.isArray(value) && value.every(item => isStringValue(item)));

const isOptionalPropertyArray = (value: unknown): value is BrowserAriaNodeProperty[] | undefined =>
  value === undefined ||
  (Array.isArray(value) && value.every(item => isBrowserAriaNodeProperty(item)));

const isBrowserAriaNode = (value: unknown): value is BrowserAriaNode => {
  if (!isLooseObject(value)) {
    return false;
  }

  const { backendDOMNodeId, childIds, ignored, name, nodeId, properties, role } = value;

  return (
    isStringValue(nodeId) &&
    (backendDOMNodeId === undefined || isNumberValue(backendDOMNodeId)) &&
    (ignored === undefined || isBooleanValue(ignored)) &&
    (name === undefined || isBrowserAriaAxValue(name)) &&
    (role === undefined || isBrowserAriaAxValue(role)) &&
    isOptionalStringArray(childIds) &&
    isOptionalPropertyArray(properties)
  );
};

const isFullAxTreeResult = (
  value: unknown
): value is { readonly nodes?: readonly BrowserAriaNode[] | undefined } => {
  if (!isLooseObject(value)) {
    return false;
  }

  const { nodes } = value;

  return (
    nodes === undefined || (Array.isArray(nodes) && nodes.every(node => isBrowserAriaNode(node)))
  );
};

const decodeFullAxTreeNodes = (value: unknown): readonly BrowserAriaNode[] | undefined => {
  if (!isFullAxTreeResult(value)) {
    return undefined;
  }

  return value.nodes ?? [];
};

const domDescribeNodeResultSchema = z.object({
  node: z.object({ backendDOMNodeId: z.number().optional() }).optional(),
});
const domBoxModelResultSchema = z.object({
  model: z
    .object({
      content: z.array(z.number()).optional(),
      height: z.number().optional(),
      width: z.number().optional(),
    })
    .optional(),
});
const runtimeEvaluateResultSchema = z.object({
  result: z.object({ value: z.unknown().optional() }).optional(),
});
/** Hoisted so a result value is decoded without building a schema inside the read path. */
const runtimeValueStringSchema = z.string();
const runtimeValueBooleanSchema = z.boolean();
const domSnapshotEnvelopeSchema = z.object({
  lines: z.array(
    z.object({
      attributes: z.string().optional(),
      box: z.string().optional(),
      depth: z.number(),
      name: z.string(),
      ref: z.string().optional(),
      role: z.string(),
      textLeaf: z.boolean().optional(),
    })
  ),
  refs: z.array(
    z.object({
      backendNodeId: z.number().optional(),
      ref: z.string(),
      selector: z.string().optional(),
    })
  ),
  truncated: z.boolean().optional(),
});

/** One rendered `- role "name" [ref=eN]` line, or a `- text: ...` leaf. */
export interface BrowserAriaSnapshotLine {
  readonly attributes?: string;
  readonly box?: string;
  readonly depth: number;
  readonly name: string;
  readonly ref?: string;
  readonly role: string;
  readonly textLeaf?: boolean;
}

export interface BrowserAriaSnapshot {
  readonly lines: readonly BrowserAriaSnapshotLine[];
  readonly refs: readonly BrowserToolRefEntry[];
  readonly truncated: boolean;
}

export interface BrowserSnapshotArguments {
  readonly boxes?: boolean | undefined;
  readonly depth?: number | undefined;
  readonly filename?: string | undefined;
  readonly target?: string | undefined;
}

/** A capture's own options: the tool's arguments plus how many lines the tree walk renders. */
export interface BrowserSnapshotCaptureOptions extends BrowserSnapshotArguments {
  /** Lines rendered before the walk stops; defaults to `MAX_BROWSER_TOOL_SNAPSHOT_LINES`. */
  readonly maxLines?: number | undefined;
}

export interface BrowserAriaSnapshotCapture {
  readonly lines: readonly BrowserAriaSnapshotLine[];
  readonly refs: readonly BrowserToolRefEntry[];
  readonly text: string;
  readonly truncated: boolean;
  /** Says that `lines` miss text nobody could check; `text` carries it already. */
  readonly uncheckedTextNote?: string;
}

/**
 * Interactive roles carry `[ref=eN]`, matching the scripting backend's
 * `__buildAria` so both backends present one snapshot format.
 */
const INTERACTIVE_ROLES: ReadonlySet<string> = new Set([
  'button',
  'checkbox',
  'combobox',
  'link',
  'listbox',
  'menuitem',
  'option',
  'radio',
  'searchbox',
  'slider',
  'spinbutton',
  'switch',
  'tab',
  'textbox',
  'treeitem',
]);

const TEXT_ROLES: ReadonlySet<string> = new Set([
  'InlineTextBox',
  'LineBreak',
  'StaticText',
  'text',
]);

const collapseWhitespace = (value: string): string => value.replaceAll(/\s+/gu, ' ').trim();

/**
 * Matches the JavaScript `\s`/trim whitespace set (U+0009-U+000D, U+0020,
 * U+00A0, U+1680, U+2000-U+200A, U+2028, U+2029, U+202F, U+205F, U+3000,
 * U+FEFF) without compiling a regex per character.
 */
const isRegexWhitespace = (codePoint: number | undefined): boolean =>
  codePoint !== undefined &&
  ((codePoint >= 9 && codePoint <= 13) ||
    codePoint === 32 ||
    codePoint === 160 ||
    codePoint === 5760 ||
    (codePoint >= 8192 && codePoint <= 8202) ||
    codePoint === 8232 ||
    codePoint === 8233 ||
    codePoint === 8239 ||
    codePoint === 8287 ||
    codePoint === 12_288 ||
    codePoint === 65_279);

/**
 * Equivalent to `collapseWhitespace(value).slice(0, MAX_BROWSER_TOOL_NAME_LENGTH)`
 * but stops as soon as the output reaches the limit, bounding allocation and
 * output instead of regex-scanning the discarded suffix. A whitespace run
 * encountered before the limit is still scanned to its end to tell an internal
 * separator from trailing whitespace that `trim()` would drop, so time remains
 * O(n) for whitespace-heavy names.
 */
const normalizeAriaName = (value: string): string => {
  const limit = MAX_BROWSER_TOOL_NAME_LENGTH;
  const { length } = value;
  let result = '';
  let index = 0;

  while (index < length && isRegexWhitespace(value.codePointAt(index))) {
    index += 1;
  }

  while (index < length && result.length < limit) {
    if (isRegexWhitespace(value.codePointAt(index))) {
      let next = index + 1;

      while (next < length && isRegexWhitespace(value.codePointAt(next))) {
        next += 1;
      }

      if (next >= length) {
        // A trailing whitespace run is trimmed away, matching `collapseWhitespace(...).trim()`.
        break;
      }

      result += ' ';
      index = next;
    } else {
      const start = index;
      const maxEnd = Math.min(length, start + (limit - result.length));

      while (index < maxEnd && !isRegexWhitespace(value.codePointAt(index))) {
        index += 1;
      }

      result += value.slice(start, index);
    }
  }

  return result;
};

/** `[ref=eN]` targets are encoded from the backend node id, so a ref survives every snapshot of the same document. */
export const toAriaRef = (backendNodeId: number): string => `e${String(backendNodeId)}`;

const axValueText = (value: BrowserAriaAxValue | undefined): string =>
  value?.value === undefined ? '' : String(value.value);

type AxScalarValue = string | number | boolean | undefined;

const isAxLevel = (value: AxScalarValue): value is number =>
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- CDP AX `level` is numeric when present; a primitive check avoids a per-node schema parse.
  typeof value === 'number' && !Number.isNaN(value);

const isAxTruthy = (value: AxScalarValue): boolean =>
  value === true || value === 'mixed' || value === 'true';

/** CDP accessibility properties rendered the way the scripting backend renders its `[level=..]`/`[disabled]` set. */
const formatAxAttributes = (node: BrowserAriaNode): string => {
  let level: AxScalarValue = undefined;
  let disabled: AxScalarValue = undefined;
  let checked: AxScalarValue = undefined;
  let expanded: AxScalarValue = undefined;
  let pressed: AxScalarValue = undefined;
  let selected: AxScalarValue = undefined;
  let focused: AxScalarValue = undefined;

  for (const property of node.properties ?? []) {
    const value = property.value?.value;

    switch (property.name) {
      case 'level': {
        level = value;
        break;
      }
      case 'disabled': {
        disabled = value;
        break;
      }
      case 'checked': {
        checked = value;
        break;
      }
      case 'expanded': {
        expanded = value;
        break;
      }
      case 'pressed': {
        pressed = value;
        break;
      }
      case 'selected': {
        selected = value;
        break;
      }
      case 'focused': {
        focused = value;
        break;
      }
      default: {
        break;
      }
    }
  }

  let attributes = '';

  if (isAxLevel(level)) {
    attributes += `[level=${String(level)}]`;
  }

  if (isAxTruthy(disabled)) {
    attributes += '[disabled]';
  }

  if (isAxTruthy(checked)) {
    attributes += '[checked]';
  }

  if (isAxTruthy(expanded)) {
    attributes += '[expanded]';
  }

  if (isAxTruthy(pressed)) {
    attributes += '[pressed]';
  }

  if (isAxTruthy(selected)) {
    attributes += '[selected]';
  }

  if (isAxTruthy(focused)) {
    attributes += '[active]';
  }

  return attributes;
};

const renderSnapshotLine = (line: BrowserAriaSnapshotLine): string => {
  const indent = '  '.repeat(line.depth);

  if (line.textLeaf === true) {
    return `${indent}- text: ${line.name}`;
  }

  const name = line.name === '' ? '' : ` "${line.name.replaceAll('"', '')}"`;
  const ref = line.ref === undefined ? '' : ` [ref=${line.ref}]`;
  const attributes = line.attributes ?? '';
  const box = line.box === undefined ? '' : ` [${line.box}]`;

  return `${indent}- ${line.role}${name}${ref}${attributes}${box}`;
};

export const renderBrowserAriaSnapshotLine = renderSnapshotLine;

export const renderBrowserAriaSnapshot = (snapshot: BrowserAriaSnapshot): string =>
  snapshot.lines.map(line => renderSnapshotLine(line)).join('\n');

interface BrowserAriaBuildOptions {
  readonly depth?: number;
  readonly rootBackendNodeId?: number;
  /** Lines rendered before the walk stops; a snapshot prints `MAX_BROWSER_TOOL_SNAPSHOT_LINES`, a search reads `MAX_BROWSER_TOOL_FIND_LINES`. */
  readonly maxLines?: number;
}

const buildBrowserAriaSnapshotWithCheck = (
  nodes: readonly BrowserAriaNode[],
  options: BrowserAriaBuildOptions = {},
  onUnresolvedChild?: (childId: string) => void
): BrowserAriaSnapshot => {
  const byId = new Map<string, BrowserAriaNode>();

  for (const node of nodes) {
    byId.set(node.nodeId, node);
  }

  let roots: BrowserAriaNode[] = [];

  if (options.rootBackendNodeId === undefined) {
    const childIds = new Set<string>();

    for (const node of nodes) {
      for (const childId of node.childIds ?? []) {
        childIds.add(childId);
      }
    }

    roots = nodes.filter(node => !childIds.has(node.nodeId));
  } else {
    let rootNode: BrowserAriaNode | undefined = undefined;

    for (const node of nodes) {
      if (node.backendDOMNodeId === options.rootBackendNodeId) {
        rootNode = node;
        break;
      }
    }

    /**
     * A target the tree does not contain (a hidden element a `DOM.querySelector`
     * still matched) must render nothing, not the whole tree: an empty root list
     * lets the caller raise its "no node for target" error, while the fallback
     * belongs to the no-target case only.
     */
    roots = rootNode === undefined ? [] : [rootNode];
  }

  const lines: BrowserAriaSnapshotLine[] = [];
  const refs: BrowserToolRefEntry[] = [];
  let truncated = false;

  const hasKnownChild = (node: BrowserAriaNode): boolean => {
    const { childIds } = node;

    if (childIds === undefined) {
      return false;
    }

    for (const childId of childIds) {
      if (byId.has(childId)) {
        return true;
      }
    }

    return false;
  };

  const visit = (node: BrowserAriaNode, depth: number): void => {
    if (lines.length >= (options.maxLines ?? MAX_BROWSER_TOOL_SNAPSHOT_LINES)) {
      truncated = true;

      return;
    }

    const role = collapseWhitespace(axValueText(node.role));
    const name = normalizeAriaName(axValueText(node.name));
    const backendNodeId = node.backendDOMNodeId;
    const interactive = INTERACTIVE_ROLES.has(role);
    const ref = interactive && backendNodeId !== undefined ? toAriaRef(backendNodeId) : undefined;

    if (ref !== undefined && backendNodeId !== undefined) {
      refs.push({ backendNodeId, ref });
    }

    const { childIds, ignored } = node;
    const textRole = TEXT_ROLES.has(role);
    const linesBefore = lines.length;

    if (ignored !== true) {
      if (textRole) {
        if (name !== '' && !hasKnownChild(node)) {
          lines.push({ depth, name, role: '', textLeaf: true });
        }
      } else if (role !== '' && (name !== '' || interactive)) {
        lines.push({
          attributes: formatAxAttributes(node),
          depth,
          name,
          role,
          ...(ref === undefined ? {} : { ref }),
        });
      }
    }

    const childDepth = lines.length > linesBefore ? depth + 1 : depth;

    if (options.depth !== undefined && childDepth > options.depth) {
      return;
    }

    if (childIds === undefined) {
      return;
    }

    for (const childId of childIds) {
      const child = byId.get(childId);

      if (child === undefined) {
        if (onUnresolvedChild !== undefined && !truncated) {
          onUnresolvedChild(childId);
        }
      } else {
        visit(child, childDepth);
      }
    }
  };

  for (const root of roots) {
    visit(root, 0);
  }

  return { lines, refs, truncated };
};

/**
 * Render an `Accessibility.getFullAXTree` payload as a Playwright-shaped aria
 * snapshot. A node that prints no line (ignored, unnamed, or role-less) adds
 * no level: its children render at its depth, so a line nests only under the
 * printed lines above it, and `depth` counts printed levels as Playwright's
 * does. Interactive nodes get `[ref=eN]` where N is the backend node id, so a
 * ref resolves to the same element on every snapshot until navigation clears
 * the session registry.
 */
export const buildBrowserAriaSnapshot = (
  nodes: readonly BrowserAriaNode[],
  options: BrowserAriaBuildOptions = {}
): BrowserAriaSnapshot => buildBrowserAriaSnapshotWithCheck(nodes, options);

interface BoxTarget {
  readonly backendNodeId: number;
  readonly ref: string;
}

// eslint-disable-next-line max-params -- the four CDP box values stay explicit instead of allocating a rectangle wrapper per ref.
const formatBox = (left: number, top: number, width: number, height: number): string =>
  `box=${String(Math.round(left))},${String(Math.round(top))},${String(Math.round(width))},${String(Math.round(height))}`;

interface SnapshotRectangle {
  readonly height: number;
  readonly top: number;
  readonly width: number;
  readonly left: number;
}

type SnapshotRectangleInput =
  | number[]
  | {
      readonly height: number;
      readonly width: number;
      // eslint-disable-next-line id-length -- keys mirror the CDP DOM.Rect shape.
      readonly x: number;
      // eslint-disable-next-line id-length -- keys mirror the CDP DOM.Rect shape.
      readonly y: number;
    };

const isSnapshotRectangle = (value: unknown): value is SnapshotRectangleInput => {
  if (Array.isArray(value)) {
    return value.every(item => isNumberValue(item));
  }

  if (!isLooseObject(value)) {
    return false;
  }

  return (
    isNumberValue(value['height']) &&
    isNumberValue(value['width']) &&
    isNumberValue(value['x']) &&
    isNumberValue(value['y'])
  );
};

const resolveSnapshotRectangle = (
  rectangle: SnapshotRectangleInput
): SnapshotRectangle | undefined => {
  if (!Array.isArray(rectangle)) {
    return {
      height: rectangle.height,
      left: rectangle.x,
      top: rectangle.y,
      width: rectangle.width,
    };
  }

  const [left, top, width, height] = rectangle;

  return left === undefined || top === undefined || width === undefined || height === undefined
    ? undefined
    : { height, left, top, width };
};

const recordSnapshotBox = (
  backendNodeId: number,
  rectangle: unknown,
  boxesByBackend: Map<number, string>
): boolean => {
  if (!isSnapshotRectangle(rectangle)) {
    return false;
  }

  const resolved = resolveSnapshotRectangle(rectangle);

  if (resolved !== undefined) {
    boxesByBackend.set(
      backendNodeId,
      formatBox(resolved.left, resolved.top, resolved.width, resolved.height)
    );
  }

  return true;
};

interface DomSnapshotBoxes {
  readonly boxes: Map<string, string>;
  readonly fallbackTargets: readonly BoxTarget[];
}

/**
 * One `DOMSnapshot.captureSnapshot` call resolves every main-document layout
 * box instead of fanning out one `DOM.getBoxModel` round-trip per ref. Layout
 * bounds are already viewport-relative CSS pixels, matching the snapshot
 * output. Targets absent from the main document's nodes — including nodes in
 * child documents, since DOMSnapshot omits cross-origin documents — fall back
 * to `DOM.getBoxModel`, while main-document nodes without a layout box
 * (detached or hidden) stay unboxed. Returns undefined when the target does
 * not support DOMSnapshot or its main document carries no usable layout data,
 * letting the caller keep the per-ref fallback.
 */
const readDomSnapshotBoxes = async (
  session: BrowserToolPageSession,
  targets: readonly BoxTarget[]
): Promise<DomSnapshotBoxes | undefined> => {
  try {
    const raw = await session.send('DOMSnapshot.captureSnapshot', { computedStyles: [] });

    if (!isLooseObject(raw)) {
      return undefined;
    }

    const { documents } = raw;

    if (!Array.isArray(documents) || documents.length === 0) {
      return undefined;
    }

    const mainDocument: unknown = documents[0];

    if (!isLooseObject(mainDocument)) {
      return undefined;
    }

    const { layout, nodes } = mainDocument;

    if (!isLooseObject(layout) || !isLooseObject(nodes)) {
      return undefined;
    }

    const { bounds, nodeIndex } = layout;
    const backendNodeIds = nodes['backendNodeId'];

    if (!Array.isArray(bounds) || !Array.isArray(nodeIndex) || !Array.isArray(backendNodeIds)) {
      return undefined;
    }

    const targetIds = new Set(targets.map(target => target.backendNodeId));

    if (targetIds.size === 0) {
      return { boxes: new Map<string, string>(), fallbackTargets: [] };
    }

    const boxesByBackend = new Map<number, string>();
    const count = Math.min(bounds.length, nodeIndex.length);

    for (let index = 0; index < count; index += 1) {
      const node: unknown = nodeIndex[index];

      if (!isNumberValue(node)) {
        return undefined;
      }

      const backendNodeId: unknown = backendNodeIds[node];

      if (backendNodeId !== undefined && !isNumberValue(backendNodeId)) {
        return undefined;
      }

      if (
        isNumberValue(backendNodeId) &&
        targetIds.has(backendNodeId) &&
        !recordSnapshotBox(backendNodeId, bounds[index], boxesByBackend)
      ) {
        return undefined;
      }
    }

    const presentTargetIds = new Set<number>();

    for (const candidate of backendNodeIds) {
      const backendNodeId: unknown = candidate;

      if (!isNumberValue(backendNodeId)) {
        return undefined;
      }

      if (targetIds.has(backendNodeId)) {
        presentTargetIds.add(backendNodeId);
      }
    }

    const boxes = new Map<string, string>();
    const fallbackTargets: BoxTarget[] = [];

    for (const target of targets) {
      const box = boxesByBackend.get(target.backendNodeId);

      if (box !== undefined) {
        boxes.set(target.ref, box);
      } else if (!presentTargetIds.has(target.backendNodeId)) {
        fallbackTargets.push(target);
      }
    }

    return { boxes, fallbackTargets };
  } catch {
    return undefined;
  }
};

const measureBoxes = async (
  session: BrowserToolPageSession,
  targets: readonly BoxTarget[],
  boxes: Map<string, string>
): Promise<void> => {
  const measured = await Promise.all(
    targets.map(async ({ backendNodeId, ref }) => {
      try {
        const parsed = domBoxModelResultSchema.safeParse(
          await session.send('DOM.getBoxModel', { backendNodeId })
        );
        const model = parsed.success ? parsed.data.model : undefined;
        const content = model?.content;

        if (model === undefined || content === undefined || content.length < 2) {
          return null;
        }

        return [
          ref,
          formatBox(content[0] ?? 0, content[1] ?? 0, model.width ?? 0, model.height ?? 0),
        ] as const;
      } catch {
        // A node without a layout box (display:none, detached) simply has no box in the snapshot.
        return null;
      }
    })
  );

  for (const entry of measured) {
    if (entry !== null) {
      boxes.set(entry[0], entry[1]);
    }
  }
};

/**
 * `browser_snapshot` boxes are viewport-relative CSS pixels, matching
 * `Element.getBoundingClientRect`. Prefer one `DOMSnapshot.captureSnapshot`
 * round-trip; fall back to `DOM.getBoxModel` per ref when the target does not
 * support it.
 */
const readBoxes = async (
  session: BrowserToolPageSession,
  refs: readonly BrowserToolRefEntry[]
): Promise<Map<string, string>> => {
  const boxes = new Map<string, string>();
  const targets: BoxTarget[] = [];

  for (const entry of refs) {
    if (entry.backendNodeId !== undefined) {
      targets.push({ backendNodeId: entry.backendNodeId, ref: entry.ref });
    }
  }

  if (targets.length === 0) {
    return boxes;
  }

  const snapshotBoxes = await readDomSnapshotBoxes(session, targets);

  if (snapshotBoxes !== undefined) {
    if (snapshotBoxes.fallbackTargets.length > 0) {
      await measureBoxes(session, snapshotBoxes.fallbackTargets, snapshotBoxes.boxes);
    }

    return snapshotBoxes.boxes;
  }

  await measureBoxes(session, targets, boxes);

  return boxes;
};

/**
 * Build the page-injected DOM accessibility walker used when the CDP
 * Accessibility domain is unavailable. The CDP fallback asks for structured
 * lines and JSON-stringifies the result; the scripting backend asks for
 * rendered lines with iframe placeholders and ref numbering from `refStart`.
 * Visibility, roles, names, attributes, selectors and printed-ancestor depth
 * live here once so the two backends cannot drift.
 */
export const buildDomAriaSnapshotFunction = ({
  format,
  iframePlaceholders,
}: {
  readonly format: 'rendered' | 'structured';
  readonly iframePlaceholders: boolean;
}): string => {
  const iframeLine =
    format === 'rendered'
      ? "lines.push('  '.repeat(depth) + '- iframe [ref=' + frameRef + ']');"
      : "lines.push({ depth: depth, name: '', ref: frameRef, role: 'iframe' });";
  const iframeBranch = iframePlaceholders
    ? `if (element.localName === 'iframe' || element.localName === 'frame') {
      var frameRef = refFor(element);
      frames.push({ depth: depth, line: lines.length, owner: owners.indexOf(element), ref: frameRef });
      ${iframeLine}
      return;
    }
    `
    : '';
  const printedLine =
    format === 'structured'
      ? `var line = { attributes: attributes, depth: depth, name: name, role: role };
      if (box !== '') { line.box = box; }
      if (ref !== undefined) { line.ref = ref; }
      lines.push(line);`
      : `var quoted = name === '' ? '' : ' "' + name.split('"').join('') + '"';
      var refPart = ref === undefined ? '' : ' [ref=' + ref + ']';
      var boxPart = box === '' ? '' : ' [' + box + ']';
      lines.push('  '.repeat(depth) + '- ' + role + quoted + refPart + attributes + boxPart);`;
  const textLeafLine =
    format === 'structured'
      ? `lines.push({ depth: depth, name: name, role: '', textLeaf: true });`
      : `lines.push('  '.repeat(depth) + '- text: ' + name);`;
  const resultExpression =
    format === 'structured' && !iframePlaceholders
      ? 'JSON.stringify({ lines: lines, refs: refs, truncated: truncated });'
      : '{ frames: frames, lines: lines, nextRef: nextRef, refs: refs, truncated: truncated };';
  const ownersExpression = iframePlaceholders
    ? "Array.prototype.slice.call(document.querySelectorAll('iframe, frame'))"
    : '[]';

  return `function (options) {
  var maxLines = typeof options.maxLines === 'number' ? options.maxLines : null;
  var maxDepth = typeof options.depth === 'number' ? options.depth : null;
  var withBoxes = options.boxes === true;
  var rootSelector = typeof options.rootSelector === 'string' ? options.rootSelector : null;
  var maxNameLength = typeof options.maxNameLength === 'number' ? options.maxNameLength : ${String(MAX_BROWSER_TOOL_NAME_LENGTH)};
  var refStart = typeof options.refStart === 'number' ? options.refStart : 0;
  var INTERACTIVE_ROLES = ['button','checkbox','combobox','link','listbox','menuitem','option','radio','searchbox','slider','spinbutton','switch','tab','textbox','treeitem'];
  var ROLE_BY_TAG = {
    a: 'link', button: 'button', h1: 'heading', h2: 'heading', h3: 'heading', h4: 'heading',
    h5: 'heading', h6: 'heading', img: 'img', li: 'listitem', ol: 'list', option: 'option',
    p: 'paragraph', select: 'combobox', table: 'table', td: 'cell', textarea: 'textbox',
    th: 'columnheader', tr: 'row', ul: 'list'
  };
  var INPUT_ROLES = { button: 'button', checkbox: 'checkbox', radio: 'radio', range: 'slider', reset: 'button', search: 'searchbox', submit: 'button' };
  var ownRole = function (roles, key) {
    return Object.prototype.hasOwnProperty.call(roles, key) ? roles[key] : '';
  };
  var lines = [];
  var refs = [];
  var nextRef = refStart;
  var truncated = false;
  var owners = ${ownersExpression};
  var frames = [];
  var collapse = function (value) { return String(value == null ? '' : value).replace(/\\s+/gu, ' ').trim(); };
  var visible = function (element) {
    if (element.getAttribute('aria-hidden') === 'true') { return false; }
    var style = window.getComputedStyle(element);
    return style.display !== 'none' && style.visibility !== 'hidden';
  };
  var roleOf = function (element) {
    var explicit = collapse(element.getAttribute('role'));
    if (explicit !== '') { return explicit; }
    var tag = element.tagName.toLowerCase();
    if (tag === 'input') {
      var type = (element.getAttribute('type') || 'text').toLowerCase();
      return ownRole(INPUT_ROLES, type) || 'textbox';
    }
    return ownRole(ROLE_BY_TAG, tag);
  };
  var textSegments = new Map();
  var segmentOf = function (node) {
    var cached = textSegments.get(node);
    if (cached !== undefined) { return cached; }
    var segment;
    if (node.nodeType === 3 || node.nodeType === 4) {
      var raw = node.nodeValue || '';
      var trimmed = collapse(raw);
      segment = {
        hasText: trimmed !== '',
        hasWhitespace: raw.length > 0,
        text: trimmed.slice(0, maxNameLength),
        leading: raw.length > 0 && /\\s/u.test(raw.charAt(0)),
        trailing: raw.length > 0 && /\\s/u.test(raw.charAt(raw.length - 1))
      };
    } else {
      var children = node.childNodes || [];
      var hasText = false;
      var hasWhitespace = false;
      var text = '';
      var leading = false;
      var pendingSpace = false;
      for (var index = 0; index < children.length; index++) {
        var child = segmentOf(children[index]);
        if (child.hasWhitespace) { hasWhitespace = true; }
        if (!child.hasText) {
          if (child.hasWhitespace) { pendingSpace = true; }
          continue;
        }
        if (!hasText) {
          if (pendingSpace || child.leading) { leading = true; }
          if (text.length < maxNameLength) { text += child.text.slice(0, maxNameLength - text.length); }
          hasText = true;
        } else {
          if (pendingSpace || child.leading) {
            if (text.length < maxNameLength) { text += ' '; }
          }
          if (text.length < maxNameLength) { text += child.text.slice(0, maxNameLength - text.length); }
        }
        pendingSpace = child.trailing;
      }
      segment = {
        hasText: hasText,
        hasWhitespace: hasWhitespace,
        text: text,
        leading: hasText ? leading : false,
        trailing: hasText ? pendingSpace : false
      };
    }
    textSegments.set(node, segment);
    return segment;
  };
  var textOf = function (node) { return segmentOf(node).text; };
  var labelOf = function (element) {
    var labelledBy = element.getAttribute('aria-labelledby');
    if (labelledBy !== null && labelledBy.trim() !== '') {
      var named = labelledBy.trim().split(/\\s+/u).map(function (id) { return document.getElementById(id); }).filter(function (node) { return node !== null; }).map(textOf).join(' ').trim();
      if (named !== '') { return named; }
    }
    var labels = element.labels ? Array.prototype.slice.call(element.labels) : [];
    return labels.map(function (label) {
      var copy = label.cloneNode(true);
      Array.prototype.forEach.call(copy.querySelectorAll('input, select, textarea, button'), function (control) { control.remove(); });
      return textOf(copy);
    }).filter(function (text) { return text !== ''; }).join(' ');
  };
  var accessibleNameOf = function (element) {
    var labelled = collapse(element.getAttribute('aria-label'));
    if (labelled !== '') { return labelled.slice(0, maxNameLength); }
    var fromLabel = collapse(labelOf(element));
    if (fromLabel !== '') { return fromLabel.slice(0, maxNameLength); }
    var alt = collapse(element.getAttribute('alt'));
    if (alt !== '') { return alt.slice(0, maxNameLength); }
    var tag = element.tagName.toLowerCase();
    if (tag === 'input' || tag === 'select' || tag === 'textarea') {
      var type = (element.getAttribute('type') || '').toLowerCase();
      if (tag === 'input' && (type === 'button' || type === 'submit' || type === 'reset')) { return collapse(element.value).slice(0, maxNameLength); }
      var placeholder = collapse(element.getAttribute('placeholder'));
      if (placeholder !== '') { return placeholder.slice(0, maxNameLength); }
      var title = element.getAttribute('title');
      return title === null ? '' : collapse(title).slice(0, maxNameLength);
    }
    return textOf(element).slice(0, maxNameLength);
  };
  var selectorOf = function (element) {
    var parts = [];
    var node = element;
    while (node !== null && node.nodeType === 1) {
      var tag = node.tagName.toLowerCase();
      var parent = node.parentElement;
      if (parent === null) {
        parts.unshift(tag);
        break;
      }
      var siblings = Array.prototype.filter.call(parent.children, function (child) { return child.tagName === node.tagName; });
      var position = siblings.indexOf(node) + 1;
      parts.unshift(siblings.length > 1 ? tag + ':nth-of-type(' + position + ')' : tag);
      node = parent;
    }
    return parts.join(' > ');
  };
  var attributesOf = function (element) {
    var parts = [];
    var tag = element.tagName.toLowerCase();
    var level = element.getAttribute('aria-level');
    if (level !== null && level !== '') { parts.push('[level=' + level + ']'); }
    else if (/^h[1-6]$/u.test(tag)) { parts.push('[level=' + tag.charAt(1) + ']'); }
    if (element.getAttribute('aria-disabled') === 'true' || element.disabled === true) { parts.push('[disabled]'); }
    if (element.checked === true) { parts.push('[checked]'); }
    if (element.getAttribute('aria-expanded') === 'true') { parts.push('[expanded]'); }
    if (element.getAttribute('aria-pressed') === 'true') { parts.push('[pressed]'); }
    if (element.getAttribute('aria-selected') === 'true') { parts.push('[selected]'); }
    if (document.activeElement === element) { parts.push('[active]'); }
    return parts.join('');
  };
  var refFor = function (element) {
    nextRef += 1;
    var ref = 'e' + nextRef;
    refs.push({ ref: ref, selector: selectorOf(element) });
    return ref;
  };
  var walk = function (element, depth) {
    if (maxLines !== null && lines.length >= maxLines) { truncated = true; return; }
    if (maxDepth !== null && depth > maxDepth) { return; }
    if (!visible(element)) { return; }
    ${iframeBranch}var role = roleOf(element);
    var name = '';
    var children = element.children;
    var linesBefore = lines.length;
    if (role !== '') {
      name = accessibleNameOf(element);
      var interactive = INTERACTIVE_ROLES.indexOf(role) !== -1;
      if (name !== '' || interactive) {
        var ref = interactive ? refFor(element) : undefined;
        var attributes = attributesOf(element);
        var box = '';
        if (withBoxes) {
          var rect = element.getBoundingClientRect();
          box = 'box=' + Math.round(rect.left) + ',' + Math.round(rect.top) + ',' + Math.round(rect.width) + ',' + Math.round(rect.height);
        }
        ${printedLine}
      }
    } else if (children.length === 0) {
      name = accessibleNameOf(element);
      if (name !== '') {
        ${textLeafLine}
      }
    }
    var childDepth = lines.length > linesBefore ? depth + 1 : depth;
    for (var index = 0; index < children.length; index++) { walk(children[index], childDepth); }
  };
  var root = options.root || (rootSelector === null ? (document.body || document.documentElement) : document.querySelector(rootSelector));
  if (root) { walk(root, 0); }
  return ${resultExpression}
}`;
};

const DOM_ARIA_SNAPSHOT_FUNCTION = buildDomAriaSnapshotFunction({
  format: 'structured',
  iframePlaceholders: false,
});

const buildDomSnapshotExpression = (options: {
  readonly boxes?: boolean;
  readonly depth?: number;
  readonly maxLines: number;
  readonly maxNameLength: number;
  readonly rootSelector?: string;
}): string => `(${DOM_ARIA_SNAPSHOT_FUNCTION})(${JSON.stringify(options)})`;

const readRuntimeEvaluateValue = async (
  session: BrowserToolPageSession,
  expression: string
): Promise<z.infer<typeof runtimeEvaluateResultSchema>['result']> => {
  const parsed = runtimeEvaluateResultSchema.safeParse(
    await session.send('Runtime.evaluate', { awaitPromise: true, expression, returnByValue: true })
  );

  return parsed.success ? parsed.data.result : undefined;
};

const captureDomAriaSnapshot = async (
  session: BrowserToolPageSession,
  options: {
    readonly boxes?: boolean;
    readonly depth?: number;
    readonly maxLines?: number;
    readonly rootSelector?: string;
  }
): Promise<BrowserAriaSnapshot> => {
  const result = await readRuntimeEvaluateValue(
    session,
    buildDomSnapshotExpression({
      maxLines: options.maxLines ?? MAX_BROWSER_TOOL_SNAPSHOT_LINES,
      maxNameLength: MAX_BROWSER_TOOL_NAME_LENGTH,
      ...(options.boxes === undefined ? {} : { boxes: options.boxes }),
      ...(options.depth === undefined ? {} : { depth: options.depth }),
      ...(options.rootSelector === undefined ? {} : { rootSelector: options.rootSelector }),
    })
  );
  const asString = runtimeValueStringSchema.safeParse(result?.value);

  if (!asString.success) {
    throw new Error('The page did not return a DOM snapshot.');
  }

  const parsed = domSnapshotEnvelopeSchema.safeParse(JSON.parse(asString.data));

  if (!parsed.success) {
    throw new Error('The page returned a malformed DOM snapshot.');
  }

  const lines: BrowserAriaSnapshotLine[] = parsed.data.lines.map(line => ({
    depth: line.depth,
    name: line.name,
    role: line.role,
    ...(line.attributes === undefined ? {} : { attributes: line.attributes }),
    ...(line.box === undefined ? {} : { box: line.box }),
    ...(line.ref === undefined ? {} : { ref: line.ref }),
    ...(line.textLeaf === undefined ? {} : { textLeaf: line.textLeaf }),
  }));
  const refs: BrowserToolRefEntry[] = parsed.data.refs.map(ref => ({
    ref: ref.ref,
    ...(ref.backendNodeId === undefined ? {} : { backendNodeId: ref.backendNodeId }),
    ...(ref.selector === undefined ? {} : { selector: ref.selector }),
  }));

  return { lines, refs, truncated: parsed.data.truncated === true };
};

interface ResolvedSnapshotTarget {
  readonly backendNodeId: number;
  readonly selector?: string;
}

/** Resolves a target once for both the accessibility tree and the DOM fallback. */
const resolveSnapshotTarget = async (
  session: BrowserToolPageSession,
  target: string
): Promise<ResolvedSnapshotTarget> => {
  const resolved = await session.resolveTarget(target);

  if (resolved?.kind === 'ambiguous') {
    throw new Error(ambiguousSelectorError(resolved.matches));
  }

  if (resolved === undefined) {
    throw new Error(
      `No element matched target "${target}". Take a fresh snapshot and use a ref or selector from it.`
    );
  }

  if (resolved.kind === 'ref') {
    return { backendNodeId: resolved.backendNodeId };
  }

  const parsed = domDescribeNodeResultSchema.safeParse(
    await session.send('DOM.describeNode', { nodeId: resolved.nodeId })
  );
  const backendNodeId = parsed.success ? parsed.data.node?.backendDOMNodeId : undefined;

  if (backendNodeId === undefined) {
    throw new Error(
      `The element for target "${target}" is no longer in the page. Take a fresh snapshot.`
    );
  }

  return { backendNodeId, selector: resolved.selector };
};

/** Resolves a snapshot target to its CDP backend node id (a ref already carries it). */
export const resolveTargetBackendNodeId = async (
  session: BrowserToolPageSession,
  target: string
): Promise<number> => {
  const resolved = await resolveSnapshotTarget(session, target);

  return resolved.backendNodeId;
};

/**
 * The `Accessibility.getFullAXTree` path. Returns undefined when the protocol
 * does not expose the Accessibility domain (older targets), so the caller can
 * fall back to the injected DOM walker. A target that has no node in the tree
 * is a real error, not a fallback.
 */
const captureAxTreeSnapshot = async (
  session: BrowserToolPageSession,
  options: BrowserSnapshotCaptureOptions,
  rootBackendNodeId: number | undefined
): Promise<BrowserAriaSnapshot | undefined> => {
  try {
    const treeOptions = {
      ...(options.depth === undefined ? {} : { depth: options.depth }),
      ...(rootBackendNodeId === undefined ? {} : { rootBackendNodeId }),
      ...(options.maxLines === undefined ? {} : { maxLines: options.maxLines }),
    };
    let initial: BrowserAriaSnapshot | undefined = undefined;

    if (rootBackendNodeId !== undefined) {
      let partialNodes: readonly BrowserAriaNode[] | undefined = undefined;

      try {
        partialNodes = decodeFullAxTreeNodes(
          await session.send('Accessibility.getPartialAXTree', {
            backendNodeId: rootBackendNodeId,
            fetchRelatives: true,
          })
        );
      } catch {
        partialNodes = undefined;
      }

      if (
        partialNodes !== undefined &&
        partialNodes.some(node => node.backendDOMNodeId === rootBackendNodeId)
      ) {
        let incomplete = false;
        const partialInitial = buildBrowserAriaSnapshotWithCheck(partialNodes, treeOptions, () => {
          incomplete = true;
        });

        if (!incomplete) {
          initial = partialInitial;
        }
      }
    }

    if (initial === undefined) {
      const nodes = decodeFullAxTreeNodes(await session.send('Accessibility.getFullAXTree'));

      if (nodes === undefined || nodes.length === 0) {
        return undefined;
      }

      initial = buildBrowserAriaSnapshotWithCheck(nodes, treeOptions);
    }

    if (rootBackendNodeId !== undefined && initial.lines.length === 0) {
      throw new Error(
        `The accessibility tree has no node for target "${String(options.target)}". Take a fresh snapshot.`
      );
    }

    if (options.boxes !== true) {
      return initial;
    }

    const boxes = await readBoxes(session, initial.refs);
    const lines = [...initial.lines];

    for (const [index, line] of lines.entries()) {
      const box = line.ref === undefined ? undefined : boxes.get(line.ref);

      if (box !== undefined) {
        lines[index] = { ...line, box };
      }
    }

    return { ...initial, lines };
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('The accessibility tree has no node')) {
      throw error;
    }
    // The protocol may not expose the Accessibility domain (older targets); fall through to the injected DOM walker.
    return undefined;
  }
};

/**
 * Build the current aria snapshot, register every emitted ref so the
 * click/type/hover/drag/select_option/evaluate tools resolve the same target,
 * and return the snapshot text. Uses `Accessibility.getFullAXTree` and falls
 * back to the injected DOM walker when CDP accessibility is unavailable.
 */
export const captureBrowserAriaSnapshot = async (
  session: BrowserToolPageSession,
  options: BrowserSnapshotCaptureOptions,
  registration: { readonly mergeRefs?: boolean } = {}
): Promise<BrowserAriaSnapshotCapture> => {
  const target = options.target === undefined || options.target === '' ? undefined : options.target;
  const resolvedTarget =
    target === undefined ? undefined : await resolveSnapshotTarget(session, target);
  const snapshot = await captureAxTreeSnapshot(session, options, resolvedTarget?.backendNodeId);

  let resolvedSnapshot = snapshot;

  if (resolvedSnapshot === undefined) {
    const rootSelector = target === undefined ? undefined : resolvedTarget?.selector;

    if (target !== undefined && rootSelector === undefined) {
      throw new Error(
        `Target "${target}" cannot be resolved without accessibility support. Take a fresh snapshot or pass a CSS selector.`
      );
    }

    resolvedSnapshot = await captureDomAriaSnapshot(session, {
      ...(options.boxes === undefined ? {} : { boxes: options.boxes }),
      ...(options.depth === undefined ? {} : { depth: options.depth }),
      ...(options.maxLines === undefined ? {} : { maxLines: options.maxLines }),
      ...(rootSelector === undefined ? {} : { rootSelector }),
    });
  }

  const targeted = target !== undefined;
  session.registerRefs(resolvedSnapshot.refs, {
    merge: targeted || registration.mergeRefs === true,
  });

  const body =
    resolvedSnapshot.lines.length === 0
      ? '(no accessibility nodes)'
      : renderBrowserAriaSnapshot(resolvedSnapshot);
  const text = resolvedSnapshot.truncated
    ? `${body}\n... (snapshot truncated at ${String(options.maxLines ?? MAX_BROWSER_TOOL_SNAPSHOT_LINES)} lines)`
    : body;

  return {
    lines: resolvedSnapshot.lines,
    refs: resolvedSnapshot.refs,
    text: boundBrowserToolText(text),
    truncated: resolvedSnapshot.truncated,
  };
};

/** Evaluates an expression in the page and returns its value when it is a string. */
export const readPageString = async (
  session: BrowserToolPageSession,
  expression: string
): Promise<string | undefined> => {
  const result = await readRuntimeEvaluateValue(session, expression);
  const asString = runtimeValueStringSchema.safeParse(result?.value);

  return asString.success ? asString.data : undefined;
};

/** Evaluates an expression in the page and returns its value when it is a boolean. */
export const readPageBoolean = async (
  session: BrowserToolPageSession,
  expression: string
): Promise<boolean | undefined> => {
  const result = await readRuntimeEvaluateValue(session, expression);
  const asBoolean = runtimeValueBooleanSchema.safeParse(result?.value);

  return asBoolean.success ? asBoolean.data : undefined;
};
