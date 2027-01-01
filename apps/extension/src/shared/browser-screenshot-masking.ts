/**
 * Blacks out unreadable regions of a page screenshot before the image leaves
 * the extension, so an agent caller never receives pixels of a cross-origin
 * iframe whose content it may not read.
 *
 * Masking runs on an `OffscreenCanvas`, which exists in the background service
 * worker; the module never touches `document`.
 */

import { encodeBase64, PNG_DATA_URL_PREFIX, readPngDimensionsFromBase64 } from './browser-png';

/** A region to mask, in CSS pixels relative to the captured image origin (viewport, clip, or scroll-translated for full page). */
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
  /** Capture pixels per CSS pixel: CSS boxes map to image pixels; 1 for CSS-scale or a clip/device scale; finite and positive. */
  scale: number;
}

/** A masked data URL, or the reason no data URL may be returned. */
export type ScreenshotMaskResult = { dataUrl: string; ok: true } | { error: string; ok: false };

const encodePngBytesAsDataUrl = (bytes: Uint8Array): string =>
  `${PNG_DATA_URL_PREFIX}${encodeBase64(bytes)}`;

const readBlobAsPngDataUrl = (blob: Blob): Promise<string> =>
  // oxlint-disable-next-line promise/avoid-new -- FileReader reports completion only through events.
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.addEventListener(
      'load',
      () => {
        const { result } = reader;
        // oxlint-disable-next-line anti-slop/no-runtime-typeof -- FileReader reports string | ArrayBuffer | null at the DOM boundary.
        if (typeof result !== 'string' || !result.startsWith(PNG_DATA_URL_PREFIX)) {
          reject(new Error('FileReader returned an invalid PNG data URL.'));
          return;
        }

        resolve(result);
      },
      { once: true }
    );
    reader.addEventListener(
      'error',
      () => {
        reject(reader.error ?? new Error('FileReader failed.'));
      },
      { once: true }
    );
    reader.addEventListener(
      'abort',
      () => {
        reject(new Error('FileReader aborted.'));
      },
      { once: true }
    );
    reader.readAsDataURL(blob);
  });

const encodePngBlobAsDataUrl = async (blob: Blob): Promise<string> => {
  const pngBlob = blob.type === 'image/png' ? blob : blob.slice(0, blob.size, 'image/png');

  if (pngBlob.size === 0) {
    return PNG_DATA_URL_PREFIX;
  }

  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Node test runtimes expose no FileReader global.
  if (typeof FileReader === 'function') {
    return readBlobAsPngDataUrl(pngBlob);
  }

  return encodePngBytesAsDataUrl(new Uint8Array(await pngBlob.arrayBuffer()));
};

interface MaskRect {
  endX: number;
  endY: number;
  startX: number;
  startY: number;
}

/**
 * Reads the IHDR dimensions from a base64 PNG data URL without decoding the
 * whole image. Returns null when the header cannot be parsed, so the caller
 * falls back to decoding the image.
 */
export const parsePngDimensions = (dataUrl: string): { height: number; width: number } | null => {
  if (!dataUrl.startsWith(PNG_DATA_URL_PREFIX)) {
    return null;
  }

  return readPngDimensionsFromBase64(dataUrl.slice(PNG_DATA_URL_PREFIX.length));
};

const resolveMaskRect = (box: ScreenshotBox, scale: number): MaskRect | null => {
  if (!(box.width > 0) || !(box.height > 0)) {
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
    !Number.isFinite(bottom)
  ) {
    return null;
  }
  const startX = Math.floor(left);
  const startY = Math.floor(top);
  const endX = Math.ceil(right);
  const endY = Math.ceil(bottom);
  if (endX <= startX || endY <= startY || endX <= 0 || endY <= 0) {
    return null;
  }
  return { endX, endY, startX, startY };
};

const resolveMaskRects = (boxes: readonly ScreenshotBox[], scale: number): MaskRect[] =>
  boxes.flatMap(box => {
    const rect = resolveMaskRect(box, scale);
    return rect === null ? [] : [rect];
  });

const rectIntersectsImage = (rect: MaskRect, width: number, height: number): boolean =>
  rect.endX > 0 && rect.startX < width && rect.endY > 0 && rect.startY < height;

const hasIntersectingRect = (rects: readonly MaskRect[], width: number, height: number): boolean =>
  rects.some(rect => rectIntersectsImage(rect, width, height));

/**
 * Decodes the screenshot into an `ImageBitmap`, draws it on an
 * `OffscreenCanvas`, and paints every intersecting box with opaque black
 * rects. Each rect is snapped outwards to whole pixels, so a pixel a box
 * touches is painted, never skipped. When a PNG data URL has no intersecting
 * rect, the original data URL is returned and no canvas or encoder work runs.
 */
const maskScreenshotPngWithCanvas = async (
  input: ScreenshotMaskInput,
  rects: readonly MaskRect[],
  canReturnOriginalPng: boolean
): Promise<string> => {
  const response = await fetch(input.dataUrl);
  const bitmap = await createImageBitmap(await response.blob());

  try {
    const intersectingRects = rects.filter(rect =>
      rectIntersectsImage(rect, bitmap.width, bitmap.height)
    );
    if (intersectingRects.length === 0 && canReturnOriginalPng) {
      return input.dataUrl;
    }

    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext('2d');

    if (context === null) {
      throw new Error('OffscreenCanvas has no 2d context.');
    }

    context.drawImage(bitmap, 0, 0);
    context.fillStyle = '#000';

    for (const rect of intersectingRects) {
      context.fillRect(rect.startX, rect.startY, rect.endX - rect.startX, rect.endY - rect.startY);
    }

    const masked = await canvas.convertToBlob({ type: 'image/png' });

    return await encodePngBlobAsDataUrl(masked);
  } finally {
    bitmap.close();
  }
};

/**
 * Returns the screenshot with every box blacked out, always as a PNG data URL,
 * or the failure message when the image cannot be decoded or re-encoded. With
 * no boxes the input data URL is returned as is and nothing is decoded. For PNG
 * data URLs with no box intersecting the image, the original data URL is
 * returned without decoding or re-encoding.
 */
export const maskScreenshotDataUrl = async (
  input: ScreenshotMaskInput
): Promise<ScreenshotMaskResult> => {
  if (!Number.isFinite(input.scale) || input.scale <= 0) {
    return { error: MASK_FAILED_ERROR, ok: false };
  }

  if (input.boxes.length === 0) {
    return { dataUrl: input.dataUrl, ok: true };
  }

  const rects = resolveMaskRects(input.boxes, input.scale);
  const isPngDataUrl =
    input.mediaType === 'image/png' && input.dataUrl.startsWith(PNG_DATA_URL_PREFIX);

  if (isPngDataUrl) {
    if (rects.length === 0) {
      return { dataUrl: input.dataUrl, ok: true };
    }

    const dimensions = parsePngDimensions(input.dataUrl);
    if (dimensions !== null && !hasIntersectingRect(rects, dimensions.width, dimensions.height)) {
      return { dataUrl: input.dataUrl, ok: true };
    }
  }

  try {
    return { dataUrl: await maskScreenshotPngWithCanvas(input, rects, isPngDataUrl), ok: true };
  } catch {
    return { error: MASK_FAILED_ERROR, ok: false };
  }
};
