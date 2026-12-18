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

/** A box snapped outwards to whole image pixels. */
interface SnappedMaskBox {
  endX: number;
  endY: number;
  startX: number;
  startY: number;
}

/**
 * Scales a box into image pixels and snaps it outwards to whole pixels. Returns
 * undefined for a box that paints no pixel: zero or negative dimensions,
 * non-finite coordinates, or a box entirely left of or above the origin.
 */
const snapMaskBox = (box: ScreenshotBox, scale: number): SnappedMaskBox | undefined => {
  if (!(box.width > 0) || !(box.height > 0)) {
    return undefined;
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
    return undefined;
  }

  const startX = Math.floor(left);
  const startY = Math.floor(top);
  const endX = Math.ceil(right);
  const endY = Math.ceil(bottom);

  if (endX <= 0 || endY <= 0 || endX <= startX || endY <= startY) {
    return undefined;
  }

  return { endX, endY, startX, startY };
};

const intersectsImage = (box: SnappedMaskBox, width: number, height: number): boolean =>
  width > 0 &&
  height > 0 &&
  box.startX < width &&
  box.startY < height &&
  box.endX > 0 &&
  box.endY > 0;

const PNG_DATA_URL_PREFIX = 'data:image/png;base64,';
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const PNG_IHDR_TYPE = [0x49, 0x48, 0x44, 0x52];

/** The image dimensions from a base64 PNG's signature and IHDR header, when they can be read. */
const readPngDimensions = (dataUrl: string): { height: number; width: number } | undefined => {
  if (!dataUrl.startsWith(PNG_DATA_URL_PREFIX)) {
    return undefined;
  }

  const payload = dataUrl.slice(PNG_DATA_URL_PREFIX.length);

  if (payload.length < 32) {
    return undefined;
  }

  let bytes: Uint8Array;

  try {
    const binary = atob(payload.slice(0, 32));
    bytes = Uint8Array.from(binary, character => character.charCodeAt(0));
  } catch {
    return undefined;
  }

  if (bytes.length < 24) {
    return undefined;
  }

  for (let index = 0; index < PNG_SIGNATURE.length; index++) {
    if (bytes[index] !== PNG_SIGNATURE[index]) {
      return undefined;
    }
  }

  for (let index = 0; index < PNG_IHDR_TYPE.length; index++) {
    if (bytes[12 + index] !== PNG_IHDR_TYPE[index]) {
      return undefined;
    }
  }

  const view = new DataView(bytes.buffer);
  const width = view.getUint32(16);
  const height = view.getUint32(20);

  return width > 0 && height > 0 ? { height, width } : undefined;
};

const paintMaskBox = (context: OffscreenCanvasRenderingContext2D, box: SnappedMaskBox): void => {
  context.fillRect(box.startX, box.startY, box.endX - box.startX, box.endY - box.startY);
};

/**
 * Decodes the screenshot into an `ImageBitmap`, draws it on an
 * `OffscreenCanvas`, and paints every box with opaque black rects. Each rect
 * is snapped outwards to whole pixels, so a pixel a box touches is painted,
 * never skipped.
 */
const maskScreenshotPngWithCanvas = async (
  input: ScreenshotMaskInput,
  boxes: readonly SnappedMaskBox[]
): Promise<string> => {
  const response = await fetch(input.dataUrl);
  const bitmap = await createImageBitmap(await response.blob());

  try {
    const intersecting = boxes.filter(box => intersectsImage(box, bitmap.width, bitmap.height));

    if (intersecting.length === 0) {
      return input.dataUrl;
    }

    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext('2d');

    if (context === null) {
      throw new Error('OffscreenCanvas has no 2d context.');
    }

    context.drawImage(bitmap, 0, 0);
    context.fillStyle = '#000';

    for (const box of intersecting) {
      paintMaskBox(context, box);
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

  if (!Number.isFinite(input.scale) || input.scale <= 0) {
    return { error: MASK_FAILED_ERROR, ok: false };
  }

  const boxes: SnappedMaskBox[] = [];

  for (const box of input.boxes) {
    const snapped = snapMaskBox(box, input.scale);

    if (snapped !== undefined) {
      boxes.push(snapped);
    }
  }

  if (boxes.length === 0) {
    return { dataUrl: input.dataUrl, ok: true };
  }

  const pngDimensions = readPngDimensions(input.dataUrl);

  if (
    pngDimensions !== undefined &&
    !boxes.some(box => intersectsImage(box, pngDimensions.width, pngDimensions.height))
  ) {
    return { dataUrl: input.dataUrl, ok: true };
  }

  try {
    return { dataUrl: await maskScreenshotPngWithCanvas(input, boxes), ok: true };
  } catch {
    return { error: MASK_FAILED_ERROR, ok: false };
  }
};
