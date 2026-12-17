/**
 * Blacks out unreadable regions of a page screenshot before the image leaves
 * the extension, so an agent caller never receives pixels of a cross-origin
 * iframe whose content it may not read.
 *
 * Masking runs on an `OffscreenCanvas`, which exists in the background service
 * worker; the module never touches `document`.
 */

/** A region to mask, in CSS pixels in document coordinates. */
export interface ScreenshotBox {
  height: number;
  left: number;
  top: number;
  width: number;
}

/** Message returned when a screenshot cannot be masked and must not be sent. */
export const MASK_FAILED_ERROR = 'The screenshot could not be masked for this caller.';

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

const encodeBase64 = (bytes: Uint8Array): string => {
  // Well under String.fromCodePoint's and the engine's spread argument limits.
  const chunkSize = 0x80_00;
  const chunks: string[] = [];

  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    chunks.push(String.fromCodePoint(...bytes.subarray(offset, offset + chunkSize)));
  }

  return btoa(chunks.join(''));
};

const paintMaskBox = (
  context: OffscreenCanvasRenderingContext2D,
  box: ScreenshotBox,
  scale: number
): void => {
  if (!(box.width > 0) || !(box.height > 0)) {
    return;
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
    return;
  }

  const startX = Math.floor(left);
  const startY = Math.floor(top);

  context.fillRect(startX, startY, Math.ceil(right) - startX, Math.ceil(bottom) - startY);
};

/**
 * Decodes the screenshot into an `ImageBitmap`, draws it on an
 * `OffscreenCanvas`, and paints every box with opaque black rects. Each rect
 * is snapped outwards to whole pixels, so a pixel a box touches is painted,
 * never skipped.
 */
const maskScreenshotPngWithCanvas = async (input: ScreenshotMaskInput): Promise<string> => {
  if (!Number.isFinite(input.scale) || input.scale <= 0) {
    throw new Error('Cannot mask a screenshot without a positive finite scale.');
  }

  const response = await fetch(input.dataUrl);
  const bitmap = await createImageBitmap(await response.blob());

  try {
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext('2d');

    if (context === null) {
      throw new Error('OffscreenCanvas has no 2d context.');
    }

    context.drawImage(bitmap, 0, 0);
    context.fillStyle = '#000';

    for (const box of input.boxes) {
      paintMaskBox(context, box, input.scale);
    }

    const masked = await canvas.convertToBlob({ type: 'image/png' });
    const bytes = new Uint8Array(await masked.arrayBuffer());

    return `data:image/png;base64,${encodeBase64(bytes)}`;
  } finally {
    bitmap.close();
  }
};

/**
 * Returns the screenshot with every box blacked out, always as a PNG data URL,
 * or the failure message when the image cannot be decoded or re-encoded. With
 * no boxes the input data URL is returned as is and nothing is decoded, so a
 * caller that may read everything pays no image work.
 */
export const maskScreenshotDataUrl = async (
  input: ScreenshotMaskInput
): Promise<ScreenshotMaskResult> => {
  if (input.boxes.length === 0) {
    return { dataUrl: input.dataUrl, ok: true };
  }

  try {
    return { dataUrl: await maskScreenshotPngWithCanvas(input), ok: true };
  } catch {
    return { error: MASK_FAILED_ERROR, ok: false };
  }
};
