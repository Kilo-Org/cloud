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
  width > 0 && height > 0 && box.startX < width && box.startY < height;

const PNG_DATA_URL_PREFIX = 'data:image/png;base64,';
const PNG_HEADER_BASE64_LENGTH = 32;
const PNG_HEADER_BYTE_LENGTH = 24;
const PNG_IHDR_LENGTH = 13;
const PNG_MAX_DIMENSION = 2_147_483_647;
const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
const PNG_IHDR_TYPE = [73, 72, 68, 82];

const decodePngHeader = (headerBase64: string): Uint8Array | undefined => {
  try {
    return Uint8Array.from(atob(headerBase64), character => character.codePointAt(0) ?? 0);
  } catch {
    return undefined;
  }
};

/** The image dimensions from a base64 PNG's signature and IHDR header, when they can be read. */
const readPngDimensions = (dataUrl: string): { height: number; width: number } | undefined => {
  if (
    !dataUrl.startsWith(PNG_DATA_URL_PREFIX) ||
    dataUrl.length < PNG_DATA_URL_PREFIX.length + PNG_HEADER_BASE64_LENGTH
  ) {
    return undefined;
  }

  const bytes = decodePngHeader(
    dataUrl.slice(PNG_DATA_URL_PREFIX.length, PNG_DATA_URL_PREFIX.length + PNG_HEADER_BASE64_LENGTH)
  );

  if (bytes === undefined || bytes.length < PNG_HEADER_BYTE_LENGTH) {
    return undefined;
  }

  if (PNG_SIGNATURE.some((byte, index) => bytes[index] !== byte)) {
    return undefined;
  }

  if (PNG_IHDR_TYPE.some((byte, index) => bytes[12 + index] !== byte)) {
    return undefined;
  }

  const view = new DataView(bytes.buffer);

  if (view.getUint32(8) !== PNG_IHDR_LENGTH) {
    return undefined;
  }

  const width = view.getUint32(16);
  const height = view.getUint32(20);

  return width > 0 && height > 0 && width <= PNG_MAX_DIMENSION && height <= PNG_MAX_DIMENSION
    ? { height, width }
    : undefined;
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
