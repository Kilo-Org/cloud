/* eslint-disable max-lines -- one preflight case per grant, sensitive-step and redirect branch */
/* eslint-disable require-await -- a fake CDP channel is async by contract */
import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';
import {
  createStepTokenStore,
  hashBrowserToolArguments,
  hashStepTokenArguments,
  SENSITIVE_REASON,
  STALE_REF_ERROR,
} from './browser-agent-checks';
import type { BrowserGrant, StepTokenStore } from './browser-agent-checks';
import { postAgentNavigate, preflightAgentCall } from './browser-agent-gate';
import type { AgentPreflight } from './browser-agent-gate';
import type { AgentFrameInventory } from './browser-agent-frames';
import type { BrowserToolResolvedTarget } from './browser-tool-session';
import type { WebMcpToolDescriptor } from './tab-debugger';

type CdpHandler = (
  params: Record<string, unknown> | undefined
) => Record<string, unknown> | undefined;

const failureOf = (result: AgentPreflight) => (result.ok ? undefined : result.failure);

const sensitiveOf = (result: AgentPreflight) => (result.ok ? undefined : result.sensitive);

const sensitiveReasonOf = (result: AgentPreflight) => sensitiveOf(result)?.reason;

/** The allowed preflight, so a spec body never branches on the outcome's own kind. */
const allowedOf = (result: AgentPreflight): Extract<AgentPreflight, { readonly ok: true }> => {
  if (!result.ok) {
    throw new Error(`expected an allowed call, got ${JSON.stringify(result.failure)}`);
  }

  return result;
};

/** Node 12 is the pay frame's field; every other node lives in the main frame. */
const frameIdForTestNode = (backendNodeId: number): string =>
  backendNodeId === 12 ? 'f1' : 'main';

const MAIN_URL = 'https://app.example.com/dashboard';
const FRAME_URL = 'https://pay.example.com/widget';

interface RecordedGateSend {
  readonly method: string;
  readonly params: Record<string, unknown> | undefined;
  readonly sessionId?: string;
}

interface FakeGateSession {
  readonly sends: readonly RecordedGateSend[];
  readonly send: (
    method: string,
    params?: Record<string, unknown>,
    sessionId?: string
  ) => Promise<Record<string, unknown> | undefined>;
  readonly resolveTarget: (target: string) => Promise<BrowserToolResolvedTarget | undefined>;
  readonly takeDownloads: () => readonly never[];
}

const frameTree = (mainUrl: string): Record<string, unknown> => ({
  frameTree: {
    childFrames: [
      {
        frame: {
          id: 'f1',
          parentId: 'main',
          securityOrigin: 'https://pay.example.com',
          url: FRAME_URL,
        },
      },
    ],
    frame: { id: 'main', securityOrigin: 'https://app.example.com', url: mainUrl },
  },
});

/** No descriptor at all: the page cannot report its WebMCP tools. */
const NO_WEB_MCP_TOOLS: readonly WebMcpToolDescriptor[] | undefined = undefined;

const createSession = (
  options: {
    readonly describeNodeFails?: boolean;
    readonly focusedNodeName?: string;
    readonly forbidQuerySelectorAll?: boolean;
    readonly fieldProbeFailureFrames?: readonly string[];
    readonly frameOwnerFailsFor?: readonly string[];
    readonly nestedPathBackendIds?: readonly number[];
    readonly nestedFrames?: readonly {
      readonly frameId: string;
      readonly ownerBackendNodeId: number;
      readonly parentId?: string;
      readonly securityOrigin: string;
      readonly url: string;
    }[];
    readonly frameIdForBackendNode?: (backendNodeId: number) => string;
    readonly mainUrl?: string;
    readonly presentFieldFrames?: readonly string[];
    readonly probe?: Record<string, unknown>;
    readonly probeByObject?: Record<string, Record<string, unknown>>;
    /** Elements of a real DOM the probe function itself runs against, by object id. */
    readonly probeElements?: Record<string, Element>;
    readonly ambiguousSelectors?: Record<string, number>;
    readonly selectors?: Record<string, { readonly nodeId: number }>;
    /** Refs no snapshot registered: `resolveTarget` finds nothing for them. */
    readonly unknownRefs?: readonly string[];
    /** The node name `DOM.describeNode` reports for a ref target (e.g. `IFRAME`). */
    readonly targetNodeName?: string;
  } = {}
): FakeGateSession => {
  let describeObjectCalls = 0;
  // One isolated world per frame, so the field-presence probe can tell the frames apart.
  const worlds = new Map<number, string>();
  // The world each object handle was resolved into, so the ownership probe sees which document it asked.
  const objectWorlds = new Map<string, string>();
  let nextContextId = 9;
  const sends: RecordedGateSend[] = [];

  const handlers: Record<string, CdpHandler> = {
    'DOM.describeNode': params => {
      if (options.describeNodeFails === true) {
        return;
      }

      if (params?.['nodeId'] !== undefined) {
        return { node: { backendNodeId: 40 } };
      }

      if (params?.['objectId'] !== undefined) {
        const backendNodeId = options.nestedPathBackendIds?.[describeObjectCalls] ?? 40;
        describeObjectCalls += 1;

        return { node: { backendNodeId, nodeName: options.focusedNodeName ?? 'INPUT' } };
      }

      // Chrome names a frame only for a frame-owner element: an ordinary node reports no frame at all.
      return {
        node: options.targetNodeName === undefined ? {} : { nodeName: options.targetNodeName },
      };
    },
    'DOM.getDocument': () => ({ root: { nodeId: 1 } }),
    'DOM.getFrameOwner': params => {
      const requested = params?.['frameId'];
      const frameId = typeof requested === 'string' ? requested : '';

      if (options.frameOwnerFailsFor?.includes(frameId) === true) {
        throw new Error(`no owner for ${frameId}`);
      }

      return {
        backendNodeId:
          options.nestedFrames?.find(frame => frame.frameId === frameId)?.ownerBackendNodeId ?? 40,
      };
    },
    'DOM.querySelectorAll': () => {
      if (options.forbidQuerySelectorAll === true) {
        throw new Error('index lookup must not identify a frame');
      }

      return { nodeIds: [30] };
    },
    'DOM.resolveNode': params => {
      const id = params?.['backendNodeId'] ?? params?.['nodeId'];
      const contextId = params?.['executionContextId'];
      const world = typeof contextId === 'number' ? (worlds.get(contextId) ?? 'main') : 'main';
      // Main-world handles keep the stable fixture ids; child worlds get a context-scoped handle so concurrent frame probes cannot collide.
      const objectId =
        world === 'main' ? `obj-${String(id)}` : `obj-${String(id)}-${String(contextId)}`;
      // Chrome resolves a node into the requested world's handle even when the node lives in another document; the fake remembers which world that was so the ownership probe can tell them apart.
      objectWorlds.set(objectId, world);

      return { object: { objectId } };
    },
    'Page.createIsolatedWorld': params => {
      const frameId = typeof params?.['frameId'] === 'string' ? params['frameId'] : 'main';
      const executionContextId = nextContextId;

      nextContextId += 1;
      worlds.set(executionContextId, frameId);

      return { executionContextId };
    },
    'Page.getFrameTree': () => {
      const nested = options.nestedFrames;

      if (nested === undefined) {
        return frameTree(options.mainUrl ?? MAIN_URL);
      }

      return {
        frameTree: {
          childFrames: nested
            .filter(frame => frame.parentId === undefined)
            .map(frame => ({
              childFrames: nested
                .filter(child => child.parentId === frame.frameId)
                .map(child => ({
                  frame: {
                    id: child.frameId,
                    parentId: frame.frameId,
                    securityOrigin: child.securityOrigin,
                    url: child.url,
                  },
                })),
              frame: {
                id: frame.frameId,
                parentId: frame.parentId ?? 'main',
                securityOrigin: frame.securityOrigin,
                url: frame.url,
              },
            })),
          frame: { id: 'main', securityOrigin: 'https://app.example.com', url: MAIN_URL },
        },
      };
    },
    'Runtime.callFunctionOn': params => {
      const objectId = params?.['objectId'];
      const functionDeclaration = params?.['functionDeclaration'];

      // The gate's ownership probe: the node matches the frame whose isolated world holds its document.
      if (
        typeof functionDeclaration === 'string' &&
        functionDeclaration.includes('ownerDocument')
      ) {
        const backendNodeId = Number(String(objectId).split('-')[1]);
        const nodeFrame = options.frameIdForBackendNode?.(backendNodeId) ?? 'main';

        return { result: { value: nodeFrame === objectWorlds.get(String(objectId)) } };
      }

      const probeElement =
        typeof objectId === 'string' ? options.probeElements?.[objectId] : undefined;

      if (probeElement !== undefined && typeof functionDeclaration === 'string') {
        // eslint-disable-next-line eslint/no-new-func, typescript-eslint/no-implied-eval, typescript-eslint/no-unsafe-type-assertion -- runs the page-side probe source against a real DOM element
        const declare = new Function(`return (${functionDeclaration});`) as () => (
          this: Element
        ) => unknown;

        return { result: { value: declare().call(probeElement) } };
      }

      const probeForObject =
        typeof objectId === 'string' ? options.probeByObject?.[objectId] : undefined;

      return {
        result: {
          value: JSON.stringify(
            probeForObject ?? options.probe ?? { fields: [], paymentFormSubmit: false }
          ),
        },
      };
    },
    'Runtime.evaluate': params => {
      const expression = typeof params?.['expression'] === 'string' ? params['expression'] : '';

      if (expression.includes('activeElement') && !expression.includes("probe('presence', '')")) {
        if (options.focusedNodeName === 'IFRAME') {
          return { result: { objectId: 'obj-focused' } };
        }

        return {
          result: {
            value: JSON.stringify(options.probe ?? { fields: [], paymentFormSubmit: false }),
          },
        };
      }

      const contextId = params?.['contextId'];
      const frameId = typeof contextId === 'number' ? (worlds.get(contextId) ?? 'main') : 'main';

      if (options.fieldProbeFailureFrames?.includes(frameId) === true) {
        // No value: the probe could not run in this frame.
        return { result: {} };
      }

      return {
        result: {
          value: JSON.stringify({
            present: options.presentFieldFrames?.includes(frameId) === true,
          }),
        },
      };
    },
    'Runtime.releaseObject': () => ({}),
  };

  return {
    resolveTarget: async (target: string) => {
      const matches = options.ambiguousSelectors?.[target];

      if (matches !== undefined) {
        return { kind: 'ambiguous', matches, selector: target };
      }

      const selector = options.selectors?.[target];

      if (selector !== undefined) {
        return { kind: 'selector', nodeId: selector.nodeId, selector: target };
      }

      const knownRef =
        target.startsWith('e') &&
        Number.isInteger(Number(target.slice(1))) &&
        options.unknownRefs?.includes(target) !== true;

      return knownRef
        ? { backendNodeId: Number(target.slice(1)), kind: 'ref', ref: target }
        : undefined;
    },
    send: async (method, params, sessionId) => {
      sends.push({
        method,
        params,
        ...(sessionId === undefined ? {} : { sessionId }),
      });

      const handler = handlers[method];

      if (handler === undefined) {
        throw new Error(`unexpected CDP method ${method}`);
      }

      return handler(params);
    },
    sends,
    takeDownloads: () => [],
  };
};

const grants: readonly BrowserGrant[] = [
  { class: 'read', origin: 'https://app.example.com' },
  { class: 'act', origin: 'https://app.example.com' },
  { class: 'read', origin: 'https://pay.example.com' },
  { class: 'act', origin: 'https://pay.example.com' },
];

const run = (
  input: {
    readonly args?: Record<string, unknown>;
    readonly authorized?: readonly BrowserGrant[];
    readonly probe?: Record<string, unknown>;
    readonly readActionFrames?: () => Promise<AgentFrameInventory>;
    readonly readFrames?: () => Promise<AgentFrameInventory>;
    readonly readWebMcpTools?: () => Promise<readonly WebMcpToolDescriptor[] | undefined>;
    readonly session?: FakeGateSession;
    readonly stepTokens?: readonly string[];
    readonly toolName: string;
  },
  tokens: StepTokenStore = createStepTokenStore({
    now: () => 1000,
    random: () => 'token-a',
  })
) =>
  preflightAgentCall({
    args: input.args ?? {},
    authorized: input.authorized ?? grants,
    consumeStepToken: (token, binding) => tokens.take(token, [binding]),
    ...(input.readActionFrames === undefined ? {} : { readActionFrames: input.readActionFrames }),
    ...(input.readFrames === undefined ? {} : { readFrames: input.readFrames }),
    // No WebMCP descriptor unless a spec supplies one, so only those specs read the page's tool list.
    readWebMcpTools: input.readWebMcpTools ?? (() => Promise.resolve(NO_WEB_MCP_TOOLS)),
    session:
      input.session ?? createSession(input.probe === undefined ? {} : { probe: input.probe }),
    sessionHandle: 'session-1',
    stepTokens: input.stepTokens ?? [],
    tabId: 7,
    toolName: input.toolName,
  });

/** One element of a real DOM, for the page-side probe source to classify. */
const fixtureElement = (html: string, id: string): Element => {
  const element = new JSDOM(html).window.document.querySelector(`#${id}`);

  if (element === null) {
    throw new Error(`no fixture element #${id}`);
  }

  return element;
};

describe('origin grants', () => {
  it('refuses a read on an origin the CLI did not approve', async () => {
    const result = await run({
      authorized: [{ class: 'act', origin: 'https://app.example.com' }],
      toolName: 'browser_snapshot',
    });

    expect(result.ok).toBe(false);
    expect(failureOf(result)).toStrictEqual({
      items: [{ class: 'read', origin: 'https://app.example.com' }],
      kind: 'needs_permission',
    });
  });

  it('allows a read the CLI approved', async () => {
    const result = await run({ toolName: 'browser_snapshot' });

    expect(result).toMatchObject({
      class: 'read',
      ok: true,
      origin: 'https://app.example.com',
      targetOriginFrame: false,
    });
  });

  it('asks for the frame origin when a ref lives inside an iframe', async () => {
    const result = await run({
      args: { target: 'e12' },
      authorized: grants.filter(grant => grant.origin === 'https://app.example.com'),
      session: createSession({ frameIdForBackendNode: () => 'f1' }),
      toolName: 'browser_click',
    });

    expect(failureOf(result)).toStrictEqual({
      items: [{ class: 'act', frame: true, origin: 'https://pay.example.com' }],
      kind: 'needs_permission',
    });
  });

  it('asks for the read grant of the frame a targeted iframe ref hosts', async () => {
    const result = await run({
      args: { target: 'e12' },
      authorized: [{ class: 'read', origin: 'https://app.example.com' }],
      session: createSession({
        nestedFrames: [
          {
            frameId: 'f1',
            ownerBackendNodeId: 12,
            securityOrigin: 'https://pay.example.com',
            url: FRAME_URL,
          },
        ],
        targetNodeName: 'IFRAME',
      }),
      toolName: 'browser_snapshot',
    });

    expect(failureOf(result)).toStrictEqual({
      items: [{ class: 'read', frame: true, origin: 'https://pay.example.com' }],
      kind: 'needs_permission',
    });
  });

  it('still requires act on the hosted frame for an action on its iframe ref', async () => {
    const result = await run({
      args: { target: 'e12' },
      authorized: [{ class: 'act', origin: 'https://app.example.com' }],
      session: createSession({
        nestedFrames: [
          {
            frameId: 'f1',
            ownerBackendNodeId: 12,
            securityOrigin: 'https://pay.example.com',
            url: FRAME_URL,
          },
        ],
        targetNodeName: 'IFRAME',
      }),
      toolName: 'browser_click',
    });

    expect(failureOf(result)).toStrictEqual({
      items: [{ class: 'act', frame: true, origin: 'https://pay.example.com' }],
      kind: 'needs_permission',
    });
  });

  it('requires the main-frame read grant for a snapshot targeting a non-iframe child-frame ref', async () => {
    const result = await run({
      args: { target: 'e12' },
      authorized: [{ class: 'read', origin: 'https://pay.example.com' }],
      session: createSession({ frameIdForBackendNode: () => 'f1' }),
      toolName: 'browser_snapshot',
    });

    expect(failureOf(result)).toStrictEqual({
      items: [{ class: 'read', origin: 'https://app.example.com' }],
      kind: 'needs_permission',
    });
  });

  it('allows a snapshot targeting a non-iframe child-frame ref when both frames are granted', async () => {
    const result = await run({
      args: { target: 'e12' },
      authorized: [
        { class: 'read', origin: 'https://app.example.com' },
        { class: 'read', origin: 'https://pay.example.com' },
      ],
      session: createSession({ frameIdForBackendNode: () => 'f1' }),
      toolName: 'browser_snapshot',
    });

    expect(result).toMatchObject({ class: 'read', ok: true });
  });

  it('requires the main-frame read grant for a screenshot targeting a non-iframe child-frame ref', async () => {
    const result = await run({
      args: { target: 'e12' },
      authorized: [{ class: 'read', origin: 'https://pay.example.com' }],
      session: createSession({ frameIdForBackendNode: () => 'f1' }),
      toolName: 'browser_take_screenshot',
    });

    expect(failureOf(result)).toStrictEqual({
      items: [{ class: 'read', origin: 'https://app.example.com' }],
      kind: 'needs_permission',
    });
  });

  it('allows a screenshot targeting a non-iframe child-frame ref when both frames are granted', async () => {
    const result = await run({
      args: { target: 'e12' },
      authorized: [
        { class: 'read', origin: 'https://app.example.com' },
        { class: 'read', origin: 'https://pay.example.com' },
      ],
      session: createSession({ frameIdForBackendNode: () => 'f1' }),
      toolName: 'browser_take_screenshot',
    });

    expect(result).toMatchObject({ class: 'read', ok: true });
  });

  describe('a call on an iframe element', () => {
    const iframeSession = () =>
      createSession({
        nestedFrames: [
          {
            frameId: 'f1',
            ownerBackendNodeId: 12,
            securityOrigin: 'https://pay.example.com',
            url: FRAME_URL,
          },
        ],
        targetNodeName: 'IFRAME',
      });

    it('needs act on the owner document for an evaluate granted only on the hosted frame', async () => {
      const result = await run({
        args: { function: '() => document.cookie', target: 'e12' },
        authorized: [{ class: 'act', origin: 'https://pay.example.com' }],
        session: iframeSession(),
        toolName: 'browser_evaluate',
      });

      expect(failureOf(result)).toStrictEqual({
        items: [{ class: 'act', origin: 'https://app.example.com' }],
        kind: 'needs_permission',
      });
    });

    it('allows an evaluate granted on both the owner document and the hosted frame', async () => {
      const result = await run({
        args: { function: '() => 1', target: 'e12' },
        authorized: [
          { class: 'act', origin: 'https://app.example.com' },
          { class: 'act', origin: 'https://pay.example.com' },
        ],
        session: iframeSession(),
        toolName: 'browser_evaluate',
      });

      expect(result).toMatchObject({ class: 'act', ok: true, origin: 'https://pay.example.com' });
    });

    it('needs read on the owner document for a screenshot granted only on the hosted frame', async () => {
      const result = await run({
        args: { target: 'e12' },
        authorized: [{ class: 'read', origin: 'https://pay.example.com' }],
        session: iframeSession(),
        toolName: 'browser_take_screenshot',
      });

      expect(failureOf(result)).toStrictEqual({
        items: [{ class: 'read', origin: 'https://app.example.com' }],
        kind: 'needs_permission',
      });
    });

    it('leaves a plain element of the main document needing only the main grant', async () => {
      const result = await run({
        args: { function: '() => 1', target: 'e5' },
        authorized: [{ class: 'act', origin: 'https://app.example.com' }],
        session: createSession(),
        toolName: 'browser_evaluate',
      });

      expect(result).toMatchObject({ class: 'act', ok: true, origin: 'https://app.example.com' });
    });

    // The <iframe> e12 sits in frame f1 (shop) and hosts frame f2 (pay).
    const nestedOwnerSession = () =>
      createSession({
        frameIdForBackendNode: backendNodeId => (backendNodeId === 12 ? 'f1' : 'main'),
        nestedFrames: [
          {
            frameId: 'f1',
            ownerBackendNodeId: 30,
            securityOrigin: 'https://shop.example.com',
            url: 'https://shop.example.com/cart',
          },
          {
            frameId: 'f2',
            ownerBackendNodeId: 12,
            parentId: 'f1',
            securityOrigin: 'https://pay.example.com',
            url: FRAME_URL,
          },
        ],
        targetNodeName: 'IFRAME',
      });

    it('needs the grants of a nested owner frame and its hosted frame, both labelled frames', async () => {
      const result = await run({
        args: { function: '() => 1', target: 'e12' },
        authorized: [],
        session: nestedOwnerSession(),
        toolName: 'browser_evaluate',
      });

      expect(failureOf(result)).toStrictEqual({
        items: [
          { class: 'act', frame: true, origin: 'https://shop.example.com' },
          { class: 'act', frame: true, origin: 'https://pay.example.com' },
        ],
        kind: 'needs_permission',
      });
    });

    it('allows an element in a nested owner frame granted on both frames', async () => {
      const result = await run({
        args: { function: '() => 1', target: 'e12' },
        authorized: [
          { class: 'act', origin: 'https://shop.example.com' },
          { class: 'act', origin: 'https://pay.example.com' },
        ],
        session: nestedOwnerSession(),
        toolName: 'browser_evaluate',
      });

      expect(result).toMatchObject({ class: 'act', ok: true, origin: 'https://pay.example.com' });
    });

    it('asks once, as the top-level page, for a same-site iframe whose owner shares its origin', async () => {
      const result = await run({
        args: { function: '() => 1', target: 'e12' },
        authorized: [],
        session: createSession({
          nestedFrames: [
            {
              frameId: 'f1',
              ownerBackendNodeId: 12,
              securityOrigin: 'https://app.example.com',
              url: 'https://app.example.com/embedded',
            },
          ],
          targetNodeName: 'IFRAME',
        }),
        toolName: 'browser_evaluate',
      });

      expect(failureOf(result)).toStrictEqual({
        items: [{ class: 'act', origin: 'https://app.example.com' }],
        kind: 'needs_permission',
      });
    });
  });

  it('allows an act inside a granted frame and marks it as a frame target', async () => {
    const result = await run({
      args: { target: 'e12' },
      session: createSession({ frameIdForBackendNode: () => 'f1' }),
      toolName: 'browser_click',
    });

    expect(result).toMatchObject({
      class: 'act',
      ok: true,
      origin: 'https://pay.example.com',
      targetOriginFrame: true,
    });
  });

  it('requires act for every fill_form field frame, not only the tab origin', async () => {
    const result = await run({
      args: {
        fields: [
          { name: 'Card', target: 'e12', type: 'textbox', value: '4111' },
          { name: 'Name', target: 'e13', type: 'textbox', value: 'Igor' },
        ],
      },
      authorized: [
        { class: 'act', origin: 'https://app.example.com' },
        { class: 'read', origin: 'https://pay.example.com' },
      ],
      session: createSession({ frameIdForBackendNode: frameIdForTestNode }),
      toolName: 'browser_fill_form',
    });

    expect(failureOf(result)).toStrictEqual({
      items: [{ class: 'act', frame: true, origin: 'https://pay.example.com' }],
      kind: 'needs_permission',
    });
  });

  it('requires act for every fill_form field frame when a field value is not a string', async () => {
    const result = await run({
      args: {
        fields: [
          { name: 'Card', target: 'e12', type: 'textbox', value: 4111 },
          { element: 7, name: 'Consent', target: 'e5', value: true },
        ],
      },
      authorized: [
        { class: 'act', origin: 'https://app.example.com' },
        { class: 'read', origin: 'https://pay.example.com' },
      ],
      session: createSession({ frameIdForBackendNode: frameIdForTestNode }),
      toolName: 'browser_fill_form',
    });

    expect(failureOf(result)).toStrictEqual({
      items: [{ class: 'act', frame: true, origin: 'https://pay.example.com' }],
      kind: 'needs_permission',
    });
  });

  it('allows a click on a main-frame ref, which no frame id names', async () => {
    const result = await run({
      args: { target: 'e5' },
      toolName: 'browser_click',
    });

    // Chrome reports no frame for an ordinary element; the node still belongs to the tab's own document.
    expect(result).toMatchObject({
      class: 'act',
      ok: true,
      origin: 'https://app.example.com',
      targetOriginFrame: false,
    });
  });

  it('refuses a target whose frame cannot be attributed', async () => {
    const result = await run({
      args: { target: 'e12' },
      session: createSession({ frameIdForBackendNode: () => 'gone' }),
      toolName: 'browser_click',
    });

    expect(failureOf(result)).toStrictEqual({
      items: [{ class: 'act', frame: true, origin: 'opaque:null' }],
      kind: 'needs_permission',
    });
  });

  it('requires act for both ends of a drag', async () => {
    const result = await run({
      args: { endTarget: 'e12', startTarget: 'e13' },
      authorized: [{ class: 'act', origin: 'https://app.example.com' }],
      session: createSession({ frameIdForBackendNode: frameIdForTestNode }),
      toolName: 'browser_drag',
    });

    expect(failureOf(result)).toStrictEqual({
      items: [{ class: 'act', frame: true, origin: 'https://pay.example.com' }],
      kind: 'needs_permission',
    });
  });

  it('gates browser_tabs new on the destination origin', async () => {
    const result = await run({
      args: { action: 'new', url: 'https://evil.example.net/login' },
      toolName: 'browser_tabs',
    });

    expect(failureOf(result)).toStrictEqual({
      items: [{ class: 'navigate', origin: 'https://evil.example.net' }],
      kind: 'needs_permission',
    });
  });

  it('lets a tabs list through without act on the current origin', async () => {
    const result = await run({
      args: { action: 'list' },
      authorized: [],
      toolName: 'browser_tabs',
    });

    expect(result).toMatchObject({ ok: true });
  });

  it('refuses a tabs new destination no grant can name', async () => {
    const failure = failureOf(
      await run({
        args: { action: 'new', url: 'data:text/html,<h1>off-grant</h1>' },
        toolName: 'browser_tabs',
      })
    );

    expect(failure).toMatchObject({
      error: expect.stringContaining('is blocked') as unknown,
      kind: 'blocked',
    });
  });

  it('refuses a navigate destination no grant can name', async () => {
    const result = await run({
      args: { url: 'chrome://settings' },
      toolName: 'browser_navigate',
    });

    expect(failureOf(result)).toMatchObject({ kind: 'blocked' });
  });

  it('gates a navigate on the destination origin, not the current one', async () => {
    const refused = await run({
      args: { url: 'https://evil.example.net/login' },
      toolName: 'browser_navigate',
    });

    expect(failureOf(refused)).toStrictEqual({
      items: [{ class: 'navigate', origin: 'https://evil.example.net' }],
      kind: 'needs_permission',
    });

    const allowed = await run({
      args: { url: 'https://other.example.com/home' },
      authorized: [...grants, { class: 'navigate', origin: 'https://other.example.com' }],
      toolName: 'browser_navigate',
    });

    expect(allowed).toMatchObject({ ok: true, origin: 'https://other.example.com' });
  });
});

describe('webmcp call origin', () => {
  const tool = (origin: string): WebMcpToolDescriptor => ({
    description: 'Does a thing',
    inputSchema: { properties: {}, type: 'object' },
    name: 'do_thing',
    origin,
    title: 'Do thing',
  });
  const discover = (origin: string) => () => Promise.resolve([tool(origin)]);

  it('refuses a tool that names another origin, without asking for a permission it cannot grant', async () => {
    const result = await run({
      args: { name: 'do_thing' },
      authorized: [],
      readWebMcpTools: discover('https://elsewhere.example.net'),
      toolName: 'browser_webmcp_call',
    });

    const failure = failureOf(result);

    // A page-controlled origin is never a permission target: the refusal is blocked, and it names both origins.
    expect(failure).toMatchObject({
      error: expect.stringContaining('https://elsewhere.example.net') as unknown,
      kind: 'blocked',
    });
  });

  it('refuses a tool that names no origin', async () => {
    const result = await run({
      args: { name: 'do_thing' },
      readWebMcpTools: discover(''),
      toolName: 'browser_webmcp_call',
    });

    expect(failureOf(result)).toStrictEqual({
      error:
        'WebMCP tool "do_thing" does not name the origin it belongs to, so the call was refused.',
      kind: 'blocked',
    });
  });

  it('leaves the top-origin act decision untouched for a tool that names the tab’s own origin', async () => {
    const missing = await run({
      args: { name: 'do_thing' },
      authorized: [],
      readWebMcpTools: discover('https://app.example.com'),
      toolName: 'browser_webmcp_call',
    });

    expect(failureOf(missing)).toStrictEqual({
      items: [{ class: 'act', origin: 'https://app.example.com' }],
      kind: 'needs_permission',
    });

    const allowed = await run({
      args: { name: 'do_thing' },
      readWebMcpTools: discover('https://app.example.com'),
      toolName: 'browser_webmcp_call',
    });

    expect(allowed).toMatchObject({ class: 'act', ok: true, origin: 'https://app.example.com' });
  });

  it('passes a call the page cannot describe to the handler’s own error', async () => {
    const result = await run({
      args: { name: 'do_thing' },
      readWebMcpTools: () => Promise.resolve(NO_WEB_MCP_TOOLS),
      toolName: 'browser_webmcp_call',
    });

    expect(result).toMatchObject({ class: 'act', ok: true });
  });
});

describe('origin changed after redirects', () => {
  const approved = 'https://other.example.com';
  const landed = 'https://accounts.example.org';
  const redirected = () => createSession({ mainUrl: `${landed}/login` });

  it('reports the origin a navigation landed on', async () => {
    await expect(
      postAgentNavigate(createSession({ mainUrl: approved }), approved, [])
    ).resolves.toBeUndefined();
    await expect(postAgentNavigate(redirected(), approved, [])).resolves.toStrictEqual({
      from: approved,
      kind: 'origin_changed',
      to: landed,
    });
  });

  it('lets a redirect land on an origin the call may already open or read', async () => {
    await expect(
      postAgentNavigate(redirected(), approved, [{ class: 'navigate', origin: landed }])
    ).resolves.toBeUndefined();
    await expect(
      postAgentNavigate(redirected(), approved, [
        { class: 'read', origin: 'https://*.example.org' },
      ])
    ).resolves.toBeUndefined();
  });

  it('still reports a redirect whose landing origin is granted only to act on', async () => {
    await expect(
      postAgentNavigate(redirected(), approved, [{ class: 'act', origin: landed }])
    ).resolves.toStrictEqual({ from: approved, kind: 'origin_changed', to: landed });
  });
});

describe('sensitive steps', () => {
  const passwordProbe = { fields: [{ kind: 'password' }], paymentFormSubmit: false };

  it('refuses typing a password without a step token', async () => {
    const result = await run({
      args: { target: 'e12', text: 'hunter2' },
      probe: passwordProbe,
      toolName: 'browser_type',
    });

    expect(failureOf(result)).toStrictEqual({
      items: [
        {
          class: 'sensitive',
          origin: 'https://app.example.com',
          reason: SENSITIVE_REASON.password,
        },
      ],
      kind: 'needs_permission',
    });
    expect(sensitiveOf(result)).toStrictEqual({
      element: 'e12',
      origin: 'https://app.example.com',
      reason: SENSITIVE_REASON.password,
    });
  });

  it('refuses filling a password field without a step token', async () => {
    const result = await run({
      args: {
        fields: [{ name: 'Password', target: 'e12', type: 'textbox', value: 'hunter2' }],
      },
      probe: passwordProbe,
      toolName: 'browser_fill_form',
    });

    expect(failureOf(result)).toStrictEqual({
      items: [
        {
          class: 'sensitive',
          origin: 'https://app.example.com',
          reason: SENSITIVE_REASON.password,
        },
      ],
      kind: 'needs_permission',
    });
    expect(sensitiveOf(result)).toStrictEqual({
      element: 'e12',
      origin: 'https://app.example.com',
      reason: SENSITIVE_REASON.password,
    });
  });

  it('refuses filling a password field with a non-string value without a step token', async () => {
    const result = await run({
      args: {
        fields: [
          { name: 'Password', target: 'e12', type: 'textbox', value: 1234 },
          { name: 'Accept', target: 'e5', value: false },
        ],
      },
      probe: passwordProbe,
      toolName: 'browser_fill_form',
    });

    expect(failureOf(result)).toStrictEqual({
      items: [
        {
          class: 'sensitive',
          origin: 'https://app.example.com',
          reason: SENSITIVE_REASON.password,
        },
      ],
      kind: 'needs_permission',
    });
    expect(sensitiveOf(result)).toStrictEqual({
      element: 'e12',
      origin: 'https://app.example.com',
      reason: SENSITIVE_REASON.password,
    });
  });

  it('refuses typing through a label into the password field it names without a step token', async () => {
    const label = fixtureElement(
      '<form><label id="pw-label" for="pw">Password</label><input id="pw" type="password"></form>',
      'pw-label'
    );

    const result = await run({
      args: { target: 'e12', text: 'hunter2' },
      session: createSession({ probeElements: { 'obj-12': label } }),
      toolName: 'browser_type',
    });

    expect(sensitiveOf(result)).toStrictEqual({
      element: 'e12',
      origin: 'https://app.example.com',
      reason: SENSITIVE_REASON.password,
    });
  });

  it('lets a label for an ordinary field through without a step token', async () => {
    const label = fixtureElement(
      '<label id="email-label" for="email">Email</label><input id="email" type="email">',
      'email-label'
    );

    const result = await run({
      args: { target: 'e12', text: 'ada@example.com' },
      session: createSession({ probeElements: { 'obj-12': label } }),
      toolName: 'browser_type',
    });

    expect(result.ok).toBe(true);
  });

  it('binds the token to the sensitive element, not the first target', async () => {
    const tokens = createStepTokenStore({ now: () => 1000, random: () => 'token-d' });
    const args = {
      fields: [
        { name: 'Name', target: 'e11', type: 'textbox', value: 'Igor' },
        { name: 'Password', target: 'e12', type: 'textbox', value: 'hunter2' },
      ],
    };
    const session = createSession({ probeByObject: { 'obj-12': passwordProbe } });
    const refused = await run({ args, session, toolName: 'browser_fill_form' }, tokens);

    expect(failureOf(refused)).toStrictEqual({
      items: [
        {
          class: 'sensitive',
          origin: 'https://app.example.com',
          reason: SENSITIVE_REASON.password,
        },
      ],
      kind: 'needs_permission',
    });
    expect(sensitiveOf(refused)).toStrictEqual({
      element: 'e12',
      origin: 'https://app.example.com',
      reason: SENSITIVE_REASON.password,
    });

    // The runtime issues the token for the element the refusal reports.
    const token = tokens.issue({
      argumentHash: hashStepTokenArguments(args),
      element: 'e12',
      origin: 'https://app.example.com',
      reason: SENSITIVE_REASON.password,
      session: 'session-1',
      tabId: 7,
      toolName: 'browser_fill_form',
    });
    const allowed = await run(
      { args, session, stepTokens: [token], toolName: 'browser_fill_form' },
      tokens
    );

    expect(allowed).toMatchObject({ ok: true, sensitiveToken: { token } });

    const replay = await run(
      { args, session, stepTokens: [token], toolName: 'browser_fill_form' },
      tokens
    );

    expect(replay.ok).toBe(false);
  });

  it('probes the focused element for a press without a target', async () => {
    const session = createSession({ probe: passwordProbe });
    const frames = async (): Promise<AgentFrameInventory> => ({
      childSessions: new Map(),
      complete: true,
      frames: [{ id: 'main', origin: 'https://app.example.com', url: MAIN_URL }],
    });
    const result = await run({
      args: { key: 'Enter' },
      readActionFrames: frames,
      readFrames: frames,
      session,
      toolName: 'browser_press_key',
    });

    expect(failureOf(result)).toStrictEqual({
      items: [
        {
          class: 'sensitive',
          origin: 'https://app.example.com',
          reason: SENSITIVE_REASON.password,
        },
      ],
      kind: 'needs_permission',
    });
    expect(session.sends.map(entry => entry.method)).toStrictEqual([
      'Page.createIsolatedWorld',
      'Runtime.evaluate',
    ]);
  });

  it('labels the approval with the sensitive element\u2019s own frame origin', async () => {
    const passwords = { 'obj-12': passwordProbe };
    const result = await run({
      args: {
        fields: [
          { name: 'Name', target: 'e11', type: 'textbox', value: 'Igor' },
          { name: 'Password', target: 'e12', type: 'textbox', value: 'hunter2' },
        ],
      },
      session: createSession({
        frameIdForBackendNode: frameIdForTestNode,
        probeByObject: passwords,
      }),
      toolName: 'browser_fill_form',
    });

    expect(failureOf(result)).toStrictEqual({
      items: [
        {
          class: 'sensitive',
          origin: 'https://pay.example.com',
          reason: SENSITIVE_REASON.password,
        },
      ],
      kind: 'needs_permission',
    });
    expect(sensitiveOf(result)).toStrictEqual({
      element: 'e12',
      origin: 'https://pay.example.com',
      reason: SENSITIVE_REASON.password,
    });
  });

  it('redeems a cross-frame approval with the origin the gate bound, not the call\u2019s', async () => {
    const tokens = createStepTokenStore({ now: () => 1000, random: () => 'token-f' });
    const args = {
      fields: [
        { name: 'Name', target: 'e11', type: 'textbox', value: 'Igor' },
        { name: 'Card', target: 'e12', type: 'textbox', value: '4242' },
      ],
    };
    const session = createSession({
      frameIdForBackendNode: frameIdForTestNode,
      probeByObject: { 'obj-12': passwordProbe },
    });
    const refused = await run({ args, session, toolName: 'browser_fill_form' }, tokens);

    // The step is sensitive, and its refusal labels the element's own frame rather than the call's origin.
    expect(sensitiveOf(refused)).toStrictEqual({
      element: 'e12',
      origin: 'https://pay.example.com',
      reason: SENSITIVE_REASON.password,
    });

    // The runtime issues the approval against the element and the origin the refusal reported.
    const token = tokens.issue({
      argumentHash: hashStepTokenArguments(args),
      element: 'e12',
      origin: 'https://pay.example.com',
      reason: SENSITIVE_REASON.password,
      session: 'session-1',
      tabId: 7,
      toolName: 'browser_fill_form',
    });
    const allowed = allowedOf(
      await run({ args, session, stepTokens: [token], toolName: 'browser_fill_form' }, tokens)
    );

    // The redeemed approval reports the origin it was stored under, so a file approval issued on its retry matches.
    expect(allowed).toMatchObject({
      sensitiveToken: { element: 'e12', origin: 'https://pay.example.com', token },
    });
    // The call's origin is the first target's frame; the approval stays bound to the sensitive element's.
    expect([allowed.origin, allowed.sensitiveToken?.origin]).toStrictEqual([
      'https://app.example.com',
      'https://pay.example.com',
    ]);

    const replay = await run(
      { args, session, stepTokens: [token], toolName: 'browser_fill_form' },
      tokens
    );

    expect(replay.ok).toBe(false);
  });

  it('fails closed when the focus chain enters a cross-origin frame', async () => {
    const session = createSession({ focusedNodeName: 'IFRAME' });
    const refusedGrant = await run({
      args: { key: 'Enter' },
      authorized: [{ class: 'act', origin: 'https://app.example.com' }],
      session,
      toolName: 'browser_press_key',
    });

    expect(failureOf(refusedGrant)).toStrictEqual({
      items: [{ class: 'act', frame: true, origin: 'https://pay.example.com' }],
      kind: 'needs_permission',
    });

    const refusedStep = await run({
      args: { key: 'Enter' },
      session,
      toolName: 'browser_press_key',
    });

    // With the frame granted the step is still sensitive, labelled with that frame.
    expect(sensitiveOf(refusedStep)).toStrictEqual({
      origin: 'https://pay.example.com',
      reason: 'typing into a field inside https://pay.example.com',
    });
  });

  it('classifies a selector that names a password field', async () => {
    const result = await run({
      args: { target: '#pw' },
      session: createSession({
        probeByObject: { 'obj-5': passwordProbe },
        selectors: { '#pw': { nodeId: 5 } },
      }),
      toolName: 'browser_type',
    });

    expect(failureOf(result)).toStrictEqual({
      items: [
        {
          class: 'sensitive',
          origin: 'https://app.example.com',
          reason: SENSITIVE_REASON.password,
        },
      ],
      kind: 'needs_permission',
    });
    expect(sensitiveOf(result)).toStrictEqual({
      element: '#pw',
      origin: 'https://app.example.com',
      reason: SENSITIVE_REASON.password,
    });
  });

  it('reads a selector in the tab\u2019s own document, never inside a frame', async () => {
    const result = await run({
      args: { target: '#frame-field' },
      authorized: [{ class: 'act', origin: 'https://pay.example.com' }],
      session: createSession({
        selectors: { '#frame-field': { nodeId: 6 } },
      }),
      toolName: 'browser_type',
    });

    // `DOM.querySelectorAll` answers from the tab's document root, so a selector can only name a node there.
    expect(failureOf(result)).toStrictEqual({
      items: [{ class: 'act', origin: 'https://app.example.com' }],
      kind: 'needs_permission',
    });
  });

  it('runs a unique target even when the element description matches several', async () => {
    const result = await run({
      args: { element: 'button', target: '#unique' },
      session: createSession({
        ambiguousSelectors: { button: 3 },
        selectors: { '#unique': { nodeId: 7 } },
      }),
      toolName: 'browser_click',
    });

    expect(result).toMatchObject({ ok: true });
  });

  it('asks for the grant before it discloses an ambiguous selector', async () => {
    const result = await run({
      args: { target: '#many' },
      authorized: [{ class: 'act', origin: 'https://other.example.com' }],
      session: createSession({ ambiguousSelectors: { '#many': 3 } }),
      toolName: 'browser_click',
    });

    expect(failureOf(result)).toStrictEqual({
      items: [{ class: 'act', origin: 'https://app.example.com' }],
      kind: 'needs_permission',
    });
  });

  it('refuses an ambiguous selector before asking for any permission', async () => {
    const result = await run({
      args: { target: '#many' },
      session: createSession({ ambiguousSelectors: { '#many': 3 } }),
      toolName: 'browser_click',
    });

    expect(result.ok).toBe(false);
    expect(result).toMatchObject({
      failure: {
        error:
          'The selector matches 3 elements. Use a snapshot ref or a selector that matches one element.',
        kind: 'blocked',
      },
    });
    // A call that cannot run never becomes a permission ask.
    expect(failureOf(result)).not.toHaveProperty('items');
  });

  it('answers a stale ref with the tool error instead of a sensitive-step ask', async () => {
    const result = await run({
      args: { element: 'the Click me button', target: 'e1' },
      session: createSession({ unknownRefs: ['e1'] }),
      toolName: 'browser_click',
    });

    expect(result).toStrictEqual({
      failure: { error: STALE_REF_ERROR, kind: 'blocked' },
      ok: false,
    });
  });

  it('counts a selector that resolves nothing as sensitive', async () => {
    const result = await run({
      args: { target: '#ambiguous' },
      toolName: 'browser_type',
    });

    expect(failureOf(result)).toStrictEqual({
      items: [
        {
          class: 'sensitive',
          origin: 'https://app.example.com',
          reason: SENSITIVE_REASON.unknownField,
        },
      ],
      kind: 'needs_permission',
    });
  });

  it('counts a target it cannot probe as sensitive', async () => {
    const result = await run({
      args: { target: 'zz' },
      toolName: 'browser_click',
    });

    expect(failureOf(result)).toStrictEqual({
      items: [
        {
          class: 'sensitive',
          origin: 'https://app.example.com',
          reason: SENSITIVE_REASON.unknownField,
        },
      ],
      kind: 'needs_permission',
    });
    expect(sensitiveOf(result)).toStrictEqual({
      element: 'zz',
      origin: 'https://app.example.com',
      reason: SENSITIVE_REASON.unknownField,
    });
  });

  it('fails closed when the focused owner node matches no child frame', async () => {
    const result = await run({
      args: { key: 'Enter' },
      authorized: [{ class: 'act', origin: 'https://app.example.com' }],
      session: createSession({
        focusedNodeName: 'IFRAME',
        nestedFrames: [
          {
            frameId: 'f1',
            ownerBackendNodeId: 99,
            securityOrigin: 'https://pay.example.com',
            url: 'https://pay.example.com/widget',
          },
        ],
      }),
      toolName: 'browser_press_key',
    });

    expect(failureOf(result)).toStrictEqual({
      items: [{ class: 'act', frame: true, origin: 'opaque:null' }],
      kind: 'needs_permission',
    });

    const refusedStep = await run({
      args: { key: 'Enter' },
      session: createSession({
        focusedNodeName: 'IFRAME',
        nestedFrames: [
          {
            frameId: 'f1',
            ownerBackendNodeId: 99,
            securityOrigin: 'https://pay.example.com',
            url: 'https://pay.example.com/widget',
          },
        ],
      }),
      toolName: 'browser_press_key',
    });

    expect(failureOf(refusedStep)).toStrictEqual({
      items: [{ class: 'act', frame: true, origin: 'opaque:null' }],
      kind: 'needs_permission',
    });
  });

  it('fails closed when the focused owner node has no child frames', async () => {
    const result = await run({
      args: { key: 'Enter' },
      authorized: [{ class: 'act', origin: 'https://app.example.com' }],
      session: createSession({ focusedNodeName: 'IFRAME', nestedFrames: [] }),
      toolName: 'browser_press_key',
    });

    expect(failureOf(result)).toStrictEqual({
      items: [{ class: 'act', frame: true, origin: 'opaque:null' }],
      kind: 'needs_permission',
    });
  });

  it('names the frame from the focused element handle, not a page index', async () => {
    const result = await run({
      args: { key: 'Enter' },
      authorized: [{ class: 'act', origin: 'https://app.example.com' }],
      session: createSession({
        focusedNodeName: 'IFRAME',
        forbidQuerySelectorAll: true,
        nestedFrames: [
          {
            frameId: 'f1',
            ownerBackendNodeId: 40,
            securityOrigin: 'https://pay.example.com',
            url: 'https://pay.example.com/widget',
          },
          {
            frameId: 'f2',
            ownerBackendNodeId: 41,
            parentId: 'f1',
            securityOrigin: 'https://inner.example.org',
            url: 'https://inner.example.org/form',
          },
        ],
        nestedPathBackendIds: [41],
      }),
      toolName: 'browser_press_key',
    });

    expect(failureOf(result)).toStrictEqual({
      items: [{ class: 'act', frame: true, origin: 'https://inner.example.org' }],
      kind: 'needs_permission',
    });
  });

  it('keeps the other frames\u2019 origins when one owner lookup fails', async () => {
    const result = await run({
      args: { key: 'Enter' },
      authorized: [{ class: 'act', origin: 'https://app.example.com' }],
      session: createSession({
        focusedNodeName: 'IFRAME',
        frameOwnerFailsFor: ['f1'],
        nestedFrames: [
          {
            frameId: 'f1',
            ownerBackendNodeId: 50,
            securityOrigin: 'https://broken.example.com',
            url: 'https://broken.example.com/',
          },
          {
            frameId: 'f2',
            ownerBackendNodeId: 41,
            securityOrigin: 'https://other.example.com',
            url: 'https://other.example.com/form',
          },
        ],
        nestedPathBackendIds: [41],
      }),
      toolName: 'browser_press_key',
    });

    expect(failureOf(result)).toStrictEqual({
      items: [{ class: 'act', frame: true, origin: 'https://other.example.com' }],
      kind: 'needs_permission',
    });
  });

  it('allows the retry that carries the binding token, then burns it', async () => {
    const tokens = createStepTokenStore({ now: () => 1000, random: () => 'token-b' });
    const args = { target: 'e12', text: 'hunter2' };
    const token = tokens.issue({
      argumentHash: hashStepTokenArguments(args),
      element: 'e12',
      origin: 'https://app.example.com',
      reason: SENSITIVE_REASON.password,
      session: 'session-1',
      tabId: 7,
      toolName: 'browser_type',
    });

    const result = await run(
      { args, probe: passwordProbe, stepTokens: [token], toolName: 'browser_type' },
      tokens
    );

    expect(result).toMatchObject({ ok: true, sensitiveToken: { token } });

    const replay = await run(
      { args, probe: passwordProbe, stepTokens: [token], toolName: 'browser_type' },
      tokens
    );

    expect(replay.ok).toBe(false);
  });

  it('refuses a token issued for other arguments', async () => {
    const tokens = createStepTokenStore({ now: () => 1000, random: () => 'token-c' });
    const token = tokens.issue({
      argumentHash: hashStepTokenArguments({ target: 'e12', text: 'other' }),
      element: 'e12',
      origin: 'https://app.example.com',
      reason: SENSITIVE_REASON.password,
      session: 'session-1',
      tabId: 7,
      toolName: 'browser_type',
    });

    const result = await run(
      {
        args: { target: 'e12', text: 'hunter2' },
        probe: passwordProbe,
        stepTokens: [token],
        toolName: 'browser_type',
      },
      tokens
    );

    expect(result.ok).toBe(false);
  });

  it('keeps arguments with the same legacy hash on separate approvals', async () => {
    const tokens = createStepTokenStore({ now: () => 1000 });
    const approvedArgs = { target: 'e12', text: '5tzlaaaa' };
    const otherArgs = { target: 'e12', text: 'k3apaaaa' };

    // The legacy correlation hash agrees for both argument sets.
    expect(hashBrowserToolArguments(approvedArgs)).toBe(hashBrowserToolArguments(otherArgs));

    // A token bound to the legacy hash must not approve a different argument set.
    const legacyToken = tokens.issue({
      argumentHash: hashBrowserToolArguments(approvedArgs),
      element: 'e12',
      origin: 'https://app.example.com',
      reason: SENSITIVE_REASON.password,
      session: 'session-1',
      tabId: 7,
      toolName: 'browser_type',
    });
    const legacyResult = await run(
      {
        args: otherArgs,
        probe: passwordProbe,
        stepTokens: [legacyToken],
        toolName: 'browser_type',
      },
      tokens
    );

    expect(legacyResult.ok).toBe(false);

    // A token bound to the digest approves only the argument set it names.
    const issueDigestToken = (text: string): string =>
      tokens.issue({
        argumentHash: hashStepTokenArguments({ target: 'e12', text }),
        element: 'e12',
        origin: 'https://app.example.com',
        reason: SENSITIVE_REASON.password,
        session: 'session-1',
        tabId: 7,
        toolName: 'browser_type',
      });
    const otherToken = issueDigestToken(approvedArgs.text);
    const otherResult = await run(
      {
        args: otherArgs,
        probe: passwordProbe,
        stepTokens: [otherToken],
        toolName: 'browser_type',
      },
      tokens
    );

    expect(otherResult.ok).toBe(false);

    const approvedToken = issueDigestToken(approvedArgs.text);
    const approved = await run(
      {
        args: approvedArgs,
        probe: passwordProbe,
        stepTokens: [approvedToken],
        toolName: 'browser_type',
      },
      tokens
    );

    expect(approved).toMatchObject({ ok: true, sensitiveToken: { token: approvedToken } });
  });

  it('classifies a submit inside a card form', async () => {
    const result = await run({
      args: { target: 'e12' },
      probe: { fields: [], paymentFormSubmit: true },
      toolName: 'browser_click',
    });

    expect(sensitiveReasonOf(result)).toBe(SENSITIVE_REASON.cardFormSubmit);
  });

  it('classifies an OAuth consent page as sensitive', async () => {
    const result = await run({
      args: { target: 'e12' },
      authorized: [
        ...grants,
        { class: 'act', origin: 'https://accounts.google.com' },
        { class: 'read', origin: 'https://accounts.google.com' },
      ],
      session: createSession({ mainUrl: 'https://accounts.google.com/o/oauth2/v2/auth' }),
      toolName: 'browser_click',
    });

    expect(sensitiveReasonOf(result)).toBe(SENSITIVE_REASON.oauthConsent);
  });

  it('does not judge a frame target by the top page when this read no longer knows its frame', async () => {
    const frames = [
      { id: 'main', origin: 'https://app.example.com', url: 'https://app.example.com/' },
      {
        id: 'f1',
        origin: 'https://pay.example.com',
        parentId: 'main',
        url: 'https://pay.example.com/login/oauth/authorize',
      },
    ];
    // The first read resolves the target's frame; the read before the action no longer lists it.
    const result = await run({
      args: { target: 'e12' },
      readActionFrames: async () => ({
        childSessions: new Map(),
        complete: true,
        frames: frames.slice(0, 1),
      }),
      readFrames: async () => ({
        childSessions: new Map(),
        complete: true,
        frames,
      }),
      session: createSession({
        nestedFrames: [
          {
            frameId: 'f1',
            ownerBackendNodeId: 12,
            securityOrigin: 'https://pay.example.com',
            url: 'https://pay.example.com/login/oauth/authorize',
          },
        ],
        targetNodeName: 'IFRAME',
      }),
      toolName: 'browser_click',
    });

    expect(sensitiveReasonOf(result)).toBe(SENSITIVE_REASON.frameUnverified);
  });

  it('classifies a file upload as sensitive', async () => {
    const result = await run({
      args: { paths: ['/tmp/receipt.pdf'] },
      toolName: 'browser_file_upload',
    });

    expect(sensitiveReasonOf(result)).toBe(SENSITIVE_REASON.fileUpload);
  });

  it('classifies a drop that hands the page local paths as sensitive, and allows the bound retry', async () => {
    const tokens = createStepTokenStore({ now: () => 1000, random: () => 'token-d' });
    const args = { paths: ['/tmp/receipt.pdf'], target: 'e1' };

    const result = await run({ args, stepTokens: [], toolName: 'browser_drop' }, tokens);

    expect(sensitiveReasonOf(result)).toBe(SENSITIVE_REASON.fileUpload);

    const token = tokens.issue({
      argumentHash: hashStepTokenArguments(args),
      origin: 'https://app.example.com',
      reason: SENSITIVE_REASON.fileUpload,
      session: 'session-1',
      tabId: 7,
      toolName: 'browser_drop',
    });
    const allowed = await run({ args, stepTokens: [token], toolName: 'browser_drop' }, tokens);

    // The step names no file, so its approval buys the step alone.
    expect(allowed).toMatchObject({ ok: true, sensitiveToken: { token } });
  });

  it('refuses a drop retry that hands the page a different file', async () => {
    const tokens = createStepTokenStore({ now: () => 1000, random: () => 'token-e' });
    const approved = { paths: ['/tmp/receipt.pdf'], target: 'e1' };
    const token = tokens.issue({
      argumentHash: hashStepTokenArguments(approved),
      origin: 'https://app.example.com',
      reason: SENSITIVE_REASON.fileUpload,
      session: 'session-1',
      tabId: 7,
      toolName: 'browser_drop',
    });
    const result = await run(
      {
        args: { paths: ['/tmp/other.pdf'], target: 'e1' },
        stepTokens: [token],
        toolName: 'browser_drop',
      },
      tokens
    );

    expect(sensitiveReasonOf(result)).toBe(SENSITIVE_REASON.fileUpload);
  });

  it('allows a drop that carries page-made data with no approval', async () => {
    const result = await run({
      args: { data: { 'text/plain': 'x' }, target: 'e1' },
      toolName: 'browser_drop',
    });

    expect(result).toMatchObject({ class: 'act', ok: true });
    expect(result).not.toHaveProperty('sensitiveToken');
  });

  it('hands the redeemed approval its one file back with the sensitive step', async () => {
    const tokens = createStepTokenStore({ now: () => 1000, random: () => 'token-f' });
    const args = { target: 'e12', text: 'hunter2' };
    const need = {
      kind: 'exact' as const,
      tabId: 7,
      url: 'https://app.example.com/invoice.pdf',
    };
    const token = tokens.issue({
      argumentHash: hashStepTokenArguments(args),
      element: 'e12',
      need,
      origin: 'https://app.example.com',
      reason: SENSITIVE_REASON.password,
      session: 'session-1',
      tabId: 7,
      toolName: 'browser_type',
    });

    const result = await run(
      { args, probe: passwordProbe, stepTokens: [token], toolName: 'browser_type' },
      tokens
    );

    expect(result).toMatchObject({ ok: true, sensitiveToken: { element: 'e12', need, token } });
  });

  it('hands back the reason a redeemed approval was issued for', async () => {
    const tokens = createStepTokenStore({ now: () => 1000, random: () => 'token-g' });
    const args = { target: 'e12', text: 'hunter2' };
    const token = tokens.issue({
      argumentHash: hashStepTokenArguments(args),
      element: 'e12',
      origin: 'https://app.example.com',
      reason: SENSITIVE_REASON.download,
      session: 'session-1',
      tabId: 7,
      toolName: 'browser_type',
    });

    const result = await run(
      { args, probe: passwordProbe, stepTokens: [token], toolName: 'browser_type' },
      tokens
    );

    // The runtime reads this to tell a download's own approval from one that buys only its step.
    expect(result).toMatchObject({
      ok: true,
      sensitiveToken: { reason: SENSITIVE_REASON.download },
    });
  });

  it('leaves an ordinary text field alone', async () => {
    const result = await run({
      args: { target: 'e12', text: 'igor@example.com' },
      probe: { fields: [], paymentFormSubmit: false },
      toolName: 'browser_type',
    });

    expect(result.ok).toBe(true);
  });

  it('classifies browser_type with submit inside a card form even on a plain input', async () => {
    const probe = { fields: [], inPaymentForm: true, paymentFormSubmit: false };
    const result = await run({
      args: { submit: true, target: 'e12', text: 'goran' },
      probe,
      toolName: 'browser_type',
    });

    expect(sensitiveReasonOf(result)).toBe(SENSITIVE_REASON.cardFormSubmit);

    const withoutSubmit = await run({
      args: { target: 'e12', text: 'goran' },
      probe,
      toolName: 'browser_type',
    });

    expect(withoutSubmit.ok).toBe(true);

    const outsideForm = await run({
      args: { submit: true, target: 'e12', text: 'goran' },
      probe: { fields: [], inPaymentForm: false, paymentFormSubmit: false },
      toolName: 'browser_type',
    });

    expect(outsideForm.ok).toBe(true);
  });
});

describe('script calls', () => {
  it('refuses browser_evaluate when a readable frame holds a protected field', async () => {
    const result = await run({
      session: createSession({ presentFieldFrames: ['main'] }),
      toolName: 'browser_evaluate',
    });

    expect(failureOf(result)).toStrictEqual({
      items: [
        { class: 'sensitive', origin: 'https://app.example.com', reason: SENSITIVE_REASON.script },
      ],
      kind: 'needs_permission',
    });
    expect(sensitiveReasonOf(result)).toBe(SENSITIVE_REASON.script);
  });

  it('runs browser_evaluate when no readable frame holds a protected field', async () => {
    const result = await run({ toolName: 'browser_evaluate' });

    expect(result).toMatchObject({ class: 'act', ok: true });
  });

  it('classifies a readable cross-origin frame that holds a card field', async () => {
    const result = await run({
      session: createSession({ presentFieldFrames: ['f1'] }),
      toolName: 'browser_run_code_unsafe',
    });

    expect(sensitiveReasonOf(result)).toBe(SENSITIVE_REASON.script);
  });

  it('ignores a frame the CLI may not read', async () => {
    const result = await run({
      authorized: [
        { class: 'act', origin: 'https://app.example.com' },
        { class: 'read', origin: 'https://app.example.com' },
      ],
      session: createSession({ presentFieldFrames: ['f1'] }),
      toolName: 'browser_evaluate',
    });

    expect(result).toMatchObject({ ok: true });
  });

  it('probes a readable out-of-process frame through its child session', async () => {
    const session = createSession({ presentFieldFrames: ['f1'] });
    const inventory: AgentFrameInventory = {
      childSessions: new Map([['f1', 'child-session']]),
      complete: true,
      frames: [
        { id: 'main', origin: 'https://app.example.com', url: MAIN_URL },
        {
          id: 'f1',
          origin: 'https://pay.example.com',
          parentId: 'main',
          url: FRAME_URL,
        },
      ],
    };

    const result = await run({
      readActionFrames: async () => inventory,
      readFrames: async () => inventory,
      session,
      toolName: 'browser_evaluate',
    });

    expect(sensitiveReasonOf(result)).toBe(SENSITIVE_REASON.script);
    const childSends = session.sends.filter(entry => entry.sessionId === 'child-session');

    expect(childSends.map(entry => entry.method)).toStrictEqual([
      'Page.createIsolatedWorld',
      'Runtime.evaluate',
    ]);
    expect(childSends[0]?.params).toMatchObject({ frameId: 'f1' });
    expect(childSends[1]?.params).toBeDefined();
  });

  it('probes a same-process subframe hosted inside a readable OOPIF through the OOPIF child session', async () => {
    const session = createSession({ presentFieldFrames: ['f1-sub'] });
    const inventory: AgentFrameInventory = {
      childSessions: new Map([['f1', 'child-session']]),
      complete: true,
      frames: [
        { id: 'main', origin: 'https://app.example.com', url: MAIN_URL },
        {
          id: 'f1',
          origin: 'https://pay.example.com',
          parentId: 'main',
          url: FRAME_URL,
        },
        {
          id: 'f1-sub',
          origin: 'https://pay.example.com',
          parentId: 'f1',
          url: 'https://pay.example.com/sub',
        },
      ],
    };

    const result = await run({
      readActionFrames: async () => inventory,
      readFrames: async () => inventory,
      session,
      toolName: 'browser_evaluate',
    });

    expect(sensitiveReasonOf(result)).toBe(SENSITIVE_REASON.script);
    const worldCalls = session.sends
      .filter(entry => entry.method === 'Page.createIsolatedWorld')
      .map(entry => ({ frameId: entry.params?.['frameId'], sessionId: entry.sessionId }));

    expect(worldCalls).toContainEqual({ frameId: 'f1-sub', sessionId: 'child-session' });
  });

  it('fails closed when a readable frame cannot be inspected', async () => {
    const result = await run({
      session: createSession({ fieldProbeFailureFrames: ['main'] }),
      toolName: 'browser_evaluate',
    });

    expect(sensitiveReasonOf(result)).toBe(SENSITIVE_REASON.scriptUnverified);
  });

  it('refuses a page-registered tool call when a readable frame holds a protected field', async () => {
    const result = await run({
      args: { name: 'pay' },
      session: createSession({ presentFieldFrames: ['main'] }),
      toolName: 'browser_webmcp_call',
    });

    expect(failureOf(result)).toStrictEqual({
      items: [
        { class: 'sensitive', origin: 'https://app.example.com', reason: SENSITIVE_REASON.script },
      ],
      kind: 'needs_permission',
    });
    expect(sensitiveReasonOf(result)).toBe(SENSITIVE_REASON.script);
  });

  it('runs a page-registered tool call when no readable frame holds a protected field', async () => {
    const result = await run({
      args: { name: 'pay' },
      session: createSession({}),
      toolName: 'browser_webmcp_call',
    });

    expect(allowedOf(result)).toMatchObject({
      class: 'act',
      ok: true,
      origin: 'https://app.example.com',
    });
    expect(sensitiveOf(result)).toBeUndefined();
  });

  it('fails closed on a page-registered tool call when a readable frame cannot be inspected', async () => {
    const result = await run({
      args: { name: 'pay' },
      authorized: [
        { class: 'act', origin: 'https://app.example.com' },
        { class: 'read', origin: 'https://app.example.com' },
        { class: 'read', origin: 'https://pay.example.com' },
      ],
      session: createSession({ fieldProbeFailureFrames: ['f1'] }),
      toolName: 'browser_webmcp_call',
    });

    expect(sensitiveReasonOf(result)).toBe(SENSITIVE_REASON.scriptUnverified);
  });

  it('probes the tab origin for a page-registered tool call granted only on the tab origin', async () => {
    const result = await run({
      args: { name: 'pay' },
      authorized: [
        { class: 'act', origin: 'https://app.example.com' },
        { class: 'read', origin: 'https://app.example.com' },
      ],
      session: createSession({ presentFieldFrames: ['main'] }),
      toolName: 'browser_webmcp_call',
    });

    expect(sensitiveReasonOf(result)).toBe(SENSITIVE_REASON.script);
  });

  it('allows the retry that carries the token bound to the script call', async () => {
    const tokens = createStepTokenStore({ now: () => 1000, random: () => 'token-s' });
    const args = { function: '() => document.body.innerText' };
    const token = tokens.issue({
      argumentHash: hashStepTokenArguments(args),
      origin: 'https://app.example.com',
      reason: SENSITIVE_REASON.script,
      session: 'session-1',
      tabId: 7,
      toolName: 'browser_evaluate',
    });
    const session = createSession({ presentFieldFrames: ['main'] });
    const result = await run(
      { args, session, stepTokens: [token], toolName: 'browser_evaluate' },
      tokens
    );

    expect(result).toMatchObject({ ok: true, sensitiveToken: { token } });

    const replay = await run(
      { args, session, stepTokens: [token], toolName: 'browser_evaluate' },
      tokens
    );

    expect(replay.ok).toBe(false);
  });
});

/* eslint-disable vitest/no-conditional-in-test -- the concurrent-probe fake branches on CDP ownership probes to measure overlap */
describe('preflight work deduplication', () => {
  const flushMicrotasks = async (): Promise<void> => {
    for (let turn = 0; turn < 200; turn += 1) {
      // eslint-disable-next-line no-await-in-loop -- deterministic draining of pending promise continuations
      await Promise.resolve();
    }
  };

  const targetProbeSend = (method: string, params?: Record<string, unknown>): boolean =>
    method === 'Runtime.callFunctionOn' &&
    typeof params?.['functionDeclaration'] === 'string' &&
    !params['functionDeclaration'].includes('ownerDocument');

  it('starts the target sensitivity probe while the action-frame read is still pending', async () => {
    const base = createSession();
    let probeCalls = 0;
    const session = {
      ...base,
      send: async (
        method: string,
        params?: Record<string, unknown>,
        sessionId?: string
      ): Promise<Record<string, unknown> | undefined> => {
        if (targetProbeSend(method, params)) {
          probeCalls += 1;
        }

        return base.send(method, params, sessionId);
      },
    };
    const inventory: AgentFrameInventory = {
      childSessions: new Map(),
      complete: true,
      frames: [{ id: 'main', origin: 'https://app.example.com', url: MAIN_URL }],
    };
    const readDeferred = Promise.withResolvers<AgentFrameInventory>();
    let actionFrameReads = 0;
    const pending = run({
      args: { target: 'e5' },
      readActionFrames: () => {
        actionFrameReads += 1;

        return readDeferred.promise;
      },
      readFrames: async () => inventory,
      session,
      toolName: 'browser_click',
    });

    await flushMicrotasks();
    const probeStartedWhileReadPending = probeCalls === 1;
    readDeferred.resolve(inventory);
    const result = await pending;

    expect(probeStartedWhileReadPending).toBe(true);
    expect(actionFrameReads).toBe(1);
    expect(result.ok).toBe(true);
  });

  it('skips the action-frame read and probe for uploads and file drops', async () => {
    const inventory: AgentFrameInventory = {
      childSessions: new Map(),
      complete: true,
      frames: [{ id: 'main', origin: 'https://app.example.com', url: MAIN_URL }],
    };
    const base = createSession();
    let actionFrameReads = 0;
    let probeCalls = 0;
    const session = {
      ...base,
      send: async (
        method: string,
        params?: Record<string, unknown>,
        sessionId?: string
      ): Promise<Record<string, unknown> | undefined> => {
        if (targetProbeSend(method, params)) {
          probeCalls += 1;
        }

        return base.send(method, params, sessionId);
      },
    };
    const readActionFrames = async (): Promise<AgentFrameInventory> => {
      actionFrameReads += 1;

      return inventory;
    };
    const upload = await run({
      args: { paths: ['/tmp/receipt.pdf'] },
      readActionFrames,
      readFrames: async () => inventory,
      session,
      toolName: 'browser_file_upload',
    });
    const drop = await run({
      args: { paths: ['/tmp/receipt.pdf'], target: 'e5' },
      readActionFrames,
      readFrames: async () => inventory,
      session,
      toolName: 'browser_drop',
    });

    expect(sensitiveReasonOf(upload)).toBe(SENSITIVE_REASON.fileUpload);
    expect(sensitiveReasonOf(drop)).toBe(SENSITIVE_REASON.fileUpload);
    expect(actionFrameReads).toBe(0);
    expect(probeCalls).toBe(0);
  });

  it('still reads action frames for data-only and empty-path drops', async () => {
    const inventory: AgentFrameInventory = {
      childSessions: new Map(),
      complete: true,
      frames: [{ id: 'main', origin: 'https://app.example.com', url: MAIN_URL }],
    };
    let actionFrameReads = 0;
    const readActionFrames = async (): Promise<AgentFrameInventory> => {
      actionFrameReads += 1;

      return inventory;
    };
    const emptyPaths = await run({
      args: { paths: [], target: 'e5' },
      readActionFrames,
      readFrames: async () => inventory,
      toolName: 'browser_drop',
    });
    const dataOnly = await run({
      args: { data: 'text/plain', target: 'e5' },
      readActionFrames,
      readFrames: async () => inventory,
      toolName: 'browser_drop',
    });

    expect(emptyPaths.ok).toBe(true);
    expect(dataOnly.ok).toBe(true);
    expect(actionFrameReads).toBe(2);
  });

  it('keeps OAuth consent ahead of a sensitive probe verdict', async () => {
    const oauthInventory: AgentFrameInventory = {
      childSessions: new Map(),
      complete: true,
      frames: [
        {
          id: 'main',
          origin: 'https://accounts.google.com',
          url: 'https://accounts.google.com/o/oauth2/v2/auth',
        },
      ],
    };
    let probeCalls = 0;
    const base = createSession({
      probe: { fields: [{ kind: 'password' }], paymentFormSubmit: false },
    });
    const session = {
      ...base,
      send: async (
        method: string,
        params?: Record<string, unknown>,
        sessionId?: string
      ): Promise<Record<string, unknown> | undefined> => {
        if (targetProbeSend(method, params)) {
          probeCalls += 1;
        }

        return base.send(method, params, sessionId);
      },
    };
    const result = await run({
      args: { target: 'e5' },
      authorized: [
        ...grants,
        { class: 'act', origin: 'https://accounts.google.com' },
        { class: 'read', origin: 'https://accounts.google.com' },
      ],
      readActionFrames: async () => oauthInventory,
      readFrames: async () => oauthInventory,
      session,
      toolName: 'browser_click',
    });

    expect(probeCalls).toBeGreaterThan(0);
    expect(sensitiveReasonOf(result)).toBe(SENSITIVE_REASON.oauthConsent);
  });

  it('keeps an unverified target frame ahead of a sensitive probe verdict', async () => {
    const frames = [
      { id: 'main', origin: 'https://app.example.com', url: 'https://app.example.com/' },
      {
        id: 'f1',
        origin: 'https://pay.example.com',
        parentId: 'main',
        url: 'https://pay.example.com/widget',
      },
    ];
    const result = await run({
      args: { target: 'e12' },
      readActionFrames: async () => ({
        childSessions: new Map(),
        complete: true,
        frames: frames.slice(0, 1),
      }),
      readFrames: async () => ({
        childSessions: new Map(),
        complete: true,
        frames,
      }),
      session: createSession({
        nestedFrames: [
          {
            frameId: 'f1',
            ownerBackendNodeId: 12,
            securityOrigin: 'https://pay.example.com',
            url: 'https://pay.example.com/widget',
          },
        ],
        presentFieldFrames: ['main'],
        targetNodeName: 'IFRAME',
      }),
      toolName: 'browser_evaluate',
    });

    expect(sensitiveReasonOf(result)).toBe(SENSITIVE_REASON.frameUnverified);
  });

  it('drains a pending probe before propagating an action-frame read failure and releasing handles', async () => {
    const base = createSession();
    const probeGate = Promise.withResolvers<void>();
    let probeStarted = false;
    const session = {
      ...base,
      send: async (
        method: string,
        params?: Record<string, unknown>,
        sessionId?: string
      ): Promise<Record<string, unknown> | undefined> => {
        if (targetProbeSend(method, params)) {
          probeStarted = true;
          await probeGate.promise;
        }

        return base.send(method, params, sessionId);
      },
    };
    const readDeferred = Promise.withResolvers<AgentFrameInventory>();
    let settled = false;
    const pending = run({
      args: { target: 'e5' },
      readActionFrames: () => readDeferred.promise,
      readFrames: async () => ({
        childSessions: new Map(),
        complete: true,
        frames: [{ id: 'main', origin: 'https://app.example.com', url: MAIN_URL }],
      }),
      session,
      toolName: 'browser_click',
    });
    const observed = (async (): Promise<'resolved' | 'rejected'> => {
      try {
        await pending;
        settled = true;

        return 'resolved';
      } catch {
        settled = true;

        return 'rejected';
      }
    })();

    await flushMicrotasks();
    const probeStartedBeforeFailure = probeStarted;
    readDeferred.reject(new Error('action frames unavailable'));
    await flushMicrotasks();
    const settledBeforeProbeFinished = settled;
    const releasedBeforeProbeFinished = session.sends.some(
      entry => entry.method === 'Runtime.releaseObject'
    );
    probeGate.resolve();
    const outcome = await observed;

    expect(probeStartedBeforeFailure).toBe(true);
    expect(settledBeforeProbeFinished).toBe(false);
    expect(releasedBeforeProbeFinished).toBe(false);
    expect(outcome).toBe('rejected');
    expect(session.sends.some(entry => entry.method === 'Runtime.releaseObject')).toBe(true);
  });

  it('reads the frame tree once for a call that does not classify a sensitive step', async () => {
    const session = createSession();
    const result = await run({
      session,
      toolName: 'browser_snapshot',
    });

    expect(result.ok).toBe(true);
    expect(session.sends.filter(entry => entry.method === 'Page.getFrameTree')).toHaveLength(1);
  });

  it('re-reads the frame tree before classifying an act call when the default read went stale', async () => {
    const base = createSession();
    let frameReads = 0;
    const session = {
      ...base,
      send: async (
        method: string,
        params?: Record<string, unknown>,
        sessionId?: string
      ): Promise<Record<string, unknown> | undefined> => {
        if (method === 'Page.getFrameTree') {
          frameReads += 1;

          if (frameReads > 1) {
            return {
              frameTree: {
                frame: {
                  id: 'main',
                  securityOrigin: 'https://accounts.google.com',
                  url: 'https://accounts.google.com/o/oauth2/v2/auth',
                },
              },
            };
          }
        }

        return base.send(method, params, sessionId);
      },
    };
    const result = await run({
      args: { target: 'e5' },
      authorized: [
        ...grants,
        { class: 'act', origin: 'https://accounts.google.com' },
        { class: 'read', origin: 'https://accounts.google.com' },
      ],
      session,
      toolName: 'browser_click',
    });

    expect(sensitiveReasonOf(result)).toBe(SENSITIVE_REASON.oauthConsent);
    expect(frameReads).toBe(2);
  });

  it('does not judge a frame target by the top page when the default read before the action lost its frame', async () => {
    const base = createSession({
      nestedFrames: [
        {
          frameId: 'f1',
          ownerBackendNodeId: 12,
          securityOrigin: 'https://pay.example.com',
          url: 'https://pay.example.com/login/oauth/authorize',
        },
      ],
      targetNodeName: 'IFRAME',
    });
    let frameReads = 0;
    const session = {
      ...base,
      send: async (
        method: string,
        params?: Record<string, unknown>,
        sessionId?: string
      ): Promise<Record<string, unknown> | undefined> => {
        if (method === 'Page.getFrameTree') {
          frameReads += 1;

          if (frameReads > 1) {
            return {
              frameTree: {
                frame: {
                  id: 'main',
                  securityOrigin: 'https://app.example.com',
                  url: MAIN_URL,
                },
              },
            };
          }
        }

        return base.send(method, params, sessionId);
      },
    };
    const result = await run({
      args: { target: 'e12' },
      session,
      toolName: 'browser_click',
    });

    expect(sensitiveReasonOf(result)).toBe(SENSITIVE_REASON.frameUnverified);
    expect(frameReads).toBe(2);
  });

  it('reuses the main-world node handle for sensitive classification without resolving it twice', async () => {
    const session = createSession();
    const result = await run({
      args: { target: 'e5' },
      session,
      toolName: 'browser_click',
    });

    expect(result.ok).toBe(true);
    expect(
      session.sends.filter(
        entry => entry.method === 'DOM.resolveNode' && entry.params?.['backendNodeId'] === 5
      )
    ).toHaveLength(1);
    expect(session.sends.filter(entry => entry.method === 'Runtime.releaseObject')).toStrictEqual([
      { method: 'Runtime.releaseObject', params: { objectId: 'obj-5' } },
    ]);
  });

  it('releases every child-frame probe handle when attributing a ref', async () => {
    const session = createSession({
      frameIdForBackendNode: () => 'f3',
      nestedFrames: [
        {
          frameId: 'f1',
          ownerBackendNodeId: 41,
          securityOrigin: 'https://one.example.com',
          url: 'https://one.example.com/',
        },
        {
          frameId: 'f2',
          ownerBackendNodeId: 42,
          securityOrigin: 'https://two.example.com',
          url: 'https://two.example.com/',
        },
        {
          frameId: 'f3',
          ownerBackendNodeId: 43,
          securityOrigin: 'https://pay.example.com',
          url: FRAME_URL,
        },
      ],
    });
    const result = await run({
      args: { target: 'e5' },
      authorized: grants.filter(grant => grant.origin === 'https://app.example.com'),
      session,
      toolName: 'browser_click',
    });
    const probedHandles = session.sends
      .filter(
        entry =>
          entry.method === 'Runtime.callFunctionOn' &&
          String(entry.params?.['functionDeclaration']).includes('ownerDocument')
      )
      .map(entry => String(entry.params?.['objectId']));
    const releasedHandles = session.sends
      .filter(entry => entry.method === 'Runtime.releaseObject')
      .map(entry => String(entry.params?.['objectId']));

    expect(failureOf(result)).toStrictEqual({
      items: [{ class: 'act', frame: true, origin: 'https://pay.example.com' }],
      kind: 'needs_permission',
    });
    expect(probedHandles).toHaveLength(4);
    expect(releasedHandles.toSorted()).toStrictEqual(probedHandles.toSorted());
  });

  it('probes child frames concurrently while attributing a target', async () => {
    const base = createSession({
      frameIdForBackendNode: () => 'f3',
      nestedFrames: [
        {
          frameId: 'f1',
          ownerBackendNodeId: 41,
          securityOrigin: 'https://one.example.com',
          url: 'https://one.example.com/',
        },
        {
          frameId: 'f2',
          ownerBackendNodeId: 42,
          securityOrigin: 'https://two.example.com',
          url: 'https://two.example.com/',
        },
        {
          frameId: 'f3',
          ownerBackendNodeId: 43,
          securityOrigin: 'https://pay.example.com',
          url: FRAME_URL,
        },
      ],
    });
    let active = 0;
    let maxActive = 0;
    const session = {
      ...base,
      send: async (
        method: string,
        params?: Record<string, unknown>,
        sessionId?: string
      ): Promise<Record<string, unknown> | undefined> => {
        const ownershipProbe =
          method === 'Runtime.callFunctionOn' &&
          typeof params?.['functionDeclaration'] === 'string' &&
          params['functionDeclaration'].includes('ownerDocument');

        if (ownershipProbe) {
          active += 1;
          maxActive = Math.max(maxActive, active);
          await Promise.resolve();
        }

        try {
          return await base.send(method, params, sessionId);
        } finally {
          if (ownershipProbe) {
            active -= 1;
          }
        }
      },
    };

    const result = await run({
      args: { target: 'e5' },
      session,
      toolName: 'browser_click',
    });

    expect(result).toMatchObject({
      ok: true,
      origin: 'https://pay.example.com',
      targetOriginFrame: true,
    });
    expect(maxActive).toBeGreaterThan(1);
  });

  it('reads frame owners once for several iframe targets in one preflight', async () => {
    const session = createSession({
      nestedFrames: [
        {
          frameId: 'f1',
          ownerBackendNodeId: 12,
          securityOrigin: 'https://pay.example.com',
          url: FRAME_URL,
        },
        {
          frameId: 'f2',
          ownerBackendNodeId: 13,
          securityOrigin: 'https://pay.example.com',
          url: FRAME_URL,
        },
      ],
      targetNodeName: 'IFRAME',
    });
    const result = await run({
      args: {
        fields: [
          { name: 'A', target: 'e12', type: 'textbox', value: 'a' },
          { name: 'B', target: 'e13', type: 'textbox', value: 'b' },
        ],
      },
      session,
      toolName: 'browser_fill_form',
    });

    expect(result.ok).toBe(true);
    expect(session.sends.filter(entry => entry.method === 'DOM.getFrameOwner')).toHaveLength(2);
  });
});

describe('probe caching', () => {
  const passwordProbe = { fields: [{ kind: 'password' }], paymentFormSubmit: false };

  it('reuses cached isolated worlds and the known main frame id across target preflights', async () => {
    const session = createSession({
      frameIdForBackendNode: frameIdForTestNode,
      probeByObject: { 'obj-12': passwordProbe },
    });
    const inventory: AgentFrameInventory = {
      childSessions: new Map(),
      complete: true,
      frames: [
        { id: 'main', origin: 'https://app.example.com', url: MAIN_URL },
        {
          id: 'f1',
          origin: 'https://pay.example.com',
          parentId: 'main',
          url: FRAME_URL,
        },
      ],
    };
    const args = { target: 'e12' };
    const first = await run({
      args,
      readActionFrames: async () => inventory,
      readFrames: async () => inventory,
      session,
      toolName: 'browser_click',
    });
    const createsAfterFirst = session.sends.filter(
      entry => entry.method === 'Page.createIsolatedWorld'
    ).length;

    expect(failureOf(first)).toStrictEqual({
      items: [
        {
          class: 'sensitive',
          origin: 'https://pay.example.com',
          reason: SENSITIVE_REASON.password,
        },
      ],
      kind: 'needs_permission',
    });
    expect(createsAfterFirst).toBeGreaterThan(0);

    const second = await run({
      args,
      readActionFrames: async () => inventory,
      readFrames: async () => inventory,
      session,
      toolName: 'browser_click',
    });

    expect(failureOf(second)).toStrictEqual({
      items: [
        {
          class: 'sensitive',
          origin: 'https://pay.example.com',
          reason: SENSITIVE_REASON.password,
        },
      ],
      kind: 'needs_permission',
    });
    expect(session.sends.filter(entry => entry.method === 'Page.createIsolatedWorld')).toHaveLength(
      createsAfterFirst
    );
    expect(session.sends.filter(entry => entry.method === 'Page.getFrameTree')).toStrictEqual([]);
  });
});
