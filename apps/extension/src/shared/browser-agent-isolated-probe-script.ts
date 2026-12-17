/**
 * The page side of the agent gate's probes on a browser without a debugger
 * protocol (Firefox), run by `scripting.executeScript` in the content-script
 * world: page script cannot shadow the DOM it reads (Firefox Xray vision), and
 * Firefox's `runtime.getFrameId` maps a frame element or a parent window to
 * the frame id the injection results carry, which is what ties an `<iframe>`
 * to the origin of the document inside it.
 *
 * The function is serialized on its own, so it reads nothing from module
 * scope; its sensitive-field rules are the ones the debugger probes in
 * `browser-agent-probes.ts` carry as page source. It answers JSON text.
 */
/** One element's viewport box, the shape the screenshot mask reads. */
interface ProbeBox {
  readonly height: number;
  readonly left: number;
  readonly top: number;
  readonly width: number;
}

/** A frame owner's content box mapped affinely into its parent viewport. */
interface ProbeContent {
  readonly a: number;
  readonly b: number;
  readonly c: number;
  readonly d: number;
  readonly e: number;
  readonly f: number;
  readonly height: number;
  readonly width: number;
}

/** A frame owner element: its outer border box, its content mapping, and the frame it hosts. */
interface ProbeOwner {
  readonly box: ProbeBox;
  readonly content: ProbeContent | null;
  readonly frameId: number | null;
}

export const runIsolatedAgentProbe = (kind: string, selector: string): string => {
  const { runtime } =
    (
      globalThis as typeof globalThis & {
        browser?: { runtime?: { getFrameId?: (target: unknown) => number } };
      }
    ).browser ?? {};
  const frameIdOf = (target: unknown): number | null => {
    try {
      const id = runtime?.getFrameId?.(target);

      return id === undefined || id < 0 ? null : id;
    } catch {
      return null;
    }
  };
  // `tagName` is upper case only for HTML documents; an XHTML page reports `iframe`, so names come from the namespace.
  const htmlNameOf = (element: Element): string =>
    element.namespaceURI === 'http://www.w3.org/1999/xhtml' ? element.localName : '';
  const kindOf = (element: Element): string | null => {
    const type = (element.getAttribute('type') ?? '').toLowerCase();

    if (htmlNameOf(element) === 'input' && type === 'password') {
      return 'password';
    }

    const tokens = (element.getAttribute('autocomplete') ?? '').toLowerCase().split(/\s+/u);

    if (tokens.includes('one-time-code')) {
      return 'one-time-code';
    }

    if (tokens.some(token => token.startsWith('cc-'))) {
      return 'payment';
    }

    const name = (element.getAttribute('name') ?? '').toLowerCase();

    return /(?:^|[-_])(?:cc|card)(?:[-_]|$)/u.test(name) || name === 'cardnumber'
      ? 'payment'
      : null;
  };
  const classify = (element: Element) => {
    const own = kindOf(element);
    const form = element.closest('form');
    const role = element.getAttribute('role') ?? '';
    const type = (element.getAttribute('type') ?? '').toLowerCase();
    const isSubmit =
      htmlNameOf(element) === 'button' ||
      (htmlNameOf(element) === 'input' && (type === 'submit' || type === 'image')) ||
      (role === 'button' && form !== null);
    const paymentFormSubmit =
      isSubmit &&
      form !== null &&
      [...form.querySelectorAll('input, select, textarea')].some(
        input => kindOf(input) === 'payment'
      );

    return { fields: own === null ? [] : [{ kind: own }], paymentFormSubmit };
  };
  const boxOf = (element: Element): ProbeBox => {
    const rect = element.getBoundingClientRect();

    return { height: rect.height, left: rect.left, top: rect.top, width: rect.width };
  };

  if (kind === 'frame') {
    // The content-script global is a sandbox over the page window, so the frame's own window is `window`.
    // oxlint-disable-next-line unicorn/prefer-global-this
    const parentFrameId = window === window.top ? null : frameIdOf(window.parent);
    // The frame each `<iframe>`/`<frame>` hosts, in the document order the page-side snapshot numbers them in.
    const owners = [...document.querySelectorAll('iframe, frame')].map(element =>
      frameIdOf(element)
    );

    return JSON.stringify({ origin: location.origin, owners, parentFrameId, url: location.href });
  }

  if (kind === 'target') {
    const matches = document.querySelectorAll(selector);
    const [element] = matches;

    return JSON.stringify(
      matches.length === 1 && element !== undefined ? { probe: classify(element) } : {}
    );
  }

  if (kind === 'hosted') {
    const matches = document.querySelectorAll(selector);
    const [element] = matches;
    const owner =
      matches.length === 1 &&
      element !== undefined &&
      ['frame', 'iframe'].includes(htmlNameOf(element));

    // A frame element belongs to this document but shows another one: a call on it needs the hosted frame's origin.
    return JSON.stringify(owner ? { frameId: frameIdOf(element) } : {});
  }

  if (kind === 'focused') {
    let element = document.activeElement;

    while (element instanceof HTMLIFrameElement) {
      let inner: Document | null = null;

      try {
        inner = element.contentDocument;
      } catch {
        inner = null;
      }

      if (inner === null) {
        return JSON.stringify({ frameId: frameIdOf(element) });
      }

      element = inner.activeElement;
    }

    return JSON.stringify(element === null ? {} : { probe: classify(element) });
  }

  if (kind === 'presence') {
    let closed = false;
    const scan = (root: Document | ShadowRoot): boolean => {
      const fields = [...root.querySelectorAll('input, textarea, select')];

      if (fields.some(field => kindOf(field) !== null)) {
        return true;
      }

      for (const element of root.querySelectorAll('*')) {
        if (element.shadowRoot !== null) {
          if (scan(element.shadowRoot)) {
            return true;
          }
        } else if (element.tagName.includes('-')) {
          closed = true;
        }
      }

      return false;
    };
    const present = scan(document);

    return JSON.stringify({ closed, present });
  }

  if (kind === 'boxes') {
    type Linear = {
      readonly a: number;
      readonly b: number;
      readonly c: number;
      readonly d: number;
    };
    const IDENTITY: Linear = { a: 1, b: 0, c: 0, d: 1 };
    const HTML_NAMESPACE = 'http://www.w3.org/1999/xhtml';
    const SVG_NAMESPACE = 'http://www.w3.org/2000/svg';
    const compose = (outer: Linear, inner: Linear): Linear => ({
      a: outer.a * inner.a + outer.c * inner.b,
      b: outer.b * inner.a + outer.d * inner.b,
      c: outer.a * inner.c + outer.c * inner.d,
      d: outer.b * inner.c + outer.d * inner.d,
    });
    const rotation = (angle: number): Linear => {
      const cos = Math.cos(angle);
      const sin = Math.sin(angle);

      return { a: cos, b: sin, c: -sin, d: cos };
    };
    const numberText = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/iu;
    const numberOf = (text: string): number | null => {
      const trimmed = text.trim();

      if (!numberText.test(trimmed)) {
        return null;
      }

      const value = Number(trimmed);

      return Number.isFinite(value) ? value : null;
    };
    const angleOf = (text: string): number | null => {
      const match = /^([+-]?(?:\d+\.?\d*|\.\d+))(deg|rad|grad|turn)$/iu.exec(text.trim());

      if (match === null) {
        return null;
      }

      const raw = match[1];
      const unit = match[2];

      if (raw === undefined || unit === undefined) {
        return null;
      }

      const value = Number(raw);

      if (!Number.isFinite(value)) {
        return null;
      }

      switch (unit.toLowerCase()) {
        case 'deg': {
          return (value * Math.PI) / 180;
        }
        case 'grad': {
          return (value * Math.PI) / 200;
        }
        case 'rad': {
          return value;
        }
        case 'turn': {
          return value * Math.PI * 2;
        }
        default: {
          return null;
        }
      }
    };
    const scaleValueOf = (text: string): number | null => {
      const trimmed = text.trim();

      if (trimmed.endsWith('%')) {
        const value = numberOf(trimmed.slice(0, -1));

        return value === null ? null : value / 100;
      }

      return numberOf(trimmed);
    };
    const linearForTransformFunction = (name: string, args: readonly string[]): Linear | null => {
      const functionName = name.toLowerCase();

      if (functionName === 'matrix') {
        if (args.length !== 6) {
          return null;
        }

        const values = args.map(numberOf);

        if (values.some(value => value === null)) {
          return null;
        }

        const [a, b, c, d] = values;

        if (
          a === null ||
          a === undefined ||
          b === null ||
          b === undefined ||
          c === null ||
          c === undefined ||
          d === null ||
          d === undefined
        ) {
          return null;
        }

        return { a, b, c, d };
      }

      if (functionName === 'matrix3d') {
        if (args.length !== 16) {
          return null;
        }

        const values = args.map(numberOf);

        if (values.some(value => value === null)) {
          return null;
        }

        const at = (index: number): number | null => values[index] ?? null;
        const m11 = at(0);
        const m12 = at(1);
        const m13 = at(2);
        const m14 = at(3);
        const m21 = at(4);
        const m22 = at(5);
        const m23 = at(6);
        const m24 = at(7);
        const m31 = at(8);
        const m32 = at(9);
        const m33 = at(10);
        const m34 = at(11);
        const m43 = at(14);
        const m44 = at(15);

        if (
          m11 === null ||
          m12 === null ||
          m13 === null ||
          m14 === null ||
          m21 === null ||
          m22 === null ||
          m23 === null ||
          m24 === null ||
          m31 === null ||
          m32 === null ||
          m33 === null ||
          m34 === null ||
          m43 === null ||
          m44 === null
        ) {
          return null;
        }

        const epsilon = 1e-6;

        if (
          Math.abs(m13) > epsilon ||
          Math.abs(m14) > epsilon ||
          Math.abs(m23) > epsilon ||
          Math.abs(m24) > epsilon ||
          Math.abs(m31) > epsilon ||
          Math.abs(m32) > epsilon ||
          Math.abs(m33 - 1) > epsilon ||
          Math.abs(m34) > epsilon ||
          Math.abs(m43) > epsilon ||
          Math.abs(m44 - 1) > epsilon
        ) {
          return null;
        }

        return { a: m11, b: m12, c: m21, d: m22 };
      }

      if (functionName === 'translate' || functionName === 'translatex') {
        return args.length >= 1 && args.length <= (functionName === 'translate' ? 2 : 1)
          ? IDENTITY
          : null;
      }

      if (functionName === 'translatey') {
        return args.length === 1 ? IDENTITY : null;
      }

      if (functionName === 'scale' || functionName === 'scalex' || functionName === 'scaley') {
        const maximum = functionName === 'scale' ? 2 : 1;

        if (args.length < 1 || args.length > maximum) {
          return null;
        }

        const values = args.map(scaleValueOf);

        if (values.some(value => value === null)) {
          return null;
        }

        const first = values[0] ?? null;

        if (first === null) {
          return null;
        }

        if (functionName === 'scalex') {
          return { a: first, b: 0, c: 0, d: 1 };
        }

        if (functionName === 'scaley') {
          return { a: 1, b: 0, c: 0, d: first };
        }

        const second = values[1] ?? first;

        return second === null ? null : { a: first, b: 0, c: 0, d: second };
      }

      if (functionName === 'rotate' || functionName === 'rotatez') {
        if (args.length !== 1) {
          return null;
        }

        const first = args[0];

        if (first === undefined) {
          return null;
        }

        const angle = angleOf(first);

        return angle === null ? null : rotation(angle);
      }

      if (functionName === 'rotate3d') {
        if (args.length !== 4) {
          return null;
        }

        const xText = args[0];
        const yText = args[1];
        const zText = args[2];
        const angleText = args[3];

        if (
          xText === undefined ||
          yText === undefined ||
          zText === undefined ||
          angleText === undefined
        ) {
          return null;
        }

        const x = numberOf(xText);
        const y = numberOf(yText);
        const z = numberOf(zText);
        const angle = angleOf(angleText);

        if (x === null || y === null || z === null || angle === null) {
          return null;
        }

        return x === 0 && y === 0 && Math.abs(z) === 1 ? rotation(angle * z) : null;
      }

      if (functionName === 'skew' || functionName === 'skewx' || functionName === 'skewy') {
        const maximum = functionName === 'skew' ? 2 : 1;

        if (args.length < 1 || args.length > maximum) {
          return null;
        }

        const values = args.map(angleOf);

        if (values.some(value => value === null)) {
          return null;
        }

        const first = values[0] ?? null;

        if (first === null) {
          return null;
        }

        if (functionName === 'skewx') {
          return { a: 1, b: 0, c: Math.tan(first), d: 1 };
        }

        if (functionName === 'skewy') {
          return { a: 1, b: Math.tan(first), c: 0, d: 1 };
        }

        const second = values[1] ?? 0;

        return second === null ? null : { a: 1, b: Math.tan(second), c: Math.tan(first), d: 1 };
      }

      // Perspective, 3D translate/scale/rotate and unknown functions cannot be mapped in 2D.
      return null;
    };
    const parseTransform = (value: string): Linear | null => {
      const text = value.trim();

      if (text === '' || text === 'none') {
        return IDENTITY;
      }

      let result = IDENTITY;
      let remaining = text;

      while (remaining.length > 0) {
        remaining = remaining.trimStart();

        if (remaining.length === 0) {
          break;
        }

        const match = /^([a-zA-Z][a-zA-Z0-9]*)\(([^()]*)\)/u.exec(remaining);

        if (match === null) {
          return null;
        }

        const name = match[1];
        const argsText = match[2];

        if (name === undefined || argsText === undefined) {
          return null;
        }

        const whole = match[0];

        if (whole === undefined) {
          return null;
        }

        remaining = remaining.slice(whole.length);
        const linear = linearForTransformFunction(
          name,
          argsText.split(',').map(arg => arg.trim())
        );

        if (linear === null) {
          return null;
        }

        result = compose(result, linear);
      }

      return result;
    };
    const parseTranslateProperty = (value: string): Linear | null => {
      const text = value.trim();

      if (text === '' || text === 'none') {
        return IDENTITY;
      }

      const tokens = text.split(/\s+/u).filter(token => token.length > 0);

      // Three components are a 3D translation, which has no exact 2D mapping.
      return tokens.length === 1 || tokens.length === 2 ? IDENTITY : null;
    };
    const parseRotateProperty = (value: string): Linear | null => {
      const text = value.trim();

      if (text === '' || text === 'none') {
        return IDENTITY;
      }

      const tokens = text.split(/\s+/u).filter(token => token.length > 0);
      let angle: number | null = null;
      const axes: string[] = [];

      for (const token of tokens) {
        const parsed = angleOf(token);

        if (parsed !== null && angle === null) {
          angle = parsed;
        } else {
          axes.push(token);
        }
      }

      if (angle === null) {
        return null;
      }

      if (axes.length === 0) {
        return rotation(angle);
      }

      if (axes.length === 1) {
        return axes[0]?.toLowerCase() === 'z' ? rotation(angle) : null;
      }

      if (axes.length !== 3) {
        return null;
      }

      const [xText, yText, zText] = axes;

      if (xText === undefined || yText === undefined || zText === undefined) {
        return null;
      }

      const x = numberOf(xText);
      const y = numberOf(yText);
      const z = numberOf(zText);

      return x === 0 && y === 0 && z !== null && z !== 0 ? rotation(angle * Math.sign(z)) : null;
    };
    const parseScaleProperty = (value: string): Linear | null => {
      const text = value.trim();

      if (text === '' || text === 'none') {
        return IDENTITY;
      }

      const tokens = text.split(/\s+/u).filter(token => token.length > 0);

      if (tokens.length < 1 || tokens.length > 2) {
        return null;
      }

      const values = tokens.map(scaleValueOf);

      if (values.some(parsed => parsed === null)) {
        return null;
      }

      const x = values[0] ?? null;

      if (x === null) {
        return null;
      }

      const y = values[1] ?? x;

      return y === null ? null : { a: x, b: 0, c: 0, d: y };
    };
    const parseZoom = (value: string): number | null => {
      const text = value.trim();

      if (text === '' || text === 'normal') {
        return 1;
      }

      if (text.endsWith('%')) {
        const parsed = numberOf(text.slice(0, -1));

        return parsed === null ? null : parsed / 100;
      }

      return numberOf(text);
    };
    const linearOfElement = (element: Element): Linear | null => {
      const style = window.getComputedStyle(element);
      const offsetPath = style.getPropertyValue('offset-path').trim();

      if (offsetPath !== '' && offsetPath !== 'none') {
        return null;
      }

      const perspective = style.getPropertyValue('perspective').trim();

      if (perspective !== '' && perspective !== 'none') {
        const parsedPerspective = numberOf(perspective.replace(/px$/u, ''));

        if (parsedPerspective === null || parsedPerspective !== 0) {
          return null;
        }
      }

      const transform = parseTransform(style.getPropertyValue('transform'));

      if (transform === null) {
        return null;
      }

      const rotate = parseRotateProperty(style.getPropertyValue('rotate'));

      if (rotate === null) {
        return null;
      }

      const scale = parseScaleProperty(style.getPropertyValue('scale'));

      if (scale === null) {
        return null;
      }

      const translate = parseTranslateProperty(style.getPropertyValue('translate'));

      if (translate === null) {
        return null;
      }

      const zoom = parseZoom(style.getPropertyValue('zoom'));

      if (zoom === null) {
        return null;
      }

      // Individual properties compose as translate, rotate, scale, then transform.
      const combined = compose(compose(compose(translate, rotate), scale), transform);

      return {
        a: combined.a * zoom,
        b: combined.b * zoom,
        c: combined.c * zoom,
        d: combined.d * zoom,
      };
    };
    const assignedSlotOf = (element: Element): Element | null => {
      const slot = (element as Element & { readonly assignedSlot?: Element | null }).assignedSlot;

      return slot ?? null;
    };
    const hostOfRoot = (root: Node): Element | null => {
      const host = (root as Node & { readonly host?: Element | null }).host;

      return host ?? null;
    };
    const composedParentOf = (element: Element): Element | null => {
      const slot = assignedSlotOf(element);

      if (slot !== null) {
        return slot;
      }

      if (element.parentElement !== null) {
        return element.parentElement;
      }

      const root = element.getRootNode();

      return root === element ? null : hostOfRoot(root);
    };
    const lengthOf = (value: string): number | undefined => {
      const match = /^(-?(?:\d+\.?\d*|\.\d+))px$/u.exec(value.trim());

      if (match === null) {
        return undefined;
      }

      const raw = match[1];

      if (raw === undefined) {
        return undefined;
      }

      const parsed = Number(raw);

      return Number.isFinite(parsed) ? parsed : undefined;
    };
    const contentOf = (element: Element): ProbeContent | null => {
      const chain: Element[] = [];
      let current: Element | null = element;

      while (current !== null) {
        const namespace = current.namespaceURI;

        if (namespace !== HTML_NAMESPACE && namespace !== SVG_NAMESPACE) {
          return null;
        }

        chain.push(current);
        current = composedParentOf(current);
      }

      let linear = IDENTITY;

      for (const ancestor of chain) {
        const ancestorLinear = linearOfElement(ancestor);

        if (ancestorLinear === null) {
          return null;
        }

        linear = compose(ancestorLinear, linear);
      }

      const style = window.getComputedStyle(element);
      const borderLeft = lengthOf(style.getPropertyValue('border-left-width')) ?? 0;
      const borderRight = lengthOf(style.getPropertyValue('border-right-width')) ?? 0;
      const borderTop = lengthOf(style.getPropertyValue('border-top-width')) ?? 0;
      const borderBottom = lengthOf(style.getPropertyValue('border-bottom-width')) ?? 0;
      const paddingLeft = lengthOf(style.getPropertyValue('padding-left')) ?? 0;
      const paddingRight = lengthOf(style.getPropertyValue('padding-right')) ?? 0;
      const paddingTop = lengthOf(style.getPropertyValue('padding-top')) ?? 0;
      const paddingBottom = lengthOf(style.getPropertyValue('padding-bottom')) ?? 0;
      const boxSizing = style.getPropertyValue('box-sizing').trim();
      const cssWidth = lengthOf(style.getPropertyValue('width'));
      const cssHeight = lengthOf(style.getPropertyValue('height'));
      const horizontalExtra = borderLeft + borderRight + paddingLeft + paddingRight;
      const verticalExtra = borderTop + borderBottom + paddingTop + paddingBottom;
      let borderBoxWidth =
        cssWidth === undefined
          ? undefined
          : boxSizing === 'border-box'
            ? cssWidth
            : cssWidth + horizontalExtra;
      let borderBoxHeight =
        cssHeight === undefined
          ? undefined
          : boxSizing === 'border-box'
            ? cssHeight
            : cssHeight + verticalExtra;

      if (borderBoxWidth === undefined || borderBoxHeight === undefined) {
        const offsetWidth = (element as HTMLElement).offsetWidth;
        const offsetHeight = (element as HTMLElement).offsetHeight;

        if (offsetWidth > 0 && offsetHeight > 0) {
          borderBoxWidth = offsetWidth;
          borderBoxHeight = offsetHeight;
        }
      }

      const rect = element.getBoundingClientRect();

      if (borderBoxWidth === undefined || borderBoxHeight === undefined) {
        if (Math.abs(linear.b) > 1e-6 || Math.abs(linear.c) > 1e-6) {
          return null;
        }

        const scaleX = Math.abs(linear.a);
        const scaleY = Math.abs(linear.d);

        if (scaleX < 1e-6 || scaleY < 1e-6) {
          return null;
        }

        borderBoxWidth = rect.width / scaleX;
        borderBoxHeight = rect.height / scaleY;
      }

      if (borderBoxWidth === undefined || borderBoxHeight === undefined) {
        return null;
      }

      if (
        !Number.isFinite(borderBoxWidth) ||
        !Number.isFinite(borderBoxHeight) ||
        borderBoxWidth < 0 ||
        borderBoxHeight < 0
      ) {
        return null;
      }

      const xs = [
        0,
        linear.a * borderBoxWidth,
        linear.c * borderBoxHeight,
        linear.a * borderBoxWidth + linear.c * borderBoxHeight,
      ];
      const ys = [
        0,
        linear.b * borderBoxWidth,
        linear.d * borderBoxHeight,
        linear.b * borderBoxWidth + linear.d * borderBoxHeight,
      ];
      const minX = Math.min(...xs);
      const maxX = Math.max(...xs);
      const minY = Math.min(...ys);
      const maxY = Math.max(...ys);
      const scaleMagnitude = Math.max(
        1,
        Math.hypot(linear.a, linear.b),
        Math.hypot(linear.c, linear.d)
      );
      const tolerance = 0.5 + 0.01 * scaleMagnitude;

      if (
        !Number.isFinite(rect.left) ||
        !Number.isFinite(rect.top) ||
        !Number.isFinite(rect.width) ||
        !Number.isFinite(rect.height) ||
        Math.abs(maxX - minX - rect.width) > tolerance ||
        Math.abs(maxY - minY - rect.height) > tolerance
      ) {
        return null;
      }

      const offsetX = rect.left - minX;
      const offsetY = rect.top - minY;
      const contentLeft = borderLeft + paddingLeft;
      const contentTop = borderTop + paddingTop;
      const contentWidth = Math.max(0, borderBoxWidth - horizontalExtra);
      const contentHeight = Math.max(0, borderBoxHeight - verticalExtra);

      return {
        a: linear.a,
        b: linear.b,
        c: linear.c,
        d: linear.d,
        e: offsetX + linear.a * contentLeft + linear.c * contentTop,
        f: offsetY + linear.b * contentLeft + linear.d * contentTop,
        height: contentHeight,
        width: contentWidth,
      };
    };

    // Firefox gives content scripts `openOrClosedShadowRoot`, so a closed root is read like an open one, as the debugger's pierced DOM is.
    const readsClosedRoots = 'openOrClosedShadowRoot' in document.documentElement;
    const shadowOf = (element: Element): ShadowRoot | null =>
      (element as Element & { readonly openOrClosedShadowRoot?: ShadowRoot | null })
        .openOrClosedShadowRoot ?? element.shadowRoot;
    const fields: ProbeBox[] = [];
    const owners: ProbeOwner[] = [];
    const scan = (root: Document | ShadowRoot): void => {
      for (const element of root.querySelectorAll('*')) {
        if (htmlNameOf(element) === 'input' && kindOf(element) !== null) {
          fields.push(boxOf(element));
        }

        if (['embed', 'frame', 'iframe', 'object'].includes(htmlNameOf(element))) {
          owners.push({
            box: boxOf(element),
            content: contentOf(element),
            frameId: frameIdOf(element),
          });
        }

        const shadow = shadowOf(element);

        if (shadow !== null) {
          scan(shadow);
        } else if (!readsClosedRoots && element.tagName.includes('-')) {
          // A custom element may hold a closed root this world cannot open, so its whole box is masked.
          fields.push(boxOf(element));
        }
      }
    };

    scan(document);

    return JSON.stringify({
      fields: fields.filter(box => box.width > 0 && box.height > 0),
      owners,
    });
  }

  return '{}';
};
