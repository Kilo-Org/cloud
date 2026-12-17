/* eslint-disable max-lines -- every probe answer the Firefox gate reads is parsed here against one payload set: frames, targets, focus, presence and mask boxes */
import { z } from 'zod';
import { originPatternMatches, toBrowserOrigin } from './browser-agent-checks';
import { maskScreenshotDataUrl } from './browser-screenshot-masking';
import type { ScreenshotBox } from './browser-screenshot-masking';
import type { EvalTabResult } from './tab-debugger';

/**
 * The agent gate's page reads on a browser without a debugger protocol
 * (Firefox): the frame list, the sensitive-field checks and the screenshot
 * mask geometry, each answered by `runIsolatedAgentProbe`
 * (`browser-agent-isolated-probe-script.ts`) in the tab's content-script world.
 */

/** What one probe run asks the page; `selector` names a `target` probe's element. */
export interface IsolatedProbeRequest {
  readonly kind: 'boxes' | 'focused' | 'frame' | 'hosted' | 'presence' | 'target';
  readonly selector?: string;
}

/** One injection's answer: the frame it ran in and the probe's JSON text. */
export interface IsolatedProbeResult {
  readonly frameId: number;
  readonly result: unknown;
}

/** Runs one probe request in every frame of the tab, or in the listed frames only. */
export type IsolatedAgentProbe = (
  request: IsolatedProbeRequest,
  frameIds?: readonly number[]
) => Promise<readonly IsolatedProbeResult[]>;

/** The frame shape `browser-agent-frames.ts` keys every scoping decision on. */
export interface IsolatedAgentFrame {
  readonly id: string;
  readonly origin: string;
  readonly parentId?: string;
  readonly url: string;
}

/** The sensitive-target classification the debugger probe answers too, read by `browser-agent-probes.ts`. */
export interface IsolatedTargetProbe {
  readonly fields: readonly { readonly kind: string }[];
  readonly paymentFormSubmit: boolean;
}

/** The WebExtension frame id of a tab's top-level document. */
export const MAIN_FRAME_ID = 0;

const probeTextSchema = z.string();
const framePayloadSchema = z.object({
  origin: z.string(),
  owners: z.array(z.number().nullable()).optional(),
  parentFrameId: z.number().nullable(),
  url: z.string(),
});
const targetProbeSchema = z.object({
  fields: z.array(z.object({ kind: z.string() })),
  paymentFormSubmit: z.boolean(),
});
const targetPayloadSchema = z.object({ probe: targetProbeSchema.optional() });
const focusedPayloadSchema = z.object({
  frameId: z.number().nullable().optional(),
  probe: targetProbeSchema.optional(),
});
const presencePayloadSchema = z.object({ closed: z.boolean(), present: z.boolean() });
const boxSchema = z.object({
  height: z.number(),
  left: z.number(),
  top: z.number(),
  width: z.number(),
});
const contentSchema = z.object({
  a: z.number(),
  b: z.number(),
  c: z.number(),
  d: z.number(),
  e: z.number(),
  f: z.number(),
  height: z.number(),
  width: z.number(),
});
const boxesPayloadSchema = z.object({
  fields: z.array(boxSchema),
  owners: z.array(
    z.object({
      box: boxSchema,
      content: contentSchema.nullable().optional(),
      frameId: z.number().nullable(),
    })
  ),
});
const capturedScreenshotSchema = z.object({ dataUrl: z.string() }).loose();

const parsePayload = <Payload>(value: unknown, schema: z.ZodType<Payload>): Payload | undefined => {
  const text = probeTextSchema.safeParse(value);

  if (!text.success) {
    return undefined;
  }

  try {
    const parsed = schema.safeParse(JSON.parse(text.data));

    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
};

const runProbe = async (
  probe: IsolatedAgentProbe,
  request: IsolatedProbeRequest,
  frameIds?: readonly number[]
): Promise<readonly IsolatedProbeResult[]> => {
  try {
    return await probe(request, frameIds);
  } catch {
    return [];
  }
};

/** The tab's frames, and per frame the frame id each of its `<iframe>`/`<frame>` elements hosts, in document order. */
export interface IsolatedFrameTree {
  readonly complete: boolean;
  readonly frames: readonly IsolatedAgentFrame[];
  /** Frame id → the hosted frame id per owner element; `undefined` where the browser named none. */
  readonly owners: ReadonlyMap<string, readonly (string | undefined)[]>;
}

/**
 * The tab's frames, main frame first, from one injection per frame. A frame
 * the extension cannot inject into is missing from the list, so every decision
 * that needs it fails closed; without the main frame nothing is complete.
 */
export const readIsolatedFrames = async (probe: IsolatedAgentProbe): Promise<IsolatedFrameTree> => {
  const main: IsolatedAgentFrame[] = [];
  const children: IsolatedAgentFrame[] = [];
  const owners = new Map<string, readonly (string | undefined)[]>();

  for (const { frameId, result } of await runProbe(probe, { kind: 'frame' })) {
    const payload = parsePayload(result, framePayloadSchema);

    if (payload !== undefined) {
      const declared =
        payload.origin === '' || payload.origin === 'null' ? 'opaque:null' : payload.origin;
      const frame = {
        id: String(frameId),
        origin: toBrowserOrigin(payload.url) ?? declared,
        url: payload.url,
      };

      owners.set(
        frame.id,
        (payload.owners ?? []).map(owner => (owner === null ? undefined : String(owner)))
      );

      if (frameId === MAIN_FRAME_ID) {
        main.push(frame);
      } else {
        children.push({ ...frame, parentId: String(payload.parentFrameId ?? MAIN_FRAME_ID) });
      }
    }
  }

  return { complete: main.length > 0, frames: [...main, ...children], owners };
};

/** The classification of the one element a selector names in frame `frameId`, or nothing when it names none or several. */
export const readIsolatedTargetProbe = async (
  probe: IsolatedAgentProbe,
  selector: string,
  frameId: number = MAIN_FRAME_ID
): Promise<IsolatedTargetProbe | undefined> => {
  const [answer] = await runProbe(probe, { kind: 'target', selector }, [frameId]);

  return parsePayload(answer?.result, targetPayloadSchema)?.probe;
};

const hostedPayloadSchema = z.object({ frameId: z.number().nullable().optional() });

/**
 * Whether a selector names one `<iframe>`/`<frame>` of frame `frameId`'s
 * document, and the frame it hosts: `undefined` for any other element,
 * `{ frameId: undefined }` for a frame element whose frame the browser cannot name.
 */
export const readIsolatedHostedFrame = async (
  probe: IsolatedAgentProbe,
  selector: string,
  frameId: number = MAIN_FRAME_ID
): Promise<{ readonly frameId: string | undefined } | undefined> => {
  const [answer] = await runProbe(probe, { kind: 'hosted', selector }, [frameId]);
  const payload = parsePayload(answer?.result, hostedPayloadSchema);

  if (payload === undefined || !('frameId' in payload)) {
    return undefined;
  }

  return { frameId: payload.frameId === null ? undefined : String(payload.frameId) };
};

/**
 * What has focus: the classification of a focused element, or the id of a
 * frame the probe cannot look into (a cross-origin document).
 */
export const readIsolatedFocusProbe = async (
  probe: IsolatedAgentProbe
): Promise<{ readonly frameId?: string; readonly probe?: IsolatedTargetProbe } | undefined> => {
  const [answer] = await runProbe(probe, { kind: 'focused' }, [MAIN_FRAME_ID]);
  const payload = parsePayload(answer?.result, focusedPayloadSchema);

  if (payload === undefined) {
    return undefined;
  }

  if (payload.frameId !== undefined) {
    return payload.frameId === null ? {} : { frameId: String(payload.frameId) };
  }

  return payload.probe === undefined ? {} : { probe: payload.probe };
};

/** Whether one frame holds a password, one-time-code or payment field; `unknown` when it cannot be read. */
export const readIsolatedSensitivePresence = async (
  probe: IsolatedAgentProbe,
  frameId: string
): Promise<'absent' | 'present' | 'unknown'> => {
  const [answer] = await runProbe(probe, { kind: 'presence' }, [Number(frameId)]);
  const payload = parsePayload(answer?.result, presencePayloadSchema);

  if (payload === undefined) {
    return 'unknown';
  }

  if (payload.present) {
    return 'present';
  }

  return payload.closed ? 'unknown' : 'absent';
};

type Affine = {
  readonly a: number;
  readonly b: number;
  readonly c: number;
  readonly d: number;
  readonly e: number;
  readonly f: number;
};

const SCREENSHOT_MASK_ERROR =
  'The tab’s frames could not be read, so no screenshot was returned. Try again once the page has loaded.';

const clipBox = (box: ScreenshotBox, width: number, height: number): ScreenshotBox | undefined => {
  const left = Math.max(box.left, 0);
  const top = Math.max(box.top, 0);
  const right = Math.min(box.left + box.width, width);
  const bottom = Math.min(box.top + box.height, height);

  if (right <= left || bottom <= top) {
    return undefined;
  }

  return { height: bottom - top, left, top, width: right - left };
};

const mapBox = (box: ScreenshotBox, affine: Affine): ScreenshotBox => {
  const corners = [
    [box.left, box.top],
    [box.left + box.width, box.top],
    [box.left, box.top + box.height],
    [box.left + box.width, box.top + box.height],
  ] as const;
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;

  for (const [x, y] of corners) {
    const mappedX = affine.a * x + affine.c * y + affine.e;
    const mappedY = affine.b * x + affine.d * y + affine.f;

    minX = Math.min(minX, mappedX);
    minY = Math.min(minY, mappedY);
    maxX = Math.max(maxX, mappedX);
    maxY = Math.max(maxY, mappedY);
  }

  return { height: maxY - minY, left: minX, top: minY, width: maxX - minX };
};

/**
 * The viewport regions an agent's screenshot must black out: every frame
 * element whose document is not readable (or was never seen), and every
 * sensitive field in a readable frame. A readable frame that answered no
 * geometry fails the whole capture closed.
 */
export const readIsolatedScreenshotMask = async (
  probe: IsolatedAgentProbe,
  frames: readonly IsolatedAgentFrame[],
  readableOrigins: readonly string[]
): Promise<{ readonly boxes: readonly ScreenshotBox[] } | { readonly error: string }> => {
  const mainFrame = frames.find(
    frame => frame.id === String(MAIN_FRAME_ID) && frame.parentId === undefined
  );

  // Firefox captures the full viewport, not a target clip: the main frame must be granted and its geometry known.
  if (
    mainFrame === undefined ||
    !readableOrigins.some(pattern => originPatternMatches(pattern, mainFrame.origin))
  ) {
    return { error: SCREENSHOT_MASK_ERROR };
  }

  const readable = new Set(
    frames
      .filter(frame => readableOrigins.some(pattern => originPatternMatches(pattern, frame.origin)))
      .map(frame => frame.id)
  );
  const frameIds = new Set<number>([MAIN_FRAME_ID]);

  for (const id of readable) {
    const frameId = Number(id);

    if (Number.isInteger(frameId) && frameId >= 0 && String(frameId) === id) {
      frameIds.add(frameId);
    }
  }

  const reports = new Map<string, z.infer<typeof boxesPayloadSchema>>();

  for (const { frameId, result } of await runProbe(probe, { kind: 'boxes' }, [...frameIds])) {
    const payload = parsePayload(result, boxesPayloadSchema);

    if (payload !== undefined) {
      reports.set(String(frameId), payload);
    }
  }

  for (const id of frameIds) {
    if (!reports.has(String(id))) {
      return { error: SCREENSHOT_MASK_ERROR };
    }
  }

  const collect = (frameId: string, visiting: ReadonlySet<string>): ScreenshotBox[] | undefined => {
    if (visiting.has(frameId)) {
      return undefined;
    }

    const report = reports.get(frameId);

    if (report === undefined) {
      return undefined;
    }

    const path = new Set(visiting);
    path.add(frameId);
    const boxes: ScreenshotBox[] = [...report.fields];
    const readableChildren: {
      readonly childId: string;
      readonly owner: (typeof report.owners)[number];
    }[] = [];

    for (const owner of report.owners) {
      const childId = owner.frameId === null ? undefined : String(owner.frameId);

      if (childId === undefined || !readable.has(childId)) {
        boxes.push(owner.box);
      } else {
        readableChildren.push({ childId, owner });
      }
    }

    for (const { childId, owner } of readableChildren) {
      const childBoxes = collect(childId, path);

      if (childBoxes === undefined) {
        return undefined;
      }

      if (childBoxes.length === 0) {
        continue;
      }

      const content = owner.content ?? null;

      if (content === null) {
        // An unmappable child subtree cannot be localized: mask the whole owner box instead.
        boxes.push(owner.box);
        continue;
      }

      for (const box of childBoxes) {
        const clipped = clipBox(box, content.width, content.height);

        if (clipped !== undefined) {
          boxes.push(mapBox(clipped, content));
        }
      }
    }

    return boxes;
  };

  const boxes = collect(String(MAIN_FRAME_ID), new Set());

  return boxes === undefined ? { error: SCREENSHOT_MASK_ERROR } : { boxes };
};

/**
 * An agent's screenshot on the scripting backend, with every region it may not
 * see blacked out. The capture is in CSS pixels (`tabs.captureTab` at scale 1),
 * so the viewport boxes map onto it one to one. Anything that cannot be masked
 * returns no image at all.
 */
export const maskIsolatedAgentScreenshot = async (input: {
  readonly capture: EvalTabResult;
  readonly frames: readonly IsolatedAgentFrame[];
  readonly probe: IsolatedAgentProbe | undefined;
  readonly readableOrigins: readonly string[];
}): Promise<EvalTabResult> => {
  if (!input.capture.ok) {
    return input.capture;
  }

  const captured = capturedScreenshotSchema.safeParse(input.capture.value);

  if (!captured.success || input.probe === undefined) {
    return { error: 'The screenshot could not be masked for this caller.', ok: false };
  }

  const mask = await readIsolatedScreenshotMask(input.probe, input.frames, input.readableOrigins);

  if ('error' in mask) {
    return { error: mask.error, ok: false };
  }

  const masked = await maskScreenshotDataUrl({
    boxes: mask.boxes,
    dataUrl: captured.data.dataUrl,
    mediaType: 'image/png',
    scale: 1,
  });

  return masked.ok
    ? { ok: true, value: { ...captured.data, dataUrl: masked.dataUrl, mediaType: 'image/png' } }
    : { error: masked.error, ok: false };
};
