/* eslint-disable max-lines -- Canvas masking, pixel painting, and the public masker form one cohesive image pipeline. */
/**
 * Blacks out unreadable regions of a page screenshot before the image leaves
 * the extension, so an agent caller never receives pixels of a cross-origin
 * iframe whose content it may not read.
 *
 * The pixel work is a pure function over RGBA bytes; the browser-only decode
 * and encode steps are injectable so this module runs under Node in tests.
 */

/** A decoded RGBA image: four bytes per pixel, row-major, no padding. */
export interface PixelImage {
  data: Uint8ClampedArray;
  height: number;
  width: number;
}

/** A region to mask, in CSS pixels in document coordinates. */
export interface ScreenshotBox {
  height: number;
  left: number;
  top: number;
  width: number;
}

/** Message returned when a screenshot cannot be masked and must not be sent. */
export const MASK_FAILED_ERROR = 'The screenshot could not be masked for this caller.';

/**
 * The browser steps, injectable so tests can supply their own. Both default to
 * OffscreenCanvas, which exists in the background service worker; the default
 * path never touches `document`.
 */
export interface ScreenshotMaskerDeps {
  decode?: (dataUrl: string) => Promise<PixelImage>;
  encodePng?: (image: PixelImage) => Promise<string>;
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

const OPAQUE_BLACK_RED = 0;
const OPAQUE_BLACK_GREEN = 0;
const OPAQUE_BLACK_BLUE = 0;
const OPAQUE_BLACK_ALPHA = 255;

/**
 * Paints one box. Box coordinates are CSS pixels, multiplied by `scale` to
 * reach image pixels; a box without a finite span, or with no covered pixel,
 * paints nothing.
 */
const paintBox = (image: PixelImage, box: ScreenshotBox, scale: number): boolean => {
  if (
    !Number.isFinite(box.left) ||
    !Number.isFinite(box.top) ||
    !Number.isFinite(box.width) ||
    !Number.isFinite(box.height) ||
    box.width <= 0 ||
    box.height <= 0
  ) {
    return false;
  }

  const { data, height, width } = image;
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
    return false;
  }

  // A pixel is covered when its centre, at pixel + 0.5, lies in [left, right].
  const startX = Math.max(0, Math.ceil(left - 0.5));
  const endX = Math.min(width - 1, Math.floor(right - 0.5));
  const startY = Math.max(0, Math.ceil(top - 0.5));
  const endY = Math.min(height - 1, Math.floor(bottom - 0.5));

  if (endX < startX || endY < startY) {
    return false;
  }

  const lastByte = data.length - 4;

  for (let pixelY = startY; pixelY <= endY; pixelY += 1) {
    const rowStart = (pixelY * width + startX) * 4;
    const rowEnd = (pixelY * width + endX + 1) * 4;

    for (let index = rowStart; index < rowEnd && index <= lastByte; index += 4) {
      data[index] = OPAQUE_BLACK_RED;
      data[index + 1] = OPAQUE_BLACK_GREEN;
      data[index + 2] = OPAQUE_BLACK_BLUE;
      data[index + 3] = OPAQUE_BLACK_ALPHA;
    }
  }

  return true;
};

/**
 * Paints every box over the image, returning whether any pixel was painted.
 * Box coordinates are CSS pixels, multiplied by `scale` to reach image pixels.
 */
const paintBoxes = (image: PixelImage, boxes: readonly ScreenshotBox[], scale: number): boolean => {
  const { height, width } = image;

  if (width <= 0 || height <= 0 || !Number.isFinite(scale) || scale <= 0) {
    return false;
  }

  let painted = false;

  for (const box of boxes) {
    painted = paintBox(image, box, scale) || painted;
  }

  return painted;
};

/**
 * Paints opaque black over every pixel whose centre falls inside one of the
 * boxes, so a device-pixel-ratio 2 capture masks twice the CSS span. Boxes may
 * be negative or wider than the image, may overlap, and each is clamped to the
 * image; a box with no area paints nothing.
 */
export const blackOutBoxes = (
  image: PixelImage,
  boxes: readonly ScreenshotBox[],
  scale: number
): void => {
  paintBoxes(image, boxes, scale);
};

const boxHasPositiveArea = (box: ScreenshotBox): boolean =>
  Number.isFinite(box.left) &&
  Number.isFinite(box.top) &&
  Number.isFinite(box.width) &&
  Number.isFinite(box.height) &&
  box.width > 0 &&
  box.height > 0;

/**
 * Whether any box can intersect the positive quadrant of an image, which is
 * provable before the image's dimensions are known. Boxes wholly above or left
 * of the origin, zero-area boxes, non-finite coordinates, and non-positive
 * scales cannot cover any pixel.
 */
const canIntersectPositiveImageArea = (boxes: readonly ScreenshotBox[], scale: number): boolean => {
  if (!Number.isFinite(scale) || scale <= 0) {
    return false;
  }

  return boxes.some(box => {
    if (!boxHasPositiveArea(box)) {
      return false;
    }

    const right = (box.left + box.width) * scale;
    const bottom = (box.top + box.height) * scale;

    return Number.isFinite(right) && Number.isFinite(bottom) && right > 0 && bottom > 0;
  });
};

interface CanvasMaskRect {
  height: number;
  offsetX: number;
  offsetY: number;
  width: number;
}

interface CanvasMaskSize {
  height: number;
  width: number;
}

const canvasMaskRect = (
  box: ScreenshotBox,
  scale: number,
  size: CanvasMaskSize
): CanvasMaskRect | null => {
  if (!boxHasPositiveArea(box)) {
    return null;
  }

  const left = box.left * scale;
  const top = box.top * scale;
  const right = (box.left + box.width) * scale;
  const bottom = (box.top + box.height) * scale;

  if (
    !Number.isFinite(left) ||
    !Number.isFinite(top) ||
    !Number.isFinite(right) ||
    !Number.isFinite(bottom) ||
    right <= left ||
    bottom <= top
  ) {
    return null;
  }

  const startX = Math.max(0, Math.floor(left));
  const startY = Math.max(0, Math.floor(top));
  const endX = Math.min(size.width, Math.ceil(right));
  const endY = Math.min(size.height, Math.ceil(bottom));

  if (endX <= startX || endY <= startY) {
    return null;
  }

  return { height: endY - startY, offsetX: startX, offsetY: startY, width: endX - startX };
};

/**
 * Converts boxes into whole-pixel canvas rects clamped to the image. A rect is
 * kept only when it has positive area in the image, so callers can tell when
 * no mask box intersects the screenshot at all. Snapping is outwards, so a
 * sub-pixel box edge still covers the pixel it touches.
 */
const collectCanvasMaskRects = (
  boxes: readonly ScreenshotBox[],
  scale: number,
  size: CanvasMaskSize
): CanvasMaskRect[] => {
  if (size.width <= 0 || size.height <= 0 || !Number.isFinite(scale) || scale <= 0) {
    return [];
  }

  const rects: CanvasMaskRect[] = [];

  for (const box of boxes) {
    const rect = canvasMaskRect(box, scale, size);

    if (rect !== null) {
      rects.push(rect);
    }
  }

  return rects;
};

const decodeScreenshotDataUrl = async (dataUrl: string): Promise<PixelImage> => {
  const response = await fetch(dataUrl);
  const bitmap = await createImageBitmap(await response.blob());

  try {
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext('2d');

    if (context === null) {
      throw new Error('OffscreenCanvas has no 2d context.');
    }

    context.drawImage(bitmap, 0, 0);

    const imageData = context.getImageData(0, 0, bitmap.width, bitmap.height);

    return { data: imageData.data, height: imageData.height, width: imageData.width };
  } finally {
    bitmap.close();
  }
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

const encodeScreenshotPng = async (image: PixelImage): Promise<string> => {
  const canvas = new OffscreenCanvas(image.width, image.height);
  const context = canvas.getContext('2d');

  if (context === null) {
    throw new Error('OffscreenCanvas has no 2d context.');
  }

  const imageData = context.createImageData(image.width, image.height);

  imageData.data.set(image.data);
  context.putImageData(imageData, 0, 0);

  const blob = await canvas.convertToBlob({ type: 'image/png' });

  return `data:image/png;base64,${encodeBase64(new Uint8Array(await blob.arrayBuffer()))}`;
};

/**
 * Paints the boxes on a canvas instead of over a copied pixel buffer: the
 * decode still builds an `ImageBitmap`, but the mask is a handful of
 * `fillRect` calls in the 2d context rather than `getImageData` →
 * byte-loop → `createImageData` → `putImageData` on a full-viewport image.
 * Each rect is snapped outwards to whole pixels, so a pixel a box touches is
 * painted, never skipped.
 */
const maskScreenshotPngWithCanvas = async (input: ScreenshotMaskInput): Promise<string> => {
  const response = await fetch(input.dataUrl);
  const bitmap = await createImageBitmap(await response.blob());

  try {
    const rects = collectCanvasMaskRects(input.boxes, input.scale, bitmap);

    if (rects.length === 0) {
      return input.dataUrl;
    }

    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext('2d');

    if (context === null) {
      throw new Error('OffscreenCanvas has no 2d context.');
    }

    context.drawImage(bitmap, 0, 0);
    context.fillStyle = '#000';

    for (const rect of rects) {
      context.fillRect(rect.offsetX, rect.offsetY, rect.width, rect.height);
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
  input: ScreenshotMaskInput,
  deps: ScreenshotMaskerDeps = {}
): Promise<ScreenshotMaskResult> => {
  if (input.boxes.length === 0 || !canIntersectPositiveImageArea(input.boxes, input.scale)) {
    return { dataUrl: input.dataUrl, ok: true };
  }

  // The browser path masks on a canvas; an injected decode/encode pair keeps the byte-precise path the unit tests pin.
  if (deps.decode === undefined && deps.encodePng === undefined) {
    try {
      return { dataUrl: await maskScreenshotPngWithCanvas(input), ok: true };
    } catch {
      return { error: MASK_FAILED_ERROR, ok: false };
    }
  }

  const decode = deps.decode ?? decodeScreenshotDataUrl;
  const encodePng = deps.encodePng ?? encodeScreenshotPng;
  const image = await decode(input.dataUrl).catch(() => null);

  if (image === null) {
    return { error: MASK_FAILED_ERROR, ok: false };
  }

  try {
    if (!paintBoxes(image, input.boxes, input.scale)) {
      return { dataUrl: input.dataUrl, ok: true };
    }

    return { dataUrl: await encodePng(image), ok: true };
  } catch {
    return { error: MASK_FAILED_ERROR, ok: false };
  }
};
