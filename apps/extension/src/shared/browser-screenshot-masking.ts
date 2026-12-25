/**
 * Blacks out unreadable regions of a page screenshot before the image leaves
 * the extension, so an agent caller never receives pixels of a cross-origin
 * iframe whose content it may not read.
 *
 * Masking runs on an `OffscreenCanvas`, which exists in the background service
 * worker; the module never touches `document`.
 */

/**
 * A region to mask, in CSS pixels relative to the captured image origin:
 * viewport-relative for viewport captures, clip-relative for element captures,
 * and scroll-translated for full-page captures.
 */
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
  /**
   * The capture's pixels per CSS pixel, so CSS boxes map directly to image
   * pixels. May be 1 for CSS-scale captures or a clip/device scale for
   * pixel captures; must be finite and positive.
   */
  scale: number;
}

/** A masked data URL, or the reason no data URL may be returned. */
export type ScreenshotMaskResult = { dataUrl: string; ok: true } | { error: string; ok: false };

const PNG_DATA_URL_PREFIX = 'data:image/png;base64,';
const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const PREFIX_CODES = Uint8Array.from(
  PNG_DATA_URL_PREFIX,
  character => character.codePointAt(0) ?? 0
);
const PAD_CODE = '='.codePointAt(0) ?? 0;
const base64Code = (index: number): number => BASE64_ALPHABET.codePointAt(index) ?? 0;

const encodePngBytesAsDataUrl = (bytes: Uint8Array): string => {
  const encodedLength = Math.ceil(bytes.length / 3) * 4;
  const output = new Uint8Array(PREFIX_CODES.length + encodedLength);
  output.set(PREFIX_CODES);
  let cursor = PREFIX_CODES.length;

  for (let offset = 0; offset < bytes.length; offset += 3) {
    const remaining = bytes.length - offset;
    const first = bytes[offset] ?? 0;
    const second = bytes[offset + 1] ?? 0;
    const third = bytes[offset + 2] ?? 0;

    output[cursor++] = base64Code(first >> 2);
    output[cursor++] = base64Code(((first & 3) << 4) | (second >> 4));
    output[cursor++] = remaining > 1 ? base64Code(((second & 15) << 2) | (third >> 6)) : PAD_CODE;
    output[cursor++] = remaining > 2 ? base64Code(third & 63) : PAD_CODE;
  }

  return new TextDecoder('ascii').decode(output);
};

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

const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
const PNG_IHDR_TYPE = [73, 72, 68, 82];

const BASE64_LOOKUP = new Int16Array(128).fill(-1);
for (let index = 0; index < BASE64_ALPHABET.length; index++) {
  const code = BASE64_ALPHABET.codePointAt(index);
  if (code !== undefined && code < BASE64_LOOKUP.length) {
    BASE64_LOOKUP[code] = index;
  }
}

const decodeBase64Char = (code: number): number =>
  code < BASE64_LOOKUP.length ? (BASE64_LOOKUP[code] ?? -1) : -1;

/**
 * Reads the IHDR dimensions from a base64 PNG data URL without decoding the
 * whole image. Returns null when the header cannot be parsed, so the caller
 * falls back to decoding the image.
 */
export const parsePngDimensions = (dataUrl: string): { height: number; width: number } | null => {
  const payload = dataUrl.slice(PNG_DATA_URL_PREFIX.length);
  if (payload.length < 32) {
    return null;
  }
  const bytes = new Uint8Array(24);
  for (let byteIndex = 0; byteIndex < bytes.length; byteIndex += 3) {
    const charIndex = (byteIndex / 3) * 4;
    const c0 = decodeBase64Char(payload.codePointAt(charIndex) ?? -1);
    const c1 = decodeBase64Char(payload.codePointAt(charIndex + 1) ?? -1);
    const c2 = decodeBase64Char(payload.codePointAt(charIndex + 2) ?? -1);
    const c3 = decodeBase64Char(payload.codePointAt(charIndex + 3) ?? -1);
    if (c0 < 0 || c1 < 0 || c2 < 0 || c3 < 0) {
      return null;
    }
    bytes[byteIndex] = (c0 << 2) | (c1 >> 4);
    bytes[byteIndex + 1] = ((c1 & 15) << 4) | (c2 >> 2);
    bytes[byteIndex + 2] = ((c2 & 3) << 6) | c3;
  }
  if (
    PNG_SIGNATURE.some((byte, index) => bytes[index] !== byte) ||
    PNG_IHDR_TYPE.some((code, offset) => bytes[12 + offset] !== code)
  ) {
    return null;
  }
  const view = new DataView(bytes.buffer);
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  if (width === 0 || height === 0) {
    return null;
  }
  return { height, width };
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
