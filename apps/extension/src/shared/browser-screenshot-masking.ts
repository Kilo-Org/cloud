/**
 * Blacks out unreadable regions of a page screenshot before the image leaves
 * the extension, so an agent caller never receives pixels of a cross-origin
 * iframe whose content it may not read.
 *
 * The box-to-rect calculation is pure; the browser-only decode, draw, and
 * encode steps are injectable so this module runs under Node in tests.
 */

/** A region to mask, in CSS pixels in document coordinates. */
export interface ScreenshotBox {
  height: number;
  left: number;
  top: number;
  width: number;
}

/** A pixel-aligned mask rectangle in image pixels. */
export interface MaskRect {
  height: number;
  left: number;
  top: number;
  width: number;
}

/** Message returned when a screenshot cannot be masked and must not be sent. */
export const MASK_FAILED_ERROR = 'The screenshot could not be masked for this caller.';

/** Minimal 2d context surface used to paint mask rectangles. */
export interface MaskContext {
  fillStyle: string;
  fillRect: (x: number, y: number, width: number, height: number) => void;
}

/** A decoded screenshot ready to be masked and re-encoded. */
export interface MaskCanvas {
  context: MaskContext;
  height: number;
  toPngDataUrl: () => Promise<string>;
  width: number;
}

/**
 * The browser steps, injectable so tests can supply their own. The default
 * opens an OffscreenCanvas, which exists in the background service worker;
 * the default path never touches `document`.
 */
export interface ScreenshotMaskerDeps {
  openCanvas?: (dataUrl: string) => Promise<MaskCanvas>;
}

/** What a masker caller supplies: the captured image plus the regions to hide. */
export interface ScreenshotMaskInput {
  boxes: readonly ScreenshotBox[];
  dataUrl: string;
  /**
   * The captured image's media type. The masked result is always PNG because a
   * lossy re-encode would smear the mask edges.
   */
  mediaType: string;
  /** Device pixel ratio the capture was taken at, so CSS boxes map to pixels. */
  scale: number;
}

/** A masked data URL, or the reason no data URL may be returned. */
export type ScreenshotMaskResult = { dataUrl: string; ok: true } | { error: string; ok: false };

/**
 * Converts CSS-pixel boxes to pixel-aligned mask rects. Each box is scaled to
 * image pixels, snapped outwards to whole pixels so a partially covered edge
 * pixel is masked, and clamped to the image. Non-positive or non-finite scales,
 * non-finite coordinates, zero/negative-area boxes, and off-canvas boxes are
 * ignored.
 */
export const computeMaskRects = (
  boxes: readonly ScreenshotBox[],
  scale: number,
  width: number,
  height: number
): MaskRect[] => {
  if (
    !Number.isFinite(scale) ||
    scale <= 0 ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return [];
  }

  const rects: MaskRect[] = [];

  for (const box of boxes) {
    if (!(box.width > 0) || !(box.height > 0)) {
      continue;
    }

    const left = box.left * scale;
    const top = box.top * scale;
    const right = (box.left + box.width) * scale;
    const bottom = (box.top + box.height) * scale;

    if (
      !Number.isFinite(left) ||
      !Number.isFinite(top) ||
      !Number.isFinite(right) ||
      !Number.isFinite(bottom)
    ) {
      continue;
    }

    const startX = Math.max(0, Math.floor(left));
    const startY = Math.max(0, Math.floor(top));
    const endX = Math.min(width, Math.ceil(right));
    const endY = Math.min(height, Math.ceil(bottom));

    if (endX <= startX || endY <= startY) {
      continue;
    }

    rects.push({ height: endY - startY, left: startX, top: startY, width: endX - startX });
  }

  return rects;
};

const encodeBase64 = (bytes: Uint8Array): string => {
  // Well under String.fromCodePoint's and the engine's spread argument limits.
  const chunkSize = 0x80_00;
  const chunks: string[] = [];

  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    chunks.push(String.fromCodePoint(...bytes.subarray(offset, offset + chunkSize)));
  }

  return btoa(chunks.join(''));
};

/**
 * Decodes the data URL into an ImageBitmap, draws it onto an OffscreenCanvas,
 * and closes the bitmap before returning the canvas surface for masking.
 */
const openOffscreenCanvas = async (dataUrl: string): Promise<MaskCanvas> => {
  const response = await fetch(dataUrl);
  const bitmap = await createImageBitmap(await response.blob());

  try {
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext('2d');

    if (context === null) {
      throw new Error('OffscreenCanvas has no 2d context.');
    }

    context.drawImage(bitmap, 0, 0);

    return {
      context,
      height: bitmap.height,
      toPngDataUrl: async () => {
        const masked = await canvas.convertToBlob({ type: 'image/png' });
        const bytes = new Uint8Array(await masked.arrayBuffer());

        return `data:image/png;base64,${encodeBase64(bytes)}`;
      },
      width: bitmap.width,
    };
  } finally {
    bitmap.close();
  }
};

/**
 * Returns the screenshot with every box blacked out, always as a PNG data URL,
 * or the failure message when the image cannot be decoded, masked, or
 * re-encoded. With no boxes the input data URL is returned as is and nothing
 * is decoded, so a caller that may read everything pays no image work.
 */
export const maskScreenshotDataUrl = async (
  input: ScreenshotMaskInput,
  deps: ScreenshotMaskerDeps = {}
): Promise<ScreenshotMaskResult> => {
  if (input.boxes.length === 0) {
    return { dataUrl: input.dataUrl, ok: true };
  }

  try {
    const canvas = await (deps.openCanvas ?? openOffscreenCanvas)(input.dataUrl);
    const rects = computeMaskRects(input.boxes, input.scale, canvas.width, canvas.height);

    canvas.context.fillStyle = '#000';

    for (const rect of rects) {
      canvas.context.fillRect(rect.left, rect.top, rect.width, rect.height);
    }

    return { dataUrl: await canvas.toPngDataUrl(), ok: true };
  } catch {
    return { error: MASK_FAILED_ERROR, ok: false };
  }
};
