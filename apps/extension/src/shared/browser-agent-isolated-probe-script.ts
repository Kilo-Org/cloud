/* eslint-disable max-lines -- One page-side probe answers every Firefox gate read; splitting its branches would split the serialized function. */
/**
 * Shared page-side source for the agent gate's probes: `browser-agent-probes.ts`
 * embeds `runIsolatedAgentProbe.toString()` into debugger-backed probe
 * expressions evaluated in an isolated world, and the Firefox scripting
 * backend also injects it via `scripting.executeScript` for isolated probes and
 * its sensitive guard helper. In the content-script world, page script cannot
 * shadow the DOM it reads (Firefox Xray vision), and Firefox's
 * `runtime.getFrameId` maps a frame element or a parent window to the frame id
 * the injection results carry, which is what ties an `<iframe>` to the origin
 * of the document inside it.
 *
 * The function is serialized on its own, so it reads nothing from module
 * scope; its sensitive-field rules match the page source the debugger probes in
 * `browser-agent-probes.ts` carry. It answers JSON text.
 */
/** The most text nodes one hidden-text or snapshot scan checks before failing closed. */
export const MAX_HIDDEN_TEXT_NODES = 5000;

/** Rules supplied by the caller because the serialized probe reads no module scope. */
export interface IsolatedAgentProbeRules {
  readonly maxHiddenTextNodes?: number | undefined;
  readonly shadowHostableHtmlTags?: readonly string[] | undefined;
}

/** One element's viewport box, the shape the screenshot mask reads. */
interface ProbeBox {
  readonly height: number;
  readonly left: number;
  readonly top: number;
  readonly width: number;
}

// eslint-disable-next-line max-params -- serialized probe takes kind, selector, optional target, and optional serialized rules
export const runIsolatedAgentProbe = (
  kind: string,
  selector: string,
  target?: unknown,
  rules?: string
): string | Element | null => {
  // eslint-disable-next-line init-declarations -- absent or invalid rules leave the probe rules undefined
  let probeRules: IsolatedAgentProbeRules | undefined;

  if (rules !== undefined && rules !== '') {
    try {
      const parsed: unknown = JSON.parse(rules);
      // eslint-disable-next-line anti-slop/no-runtime-typeof -- validates the injected probe rules at the world boundary
      if (typeof parsed === 'object' && parsed !== null) {
        // eslint-disable-next-line typescript/no-unsafe-type-assertion -- each rule is validated where it is read
        probeRules = parsed as IsolatedAgentProbeRules;
      }
    } catch {
      probeRules = undefined;
    }
  }
  const frameIdOf = (frameNode: unknown): number | null => {
    try {
      const runtime = (
        globalThis as typeof globalThis & {
          browser?: { runtime?: { getFrameId?: (target: unknown) => number } };
        }
      ).browser?.runtime;
      const id = runtime?.getFrameId?.(frameNode);

      return id === undefined || id < 0 ? null : id;
    } catch {
      return null;
    }
  };
  // `tagName` is upper case only for HTML documents; an XHTML page reports `iframe`, so names come from the namespace.
  const htmlNameOf = (element: Element): string =>
    element.namespaceURI === 'http://www.w3.org/1999/xhtml' ? element.localName : '';
  // Firefox gives content scripts `openOrClosedShadowRoot` and Chrome gives `chrome.dom.openOrClosedShadowRoot`, so a closed root is read like an open one, as the debugger's pierced DOM is.
  // A failed read means the world lacks closed-root access, so the walk treats unreadable custom elements as possibly closed.
  let closedRootReadFailed = false;
  const openOrClosedShadowRootOf = (element: Element): ShadowRoot | null => {
    try {
      return (
        (element as Element & { readonly openOrClosedShadowRoot?: ShadowRoot | null })
          .openOrClosedShadowRoot ?? null
      );
    } catch {
      // A world without closed-root access falls back to the open root below.
      closedRootReadFailed = true;
      return null;
    }
  };
  const shadowRootOf = (element: Element): ShadowRoot | null => {
    const openOrClosed = openOrClosedShadowRootOf(element);

    if (openOrClosed !== null) {
      return openOrClosed;
    }

    const chromeDom = (
      globalThis as typeof globalThis & {
        chrome?: { dom?: { openOrClosedShadowRoot?: (node: Node) => ShadowRoot | null } };
      }
    ).chrome?.dom;

    // eslint-disable-next-line anti-slop/no-runtime-typeof -- validates the injected browser API at the world boundary
    if (typeof chromeDom?.openOrClosedShadowRoot === 'function') {
      try {
        const root = chromeDom.openOrClosedShadowRoot(element);

        if (root !== undefined && root !== null) {
          return root;
        }
      } catch {
        // A world without closed-root access falls back to the open root below.
        closedRootReadFailed = true;
      }
    }

    const closedRoots = (
      globalThis as typeof globalThis & {
        __kiloClosedRoots?: WeakMap<Element, ShadowRoot>;
      }
    ).__kiloClosedRoots;
    const closedRoot = closedRoots?.get(element);

    if (closedRoot !== undefined) {
      return closedRoot;
    }

    return element.shadowRoot;
  };
  const closedRootsReadable = (): boolean => {
    if (closedRootReadFailed) {
      return false;
    }

    const root = document.documentElement;

    if (root !== null && 'openOrClosedShadowRoot' in root) {
      openOrClosedShadowRootOf(root);
      return !closedRootReadFailed;
    }

    const chromeDom = (
      globalThis as typeof globalThis & {
        chrome?: { dom?: { openOrClosedShadowRoot?: (node: Node) => ShadowRoot | null } };
      }
    ).chrome?.dom;

    // eslint-disable-next-line anti-slop/no-runtime-typeof -- validates the injected browser API at the world boundary
    return typeof chromeDom?.openOrClosedShadowRoot === 'function';
  };
  // The serialized probe receives the page window as `window`, not as `globalThis`.
  const computedStyleOf = (element: Element): CSSStyleDeclaration =>
    // oxlint-disable-next-line unicorn/prefer-global-this -- `window` is the page window passed into the probe
    window.getComputedStyle(element);
  // Playwright's `follow-label` retarget: a node inside a button-like control acts on that control, and a label, or a node inside one, acts on the control the label names.
  const retarget = (node: Node): Element | null => {
    // eslint-disable-next-line typescript/no-unsafe-type-assertion -- nodeType 1 is an Element
    let element = node.nodeType === 1 ? (node as Element) : node.parentElement;

    if (!element) {
      return null;
    }

    if (
      !element.matches('input, textarea, select') &&
      // eslint-disable-next-line typescript/no-unsafe-type-assertion -- isContentEditable is on HTMLElement
      !(element as HTMLElement).isContentEditable
    ) {
      element = element.closest('button, [role=button], [role=checkbox], [role=radio]') ?? element;
    }

    if (
      !element.matches(
        'a, input, textarea, button, select, [role=link], [role=button], [role=checkbox], [role=radio]'
      ) &&
      // eslint-disable-next-line typescript/no-unsafe-type-assertion -- isContentEditable is on HTMLElement
      !(element as HTMLElement).isContentEditable
    ) {
      const label = element.closest('label');

      if (label !== null) {
        // eslint-disable-next-line typescript/no-unsafe-type-assertion -- closest('label') is an HTMLLabelElement
        const { control } = label as HTMLLabelElement;

        if (control) {
          element = control;
        }
      }
    }

    return element;
  };
  const kindOf = (element: Element): string | null => {
    const type = (element.getAttribute('type') ?? '').toLowerCase();

    if (htmlNameOf(element) === 'input' && type === 'password') {
      return 'password';
    }

    const tokens = (element.getAttribute('autocomplete') ?? '').toLowerCase().split(/\s+/u);

    if (tokens.includes('one-time-code')) {
      return 'one-time-code';
    }

    // A password shown as text keeps the token its manager fills it by.
    if (tokens.includes('current-password') || tokens.includes('new-password')) {
      return 'password';
    }

    if (tokens.some(token => token.startsWith('cc-'))) {
      return 'payment';
    }

    const name = (element.getAttribute('name') ?? '').toLowerCase();

    if (/(?:^|[-_])(?:cc|card)(?:[-_]|$)/u.test(name) || name === 'cardnumber') {
      return 'payment';
    }

    // Mirrors `classifyFormField` in `browser-agent-checks.ts`: only a field a person types text into, so a `show-password` checkbox or button stays an ordinary control.
    const textEntry =
      htmlNameOf(element) === 'textarea' ||
      (htmlNameOf(element) === 'input' &&
        ['', 'email', 'number', 'search', 'tel', 'text', 'url'].includes(type));
    const id = (element.getAttribute('id') ?? '').toLowerCase();

    return textEntry &&
      [name, id].some(value => /passw(?:or)?d|passphrase|(?:^|[-_.])pwd(?:[-_.]|$)/u.test(value))
      ? 'password'
      : null;
  };
  const isSensitiveField = (element: Element): boolean =>
    ['input', 'select', 'textarea'].includes(htmlNameOf(element)) && kindOf(element) !== null;
  const classify = (element: Element) => {
    const control = retarget(element) ?? element;
    const fields: { kind: string }[] = [];
    const candidates = control === element ? [element] : [element, control];

    for (const candidate of candidates) {
      const fieldKind = kindOf(candidate);

      if (fieldKind !== null) {
        fields.push({ kind: fieldKind });
      }
    }

    const name = htmlNameOf(control);
    const role = control.getAttribute('role') ?? '';
    const type = (control.getAttribute('type') ?? '').toLowerCase();
    const isFormAssociatedSubmit =
      name === 'button' || (name === 'input' && (type === 'submit' || type === 'image'));
    const isFormAssociated = ['button', 'input', 'select', 'textarea'].includes(name);
    // HTML Living Standard form-owner rules: form-associated controls resolve their owner through `.form`, including `form="<id>"` links and re-association away from an ancestor form.
    const form = isFormAssociated
      ? // eslint-disable-next-line typescript/no-unsafe-type-assertion -- these HTML elements are form-associated and expose `.form`
        (control as HTMLButtonElement | HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement)
          .form
      : control.closest('form');
    const isSubmit = isFormAssociatedSubmit || (role === 'button' && form !== null);
    const inPaymentForm =
      form !== null &&
      [...form.elements].some(
        input =>
          ['input', 'select', 'textarea'].includes(htmlNameOf(input)) && kindOf(input) === 'payment'
      );
    const paymentFormSubmit = isSubmit && inPaymentForm;

    return { fields, inPaymentForm, paymentFormSubmit };
  };
  const boxFromRect = (rect: DOMRect): ProbeBox => ({
    height: rect.height,
    left: rect.left,
    top: rect.top,
    width: rect.width,
  });
  const boxOf = (element: Element): ProbeBox => boxFromRect(element.getBoundingClientRect());
  const pxOf = (value: string): number => {
    const parsed = Number.parseFloat(value);

    return Number.isFinite(parsed) ? parsed : 0;
  };
  const contentBoxOf = (element: Element, rect: DOMRect): ProbeBox => {
    const style = computedStyleOf(element);
    const leftInset = pxOf(style.borderLeftWidth) + pxOf(style.paddingLeft);
    const rightInset = pxOf(style.borderRightWidth) + pxOf(style.paddingRight);
    const topInset = pxOf(style.borderTopWidth) + pxOf(style.paddingTop);
    const bottomInset = pxOf(style.borderBottomWidth) + pxOf(style.paddingBottom);

    return {
      height: Math.max(0, rect.height - topInset - bottomInset),
      left: rect.left + leftInset,
      top: rect.top + topInset,
      width: Math.max(0, rect.width - leftInset - rightInset),
    };
  };
  const matrixIsTranslation = (transform: string): boolean => {
    const match = /^matrix(3d)?\(([^)]*)\)$/u.exec(transform);

    if (match === null) {
      return false;
    }

    const values = (match[2] ?? '').split(',').map(Number);

    if (!values.every(value => Number.isFinite(value))) {
      return false;
    }

    const expected =
      match[1] === '3d' ? [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] : [1, 0, 0, 1];
    const valueCount = match[1] === '3d' ? 16 : 6;

    if (values.length !== valueCount) {
      return false;
    }

    for (let index = 0; index < expected.length; index += 1) {
      // Only a 2D translation (tx, ty) leaves child coordinates unscaled; a 3D tz projects under perspective.
      const isTranslation = expected.length === 16 && index >= 12 && index <= 13;

      if (
        !isTranslation &&
        Math.abs((values[index] ?? Number.NaN) - (expected[index] ?? Number.NaN)) >= 1e-6
      ) {
        return false;
      }
    }

    return true;
  };
  const angleOf = (value: string): number | null => {
    const match = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(deg|rad|grad|turn)$/iu.exec(
      value.trim()
    );

    if (match === null) {
      return null;
    }

    const number = Number(match[1]);

    if (!Number.isFinite(number)) {
      return null;
    }

    const unit = match[2]?.toLowerCase();

    if (unit === 'deg') {
      return number;
    }

    if (unit === 'grad') {
      return number * 0.9;
    }

    if (unit === 'rad') {
      return (number * 180) / Math.PI;
    }

    return unit === 'turn' ? number * 360 : null;
  };
  const elementIsTransformed = (element: Element): boolean => {
    const style = computedStyleOf(element);
    const transform = style.getPropertyValue('transform');

    if (transform !== '' && transform !== 'none' && !matrixIsTranslation(transform)) {
      return true;
    }

    const perspective = style.getPropertyValue('perspective');

    if (perspective !== '' && perspective !== 'none') {
      return true;
    }

    const offsetPath = style.getPropertyValue('offset-path');

    if (offsetPath !== '' && offsetPath !== 'none') {
      return true;
    }

    const offsetRotate = style.getPropertyValue('offset-rotate');

    if (offsetRotate !== '' && offsetRotate !== 'none') {
      const rotates = offsetRotate
        .trim()
        .split(/\s+/u)
        .some(part => {
          if (part === 'auto' || part === 'reverse') {
            return false;
          }

          const angle = angleOf(part);

          return angle === null || Math.abs(angle) > 1e-6;
        });

      if (rotates) {
        return true;
      }
    }

    const translate = style.getPropertyValue('translate');

    if (translate !== '' && translate !== 'none') {
      const parts = translate.split(/\s+/u).map(value => Number.parseFloat(value));

      if (parts.length >= 3 && (!Number.isFinite(parts[2]) || Math.abs(parts[2] ?? 0) > 1e-6)) {
        return true;
      }
    }

    const scale = style.getPropertyValue('scale');

    if (scale !== '' && scale !== 'none') {
      const parts = scale.split(/\s+/u).map(Number);

      if (!parts.every(part => Number.isFinite(part) && Math.abs(part - 1) < 1e-6)) {
        return true;
      }
    }

    const rotate = style.getPropertyValue('rotate');

    if (rotate !== '' && rotate !== 'none') {
      const angle = angleOf(rotate);

      if (angle === null || Math.abs(angle) > 1e-6) {
        return true;
      }
    }

    const zoomText = style.getPropertyValue('zoom');

    if (zoomText !== '' && zoomText !== 'normal') {
      const zoom = zoomText.endsWith('%')
        ? Number.parseFloat(zoomText) / 100
        : Number.parseFloat(zoomText);

      if (!Number.isFinite(zoom) || Math.abs(zoom - 1) > 1e-6) {
        return true;
      }
    }

    return false;
  };
  const composedParentOf = (element: Element): Element | null => {
    // A slotted element renders in its slot, so its composed ancestors start at the slot, not the light-DOM host.
    const slot = (element as Element & { readonly assignedSlot?: Element | null }).assignedSlot;

    if (slot !== undefined && slot !== null) {
      return slot;
    }

    const parent = element.parentElement;

    if (parent !== null) {
      const root = shadowRootOf(parent);

      // A slot inside a closed shadow root is hidden from `assignedSlot`; the host's root still names its slot.
      if (root !== null) {
        for (const candidate of root.querySelectorAll('slot')) {
          if (candidate.assignedNodes().includes(element)) {
            return candidate;
          }
        }
      }

      return parent;
    }

    const root = element.getRootNode();

    // A shadow root is the only parentless parent a frame element can have; its host carries the outer transforms.
    // oxlint-disable-next-line unicorn/prefer-global-this -- `window` is the page window passed into the probe
    if ('host' in root && root.host instanceof window.Element) {
      return root.host;
    }

    return null;
  };
  const transformedOf = (element: Element): boolean => {
    let current: Element | null = element;

    while (current !== null) {
      if (elementIsTransformed(current)) {
        return true;
      }

      current = composedParentOf(current);
    }

    return false;
  };

  if (kind === 'frame') {
    // The content-script global is a sandbox over the page window, so the frame's own window is `window`.
    // oxlint-disable-next-line unicorn/prefer-global-this
    const parentFrameId = window === window.top ? null : frameIdOf(window.parent);
    // The frame each `<iframe>`/`<frame>` hosts, in the document order the page-side snapshot numbers them in.
    const owners = [...document.querySelectorAll('iframe, frame')].map(element =>
      frameIdOf(element)
    );

    // `location.origin` names the URL's origin even in a sandboxed document, whose own origin is opaque (`null`).
    // oxlint-disable-next-line unicorn/prefer-global-this -- `window` is the page window passed into the probe
    return JSON.stringify({ origin: window.origin, owners, parentFrameId, url: location.href });
  }

  if (kind === 'target') {
    const matches = document.querySelectorAll(selector);
    const [element] = matches;

    if (matches.length !== 1 || element === undefined) {
      return '{}';
    }

    // A frame element belongs to this document but shows another one: a call on it needs the hosted frame's origin.
    const owner = ['frame', 'iframe'].includes(htmlNameOf(element));

    return JSON.stringify({
      probe: classify(element),
      ...(owner ? { frameId: frameIdOf(element) } : {}),
    });
  }

  if (kind === 'focused') {
    const shadowHostableTags = probeRules?.shadowHostableHtmlTags;

    if (
      !Array.isArray(shadowHostableTags) ||
      // eslint-disable-next-line anti-slop/no-runtime-typeof -- validates the injected probe rules at the world boundary
      !shadowHostableTags.every(tag => typeof tag === 'string')
    ) {
      return JSON.stringify({});
    }

    const shadowHostableNames = new Set(shadowHostableTags);
    let current: Document = document;
    let element: Element | null = current.activeElement;

    const isUnreadableShadowHost = (el: Element, tagName: string): boolean => {
      if (closedRootsReadable()) {
        return false;
      }

      if (tagName.includes('-')) {
        return true;
      }

      const editable =
        (el instanceof HTMLElement && el.isContentEditable) ||
        ['', 'true', 'plaintext-only'].includes(el.getAttribute('contenteditable') ?? '');

      return shadowHostableNames.has(tagName) && !editable && !el.hasAttribute('tabindex');
    };

    while (element !== null) {
      const name = htmlNameOf(element);

      if (name === 'iframe' || name === 'frame') {
        let inner: Document | null = null;

        try {
          // eslint-disable-next-line typescript/no-unsafe-type-assertion -- only iframe/frame elements reach this branch
          inner = (element as HTMLIFrameElement).contentDocument;
        } catch {
          inner = null;
        }

        if (inner === null) {
          return JSON.stringify({ frameId: frameIdOf(element) });
        }

        current = inner;
        element = current.activeElement;
      } else {
        const shadow = shadowRootOf(element);
        const shadowInner = shadow === null ? null : shadow.activeElement;

        if (shadowInner !== null && shadowInner !== element) {
          element = shadowInner;
        } else if (shadow === null && isUnreadableShadowHost(element, name)) {
          return JSON.stringify({});
        } else {
          return JSON.stringify({ probe: classify(element) });
        }
      }
    }

    return JSON.stringify({});
  }

  if (kind === 'hidden-text' || kind === 'snapshot') {
    // The shared hidden-text walk for the scripting and debugger backends: only the printed names the snapshot is about to show are checked, and a node walk past the cap or an unreadable closed root fails closed by hiding every candidate neither seen visible nor hidden.
    const snapshot = kind === 'snapshot';
    let candidates: string[] = [];

    try {
      const parsed: unknown = JSON.parse(selector);

      if (Array.isArray(parsed)) {
        // eslint-disable-next-line anti-slop/no-runtime-typeof -- validates probe candidates parsed from JSON
        candidates = parsed.filter((value): value is string => typeof value === 'string');
        // eslint-disable-next-line anti-slop/no-runtime-typeof -- validates probe candidates parsed from JSON
      } else if (typeof parsed === 'string' && parsed !== '') {
        candidates = [parsed];
      }
    } catch {
      candidates = selector === '' ? [] : [selector];
    }

    const candidateSet = new Set(candidates);
    const maxHiddenTextNodes = probeRules?.maxHiddenTextNodes;
    const shadowHostableTags = probeRules?.shadowHostableHtmlTags;

    if (
      // eslint-disable-next-line anti-slop/no-runtime-typeof -- validates the injected probe rules at the world boundary
      typeof maxHiddenTextNodes !== 'number' ||
      !Number.isInteger(maxHiddenTextNodes) ||
      maxHiddenTextNodes < 0 ||
      !Array.isArray(shadowHostableTags) ||
      // eslint-disable-next-line anti-slop/no-runtime-typeof -- validates the injected probe rules at the world boundary
      !shadowHostableTags.every(tag => typeof tag === 'string')
    ) {
      const hidden = [...candidateSet].filter(candidate => candidate !== '');
      return JSON.stringify(
        snapshot
          ? { hidden, truncated: true, unproven: false, values: [] }
          : { hidden, truncated: true, unproven: false }
      );
    }

    const shadowHostableNames = new Set(shadowHostableTags);

    let maxTextNodes = maxHiddenTextNodes;
    let closedRootsManaged = false;
    const readProbeConfig = (value: unknown): void => {
      if (value === null || value === undefined) {
        return;
      }

      let config: unknown = value;

      // eslint-disable-next-line anti-slop/no-runtime-typeof -- serialized scripting args arrive as strings
      if (typeof value === 'string') {
        try {
          config = JSON.parse(value);
        } catch {
          config = Number(value);
        }
      }

      // eslint-disable-next-line anti-slop/no-runtime-typeof -- validates the configured node cap at the probe boundary
      if (typeof config === 'number' && Number.isFinite(config) && config > 0) {
        maxTextNodes = config;
        return;
      }

      // eslint-disable-next-line anti-slop/no-runtime-typeof -- validates the probe config object at the probe boundary
      if (config !== null && typeof config === 'object') {
        // eslint-disable-next-line typescript/no-unsafe-type-assertion -- config is an untrusted JSON object
        const record = config as {
          readonly closedRootsManaged?: unknown;
          readonly maxTextNodes?: unknown;
        };
        const { maxTextNodes: configuredMaxTextNodes } = record;

        if (
          // eslint-disable-next-line anti-slop/no-runtime-typeof -- validates the configured node cap at the probe boundary
          typeof configuredMaxTextNodes === 'number' &&
          Number.isFinite(configuredMaxTextNodes) &&
          configuredMaxTextNodes > 0
        ) {
          maxTextNodes = configuredMaxTextNodes;
        }

        if (record.closedRootsManaged === true) {
          closedRootsManaged = true;
        }
      }
    };

    readProbeConfig(target);
    const HIDDEN: string[] = [];
    const seen = new Set<string>();
    const values: string[] = [];
    const seenValues = new Set<string>();
    const collectValues = (element: Element): void => {
      if (!snapshot || !isSensitiveField(element)) {
        return;
      }

      // eslint-disable-next-line typescript/no-unsafe-type-assertion -- input, textarea and select all carry value
      const value = String((element as HTMLInputElement).value);

      if (value !== '' && !seenValues.has(value)) {
        seenValues.add(value);
        values.push(value);
      }
    };
    const WHITESPACE = /\s/u;
    const boundedCollapse = (value: string, maxLength: number): string | null => {
      let out = '';
      let pendingSpace = false;

      for (let index = 0; index < value.length; index += 1) {
        const character = value.charAt(index);

        if (WHITESPACE.test(character)) {
          if (out !== '') {
            pendingSpace = true;
          }
        } else {
          if (pendingSpace) {
            if (out.length >= maxLength) {
              return null;
            }

            out += ' ';
            pendingSpace = false;
          }

          if (out.length >= maxLength) {
            return null;
          }

          out += character;
        }
      }

      return out;
    };
    const closedSlots = new Map<ShadowRoot, Map<Node, Element>>();
    // `assignedSlot` names no slot inside a closed shadow root; the host's root still says which nodes each one shows.
    const closedSlotOf = (node: Node): Element | null => {
      const host = node.parentElement;
      const shadow = host === null ? null : shadowRootOf(host);

      if (shadow === null) {
        return null;
      }

      let assigned = closedSlots.get(shadow);

      if (assigned === undefined) {
        assigned = new Map<Node, Element>();
        closedSlots.set(shadow, assigned);

        for (const slot of shadow.querySelectorAll('slot')) {
          for (const shown of slot.assignedNodes()) {
            assigned.set(shown, slot);
          }
        }
      }

      return assigned.get(node) ?? null;
    };
    // The element a node renders in: its slot, its parent, or the host of the shadow root it sits at the top of.
    const renderedParentOf = (node: Node): Element | null => {
      const slot =
        (node as Node & { readonly assignedSlot?: Element | null }).assignedSlot ??
        closedSlotOf(node);
      const parent = node.parentNode as (ParentNode & { readonly host?: Element }) | null;

      return slot ?? node.parentElement ?? parent?.host ?? null;
    };
    const styles = new Map<Element, CSSStyleDeclaration>();
    const styleOf = (element: Element): CSSStyleDeclaration => {
      let style = styles.get(element);

      if (style === undefined) {
        style = computedStyleOf(element);
        styles.set(element, style);
      }

      return style;
    };
    const backgrounds = new Map<Element, string | null>();
    const isTransparent = (background: string): boolean =>
      background === '' ||
      background === 'transparent' ||
      background === 'rgba(0, 0, 0, 0)' ||
      /rgba\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*,\s*0\s*\)/u.test(background);
    const backgroundOf = (element: Element): string | null => {
      const chain: Element[] = [];
      let node: Element | null = element;
      let resolved: string | null = null;

      while (node !== null) {
        if (backgrounds.has(node)) {
          resolved = backgrounds.get(node) ?? null;
          break;
        }

        chain.push(node);

        const background = styleOf(node).backgroundColor;

        if (!isTransparent(background)) {
          resolved = background;
          break;
        }

        node = renderedParentOf(node);
      }

      for (const ancestor of chain) {
        backgrounds.set(ancestor, resolved);
      }

      return resolved;
    };
    const colorEqualsBackground = (element: Element): boolean => {
      const background = backgroundOf(element);

      return background !== null && styleOf(element).color === background;
    };
    const ariaHidden = new Map<Element, boolean>();
    const isAriaHidden = (element: Element): boolean => {
      const chain: Element[] = [];
      let node: Element | null = element;
      let hidden = false;

      while (node !== null) {
        const cached = ariaHidden.get(node);

        if (cached !== undefined) {
          hidden = cached;
          break;
        }

        chain.push(node);

        if (node.getAttribute('aria-hidden') === 'true') {
          hidden = true;
          break;
        }

        node = renderedParentOf(node);
      }

      for (const ancestor of chain) {
        ariaHidden.set(ancestor, hidden);
      }

      return hidden;
    };
    const opacityHidden = new Map<Element, boolean>();
    const isOpacityHidden = (element: Element): boolean => {
      const chain: Element[] = [];
      let node: Element | null = element;
      let hidden = false;

      while (node !== null) {
        const cached = opacityHidden.get(node);

        if (cached !== undefined) {
          hidden = cached;
          break;
        }

        chain.push(node);

        if (styleOf(node).opacity === '0') {
          hidden = true;
          break;
        }

        node = renderedParentOf(node);
      }

      for (const ancestor of chain) {
        opacityHidden.set(ancestor, hidden);
      }

      return hidden;
    };
    let viewport: {
      readonly scrollHeight: number;
      readonly scrollWidth: number;
      readonly scrollX: number;
      readonly scrollY: number;
    } | null = null;
    const viewportOf = () => {
      if (viewport !== null) {
        return viewport;
      }

      const doc: HTMLElement | null = document.documentElement;

      viewport = {
        scrollHeight: Math.max(doc === null ? 0 : doc.scrollHeight, window.innerHeight || 0),
        scrollWidth: Math.max(doc === null ? 0 : doc.scrollWidth, window.innerWidth || 0),
        scrollX: window.scrollX || 0,
        scrollY: window.scrollY || 0,
      };

      return viewport;
    };
    const boxHidden = (element: Element): boolean => {
      const rects = element.getClientRects();

      if (rects.length === 0) {
        return true;
      }

      // DOMRectList is array-like without Symbol.iterator, so index access is required.
      // eslint-disable-next-line eslint/prefer-destructuring
      const rect = rects[0];

      if (rect === undefined || rect.width === 0 || rect.height === 0) {
        return true;
      }

      const bounds = viewportOf();
      const left = rect.left + bounds.scrollX;
      const top = rect.top + bounds.scrollY;

      if (left + rect.width < 0 || top + rect.height < 0) {
        return true;
      }

      return left > bounds.scrollWidth || top > bounds.scrollHeight;
    };
    const verdicts = new Map<Element, boolean>();
    const isHiddenElement = (element: Element): boolean => {
      let verdict = verdicts.get(element);

      if (verdict === undefined) {
        const style = styleOf(element);

        verdict =
          isAriaHidden(element) ||
          isOpacityHidden(element) ||
          style.display === 'none' ||
          style.visibility === 'hidden' ||
          boxHidden(element) ||
          colorEqualsBackground(element);
        verdicts.set(element, verdict);
      }

      return verdict;
    };
    const isHiddenRoot = (element: Element): boolean => {
      if (isAriaHidden(element) || isOpacityHidden(element)) {
        return true;
      }

      return styleOf(element).display === 'none' || boxHidden(element);
    };
    const root: Element | null = document.body ?? document.documentElement;

    if (root === null) {
      return JSON.stringify(
        snapshot
          ? { hidden: [], truncated: false, unproven: false, values }
          : { hidden: [], truncated: false, unproven: false }
      );
    }

    let candidateCount = 0;
    let minCandidateLength = Infinity;
    let maxCandidateLength = 0;
    const normalizedCandidates = new Set<string>();

    for (const candidate of candidateSet) {
      if (candidate !== '') {
        candidateCount += 1;

        if (candidate.length < minCandidateLength) {
          minCandidateLength = candidate.length;
        }

        if (candidate.length > maxCandidateLength) {
          maxCandidateLength = candidate.length;
        }

        if (candidate === candidate.trim() && !/[^\S ]| {2}/u.test(candidate)) {
          normalizedCandidates.add(candidate);
        }
      }
    }

    if (!snapshot && candidateCount === 0) {
      return JSON.stringify({ hidden: [], truncated: false, unproven: false });
    }

    const rootHidden = isHiddenRoot(root);
    const nonRendered = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'HEAD']);
    let scannedTextNodes = 0;
    let truncated = false;
    let closedRootsUnreadableHost = false;
    const closedRootsAccessible = closedRootsManaged ? true : closedRootsReadable();
    const closedRootsUnreadable = (): boolean =>
      !closedRootsManaged && (closedRootReadFailed || !closedRootsAccessible);
    const visible = new Set<string>();
    const hiddenLabels = new Set<string>();
    const roots: Node[] = [root];
    // An attribute names an element without painting text, so only the element's own visibility decides it, never its colour.
    const visitElement = (element: Element): void => {
      collectValues(element);

      const shadow = shadowRootOf(element);

      if (shadow !== null) {
        roots.push(shadow);
      } else if (!closedRootsManaged && closedRootsUnreadable()) {
        const name = htmlNameOf(element);

        // Every built-in shadow host and custom element may carry a closed root this world cannot open, which can hide light-DOM text slotted into it.
        if (name.includes('-') || shadowHostableNames.has(name)) {
          closedRootsUnreadableHost = true;
          truncated = true;
        }
      }

      for (const attribute of ['aria-label', 'alt', 'title', 'placeholder']) {
        const raw = element.getAttribute(attribute);
        const text =
          raw === null || raw.length < minCandidateLength
            ? null
            : boundedCollapse(raw, maxCandidateLength);

        if (text !== null && candidateSet.has(text)) {
          const hidden =
            rootHidden || isHiddenRoot(element) || styleOf(element).visibility === 'hidden';

          (hidden ? hiddenLabels : visible).add(text);
        }
      }
    };
    const filter = {
      acceptNode: (node: Node): number => {
        if (node.nodeType !== 1) {
          return 1;
        }

        if (nonRendered.has(String(node.nodeName).toUpperCase())) {
          return 2;
        }

        // eslint-disable-next-line typescript/no-unsafe-type-assertion -- nodeType 1 is an Element
        visitElement(node as Element);

        return 3;
      },
    };
    const NO_WHITESPACE = /\S/u;
    const recordCandidate = (text: string, parent: Element | null): void => {
      if (rootHidden || (parent !== null && isHiddenElement(parent))) {
        if (!seen.has(text)) {
          seen.add(text);
          HIDDEN.push(text);
        }
      } else if (!visible.has(text)) {
        visible.add(text);
      }
    };
    const visitTextNode = (raw: string, parent: Element | null): boolean => {
      if (raw.length < minCandidateLength || !NO_WHITESPACE.test(raw)) {
        return false;
      }

      if (scannedTextNodes >= maxTextNodes) {
        truncated = true;
        return true;
      }

      scannedTextNodes += 1;

      const text =
        raw.length <= maxCandidateLength && normalizedCandidates.has(raw)
          ? raw
          : boundedCollapse(raw, maxCandidateLength);

      if (text !== null && text.length >= minCandidateLength && candidateSet.has(text)) {
        recordCandidate(text, parent);
      }

      return seen.size >= candidateCount;
    };

    let done = false;

    visitElement(root);

    // The walk appends each shadow root it meets, so a component's content is read after the document that hosts it.
    for (const walkRoot of roots) {
      const walker = document.createTreeWalker(walkRoot, 5, filter);
      let node: Node | null = !snapshot && done ? null : walker.nextNode();

      while (node !== null) {
        const raw: string | null = node.nodeType === 3 ? (node.textContent ?? '') : null;

        if (!done && raw !== null) {
          done = visitTextNode(raw, renderedParentOf(node));
        }

        node = snapshot || !done ? walker.nextNode() : null;
      }
    }

    // A label a visible element shares stays: the page shows that control to the human as well.
    for (const label of hiddenLabels) {
      if (!visible.has(label) && !seen.has(label)) {
        seen.add(label);
        HIDDEN.push(label);
      }
    }

    const found = HIDDEN.length;

    if (truncated || closedRootsUnreadableHost) {
      for (const candidate of candidateSet) {
        if (
          candidate !== '' &&
          !seen.has(candidate) &&
          (closedRootsUnreadableHost || !visible.has(candidate))
        ) {
          seen.add(candidate);
          HIDDEN.push(candidate);
        }
      }
    }

    const failClosed = HIDDEN.length > found;
    const unproven = seen.size < candidateCount;

    return JSON.stringify(
      snapshot
        ? { hidden: HIDDEN, truncated: failClosed, unproven, values }
        : { hidden: HIDDEN, truncated: failClosed, unproven }
    );
  }

  if (kind === 'values') {
    const values: string[] = [];
    const scan = (root: Document | ShadowRoot): void => {
      for (const element of root.querySelectorAll('*')) {
        if (isSensitiveField(element)) {
          // eslint-disable-next-line typescript/no-unsafe-type-assertion -- input, textarea and select all carry value
          const value = String((element as HTMLInputElement).value);

          if (value !== '') {
            values.push(value);
          }
        }

        const shadow = shadowRootOf(element);

        if (shadow !== null) {
          scan(shadow);
        }
      }
    };

    scan(document);

    return JSON.stringify({ values });
  }

  if (kind === 'classify') {
    // eslint-disable-next-line typescript/no-unsafe-type-assertion -- Runtime.callFunctionOn passes the element
    return JSON.stringify(classify(target as Element));
  }

  if (kind === 'retarget') {
    // eslint-disable-next-line typescript/no-unsafe-type-assertion -- Runtime.callFunctionOn passes the node
    return retarget(target as Node);
  }

  if (kind === 'field-boxes') {
    // eslint-disable-next-line id-length -- a frame box carries x/y, like the CDP box model it comes from
    const boxes: { height: number; width: number; x: number; y: number }[] = [];
    const scan = (root: Document | ShadowRoot): void => {
      for (const element of root.querySelectorAll('*')) {
        if (isSensitiveField(element)) {
          const rect = element.getBoundingClientRect();

          if (rect.width > 0 && rect.height > 0) {
            // eslint-disable-next-line id-length -- a frame box carries x/y, like the CDP box model it comes from
            boxes.push({ height: rect.height, width: rect.width, x: rect.left, y: rect.top });
          }
        }

        const shadow = shadowRootOf(element);

        if (shadow !== null) {
          scan(shadow);
        } else if (htmlNameOf(element).includes('-') && !closedRootsReadable()) {
          // A custom element may hold a closed root this world cannot open, so its whole box is masked.
          const rect = element.getBoundingClientRect();

          if (rect.width > 0 && rect.height > 0) {
            // eslint-disable-next-line id-length -- a frame box carries x/y, like the CDP box model it comes from
            boxes.push({ height: rect.height, width: rect.width, x: rect.left, y: rect.top });
          }
        }
      }
    };

    scan(document);

    return JSON.stringify({
      boxes,
      scrollX: window.scrollX || 0,
      scrollY: window.scrollY || 0,
      viewport: { height: window.innerHeight, width: window.innerWidth },
    });
  }

  if (kind === 'presence') {
    let closed = false;
    const scan = (root: Document | ShadowRoot): boolean => {
      const fields = [...root.querySelectorAll('input, textarea, select')];

      if (fields.some(field => kindOf(field) !== null)) {
        return true;
      }

      for (const element of root.querySelectorAll('*')) {
        const shadow = shadowRootOf(element);

        if (shadow !== null) {
          if (scan(shadow)) {
            return true;
          }
        } else if (htmlNameOf(element).includes('-') && !closedRootsReadable()) {
          closed = true;
        }
      }

      return false;
    };
    const present = scan(document);

    return JSON.stringify({ closed, present });
  }

  if (kind === 'boxes') {
    const fields: ProbeBox[] = [];
    const owners: {
      readonly box: ProbeBox;
      readonly contentBox: ProbeBox;
      readonly frameId: number | null;
      readonly transformed: boolean;
    }[] = [];
    const scan = (root: Document | ShadowRoot): void => {
      for (const element of root.querySelectorAll('*')) {
        if (isSensitiveField(element)) {
          fields.push(boxOf(element));
        }

        if (['embed', 'frame', 'iframe', 'object'].includes(htmlNameOf(element))) {
          const rect = element.getBoundingClientRect();

          owners.push({
            box: boxFromRect(rect),
            contentBox: contentBoxOf(element, rect),
            frameId: frameIdOf(element),
            transformed: transformedOf(element),
          });
        }

        const shadow = shadowRootOf(element);

        if (shadow !== null) {
          scan(shadow);
        } else if (htmlNameOf(element).includes('-') && !closedRootsReadable()) {
          // A custom element may hold a closed root this world cannot open, so its whole box is masked.
          fields.push(boxOf(element));
        }
      }
    };

    scan(document);

    return JSON.stringify({
      fields: fields.filter(box => box.width > 0 && box.height > 0),
      owners,
      viewport: { height: window.innerHeight, width: window.innerWidth },
    });
  }

  return '{}';
};
