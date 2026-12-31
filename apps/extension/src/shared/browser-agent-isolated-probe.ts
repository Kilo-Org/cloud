/* eslint-disable max-lines -- every probe answer the Firefox gate reads is parsed here against one payload set: frames, targets, focus, presence and mask boxes */
import { z } from 'zod';
import { originPatternMatches, toBrowserOrigin } from './browser-agent-checks';
import {
  MASK_FAILED_ERROR,
  maskScreenshotDataUrl,
  parsePngDimensions,
} from './browser-screenshot-masking';
import type { ScreenshotBox } from './browser-screenshot-masking';
import type { EvalTabResult } from './tab-debugger';

/**
 * The agent gate's page reads on a browser without a debugger protocol
 * (Firefox): the frame list, the sensitive-field checks and the screenshot
 * mask geometry, each answered by `runIsolatedAgentProbe`
 * (`browser-agent-isolated-probe-script.ts`) in the tab's content-script world.
 */

/**
 * What one probe run asks the page; `selector` names a `target` probe's
 * element, and carries the JSON candidate array for a `hidden-text` probe.
 */
export interface IsolatedProbeRequest {
  readonly kind:
    | 'boxes'
    | 'focused'
    | 'frame'
    | 'hidden-text'
    | 'presence'
    | 'target'
    | 'typing'
    | 'values';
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
  readonly inPaymentForm?: boolean | undefined;
  readonly paymentFormSubmit: boolean;
}

/**
 * One `target` probe's answer: the single matched element's classification,
 * and, for an `<iframe>`/`<frame>`, the frame it hosts. A frame the browser
 * cannot name stays distinct from a non-frame element by keeping the key with
 * an undefined `frameId`.
 */
export interface IsolatedTargetProbeAnswer {
  readonly probe?: IsolatedTargetProbe | undefined;
  readonly hostedFrame?: { readonly frameId: string | undefined } | undefined;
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
  inPaymentForm: z.boolean().optional(),
  paymentFormSubmit: z.boolean(),
});
const targetPayloadSchema = z.object({
  frameId: z.number().nullable().optional(),
  probe: targetProbeSchema.optional(),
});
const focusedPayloadSchema = z.object({
  frameId: z.number().nullable().optional(),
  probe: targetProbeSchema.optional(),
});
const typingTargetPayloadSchema = z.object({ target: targetProbeSchema.optional() });
const typingFocusPayloadSchema = z.object({ focus: focusedPayloadSchema.optional() });
const presencePayloadSchema = z.object({ closed: z.boolean(), present: z.boolean() });
const boxSchema = z.object({
  height: z.number(),
  left: z.number(),
  top: z.number(),
  width: z.number(),
});
const boxesPayloadSchema = z.object({
  fields: z.array(boxSchema),
  owners: z.array(
    z.object({
      box: boxSchema,
      contentBox: boxSchema,
      frameId: z.number().nullable(),
      transformed: z.boolean(),
    })
  ),
  viewport: z.object({ height: z.number(), width: z.number() }).optional(),
});
const hiddenTextPayloadSchema = z.object({ hidden: z.array(z.string()).optional() });
const sensitiveValuesPayloadSchema = z.object({ values: z.array(z.string()).optional() });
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
      const opaque = payload.origin === '' || payload.origin === 'null';
      const fromUrl = toBrowserOrigin(payload.url);
      const frame = {
        id: String(frameId),
        // A sandboxed child frame has an opaque origin whatever its url says; the tab's own document is granted by url.
        origin:
          opaque && (fromUrl === undefined || frameId !== MAIN_FRAME_ID)
            ? 'opaque:null'
            : (fromUrl ?? payload.origin),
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

/**
 * The combined answer for the one element a selector names in frame
 * `frameId`: its classification and, when it is an `<iframe>`/`<frame>`, its
 * hosted frame. Nothing when the selector names none or several, or the
 * payload is malformed.
 */
export const readIsolatedTargetProbe = async (
  probe: IsolatedAgentProbe,
  selector: string,
  frameId: number = MAIN_FRAME_ID
): Promise<IsolatedTargetProbeAnswer | undefined> => {
  const [answer] = await runProbe(probe, { kind: 'target', selector }, [frameId]);
  const payload = parsePayload(answer?.result, targetPayloadSchema);

  if (payload === undefined) {
    return undefined;
  }

  return {
    ...(payload.probe === undefined ? {} : { probe: payload.probe }),
    ...('frameId' in payload
      ? { hostedFrame: { frameId: payload.frameId === null ? undefined : String(payload.frameId) } }
      : {}),
  };
};

/**
 * What has focus: the classification of a focused element, or the id of a
 * frame the probe cannot look into (a cross-origin document). Returns an empty
 * object when the payload has a null frame id or has neither a frame id nor a
 * probe classification, and returns `undefined` when the probe answer is
 * missing or fails parsing. Those fail-closed outcomes mean the focus state is
 * unknown or sensitive, not that the focused element is safe.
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

export interface IsolatedTypingProbeAnswer {
  readonly target?: IsolatedTargetProbe | undefined;
  readonly focus?: { readonly frameId?: string; readonly probe?: IsolatedTargetProbe } | undefined;
}

/**
 * The target classification and the main frame's focused classification in one
 * probe invocation. The target frame and the main frame each contribute their
 * own part of the combined payload; a missing or malformed part stays absent so
 * the caller fails closed.
 */
export const readIsolatedTypingProbe = async (
  probe: IsolatedAgentProbe,
  selector: string,
  frameId: number = MAIN_FRAME_ID
): Promise<IsolatedTypingProbeAnswer> => {
  const frameIds = frameId === MAIN_FRAME_ID ? [MAIN_FRAME_ID] : [frameId, MAIN_FRAME_ID];
  const results = await runProbe(
    probe,
    { kind: 'typing', selector: JSON.stringify({ frameId, selector }) },
    frameIds
  );
  const targetResult = results.find(answer => answer.frameId === frameId);
  const focusResult = results.find(answer => answer.frameId === MAIN_FRAME_ID);
  const targetPayload = parsePayload(targetResult?.result, typingTargetPayloadSchema);
  const focusPayload = parsePayload(focusResult?.result, typingFocusPayloadSchema);
  const focus = focusPayload?.focus;

  const target = targetPayload?.target;
  let focusAnswer: IsolatedTypingProbeAnswer['focus'] = undefined;

  if (focus !== undefined) {
    if (focus.frameId === undefined) {
      focusAnswer = focus.probe === undefined ? {} : { probe: focus.probe };
    } else {
      focusAnswer = focus.frameId === null ? {} : { frameId: String(focus.frameId) };
    }
  }

  return {
    ...(target === undefined ? {} : { target }),
    ...(focusAnswer === undefined ? {} : { focus: focusAnswer }),
  };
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

/** The hidden text and sensitive field values one or more readable frames report. */
export interface IsolatedSnapshotProbes {
  readonly hiddenText: ReadonlySet<string>;
  readonly sensitiveValues: readonly string[];
}

/**
 * The hidden text among `candidates` and the sensitive field values across
 * `frameIds`, read in the content-script world: the two probe kinds run
 * concurrently per listed frame, and an unreadable or malformed answer yields
 * nothing instead of failing the snapshot.
 */
export const readIsolatedSnapshotProbes = async (
  probe: IsolatedAgentProbe,
  frameIds: readonly number[],
  candidates: readonly string[]
): Promise<IsolatedSnapshotProbes> => {
  const ids = [...new Set(frameIds)];

  if (ids.length === 0) {
    return { hiddenText: new Set(), sensitiveValues: [] };
  }

  const hiddenPromise =
    candidates.length === 0
      ? Promise.resolve<readonly IsolatedProbeResult[]>([])
      : runProbe(probe, { kind: 'hidden-text', selector: JSON.stringify(candidates) }, ids);
  const valuesPromise = runProbe(probe, { kind: 'values' }, ids);
  const [hiddenResults, valueResults] = await Promise.all([hiddenPromise, valuesPromise]);
  const hiddenText = new Set<string>();
  const sensitiveValues = new Set<string>();

  for (const { result } of hiddenResults) {
    const payload = parsePayload(result, hiddenTextPayloadSchema);

    for (const text of payload?.hidden ?? []) {
      if (text !== '') {
        hiddenText.add(text);
      }
    }
  }

  for (const { result } of valueResults) {
    const payload = parsePayload(result, sensitiveValuesPayloadSchema);

    for (const value of payload?.values ?? []) {
      if (value !== '') {
        sensitiveValues.add(value);
      }
    }
  }

  return { hiddenText, sensitiveValues: [...sensitiveValues] };
};

const translate = (box: ScreenshotBox, offset: { left: number; top: number }): ScreenshotBox => ({
  height: box.height,
  left: box.left + offset.left,
  top: box.top + offset.top,
  width: box.width,
});

const MASK_GEOMETRY_ERROR =
  'The tab’s frames could not be read, so no screenshot was returned. Try again once the page has loaded.';

interface MaskRect {
  readonly bottom: number;
  readonly left: number;
  readonly right: number;
  readonly top: number;
}

const rectOfBox = (box: ScreenshotBox): MaskRect => ({
  bottom: box.top + box.height,
  left: box.left,
  right: box.left + box.width,
  top: box.top,
});

const intersectRect = (outer: MaskRect | undefined, inner: MaskRect): MaskRect =>
  outer === undefined
    ? inner
    : {
        bottom: Math.min(outer.bottom, inner.bottom),
        left: Math.max(outer.left, inner.left),
        right: Math.min(outer.right, inner.right),
        top: Math.max(outer.top, inner.top),
      };

const clipBox = (box: ScreenshotBox, clip: MaskRect | undefined): ScreenshotBox | undefined => {
  if (clip === undefined) {
    return box;
  }

  const left = Math.max(box.left, clip.left);
  const top = Math.max(box.top, clip.top);
  const right = Math.min(box.left + box.width, clip.right);
  const bottom = Math.min(box.top + box.height, clip.bottom);
  const width = right - left;
  const height = bottom - top;

  return width > 0 && height > 0 ? { height, left, top, width } : undefined;
};

interface FrameMask {
  readonly boxes: readonly ScreenshotBox[];
  readonly hasHidden: boolean;
}

/** The viewport regions one isolated screenshot probe must black out, and its CSS viewport. */
export interface IsolatedScreenshotGeometry {
  readonly boxes: readonly ScreenshotBox[];
  readonly viewport: { readonly height: number; readonly width: number } | undefined;
}

/**
 * The viewport regions an agent's screenshot must black out: every frame
 * element whose document is not readable (or was never seen), and every
 * sensitive field in a readable frame. Child-frame geometry is translated by
 * the enclosing content boxes and clipped to them; a transformed readable
 * owner whose subtree hides anything is masked whole. The main frame must be
 * present and readable, and a readable frame that answered no geometry fails
 * the whole capture closed.
 */
export const readIsolatedScreenshotGeometry = async (
  probe: IsolatedAgentProbe,
  frames: readonly IsolatedAgentFrame[],
  readableOrigins: readonly string[]
): Promise<IsolatedScreenshotGeometry | { readonly error: string }> => {
  const mainFrame = frames.find(frame => frame.parentId === undefined);
  const isReadableOrigin = (origin: string): boolean =>
    readableOrigins.some(pattern => originPatternMatches(pattern, origin));

  if (mainFrame === undefined || !isReadableOrigin(mainFrame.origin)) {
    return { error: MASK_GEOMETRY_ERROR };
  }

  const readable = new Set(
    frames.filter(frame => isReadableOrigin(frame.origin)).map(frame => frame.id)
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

  const walk = (
    id: string,
    offset: { readonly left: number; readonly top: number },
    clip?: MaskRect
  ): FrameMask | { readonly error: string } => {
    const report = reports.get(id);

    if (report === undefined) {
      return { error: MASK_GEOMETRY_ERROR };
    }

    const fieldBoxes: ScreenshotBox[] = [];
    const directBoxes: ScreenshotBox[] = [];
    const childBoxes: ScreenshotBox[] = [];
    let hasHidden = report.fields.length > 0;
    const pushClipped = (box: ScreenshotBox, target: ScreenshotBox[]): void => {
      const clipped = clipBox(box, clip);

      if (clipped !== undefined) {
        target.push(clipped);
      }
    };

    for (const field of report.fields) {
      pushClipped(translate(field, offset), fieldBoxes);
    }

    for (const owner of report.owners) {
      const childId = owner.frameId === null ? undefined : String(owner.frameId);
      const ownerBox = translate(owner.box, offset);

      if (childId === undefined || !readable.has(childId)) {
        hasHidden = true;
        pushClipped(ownerBox, directBoxes);
      } else {
        const contentBox = translate(owner.contentBox, offset);
        const child = walk(
          childId,
          {
            left: offset.left + owner.contentBox.left,
            top: offset.top + owner.contentBox.top,
          },
          intersectRect(clip, rectOfBox(contentBox))
        );

        if ('error' in child) {
          return child;
        }

        hasHidden ||= child.hasHidden;

        if (!owner.transformed) {
          childBoxes.push(...child.boxes);
        } else if (child.hasHidden) {
          pushClipped(ownerBox, directBoxes);
        }
      }
    }

    return { boxes: [...fieldBoxes, ...directBoxes, ...childBoxes], hasHidden };
  };

  const masked = walk(String(MAIN_FRAME_ID), { left: 0, top: 0 });

  return 'error' in masked
    ? masked
    : {
        boxes: masked.boxes,
        viewport: reports.get(String(MAIN_FRAME_ID))?.viewport,
      };
};

/**
 * The viewport regions an agent's screenshot must black out, keyed by CSS
 * pixels. See `readIsolatedScreenshotGeometry` for the fail-closed rules.
 */
export const readIsolatedScreenshotMask = async (
  probe: IsolatedAgentProbe,
  frames: readonly IsolatedAgentFrame[],
  readableOrigins: readonly string[]
): Promise<{ readonly boxes: readonly ScreenshotBox[] } | { readonly error: string }> => {
  const geometry = await readIsolatedScreenshotGeometry(probe, frames, readableOrigins);

  return 'error' in geometry ? geometry : { boxes: geometry.boxes };
};

/** Keeps each distinct mask region once when the pre- and post-capture probes overlap. */
export const mergeIsolatedScreenshotBoxes = (
  first: readonly ScreenshotBox[],
  second: readonly ScreenshotBox[]
): readonly ScreenshotBox[] => {
  if (first.length === 0) {
    return second;
  }

  if (second.length === 0) {
    return first;
  }

  const keyOf = (box: ScreenshotBox): string =>
    `${String(box.left)},${String(box.top)},${String(box.width)},${String(box.height)}`;
  const seen = new Set(first.map(box => keyOf(box)));
  const merged = [...first];

  for (const box of second) {
    const key = keyOf(box);

    if (!seen.has(key)) {
      seen.add(key);
      merged.push(box);
    }
  }

  return merged;
};

/**
 * Derives the screenshot's device-pixel scale from its PNG dimensions and the
 * main frame's CSS viewport. Returns undefined when either is missing or the
 * axes disagree beyond one-pixel rounding, so callers fail closed.
 */
const deriveScreenshotScale = (
  dataUrl: string,
  viewport: { readonly height: number; readonly width: number } | undefined
): number | undefined => {
  if (
    viewport === undefined ||
    !Number.isFinite(viewport.width) ||
    !Number.isFinite(viewport.height) ||
    !(viewport.width > 0) ||
    !(viewport.height > 0)
  ) {
    return undefined;
  }

  const dimensions = parsePngDimensions(dataUrl);

  if (dimensions === null) {
    return undefined;
  }

  const horizontal = dimensions.width / viewport.width;
  const vertical = dimensions.height / viewport.height;

  if (
    !Number.isFinite(horizontal) ||
    !Number.isFinite(vertical) ||
    !(horizontal > 0) ||
    !(vertical > 0) ||
    Math.abs(horizontal * viewport.height - dimensions.height) > 1 ||
    Math.abs(vertical * viewport.width - dimensions.width) > 1
  ) {
    return undefined;
  }

  return horizontal;
};

/**
 * An agent's screenshot on the scripting backend, with the supplied mask boxes
 * blacked out. The mask scale comes from the captured PNG's dimensions and the
 * main frame's CSS viewport, so CSS-pixel captures stay 1:1 while HiDPI or
 * zoomed captures align. Anything that cannot be masked returns no image at all.
 */
export const maskIsolatedScreenshotData = async (input: {
  readonly capture: EvalTabResult;
  readonly boxes: readonly ScreenshotBox[];
  readonly viewport: { readonly height: number; readonly width: number } | undefined;
}): Promise<EvalTabResult> => {
  if (!input.capture.ok) {
    return input.capture;
  }

  const captured = capturedScreenshotSchema.safeParse(input.capture.value);

  if (!captured.success) {
    return { error: MASK_FAILED_ERROR, ok: false };
  }

  let scale = 1;

  if (input.boxes.length > 0) {
    const derived = deriveScreenshotScale(captured.data.dataUrl, input.viewport);

    if (derived === undefined) {
      return { error: MASK_FAILED_ERROR, ok: false };
    }

    scale = derived;
  }

  const masked = await maskScreenshotDataUrl({
    boxes: input.boxes,
    dataUrl: captured.data.dataUrl,
    mediaType: 'image/png',
    scale,
  });

  return masked.ok
    ? { ok: true, value: { ...captured.data, dataUrl: masked.dataUrl, mediaType: 'image/png' } }
    : { error: masked.error, ok: false };
};

/**
 * An agent's screenshot on the scripting backend, with every region it may not
 * see blacked out. The mask scale comes from the captured PNG's dimensions and
 * the main frame's CSS viewport, so CSS-pixel captures stay 1:1 while HiDPI or
 * zoomed captures align. Anything that cannot be masked returns no image at all.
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
    return { error: MASK_FAILED_ERROR, ok: false };
  }

  const mask = await readIsolatedScreenshotGeometry(
    input.probe,
    input.frames,
    input.readableOrigins
  );

  if ('error' in mask) {
    return { error: mask.error, ok: false };
  }

  return maskIsolatedScreenshotData({
    boxes: mask.boxes,
    capture: input.capture,
    viewport: mask.viewport,
  });
};
